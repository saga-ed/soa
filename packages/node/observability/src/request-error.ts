import type { Request } from 'express';

const SAFE_NAME = /^[A-Za-z_$][\w$]{0,63}$/;
const SAFE_CODE = /^[A-Z0-9_]{1,64}$/;
const STACK_FRAME = /^\s+at /;
/** What V8 puts before the message: `Error: `, `TypeError [ERR_X]: `, or just the name when it is empty. */
const STACK_PREFIX = /^[\w$.]*(?: \[\w+\])?(?:: )?$/;
const MAX_FRAMES = 50;

/** The only fields the error middleware logs about a failed request. */
export interface RequestErrorFields {
    errorName: string;
    errorCode?: string;
    /** Not `status`: Datadog reads that attribute as the log level. */
    statusCode?: number;
    method: string;
    /** Registered pattern (`/users/:id`), relative to its router; never the requested URL. */
    route: string;
    bodyLength?: number;
    /** Code locations only, without the error's message. */
    frames?: string[];
}

export function describeRequestError(err: unknown, req: Request): RequestErrorFields {
    const errorCode = safeCode(err);
    const statusCode = errorStatus(err);
    const bodyLength = requestBodyLength(err, req);
    const frames = stackFrames(err);
    return {
        errorName: errorName(err),
        ...(errorCode !== undefined && { errorCode }),
        ...(statusCode !== undefined && { statusCode }),
        method: req.method,
        route: routePattern(req),
        ...(bodyLength !== undefined && { bodyLength }),
        ...(frames.length > 0 && { frames }),
    };
}

/**
 * The value to record on the span. Errors raised while reading the request quote it in their message, so those
 * are replaced by a stand-in that keeps the type, code and frames. Every other error is returned unchanged.
 */
export function spanSafeError(err: unknown): unknown {
    if (!quotesRequest(err)) {
        return err;
    }
    const name = errorName(err);
    const status = errorStatus(err);
    const code = safeCode(err);
    const standIn = new Error(
        status === undefined ? 'message omitted' : `status ${status}, message omitted`
    );
    standIn.name = name;
    standIn.stack = [`${name}: ${standIn.message}`, ...stackFrames(err)].join('\n');
    return code === undefined ? standIn : Object.assign(standIn, { code });
}

function quotesRequest(err: unknown): boolean {
    if (err instanceof SyntaxError || err instanceof URIError) {
        return true;
    }
    const status = errorStatus(err);
    return (status !== undefined && status < 500) || property(err, 'body') !== undefined;
}

function property(value: unknown, key: string): unknown {
    return typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)[key]
        : undefined;
}

function errorName(err: unknown): string {
    if (!(err instanceof Error)) {
        return 'NonError';
    }
    return typeof err.name === 'string' && SAFE_NAME.test(err.name) ? err.name : 'Error';
}

function safeCode(err: unknown): string | undefined {
    const code = property(err, 'code');
    return typeof code === 'string' && SAFE_CODE.test(code) ? code : undefined;
}

function errorStatus(err: unknown): number | undefined {
    return [property(err, 'status'), property(err, 'statusCode')]
        .filter(status => typeof status === 'number' || typeof status === 'string')
        .map(Number)
        .find(status => Number.isInteger(status) && status >= 400 && status <= 599);
}

function routePattern(req: Request): string {
    const path: unknown = req.route?.path;
    if (typeof path === 'string') {
        return path;
    }
    return path === undefined ? 'unmatched' : String(path);
}

function requestBodyLength(err: unknown, req: Request): number | undefined {
    const body = property(err, 'body');
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
        return Buffer.byteLength(body);
    }
    const header = req.headers?.['content-length'];
    return header !== undefined && /^\d{1,15}$/.test(header) ? Number(header) : undefined;
}

/** A message can span lines and imitate a frame, so frames are kept only when the stack header matches the message. */
function stackFrames(err: unknown): string[] {
    if (
        !(err instanceof Error) ||
        typeof err.stack !== 'string' ||
        typeof err.message !== 'string'
    ) {
        return [];
    }
    const headerEnd = err.stack.indexOf(`${err.message}\n`);
    if (headerEnd === -1 || !STACK_PREFIX.test(err.stack.slice(0, headerEnd))) {
        return [];
    }
    const lines = err.stack.slice(headerEnd + err.message.length + 1).split('\n');
    const end = lines.findIndex(line => !STACK_FRAME.test(line));
    return lines.slice(0, Math.min(end === -1 ? lines.length : end, MAX_FRAMES));
}
