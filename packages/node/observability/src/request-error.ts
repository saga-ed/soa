import type { Request } from 'express';
import { errorType, stackFrames } from '@saga-ed/soa-logger/safe-error';

const SAFE_CODE = /^[A-Z0-9_]{1,64}$/;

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

/** For services that need their own error response: log these fields instead of the error. */
export function describeRequestError(err: unknown, req: Request): RequestErrorFields {
    try {
        return describe(err, req);
    } catch {
        return { errorName: 'Unreadable', method: req.method, route: 'unknown' };
    }
}

function describe(err: unknown, req: Request): RequestErrorFields {
    const errorCode = property(err, 'code');
    const statusCode = errorStatus(err);
    const bodyLength = requestBodyLength(err, req);
    const frames = err instanceof Error ? stackFrames(err.stack, err.message) : [];
    return {
        errorName: errorType(err),
        ...(typeof errorCode === 'string' && SAFE_CODE.test(errorCode) && { errorCode }),
        ...(statusCode !== undefined && { statusCode }),
        method: req.method,
        route: routePattern(req),
        ...(bodyLength !== undefined && { bodyLength }),
        ...(frames.length > 0 && { frames }),
    };
}

function property(value: unknown, key: string): unknown {
    return typeof value === 'object' && value !== null
        ? (value as Record<string, unknown>)[key]
        : undefined;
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
