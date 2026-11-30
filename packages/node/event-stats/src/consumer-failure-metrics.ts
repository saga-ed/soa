import type { ConsumerObservation, EventConsumerOpts } from '@saga-ed/soa-event-consumer';

export const CONSUMER_METRIC_NAMESPACE = 'SagaSoa/EventConsumer';

export const CONSUMER_FAILURE_REASONS = [
  'envelope',
  'unsupported',
  'schema',
  'database',
  'handler',
  'commit',
] as const satisfies ReadonlyArray<NonNullable<ConsumerObservation['reason']>>;

type Properties = Record<string, string | number | undefined>;

export interface ConsumerFailureMetricsOptions {
  env?: NodeJS.ProcessEnv;
  /** Receives one newline-terminated JSON line. Default: stdout. */
  write?: (line: string) => void;
}

// Colour slots are long-lived; every other identifier is a preview, sandbox, training or twin stack.
const MAINLINE_IDENTIFIERS = new Set(['main', 'blue', 'green']);
const ENVIRONMENTS = new Set(['dev', 'prod']);

function deploymentIdentifier(env: NodeJS.ProcessEnv): string | undefined {
  for (const pair of env.OTEL_RESOURCE_ATTRIBUTES?.split(',') ?? []) {
    const eq = pair.indexOf('=');
    if (eq !== -1 && pair.slice(0, eq).trim() === 'deployment.identifier')
      return pair.slice(eq + 1).trim();
  }
  return undefined;
}

/** The `Environment` dimension, or undefined when this process must not mint metrics. */
export function consumerMetricEnvironment(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (env.EVENT_CONSUMER_METRICS_ENABLED === 'false') return undefined;
  const environment = env.EXEC_ENV?.trim();
  if (!environment || !ENVIRONMENTS.has(environment)) return undefined;
  if (env.EVENT_PREVIEW_TAG?.trim()) return undefined;
  const lane = env.LANE?.trim();
  if (lane && lane !== 'none') return undefined;
  const identifier = deploymentIdentifier(env);
  return identifier && MAINLINE_IDENTIFIERS.has(identifier) ? environment : undefined;
}

/**
 * Emit CloudWatch EMF counters for failed and non-requeued deliveries, composing with `observe`.
 * Independent of EVENT_STATS_ENABLED. Returns `config` unchanged outside mainline dev/prod tasks.
 */
export function withConsumerFailureMetrics<T extends EventConsumerOpts>(
  config: T,
  options: ConsumerFailureMetricsOptions = {}
): T {
  const environment = consumerMetricEnvironment(options.env);
  if (!environment) return config;
  const write = options.write ?? ((line: string) => void process.stdout.write(line));

  const emit = (
    metric: 'MessagesRejected' | 'MessagesFailed',
    value: number,
    reason?: string,
    properties: Properties = {}
  ) => {
    try {
      write(
        `${JSON.stringify({
          ...properties,
          _aws: {
            Timestamp: Date.now(),
            CloudWatchMetrics: [
              {
                Namespace: CONSUMER_METRIC_NAMESPACE,
                Dimensions: [['Environment', 'Queue', ...(reason ? ['Reason'] : [])]],
                Metrics: [{ Name: metric, Unit: 'Count' }],
              },
            ],
          },
          Environment: environment,
          Queue: config.queue,
          ...(reason ? { Reason: reason } : {}),
          [metric]: value,
        })}\n`
      );
    } catch {
      // Telemetry must not affect consumer startup or the composed observer.
    }
  };

  emit('MessagesRejected', 0);
  for (const reason of CONSUMER_FAILURE_REASONS) emit('MessagesFailed', 0, reason);

  return {
    ...config,
    observe: observation => {
      const { kind, requeue, reason, consumerName, eventType, eventVersion } = observation;
      const properties = { consumerName, eventType, eventVersion };
      if (kind === 'nackIssued' && requeue === false)
        emit('MessagesRejected', 1, undefined, properties);
      else if (kind === 'failed' && reason) emit('MessagesFailed', 1, reason, properties);
      return config.observe?.(observation);
    },
  };
}
