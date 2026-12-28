export {
    initTracing,
    shutdownTracing,
    resolveResourceAttributes,
    resolveOtlpMetricsUrl,
    type InitTracingOpts,
    type TracingHandle,
} from './tracing.js';
export {
    createObservability,
    metricsRoute,
    type Observability,
    type ConsumerMetrics,
    type OutboxMetrics,
} from './metrics.js';
export {
    startEmfReporter,
    EMF_NAMESPACE,
    type EmfReporter,
    type EmfReporterOptions,
} from './emf-reporter.js';
export { structuredErrorMiddleware, type StructuredErrorOptions } from './error-middleware.js';
export { describeRequestError, type RequestErrorFields } from './request-error.js';
export { recordSpanException } from './record-exception.js';
export {
    recordTRPCSpanException,
    type TRPCFormattableError,
} from './record-trpc-exception.js';
export {
    createTRPCErrorLogger,
    TRPC_PER_REQUEST_CODES,
    type TRPCErrorLogSink,
    type TRPCOnErrorOpts,
} from './log-trpc-error.js';
export {
    PiiSanitizingSpanExporter,
    sanitizeUrl,
    sanitizeText,
    setSanitizerWarnSink,
    resetSanitizerWarnSink,
} from './span-sanitizer.js';
