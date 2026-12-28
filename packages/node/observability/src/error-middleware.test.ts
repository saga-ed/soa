import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type Express } from 'express';
import { trace, type Span } from '@opentelemetry/api';
import type { ILogger } from '@saga-ed/soa-logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { structuredErrorMiddleware, type StructuredErrorOptions } from './error-middleware.js';
import { describeRequestError } from './request-error.js';

const MARK = 'MADEUP';
let server: Server | undefined;

afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>(done => (server ? server.close(() => done()) : done()));
    server = undefined;
});

/** Every own property of an error, as pino's serializer emits them, so a logged error object fails the assertions. */
function expand(err: Error | undefined) {
    return (
        err && Object.fromEntries(Object.getOwnPropertyNames(err).map(k => [k, (err as never)[k]]))
    );
}

function capture() {
    const lines: string[] = [];
    const logger = {
        error: (msg: string, error?: Error, data?: object) =>
            void lines.push(JSON.stringify({ msg, ...data, err: expand(error) })),
    } as unknown as ILogger;
    const span = { recordException: vi.fn(), setStatus: vi.fn() };
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(span as unknown as Span);
    const traced = () =>
        [...span.recordException.mock.calls, ...span.setStatus.mock.calls]
            .flat()
            .map(v =>
                v instanceof Error
                    ? `${v.name} ${v.message} ${v.stack} ${JSON.stringify(v)}`
                    : JSON.stringify(v)
            )
            .join('\n');
    return { logger, lines, span, traced };
}

async function send(
    logger: ILogger,
    routes: (app: Express) => void,
    path: string,
    init?: RequestInit
) {
    const app = express();
    app.use(express.json({ limit: '1kb' }));
    app.use(express.urlencoded({ extended: false }));
    routes(app);
    app.use(structuredErrorMiddleware(logger));
    server = await new Promise<Server>(ready => {
        const s = app.listen(0, '127.0.0.1', () => ready(s));
    });
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, init);
}

const json = (body: string): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
});

describe('structuredErrorMiddleware output', () => {
    it.each([
        ['a truncated body', `{"password":"${MARK}-pw","token":"${MARK}-tk"`],
        ['a short body', MARK],
        ['a body that imitates a stack frame', `${MARK}\n    at ${MARK} (x.js:1:1)`],
    ])('keeps %s out of the log and the span', async (_label, body) => {
        const { logger, lines, traced, span } = capture();

        const res = await send(
            logger,
            app => app.post('/login', (_q, s) => void s.end()),
            `/login?code=${MARK}`,
            json(body)
        );

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'internal server error' });
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0]!)).toMatchObject({
            msg: 'unhandled request error',
            errorName: 'SyntaxError',
            statusCode: 400,
            method: 'POST',
            route: 'unmatched',
            bodyLength: Buffer.byteLength(body),
        });
        expect(lines[0]).not.toContain(MARK);
        expect(span.recordException).toHaveBeenCalledTimes(1);
        expect(traced()).not.toContain(MARK);
    });

    it('logs the route pattern, code and frames of a failing route, not its URL or message', async () => {
        const { logger, lines, traced } = capture();
        const fail = Object.assign(new TypeError(`lookup failed for ${MARK}`), {
            code: 'ECONNREFUSED',
            detail: MARK,
        });

        await send(
            logger,
            app => app.get('/users/:id', (_q, _s, next) => next(fail)),
            `/users/${MARK}?email=${MARK}`
        );

        const line = JSON.parse(lines[0]!);
        expect(line).toMatchObject({
            errorName: 'TypeError',
            errorCode: 'ECONNREFUSED',
            method: 'GET',
            route: '/users/:id',
        });
        expect(line.frames[0]).toContain('error-middleware.test.ts');
        expect(lines[0]).not.toContain(MARK);
        expect(traced()).toContain('lookup failed');
    });

    it.each([
        ['an undecodable path', `/users/${MARK}%zz`, undefined, 400],
        ['an oversized body', '/users/1', json(JSON.stringify({ a: MARK.repeat(400) })), 413],
        [
            'an unsupported charset',
            '/users/1',
            {
                method: 'POST',
                headers: { 'content-type': `application/json; charset=${MARK}` },
                body: '{}',
            },
            415,
        ],
    ])('keeps %s out of the log and the span', async (_label, path, init, status) => {
        const { logger, lines, traced } = capture();

        await send(logger, app => app.all('/users/:id', (_q, s) => void s.end()), path, init);

        expect(JSON.parse(lines[0]!)).toMatchObject({ statusCode: status });
        expect(lines[0]).not.toContain(MARK);
        expect(traced().toUpperCase()).not.toContain(MARK);
    });

    it('still logs one line when the error cannot be read', async () => {
        const { logger, lines } = capture();
        const fail = Object.defineProperty(new Error(MARK), 'status', {
            get() {
                throw new Error(MARK);
            },
        });

        const res = await send(logger, app => app.get('/x', (_q, _s, next) => next(fail)), '/x');

        expect(res.status).toBe(500);
        expect(lines.map(l => JSON.parse(l))).toEqual([
            {
                msg: 'unhandled request error',
                errorName: 'Unreadable',
                method: 'GET',
                route: 'unknown',
            },
        ]);
    });

    it('treats a parse failure inside a route the same way', async () => {
        const { logger, lines, traced } = capture();

        await send(logger, app => app.get('/x', () => void JSON.parse(`${MARK}{`)), '/x');

        expect(JSON.parse(lines[0]!)).toMatchObject({ errorName: 'SyntaxError', route: '/x' });
        expect(lines[0]).not.toContain(MARK);
        expect(traced()).not.toContain(MARK);
    });
});

describe('keepClientStatus', () => {
    const answer = (options: StructuredErrorOptions | undefined, err: unknown) => {
        const { logger } = capture();
        const res = { headersSent: false, status: vi.fn().mockReturnThis(), json: vi.fn() };
        const req = { method: 'GET', headers: {} };
        structuredErrorMiddleware(logger, options)(err, req as never, res as never, vi.fn());
        return [res.status.mock.calls[0]?.[0], res.json.mock.calls[0]?.[0]];
    };
    const client = Object.assign(new SyntaxError(MARK), { status: 400 });

    it('answers a 4xx error with its own status only when asked', () => {
        expect(answer({ keepClientStatus: true }, client)).toEqual([400, { error: 'bad request' }]);
        expect(answer(undefined, client)).toEqual([500, { error: 'internal server error' }]);
    });

    it.each([[new Error('x')], [Object.assign(new Error('x'), { status: 503 })]])(
        'still answers 500 to a server error',
        err => {
            expect(answer({ keepClientStatus: true }, err)).toEqual([
                500,
                { error: 'internal server error' },
            ]);
        }
    );
});

describe('describeRequestError', () => {
    const req = { method: 'GET', headers: {} } as never;

    it('replaces a name or code that is not a plain identifier', () => {
        const err = Object.assign(new Error('x'), { code: `${MARK} text` });
        err.name = `${MARK} text`;

        const fields = describeRequestError(err, req);

        expect(fields.errorName).toBe('Error');
        expect(fields.errorCode).toBeUndefined();
    });

    it.each([
        ['a different message', `Error: first\n    at ${MARK}\n    at real (x.js:1:1)`, 'second'],
        ['a message cut to empty', `Error: first\n    at ${MARK}\n    at real (x.js:1:1)`, ''],
        [
            'a message cut to its last word',
            `Error: a b\n    at ${MARK}\n    at real (x.js:1:1)`,
            'b',
        ],
    ])('omits frames when the stack header holds %s', (_label, stack, message) => {
        const err = Object.assign(new Error(message), { stack });

        expect(describeRequestError(err, req).frames).toBeUndefined();
    });

    it.each([
        ['an empty message', 'Error\n    at real (x.js:1:1)', ''],
        ['a Node error code', 'TypeError [ERR_X]: bad\n    at real (x.js:1:1)', 'bad'],
        [
            'text after the frames',
            `Error: bad\n    at real (x.js:1:1)\n${MARK}\n    at ${MARK}`,
            'bad',
        ],
    ])('keeps only the leading frames of a stack with %s', (_label, stack, message) => {
        const err = Object.assign(new Error(message), { stack });

        expect(describeRequestError(err, req).frames).toEqual(['    at real (x.js:1:1)']);
    });

    it('describes a thrown value that is not an Error without its content', () => {
        expect(describeRequestError(MARK, req)).toEqual({
            errorName: 'NonError',
            method: 'GET',
            route: 'unmatched',
        });
    });
});
