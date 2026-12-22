/**
 * Jobs (soa#605) — the pure half of `stack run-job`: the job list, argument
 * checking, the env a job gets (parity with its service), what may be shown of
 * it, and the `--every` loop. The real manifest, no IO.
 */

import { describe, expect, it } from 'vitest';
import {
  describeJobPlan,
  findJob,
  listJobSource,
  listJobs,
  manifestJobSource,
  parseEvery,
  planJob,
  repeatJob,
  validateJobArgs,
} from '../jobs.js';
import { defaultLaunchContext, resolveLaunchEnv } from '../launch-plan.js';
import type { LaunchContextInputs } from '../launch-plan.js';
import { deriveInstance } from '../derive-instance.js';
import { manifest } from '../manifest/index.js';
import type { JobDef, RepoKey } from '../manifest/index.js';
import { BIND_HOST_ENV_KEY, LOOPBACK_HOST, SERVICE_IDENTITY_ENV_KEY } from '../service-identity.js';
import { READ_SECRET_ID_KEY } from '../sessions-read-secret.js';

const REPO_ROOTS = Object.fromEntries(
  ['SOA', ...new Set(Object.values(manifest.services).map((s) => s.repo))].map((repo) => [repo, `/w/${repo}`]),
) as Record<RepoKey, string>;
const ctx = (extra: Partial<LaunchContextInputs> = {}) =>
  defaultLaunchContext({ repoRoots: REPO_ROOTS, vendorDir: '/w/vendor', ...extra });
const slot8 = deriveInstance({ slot: 8 });
const ctx8 = (extra: Partial<LaunchContextInputs> = {}) =>
  ctx({ portOverrides: slot8.portOverrides, meshOffset: slot8.meshOffset, stateDir: slot8.stateDir, ...extra });

const SECRET = { value: 'f'.repeat(64), id: 'abcdef012345', path: '/state/sessions-read-secret' };
const source = manifestJobSource();
const sweep = findJob(source, 'ads-adm-api', 'attendance-sweep');

describe('the job list', () => {
  it.each(['attendance-sweep-plan', 'attendance-sweep', 'attendance-sweep-audit'])(
    '%s carries the soa-env local row (it runs without `pnpm dev`)',
    (id) => {
      const plan = planJob({ job: findJob(source, 'ads-adm-api', id), ctx: ctx(), readSecret: SECRET });
      expect(plan.env).toMatchObject({
        SAGA_LOCAL: '1',
        DB_CREDENTIAL_SOURCE: 'static',
        DB_TLS: 'off',
        FAIL_FAST: 'false',
        TELEMETRY_ENV: 'local',
        PERMISSIVE_AUTHZ: 'false',
      });
    },
  );

  it('the manifest carries the three attendance sweep passes on ads-adm-api, and programs-api’s two projection backfills', () => {
    const jobs = listJobs(source);
    expect(jobs.map((j) => `${j.service}/${j.id}`)).toEqual([
      'ads-adm-api/attendance-sweep-plan',
      'ads-adm-api/attendance-sweep',
      'ads-adm-api/attendance-sweep-audit',
      'programs-api/scope-edges-backfill',
      'programs-api/school-mapping-snapshot',
    ]);
    expect(jobs.map((j) => j.command.join(' '))).toEqual([
      'node dist/bin/attendance-sweep.js --mode plan',
      'node dist/bin/attendance-sweep.js --mode sweep',
      'node dist/bin/attendance-sweep.js --mode audit',
      'node dist/prisma/backfill-scope-edges-cli.js',
      'node dist/prisma/backfill-school-mapping-snapshot-cli.js --consumer-ready --allow-empty',
    ]);
  });

  it('the projection backfills: apply switch on, an explicit non-production env, the slot’s own database, no extra arguments', () => {
    for (const id of ['scope-edges-backfill', 'school-mapping-snapshot']) {
      const job = findJob(source, 'programs-api', id);
      expect(job.env, id).toEqual({ BACKFILL_APPLY: 'true', EXEC_ENV: 'development' });
      expect(job.requires, id).toEqual([job.command[1]]);
      expect(job.args ?? [], id).toEqual([]);
      for (const slot of [0, 8]) {
        const profile = deriveInstance({ slot });
        const slotCtx = ctx({ portOverrides: profile.portOverrides, meshOffset: profile.meshOffset });
        const plan = planJob({ job, ctx: slotCtx, excludedServices: profile.excludedServices });
        expect(plan.cwd).toMatch(/\/apps\/node\/programs-api$/);
        // The slot's OWN programs database — what programs-api itself is launched with.
        expect(plan.env.DATABASE_URL).toBe(resolveLaunchEnv('programs-api', 'stack', slotCtx).DATABASE_URL);
        expect(plan.env.DATABASE_URL).toContain(`:${5432 + profile.meshOffset}/`);
        expect(plan.env.BACKFILL_APPLY).toBe('true');
        expect(plan.dependsOn).toEqual(expect.arrayContaining(['programs-api', 'iam-api']));
        // Not a production break-glass, ever.
        expect('ALLOW_PROD_BACKFILL' in plan.env).toBe(false);
      }
    }
  });

  // First real run (slot 8): programs-api's mock gate reads EXEC_ENV as a deployed-environment
  // marker and refuses to load the entrypoint when the mock switch is beside it.
  it('the projection backfills never carry the mock switch beside EXEC_ENV: both identity keys are set EMPTY', () => {
    for (const id of ['scope-edges-backfill', 'school-mapping-snapshot']) {
      const job = findJob(source, 'programs-api', id);
      expect(job.serviceIdentity, id).toBe('off');
      const profile = deriveInstance({ slot: 8 });
      const slotCtx = ctx({ portOverrides: profile.portOverrides, meshOffset: profile.meshOffset });
      // The service itself still gets the mock and its loopback bind in this slot.
      const serviceEnv = resolveLaunchEnv('programs-api', 'stack', slotCtx);
      expect(serviceEnv.SAGA_LOCAL_SERVICE_IDENTITY).toBe('mock');
      expect(serviceEnv.SAGA_LOCAL_BIND_HOST).toBe('127.0.0.1');

      const plan = planJob({ job, ctx: slotCtx, excludedServices: profile.excludedServices });
      expect(plan.env.EXEC_ENV).toBe('development');
      // Empty, not absent: an absent key would let a value exported in the caller's shell through.
      expect(plan.env.SAGA_LOCAL_SERVICE_IDENTITY).toBe('');
      expect(plan.env.SAGA_LOCAL_BIND_HOST).toBe('');
      expect(plan.identityOffByJob).toBe(true);
      expect(plan.envReport.find((e) => e.key === 'SAGA_LOCAL_SERVICE_IDENTITY')).toMatchObject({ source: 'job', masked: false });
    }
    // A job that does not ask keeps the slot's switch, exactly as its service has it.
    const sweepPlan = planJob({ job: sweep, ctx: ctx(), readSecret: SECRET });
    expect(sweepPlan.identityOffByJob).toBe(false);
    expect(sweepPlan.env.SAGA_LOCAL_SERVICE_IDENTITY).toBe('mock');
  });

  it('the projection backfills need authz-api healthy too: with its queue unbound the snapshot is lost', () => {
    for (const id of ['scope-edges-backfill', 'school-mapping-snapshot']) {
      const job = findJob(source, 'programs-api', id);
      expect(job.alsoNeeds, id).toEqual(['authz-api']);
      const plan = planJob({ job, ctx: ctx() });
      expect(plan.dependsOn).toEqual(expect.arrayContaining(['programs-api', 'iam-api', 'authz-api']));
    }
    // authz-api is not something programs-api itself depends on: only the job adds it.
    const bare: JobDef = { id: 'x', service: 'programs-api', description: 'd', command: ['node', 'x.js'] };
    expect(planJob({ job: bare, ctx: ctx() }).dependsOn).not.toContain('authz-api');
  });

  it('every job names a real service, has a unique id within it, and a non-empty command', () => {
    const seen = new Set<string>();
    for (const j of listJobs(source)) {
      expect(manifest.services[j.service], j.id).toBeDefined();
      expect(seen.has(`${j.service}/${j.id}`)).toBe(false);
      seen.add(`${j.service}/${j.id}`);
      expect(j.command.length).toBeGreaterThan(0);
    }
  });

  it('takes ANY job list: the manifest is one source', () => {
    const other: JobDef = { id: 'x', service: 'iam-api', description: 'd', command: ['node', 'x.js'] };
    expect(listJobs(listJobSource([other]))).toEqual([other]);
    expect(listJobs(listJobSource([other]), ['iam-api'])).toEqual([]);
    expect(listJobs(manifestJobSource({ ...manifest, jobs: undefined }))).toEqual([]);
  });

  it('an unknown job or service names what is available', () => {
    expect(() => findJob(source, 'ads-adm-api', 'nope')).toThrow(/unknown job 'nope' for ads-adm-api.*attendance-sweep-plan, attendance-sweep, attendance-sweep-audit/);
    expect(() => findJob(source, 'iam-api', 'x')).toThrow(/no jobs are defined for 'iam-api'.*ads-adm-api/);
  });
});

describe('arguments after --', () => {
  it('accepts only what the job lists, in either spelling', () => {
    expect(validateJobArgs(sweep, [])).toEqual([]);
    expect(validateJobArgs(sweep, ['--orphan-since', '2026-11-01'])).toEqual(['--orphan-since', '2026-11-01']);
    expect(validateJobArgs(sweep, ['--orphan-since=2026-11-01'])).toEqual(['--orphan-since=2026-11-01']);
  });

  it('refuses an unlisted flag, a second --mode, a bad or missing value, a repeat, a stray word', () => {
    expect(() => validateJobArgs(sweep, ['--mode', 'audit'])).toThrow(/'--mode' is not allowed.*--orphan-since <YYYY-MM-DD>/);
    expect(() => validateJobArgs(sweep, ['--orphan-since', 'yesterday'])).toThrow(/needs a value like YYYY-MM-DD/);
    expect(() => validateJobArgs(sweep, ['--orphan-since'])).toThrow(/needs a value like YYYY-MM-DD/);
    expect(() => validateJobArgs(sweep, ['--orphan-since=2026-11-01', '--orphan-since', '2026-11-02'])).toThrow(/given twice/);
    expect(() => validateJobArgs(sweep, ['2026-11-01'])).toThrow(/not allowed/);
    const plan = findJob(source, 'ads-adm-api', 'attendance-sweep-plan');
    expect(() => validateJobArgs(plan, ['--orphan-since', '2026-11-01'])).toThrow(/attendance-sweep-plan takes no arguments/);
  });
});

describe('the env a job gets', () => {
  it("is the service's own launch env for the slot, plus the slot secret and the job's keys — nothing else", () => {
    const c = ctx8();
    const plan = planJob({ job: sweep, ctx: c, readSecret: SECRET });
    const service = resolveLaunchEnv('ads-adm-api', 'stack', c);
    expect(plan.env).toEqual({
      ...service,
      SESSIONS_READ_SECRET: SECRET.value,
      [READ_SECRET_ID_KEY]: SECRET.id,
      ADS_ADM_ATTENDANCE_SWEEP_ENABLED: 'true',
    });
    // Per-slot URLs came with it.
    expect(plan.env.SESSIONS_API_CLIENT_BASEURL).toBe(`http://localhost:${slot8.portOverrides['sessions-api']}`);
    expect(plan.env.DATABASE_URL).toContain(`:${5432 + slot8.meshOffset}/`);
    expect(plan.env[SERVICE_IDENTITY_ENV_KEY]).toBe('mock');
    expect(plan.cwd).toBe('/w/SDS/apps/node/ads-adm-api');
    expect(plan.requires).toEqual(['/w/SDS/apps/node/ads-adm-api/dist/bin/attendance-sweep.js']);
    expect(plan.dependsOn).toEqual(expect.arrayContaining(['iam-api', 'sessions-api', 'programs-api', 'authz-api', 'ads-adm-api']));
    expect(plan.command).toEqual(['node', 'dist/bin/attendance-sweep.js', '--mode', 'sweep']);
  });

  it('without a slot secret the read-secret keys stay unset, as for the service', () => {
    const plan = planJob({ job: sweep, ctx: ctx() });
    expect('SESSIONS_READ_SECRET' in plan.env).toBe(false);
    expect(plan.readSecretId).toBeNull();
  });

  it('a non-holder never gets the secret', () => {
    const job: JobDef = { id: 'x', service: 'programs-api', description: 'd', command: ['node', 'x.js'] };
    const plan = planJob({ job, ctx: ctx(), readSecret: SECRET });
    expect(Object.values(plan.env)).not.toContain(SECRET.value);
    expect(plan.readSecretId).toBeNull();
  });

  it('TUNNEL: the switch is forced empty, exactly as for the service — attached or --tunnel', () => {
    for (const c of [ctx({ tunnelAttached: true }), ctx({ tunnel: { domain: 't.example' } })]) {
      const plan = planJob({ job: sweep, ctx: c, readSecret: SECRET });
      expect(plan.env[SERVICE_IDENTITY_ENV_KEY]).toBe('');
      expect(plan.env[SERVICE_IDENTITY_ENV_KEY]).toBe(resolveLaunchEnv('ads-adm-api', 'stack', c)[SERVICE_IDENTITY_ENV_KEY]);
    }
  });

  it("a mock binder's job keeps the pair: the switch with its loopback bind, and neither under a tunnel", () => {
    const job: JobDef = { id: 'x', service: 'programs-api', description: 'd', command: ['node', 'x.js'] };
    const plain = planJob({ job, ctx: ctx() });
    expect(plain.env[SERVICE_IDENTITY_ENV_KEY]).toBe('mock');
    expect(plain.env[BIND_HOST_ENV_KEY]).toBe(LOOPBACK_HOST);
    const tunnelled = planJob({ job, ctx: ctx({ tunnelAttached: true }) });
    expect(tunnelled.env[SERVICE_IDENTITY_ENV_KEY]).toBe('');
    expect(BIND_HOST_ENV_KEY in tunnelled.env).toBe(false);
  });

  it('a job may not set the identity switch, the bind key or a secret key itself', () => {
    for (const key of [SERVICE_IDENTITY_ENV_KEY, BIND_HOST_ENV_KEY, 'SESSIONS_READ_SECRET', 'LIFECYCLE_READ_SHARED_SECRET', READ_SECRET_ID_KEY]) {
      const job: JobDef = { id: 'x', service: 'ads-adm-api', description: 'd', command: ['node', 'x.js'], env: { [key]: 'mock' } };
      expect(() => planJob({ job, ctx: ctx({ tunnelAttached: true }) }), key).toThrow(/may not set/);
    }
  });

  it('expands slot tokens in a job env, and refuses an unknown one', () => {
    const job: JobDef = { id: 'x', service: 'ads-adm-api', description: 'd', command: ['node', 'x.js'], env: { X_URL: '${IAM_URL}/x' } };
    expect(planJob({ job, ctx: ctx8() }).env.X_URL).toBe(`http://localhost:${slot8.portOverrides['iam-api']}/x`);
    expect(() => planJob({ job: { ...job, env: { X: '${NOPE}' } }, ctx: ctx() })).toThrow(/unset token/);
  });

  it('refuses a job of a service the slot does not run', () => {
    const job: JobDef = { id: 'x', service: 'chat-api', description: 'd', command: ['node', 'x.js'] };
    expect(() => planJob({ job, ctx: ctx8(), excludedServices: slot8.excludedServices })).toThrow(/not part of this slot/);
  });
});

describe('what is shown', () => {
  it('names keys and marks the secret-backed one; NO value appears anywhere', () => {
    // An optional switch read from the caller's shell (an invented name).
    const plan = planJob({ job: { ...sweep, switches: ['INVENTED_OPTIONAL_SWITCH'] }, ctx: ctx8(), readSecret: SECRET });
    const text = [...describeJobPlan(plan, { INVENTED_OPTIONAL_SWITCH: 'true' }), JSON.stringify(plan.envReport)].join('\n');
    expect(text).toContain('SESSIONS_READ_SECRET (masked)');
    expect(text).toContain(`(id ${SECRET.id})`);
    expect(text).toContain('ADS_ADM_ATTENDANCE_SWEEP_ENABLED');
    expect(text).toContain('set in this shell: INVENTED_OPTIONAL_SWITCH');
    expect(text).not.toContain(SECRET.value);
    // Not one resolved value (URLs, connection strings) is printed either.
    for (const value of Object.values(plan.env)) {
      if (value.includes('://')) expect(text, value).not.toContain(value);
    }
    expect(plan.envReport.filter((e) => e.masked).map((e) => e.key)).toEqual(['SESSIONS_READ_SECRET']);
    expect(plan.envReport.find((e) => e.key === 'ADS_ADM_ATTENDANCE_SWEEP_ENABLED')?.source).toBe('job');
    expect(plan.envReport.find((e) => e.key === 'DATABASE_URL')?.source).toBe('service');
  });
});

describe('--every', () => {
  it('parses whole durations in s, m, h and refuses anything else', () => {
    expect(parseEvery('30s')).toBe(30_000);
    expect(parseEvery('15m')).toBe(900_000);
    expect(parseEvery('1h')).toBe(3_600_000);
    for (const bad of ['', '15', '0m', '-5m', '1.5h', '15 minutes', 'm']) expect(() => parseEvery(bad), bad).toThrow(/--every needs a duration/);
  });

  it('NEVER overlaps runs, waits out the rest of the interval, and keeps going after a failure', async () => {
    let clock = 0;
    let active = 0;
    let maxActive = 0;
    const waits: number[] = [];
    const durations = [100, 5000, 100, 100]; // run 2 outlasts the 1000 ms interval
    const codes = [0, 1, 0, 0];
    let n = 0;
    const runs = await repeatJob(1000, {
      now: () => clock,
      interrupted: () => n >= 4,
      runOnce: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        clock += durations[n] as number;
        active--;
        return codes[n++] as number;
      },
      wait: async (ms) => {
        expect(active).toBe(0); // nothing is running while we wait
        waits.push(ms);
        clock += ms;
      },
    });
    expect(maxActive).toBe(1);
    expect(runs.map((r) => r.exitCode)).toEqual([0, 1, 0, 0]);
    expect(runs.map((r) => r.run)).toEqual([1, 2, 3, 4]);
    // 900 after a 100 ms run; nothing after the 5000 ms one (the next starts at once).
    expect(waits).toEqual([900, 900]);
  });

  it('an interruption during a run stops the loop after that run exits', async () => {
    let stop = false;
    let started = 0;
    const runs = await repeatJob(1000, {
      interrupted: () => stop,
      runOnce: async () => {
        started++;
        stop = true;
        return 143;
      },
      wait: async () => {
        throw new Error('must not wait once interrupted');
      },
    });
    expect(started).toBe(1);
    expect(runs).toHaveLength(1);
  });
});
