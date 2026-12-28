import { createRequire } from 'node:module';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { node, tracing } from '@opentelemetry/sdk-node';
import type { ILogger } from '@saga-ed/soa-logger';
import type { Express } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { structuredErrorMiddleware } from './error-middleware.js';
import { PiiSanitizingSpanExporter } from './span-sanitizer.js';

const MARK = 'MADEUP';
const require = createRequire(import.meta.url);
const memory = new tracing.InMemorySpanExporter();
const provider = new node.NodeTracerProvider({
    spanProcessors: [new tracing.SimpleSpanProcessor(new PiiSanitizingSpanExporter(memory))],
});
const instrumentations = getNodeAutoInstrumentations({
    '@opentelemetry/instrumentation-fs': { enabled: false },
});

beforeAll(() => {
    provider.register();
    for (const one of instrumentations) one.setTracerProvider(provider);
});
afterAll(() => provider.shutdown());
beforeEach(() => memory.reset());

async function exportedSpans(module: string, path: string, init: RequestInit) {
    const express = require(module) as { (): Express; json(): never };
    const app = express();
    app.use(express.json());
    app.all('/users/:id', (_req, res) => void res.end());
    app.get('/fail', () => {
        throw new Error('pool exhausted');
    });
    app.use(structuredErrorMiddleware({ error: () => undefined } as unknown as ILogger));
    const server = await new Promise<Server>(ready => {
        const s = app.listen(0, '127.0.0.1', () => ready(s));
    });
    try {
        const { port } = server.address() as AddressInfo;
        const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
        await res.text();
        expect(res.status).toBe(500);
    } finally {
        await new Promise(done => server.close(done));
    }
    return memory
        .getFinishedSpans()
        .map(({ name, status, events, attributes }) => ({ name, status, events, attributes }));
}

const post = (body: string, type = 'application/json'): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': type },
    body,
});

describe.each(['express', 'express5'])('exported spans with real instrumentation on %s', module => {
    it.each([
        ['a short malformed body', '/users/1', post(MARK)],
        ['a malformed body', '/users/1', post(`{"password":"${MARK}","token":"${MARK}`)],
        ['a body that imitates a frame', '/users/1', post(`${MARK}\n    at ${MARK} (x.js:1:1)`)],
        ['a bad charset', '/users/1', post('{}', `application/json; charset=${MARK}`)],
        [
            'a bad encoding',
            '/users/1',
            {
                ...post('{}'),
                headers: { 'content-type': 'application/json', 'content-encoding': MARK },
            },
        ],
    ])('carry nothing from %s', async (_label, path, init) => {
        const spans = await exportedSpans(module, path, init);

        expect(spans.some(span => span.events.some(event => event.name === 'exception'))).toBe(
            true
        );
        expect(JSON.stringify(spans).toUpperCase()).not.toContain(MARK);
    });

    it('keep the message of an ordinary failure', async () => {
        const spans = await exportedSpans(module, '/fail', {});

        expect(JSON.stringify(spans)).toContain('pool exhausted');
    });
});

it.each([
    ['status only', undefined],
    ['an event typed by its SQLSTATE', '22P02'],
])('a database value error is replaced: %s', (_label, type) => {
    const message = type ? `bad value ${MARK}` : `invalid input syntax for type uuid: "${MARK}"`;
    const span = provider.getTracer('test').startSpan('pg.query');
    if (type) span.recordException({ code: type, message });
    span.setStatus({ code: 2, message });
    span.end();

    expect(
        JSON.stringify(memory.getFinishedSpans().map(({ status, events }) => ({ status, events })))
    ).not.toContain(MARK);
});

it('Express 4 is instrumented, so its own spans are covered', async () => {
    const spans = await exportedSpans('express', '/users/1', post(MARK));

    expect(
        spans.find(span => span.name === 'middleware - jsonParser')?.events[0]?.attributes
    ).toMatchObject({
        'exception.type': 'SyntaxError',
        'exception.message': 'message omitted',
    });
});
