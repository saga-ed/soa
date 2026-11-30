import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EventConsumer,
  type ConsumerObservation,
  type EventConsumerOpts,
} from '@saga-ed/soa-event-consumer';
import {
  CONSUMER_FAILURE_REASONS,
  CONSUMER_METRIC_NAMESPACE,
  consumerMetricEnvironment,
  withConsumerFailureMetrics,
} from '../consumer-failure-metrics.js';
import { createServiceEventStats } from '../service.js';

const attrs = (identifier: string) =>
  `deployment.environment=prod,deployment.environment.name=prod,deployment.identifier=${identifier}`;
const PROD = { EXEC_ENV: 'prod', EVENT_PREVIEW_TAG: '', OTEL_RESOURCE_ATTRIBUTES: attrs('blue') };
const QUEUE = 'sessions-api.programs-projection';

function config(extra: Partial<EventConsumerOpts> = {}): EventConsumerOpts {
  return {
    consumerName: QUEUE,
    queue: QUEUE,
    bindings: [],
    handlers: [],
    pool: {} as EventConsumerOpts['pool'],
    connectionManager: {} as EventConsumerOpts['connectionManager'],
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ...extra,
  };
}

function capture() {
  const raw: string[] = [];
  return {
    write: (line: string) => void raw.push(line),
    raw,
    lines: () =>
      raw.map(
        line =>
          JSON.parse(line) as Record<string, unknown> & {
            _aws: { CloudWatchMetrics: Array<{ Dimensions: string[][] }> };
          }
      ),
  };
}

const observation = (extra: Partial<ConsumerObservation>): ConsumerObservation => ({
  kind: 'failed',
  queue: QUEUE,
  consumerName: QUEUE,
  eventType: 'programs.program.updated',
  eventVersion: 1,
  ...extra,
});

afterEach(() => vi.restoreAllMocks());

describe('consumerMetricEnvironment', () => {
  it.each(['main', 'blue', 'green'])('emits for the %s identifier', identifier => {
    expect(
      consumerMetricEnvironment({ ...PROD, OTEL_RESOURCE_ATTRIBUTES: attrs(identifier) })
    ).toBe('prod');
  });
  it('trims resource attribute keys and values', () => {
    expect(
      consumerMetricEnvironment({
        ...PROD,
        OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=prod, deployment.identifier = blue ',
      })
    ).toBe('prod');
  });
  it('emits for dev mainline', () => {
    expect(consumerMetricEnvironment({ ...PROD, EXEC_ENV: 'dev' })).toBe('dev');
  });
  it.each<[string, NodeJS.ProcessEnv]>([
    ['local (no env)', {}],
    ['missing identifier', { ...PROD, OTEL_RESOURCE_ATTRIBUTES: undefined }],
    ['PR preview', { ...PROD, EXEC_ENV: 'dev', OTEL_RESOURCE_ATTRIBUTES: attrs('pr-12') }],
    ['tagged preview', { ...PROD, EVENT_PREVIEW_TAG: 'pr-12' }],
    ['sandbox', { ...PROD, EXEC_ENV: 'dev', OTEL_RESOURCE_ATTRIBUTES: attrs('sandbox-x') }],
    ['untagged training', { EXEC_ENV: 'dev', OTEL_RESOURCE_ATTRIBUTES: attrs('training') }],
    ['twin lane', { ...PROD, LANE: 'twin' }],
    ['unknown EXEC_ENV', { ...PROD, EXEC_ENV: 'local' }],
    ['kill switch', { ...PROD, EVENT_CONSUMER_METRICS_ENABLED: 'false' }],
  ])('is off for %s', (_name, env) => {
    expect(consumerMetricEnvironment(env)).toBeUndefined();
    const out = capture();
    const c = config();
    expect(withConsumerFailureMetrics(c, { env, write: out.write })).toBe(c);
    expect(out.raw).toEqual([]);
  });
});

describe('withConsumerFailureMetrics', () => {
  it('seeds a zero for the rejected metric and every failure reason', () => {
    const out = capture();
    withConsumerFailureMetrics(config(), { env: PROD, write: out.write });
    expect(
      out.raw.every(line => line.endsWith('\n') && line.indexOf('\n') === line.length - 1)
    ).toBe(true);
    expect(out.lines().map(l => [l.MessagesRejected ?? l.MessagesFailed, l.Reason])).toEqual([
      [0, undefined],
      ...CONSUMER_FAILURE_REASONS.map(reason => [0, reason]),
    ]);
  });

  it('counts a non-requeued nack once by Environment and Queue', () => {
    const out = capture();
    const wrapped = withConsumerFailureMetrics(config(), { env: PROD, write: out.write });
    out.raw.length = 0;
    wrapped.observe!(observation({ kind: 'nackIssued', requeue: false }));
    expect(out.lines()).toHaveLength(1);
    expect(out.lines()[0]).toMatchObject({
      _aws: {
        CloudWatchMetrics: [
          {
            Namespace: CONSUMER_METRIC_NAMESPACE,
            Dimensions: [['Environment', 'Queue']],
            Metrics: [{ Name: 'MessagesRejected', Unit: 'Count' }],
          },
        ],
      },
      Environment: 'prod',
      Queue: QUEUE,
      MessagesRejected: 1,
      eventType: 'programs.program.updated',
    });
    expect(out.lines()[0]).not.toHaveProperty('Reason');
  });

  it('counts failures by reason', () => {
    const out = capture();
    const wrapped = withConsumerFailureMetrics(config(), { env: PROD, write: out.write });
    out.raw.length = 0;
    for (const reason of CONSUMER_FAILURE_REASONS) wrapped.observe!(observation({ reason }));
    expect(out.lines().map(l => [l.Reason, l.MessagesFailed])).toEqual(
      CONSUMER_FAILURE_REASONS.map(reason => [reason, 1])
    );
    expect(out.lines()[0]!._aws.CloudWatchMetrics[0]!.Dimensions).toEqual([
      ['Environment', 'Queue', 'Reason'],
    ]);
  });

  it('ignores success kinds, requeued nacks and settlement errors', () => {
    const out = capture();
    const wrapped = withConsumerFailureMetrics(config(), { env: PROD, write: out.write });
    out.raw.length = 0;
    for (const kind of ['delivered', 'committed', 'duplicate', 'ackIssued', 'ackFailed'] as const)
      wrapped.observe!(observation({ kind }));
    wrapped.observe!(observation({ kind: 'nackIssued', requeue: true }));
    wrapped.observe!(observation({ kind: 'nackFailed', requeue: false }));
    expect(out.raw).toEqual([]);
  });

  it('composes with an existing observer and returns its result', async () => {
    const inner = vi.fn().mockResolvedValue(undefined);
    const wrapped = withConsumerFailureMetrics(config({ observe: inner }), {
      env: PROD,
      write: capture().write,
    });
    const seen = observation({ reason: 'handler' });
    await wrapped.observe!(seen);
    expect(inner.mock.calls).toEqual([[seen]]);
  });

  it('never throws and still calls the inner observer when the sink fails', () => {
    const inner = vi.fn();
    const wrapped = withConsumerFailureMetrics(config({ observe: inner }), {
      env: PROD,
      write: () => {
        throw new Error('closed');
      },
    });
    expect(() => wrapped.observe!(observation({ reason: 'handler' }))).not.toThrow();
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('counts a real consumer failure, without message text', async () => {
    const out = capture();
    const consumer = new EventConsumer(
      withConsumerFailureMetrics(config(), { env: PROD, write: out.write })
    );
    out.raw.length = 0;
    await expect(
      consumer.dispatchEnvelope({
        eventId: '7b7c6f0e-8a3e-4bb3-9d0e-2f6f0f6f0f6f',
        eventType: 'secret.unhandled',
        eventVersion: 1,
        aggregateType: 'x',
        aggregateId: 'agg-1',
        occurredAt: new Date().toISOString(),
        payload: { name: 'private' },
      } as Parameters<typeof consumer.dispatchEnvelope>[0])
    ).rejects.toThrow();
    expect(out.lines().map(l => [l.Reason, l.MessagesFailed])).toEqual([['unsupported', 1]]);
    expect(out.raw.join('')).not.toMatch(/private|agg-1/);
  });
});

describe('createServiceEventStats().consumer()', () => {
  const service = (env: NodeJS.ProcessEnv) =>
    createServiceEventStats({
      service: 'sessions-api',
      capabilities: ['consumer'],
      publisherExchange: 'sessions.events',
      onError: vi.fn(),
      env,
    });

  it('emits with EVENT_STATS_ENABLED off', () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const wrapped = service(PROD).consumer(config());
    expect(write).toHaveBeenCalledTimes(1 + CONSUMER_FAILURE_REASONS.length);
    wrapped.observe!(observation({ kind: 'nackIssued', requeue: false }));
    expect(String(write.mock.calls.at(-1)![0])).toContain('"MessagesRejected":1');
  });

  it('passes config through untouched when both are off', () => {
    const c = config();
    expect(service({}).consumer(c)).toBe(c);
  });

  it('emits once alongside event stats and the caller observer', () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const inner = vi.fn();
    const telemetry = service({
      ...PROD,
      EVENT_STATS_ENABLED: 'true',
      EVENT_STATS_ENVIRONMENT: 'prod',
      EVENT_STATS_DEPLOYMENT: 'blue',
      EVENT_STATS_REVISION: 'test',
      EVENT_STATS_BROKER: 'b',
      EVENT_STATS_VHOST: '/',
      RABBITMQ_URL: 'amqp://localhost',
    });
    const observeConsumer = vi.spyOn(telemetry.stats!, 'observeConsumer');
    const wrapped = telemetry.consumer(config({ observe: inner }));
    write.mockClear();
    wrapped.observe!(observation({ reason: 'schema', exchange: 'programs.events' }));
    expect(write).toHaveBeenCalledTimes(1);
    expect(observeConsumer).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledTimes(1);
  });
});
