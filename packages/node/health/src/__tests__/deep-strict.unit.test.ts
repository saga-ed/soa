import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDeepReadiness,
  declareDependencies,
  dep,
  mountDeepReadiness,
  type CreateDeepReadinessOptions,
  type ReadinessEvent,
  type ReadinessReport,
} from '../index.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const coded = (code: string) => Object.assign(new Error('made-up detail'), { code });
const never = () => new Promise<void>(() => undefined);

type Step = () => Promise<void>;
const ok: Step = async () => undefined;
const fails = (err: Error): Step => async () => {
  throw err;
};

/** One dependency whose three probes can be swapped while it runs. */
function setup(
  opts: Partial<CreateDeepReadinessOptions> & { optional?: boolean; scope?: 'task' | 'shared'; fresh?: boolean; absent?: 'skipped' | 'fail' } = {},
) {
  const { optional, scope, fresh, absent, ...rest } = opts;
  const now = { probe: ok, schema: ok, fresh: ok };
  const calls = { probe: 0, schema: 0, fresh: 0 };
  const run = (k: keyof typeof now) => async () => {
    calls[k]++;
    await now[k]();
  };
  const dr = createDeepReadiness({
    manifest: declareDependencies({
      service: 'svc',
      dependencies: [
        dep({
          name: 'db',
          kind: 'custom',
          ...(optional ? { criticality: 'optional' as const } : { criticality: 'critical' as const, scope: scope ?? 'shared' }),
          client: () => (absent ? null : {}),
          ...(absent ? { whenAbsent: absent } : {}),
          probe: run('probe'),
          schemaProbe: run('schema'),
          ...(fresh ? { freshProbe: run('fresh') } : {}),
        }),
      ],
    }),
    bootMode: 'warn',
    ...rest,
  });
  return { dr, now, calls };
}

const settle = async (p: Promise<ReadinessReport>) => {
  await vi.advanceTimersByTimeAsync(10_000);
  return p;
};

describe('deepReport strict', () => {
  it('runs schemaProbe right after a background probe, where the default deep report skips it', async () => {
    const { dr, now, calls } = setup();
    await dr.boot();
    now.schema = fails(coded('P2021'));

    expect((await dr.deepReport('internal')).httpStatus).toBe(200);
    expect(calls.schema).toBe(0);

    const r = await dr.deepReport('internal', { strict: true });
    expect(r).toMatchObject({ httpStatus: 503, verdict: 'not_ready', strict: true });
    expect(r.dependencies![0]).toMatchObject({ state: 'failing', reason: 'schema', level: 'deep' });
  });

  it('does not reuse a background probe that is still running', async () => {
    const { dr, now } = setup();
    let release = (): void => undefined;
    now.probe = () => new Promise<void>((r) => (release = r));
    dr.start();
    await vi.advanceTimersByTimeAsync(0);
    now.probe = ok;
    now.schema = fails(coded('42P01'));
    const r = await dr.deepReport('public', { strict: true });
    expect(r.httpStatus).toBe(503);
    release();
    dr.stop();
  });

  it.each(['shared', 'task'] as const)('one failed ping of a critical %s dependency is 503', async (scope) => {
    const { dr, now } = setup({ scope, minProbeGapMs: 0 });
    await dr.boot();
    now.probe = fails(coded('ECONNREFUSED'));
    expect((await dr.deepReport()).httpStatus).toBe(200);
    const r = await dr.deepReport('internal', { strict: true });
    expect(r.httpStatus).toBe(503);
    expect(r.dependencies![0]!.reason).toBe('connection_refused');
  });

  it.each([
    ['timeout', never],
    ['auth', fails(coded('28P01'))],
    ['connection_refused', fails(coded('ECONNREFUSED'))],
    ['schema', fails(new Error('made-up detail'))],
  ] as const)('schemaProbe failing with %s is 503 and keeps its reason', async (reason, step) => {
    const { dr, now } = setup({ minProbeGapMs: 0 });
    await dr.boot();
    now.schema = step;
    const r = await settle(dr.deepReport('internal', { strict: true }));
    expect(r.httpStatus).toBe(503);
    expect(r.dependencies![0]!.reason).toBe(reason);
    expect(JSON.stringify(r)).not.toContain('made-up detail');
  });

  it('a probe that never settles is 503 within the probe timeout', async () => {
    const { dr, now } = setup({ timeoutMs: 100 });
    await dr.boot();
    now.probe = never;
    const p = dr.deepReport('internal', { strict: true });
    await vi.advanceTimersByTimeAsync(100);
    expect((await p).dependencies![0]!.reason).toBe('timeout');
  });

  it('a pool with no free connection is 503: nothing was verified', async () => {
    const { dr, now } = setup();
    await dr.boot();
    now.probe = fails(coded('P2024'));
    expect((await dr.deepReport('public', { strict: true })).httpStatus).toBe(503);
  });

  it('runs freshProbe and fails on it', async () => {
    const { dr, now, calls } = setup({ fresh: true });
    await dr.boot();
    const before = calls.fresh;
    now.fresh = fails(coded('28000'));
    const r = await dr.deepReport('internal', { strict: true });
    expect(calls.fresh).toBe(before + 1);
    expect(r).toMatchObject({ httpStatus: 503 });
    expect(r.dependencies![0]!.reason).toBe('auth');
  });

  it('healthy is ready; an optional failure is degraded (200); draining is 503', async () => {
    const healthy = setup();
    expect(await healthy.dr.deepReport('public', { strict: true })).toMatchObject({ httpStatus: 200, verdict: 'ready' });

    const optional = setup({ optional: true });
    optional.now.schema = fails(coded('P2021'));
    expect(await optional.dr.deepReport('public', { strict: true })).toMatchObject({ httpStatus: 200, verdict: 'degraded' });

    const draining = setup({ isDraining: () => true });
    expect(await draining.dr.deepReport('public', { strict: true })).toMatchObject({ httpStatus: 503, verdict: 'draining' });
  });

  it('an absent client is skipped or fails as declared', async () => {
    expect((await setup({ absent: 'skipped' }).dr.deepReport('public', { strict: true })).verdict).toBe('ready');
    expect((await setup({ absent: 'fail' }).dr.deepReport('public', { strict: true })).verdict).toBe('not_ready');
  });

  it('boot mode open does not soften it', async () => {
    const { dr, now } = setup({ bootMode: 'open' });
    now.probe = fails(coded('ECONNREFUSED'));
    expect((await dr.deepReport('public', { strict: true })).httpStatus).toBe(503);
  });

  it('never changes report(), the default deep report or verdict events', async () => {
    const events: ReadinessEvent[] = [];
    const { dr, now } = setup({ scope: 'task', minProbeGapMs: 0, deepCacheMs: 0, onEvent: (e) => events.push(e) });
    await dr.boot();
    now.probe = fails(coded('ECONNREFUSED'));
    for (let i = 0; i < 5; i++) await dr.deepReport('public', { strict: true });
    expect(dr.report('internal')).toMatchObject({ httpStatus: 200, verdict: 'ready' });
    expect(dr.report('internal').dependencies![0]!.consecutiveFailures).toBe(0);
    expect(events.filter((e) => e.type === 'verdict')).toHaveLength(1);
    now.probe = ok;
    expect('strict' in (await dr.deepReport())).toBe(false);
  });

  it('concurrent callers share one run, and a new one starts after deepCacheMs', async () => {
    const { dr, calls } = setup();
    await Promise.all(Array.from({ length: 20 }, () => dr.deepReport('public', { strict: true })));
    await dr.deepReport('public', { strict: true });
    expect(calls).toMatchObject({ probe: 1, schema: 1 });
    await vi.advanceTimersByTimeAsync(4999);
    await dr.deepReport('public', { strict: true });
    expect(calls).toMatchObject({ probe: 1, schema: 1 });
    await vi.advanceTimersByTimeAsync(1);
    await dr.deepReport('public', { strict: true });
    expect(calls).toMatchObject({ probe: 2, schema: 2 });
  });

  const boom = (): never => {
    throw new Error('made-up detail');
  };
  it.each([
    ['onEvent', { onEvent: boom }],
    ['onProbeError', { onProbeError: boom }],
    ['isDraining', { isDraining: boom }],
  ] as const)('a throwing %s still counts as a run', async (_name, opts) => {
    const { dr, now, calls } = setup(opts);
    now.probe = fails(coded('ECONNREFUSED'));
    const ask = () => dr.deepReport('public', { strict: true }).then((r) => r.httpStatus, () => 503);
    for (let i = 0; i < 20; i++) expect(await ask()).toBe(503);
    expect(calls.probe).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    await ask();
    expect(calls.probe).toBe(2);
  });

  it.each(['probe', 'schema', 'fresh'] as const)('an unsettled %s call is a timeout and is not started again', async (kind) => {
    const { dr, now, calls } = setup({ fresh: true });
    let release = (): void => undefined;
    now[kind] = () => new Promise<void>((r) => (release = r));
    const ask = () => settle(dr.deepReport('internal', { strict: true }));
    for (let i = 0; i < 4; i++) {
      const r = await ask();
      expect(r.httpStatus).toBe(503);
      expect(r.dependencies![0]!.reason).toBe('timeout');
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(calls[kind]).toBe(1);
    release();
    now[kind] = ok;
    await vi.advanceTimersByTimeAsync(5000);
    expect((await ask()).httpStatus).toBe(200);
    expect(calls[kind]).toBe(2);
  });

  it('a caller can join an earlier run; generatedAt is the start of that run', async () => {
    const { dr, now, calls } = setup();
    let release = (): void => undefined;
    now.probe = () => new Promise<void>((r) => (release = r));
    const startedAt = new Date().toISOString();
    const first = dr.deepReport('public', { strict: true });
    await vi.advanceTimersByTimeAsync(1000);
    const joined = dr.deepReport('public', { strict: true });
    release();
    expect((await joined).generatedAt).toBe(startedAt);
    expect(await first).toEqual(await joined);
    expect(calls.probe).toBe(1);
  });

  it('draining shows at once on a reused result', async () => {
    let draining = false;
    const { dr, calls } = setup({ isDraining: () => draining });
    expect((await dr.deepReport('public', { strict: true })).verdict).toBe('ready');
    draining = true;
    expect(await dr.deepReport('public', { strict: true })).toMatchObject({ verdict: 'draining', httpStatus: 503, strict: true });
    expect(calls.probe).toBe(1);
  });

  it('a throwing client() reaches onProbeError once per run', async () => {
    const seen: string[] = [];
    const dr = createDeepReadiness({
      manifest: declareDependencies({
        service: 'svc',
        dependencies: [dep({ name: 'bad', kind: 'custom', criticality: 'critical', scope: 'task', client: boom, probe: ok })],
      }),
      bootMode: 'warn',
      onProbeError: (name) => void seen.push(name),
    });
    for (let i = 0; i < 5; i++) expect((await dr.deepReport('public', { strict: true })).httpStatus).toBe(503);
    expect(seen).toEqual(['bad']);
  });

  it('a throwing client() fails its dependency, and the run waits for the others', async () => {
    let slow = 0;
    const dr = createDeepReadiness({
      manifest: declareDependencies({
        service: 'svc',
        dependencies: [
          dep({ name: 'bad', kind: 'custom', criticality: 'critical', scope: 'task', client: boom, probe: ok }),
          dep({
            name: 'slow',
            kind: 'custom',
            criticality: 'critical',
            scope: 'task',
            client: () => ({}),
            probe: () => {
              slow++;
              return never();
            },
          }),
        ],
      }),
      bootMode: 'warn',
    });
    const ask = () => dr.deepReport('internal', { strict: true });
    const first = ask();
    await vi.advanceTimersByTimeAsync(1000);
    const second = ask();
    await vi.advanceTimersByTimeAsync(1000);
    const r = await first;
    expect(await second).toEqual(r);
    expect(r.httpStatus).toBe(503);
    expect(r.dependencies!.map((d) => d.reason)).toEqual(['error', 'timeout']);
    expect(slow).toBe(1);
  });
});

describe('GET /health/deep?strict=1', () => {
  it('is strict only for strict=1; /health/ready ignores it', async () => {
    const { dr, now } = setup({ minProbeGapMs: 0 });
    await dr.boot();
    now.schema = fails(coded('ETIMEDOUT'));
    const routes = new Map<string, (req: unknown, res: never) => unknown>();
    mountDeepReadiness({ get: (p, h) => void routes.set(p, h as never) }, dr);
    const get = async (path: string, url: unknown) => {
      const seen: { code: number; body?: ReadinessReport } = { code: 200 };
      const res = {
        status: (c: number) => ((seen.code = c), res),
        json: (b: ReadinessReport) => void (seen.body = b),
      };
      await routes.get(path)!({ headers: {}, url }, res as never);
      return seen;
    };

    for (const url of ['/health/deep?strict=1', '/health/deep?a=b&strict=1']) {
      const r = await get('/health/deep', url);
      expect(r.code).toBe(503);
      expect(r.body!.strict).toBe(true);
    }
    for (const url of ['/health/deep', '/health/deep?strict=0', '/health/deep?strict', '/health/deep?notstrict=1', undefined]) {
      const r = await get('/health/deep', url);
      expect(r.code).toBe(200);
      expect('strict' in r.body!).toBe(false);
    }
    expect((await get('/health/ready', '/health/ready?strict=1')).code).toBe(200);
  });
});
