import type { ErrorRequestHandler } from 'express';
import type { ILogger } from '@saga-ed/soa-logger';
import { recordSpanException } from './record-exception.js';
import { describeRequestError } from './request-error.js';

export interface StructuredErrorOptions {
    /** Answer a 4xx error with its own status, as Express does by default, instead of 500. */
    keepClientStatus?: boolean;
}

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
export function structuredErrorMiddleware(
    logger: ILogger,
    options: StructuredErrorOptions = {}
): ErrorRequestHandler {
    return (err, req, res, _next) => {
        // Everything before the response is best-effort. A throw here would be
        // a throw from inside an error handler, which Express hands to
        // `finalhandler` — the client would get a raw stack trace instead of
        // the opaque 500 below.
        let status = 500;
        try {
            recordSpanException(err);
            const fields = describeRequestError(err, req);
            if (options.keepClientStatus && fields.statusCode && fields.statusCode < 500) {
                status = fields.statusCode;
            }
            logger.error('unhandled request error', undefined, fields);
        } catch {
            // The logger itself failed. Still send the response below.
        }

        if (res.headersSent) {
            return;
        }
        res.status(status).json({
            error: status === 500 ? 'internal server error' : 'bad request',
        });
    };
}
