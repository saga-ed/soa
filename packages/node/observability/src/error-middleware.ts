import type { ErrorRequestHandler, Request } from 'express';
import type { ILogger } from '@saga-ed/soa-logger';
import { recordSpanException } from './record-exception.js';
import { describeRequestError, spanSafeError } from './request-error.js';

/**
 * Express error middleware that routes `next(err)` calls through the
 * structured logger instead of falling back to `finalhandler` / console.error,
 * and attaches the exception to the active span so the trace carries
 * `error.type` / `error.message` / `error.stack`.
 *
 * Without this, errors from any route's `next(err)` (snapshot endpoints,
 * /metrics, enrollment-readiness) get serialized to raw stderr, bypassing
 * the Pino JSON pipeline and any centralized log aggregation — and the
 * corresponding span reaches Datadog flagged as an error but empty, since
 * OTel derives the error flag from the status code alone.
 *
 * Logs the fields of `RequestErrorFields` only. Don't add the error object, its message or the URL.
 *
 * Register AFTER all routes via `app.use(structuredErrorMiddleware(logger))`.
 */
export function structuredErrorMiddleware(logger: ILogger): ErrorRequestHandler {
    return (err, req, res, _next) => {
        // Everything before the response is best-effort. A throw here would be
        // a throw from inside an error handler, which Express hands to
        // `finalhandler` — the client would get a raw stack trace instead of
        // the opaque 500 below, and the error would never reach the log
        // pipeline. Reading a thrown value can itself throw (a getter, a proxy),
        // so that is guarded too.
        try {
            recordSpanException(spanSafeError(err));
        } catch {
            // The log line below still has to go out.
        }
        try {
            logger.error('unhandled request error', undefined, requestErrorFields(err, req));
        } catch {
            // The logger itself failed. Still send the response below.
        }

        if (res.headersSent) {
            return;
        }
        res.status(500).json({ error: 'internal server error' });
    };
}

function requestErrorFields(err: unknown, req: Request): object {
    try {
        return describeRequestError(err, req);
    } catch {
        return { errorName: 'Unreadable', method: req.method };
    }
}
