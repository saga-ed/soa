/**
 * StackApi facade unit tests (plan §6.3).
 *
 * Drive `makeStackApi(manifest, runtime)` with FAKE seams (launcher / meshExec /
 * portProbe / dashFs / prober / runner / delegate) — NO real process, docker,
 * fetch, or fs. Assert the facade's sequencing:
 *   up()    — meshUp (preflight → make up → readiness) → dash hook (only when
 *             saga-dash is in the closure) → topo-WAVE service launch, deps first.
 *   seed()  — offline then online steps via the Runner; fatal aborts, warn continues.
 *   verify()— probe each URL; tolerate by id or repo.
 *   down()  — stopServices in reverse launch order.
 *   reset() — NATIVE (M8 R4); login() is now native at the command layer (removed here).
 */

import { describe, expect, it, vi } from 'vitest';
import { computeClosure } from '../core/closure.js';
import { deriveInstance } from '../core/derive-instance.js';
import { defaultLaunchContext } from '../core/launch-plan.js';
import type { LaunchContext } from '../core/launch-plan.js';
import { manifest } from '../core/manifest/index.js';
import type { RepoKey, ServiceId } from '../core/manifest/index.js';
import { healthProbes } from '../core/probe-plan.js';
import { composeSeedPlan } from '../core/seed/compose-seed-plan.js';
import { makeStackApi, seedNoteLines } from '../stack-api.js';
import type { Runtime } from '../stack-api.js';
import { stopServices } from '../runtime/index.js';
import type {
  CoachWebFs,
  DashFs,
  GitRunner,
  HealthProber,
  LaunchResult,
  LaunchSpec,
  MeshExec,
  PortProbe,
  RunResult,
  Runner,
  ScriptInvocation,
  ServiceLauncher,
  StopResult,
  StopServicesDeps,
  ViteCachePaths,
  ViteClear,
  ViteClearResult,
} from '../runtime/index.js';

// ── fakes ──────────────────────────────────────────────────────────────────

const REPO_ROOTS = {
  SOA: '/dev/soa',
  ROSTERING: '/dev/rostering',
  PROGRAM_HUB: '/dev/program-hub',
  SAGA_DASH: '/dev/saga-dash',
  SDS: '/dev/student-data-system',
  QBOARD: '/dev/qboard',
  RTSM: '/dev/rtsm',
  FLEEK: '/dev/fleek',
  COACH: '/dev/coach',
  JANUS: '/dev/janus',
} as Record<RepoKey, string>;

function ctx(slot = 0): LaunchContext {
  if (slot === 0) return defaultLaunchContext({ repoRoots: REPO_ROOTS, vendorDir: '/dev/vendor' });
  // A slot > 0 runtime gets ITS slot's ports, as base-command builds it: a slot-0
  // context under `slot: N` is exactly what the cross-slot launch guard refuses.
  const profile = deriveInstance({ slot });
  return defaultLaunchContext({
    repoRoots: REPO_ROOTS,
    vendorDir: '/dev/vendor',
    portOverrides: profile.portOverrides,
    meshOffset: profile.meshOffset,
  });
}

interface Fakes {
  launches: LaunchSpec[];
  stopped: string[];
  runs: ScriptInvocation[];
  meshExecs: { container: string; cmd: string }[];
  dashCalls: string[];
  coachWebWrites: Array<{ path: string; contents: string }>;
  delegated: ScriptInvocation[];
}

function makeRuntime(overrides: Partial<Runtime> = {}): { runtime: Runtime; fakes: Fakes } {
  const fakes: Fakes = { launches: [], stopped: [], runs: [], meshExecs: [], dashCalls: [], coachWebWrites: [], delegated: [] };

  const launcher: ServiceLauncher = {
    async launch(spec: LaunchSpec): Promise<LaunchResult> {
      fakes.launches.push(spec);
      return { id: spec.id, ok: true, pid: 1000 + fakes.launches.length };
    },
    async stopServices(ids: string[]): Promise<StopResult[]> {
      fakes.stopped.push(...ids);
      return ids.map((id) => ({ id, stopped: true, pid: 1 }));
    },
  };
  const meshExec: MeshExec = {
    async ready(container: string, readinessCmd: string): Promise<boolean> {
      fakes.meshExecs.push({ container, cmd: readinessCmd });
      return true;
    },
  };
  const portProbe: PortProbe = {
    async dockerHolder(): Promise<string | null> {
      return null;
    },
    async listening(): Promise<boolean> {
      return false;
    },
  };
  const dashFs: DashFs = {
    existsDir: (p: string) => {
      fakes.dashCalls.push(`existsDir:${p}`);
      return true;
    },
    existsFile: () => false,
    remove: (p: string) => fakes.dashCalls.push(`remove:${p}`),
    write: (p: string) => fakes.dashCalls.push(`write:${p}`),
  };
  const coachWebFs: CoachWebFs = {
    existsDir: () => true,
    write: (path: string, contents: string) => fakes.coachWebWrites.push({ path, contents }),
    remove: () => {},
  };
  const prober: HealthProber = {
    async probe(url: string) {
      // content-api runs on :3009 — mark it down so the verify/tolerate test bites.
      return url.includes(':3009') ? { ok: false } : { ok: true, status: 200 };
    },
  };
  const runner: Runner = {
    async run(spec: ScriptInvocation): Promise<RunResult> {
      fakes.runs.push(spec);
      return { code: 0 };
    },
  };

  const runtime: Runtime = {
    lane: 'stack',
    launchContext: ctx(overrides.slot ?? 0),
    soaRoot: REPO_ROOTS.SOA,
    sagaDashRoot: REPO_ROOTS.SAGA_DASH,
    launcher,
    meshExec,
    portProbe,
    dashFs,
    coachWebFs,
    prober,
    runner,
    delegate: async (plan) => {
      fakes.delegated.push({ cwd: '', command: 'up.sh', args: plan.args, env: plan.env });
      return 0;
    },
    ...overrides,
  };
  return { runtime, fakes };
}

// ── up() ─────────────────────────────────────────────────────────────────────

describe('StackApi.up — native partial-stack bring-up', () => {
  it('mesh + topo-wave launch: deps before dependents, no dash hook when saga-dash absent', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    const closure = computeClosure(manifest, ['scheduling-api', 'sessions-api'] as ServiceId[]);

    const res = await api.up(closure.services);

    expect(res.ok).toBe(true);
    // launch order is the topo flatten: iam-api → programs-api → scheduling-api → sessions-api.
    expect(fakes.launches.map((s) => s.id)).toEqual([
      'iam-api',
      'authz-api', // soa#402
      'programs-api',
      'scheduling-api',
      'sessions-api',
    ]);
    // command split from `pnpm dev`.
    expect(fakes.launches[0].command).toBe('pnpm');
    expect(fakes.launches[0].args).toEqual(['dev']);
    // saga-dash not in the closure ⇒ the dash prelaunch hook never touched the fs.
    expect(fakes.dashCalls).toEqual([]);
    // mesh: only the closure's units (postgres + redis via iam-api + rabbitmq) were readiness-gated.
    expect(res.mesh.units.map((u) => u.id)).toEqual(['postgres', 'redis', 'rabbitmq']);
    // `make up` ran in <soa>/infra.
    const makeUp = fakes.runs.find((r) => r.command === 'make');
    expect(makeUp?.cwd).toBe('/dev/soa/infra');
  });

  it('launch env is FAITHFUL + fully resolved (no dangling tokens)', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    const closure = computeClosure(manifest, ['scheduling-api'] as ServiceId[]);
    await api.up(closure.services);

    const sched = fakes.launches.find((s) => s.id === 'scheduling-api');
    expect(sched).toBeDefined();
    // tokens resolved: DATABASE_URL ← SCHEDULING_DB_URL, RABBITMQ_URL ← MESH_MQ, CORS_ORIGIN ← DASH_URL.
    expect(sched?.env.DATABASE_URL).toBe('postgresql://saga_user:password123@localhost:5432/scheduling');
    expect(sched?.env.RABBITMQ_URL).toBe('amqp://rabbitmq_admin:password123@localhost:5672');
    expect(sched?.env.CORS_ORIGIN).toBe('http://localhost:8900');
    // No env value still carries a ${TOKEN}.
    for (const spec of fakes.launches) {
      for (const v of Object.values(spec.env)) expect(v).not.toMatch(/\$\{/);
    }
    // health URL built from the resolved stack-lane port.
    expect(sched?.healthUrl).toBe('http://localhost:3008/health');
  });

  it('runs the dash prelaunch hook when saga-dash is in the closure', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    const closure = computeClosure(manifest, ['saga-dash'] as ServiceId[]);
    const res = await api.up(closure.services);

    expect(res.dash?.action).toBe('noop-absent'); // existsFile:false, non-tunnel ⇒ nothing to remove
    expect(fakes.dashCalls.some((c) => c.startsWith('existsDir:'))).toBe(true);
    expect(fakes.launches.some((s) => s.id === 'saga-dash')).toBe(true);
  });

  it('soa#300: writes coach-web .env.local (local mesh URLs) when coach-web is launchable — even at slot 0', async () => {
    const { runtime, fakes } = makeRuntime(); // default slot (undefined ⇒ 0)
    const api = makeStackApi(manifest, runtime);
    const closure = computeClosure(manifest, ['coach-web'] as ServiceId[]);
    const res = await api.up(closure.services);

    expect(res.coachWeb?.action).toBe('wrote');
    expect(res.coachWeb?.path).toBe('/dev/coach/apps/web/coach-web/.env.local');
    expect(fakes.coachWebWrites).toHaveLength(1);
    const contents = fakes.coachWebWrites[0].contents;
    // base ports at slot 0: iam 3010, coach-api 6105, saga-dash 8900. No remote defaults.
    expect(contents).toContain('PUBLIC_IAM_API_URL=http://localhost:3010');
    expect(contents).toContain('PUBLIC_COACH_API_URL=http://localhost:6105');
    expect(contents).toContain('PUBLIC_PROGRAMS_API_URL=http://localhost:3006');
    expect(contents).toContain('PUBLIC_DASHBOARD_URL=http://localhost:8900');
    expect(contents).toContain('PUBLIC_LOGIN_URL=http://localhost:3010');
    expect(contents).not.toContain('wootdev.com');
  });

  it('soa#300: coach-web .env.local carries the OFFSET URLs at slot > 0', async () => {
    const profile = deriveInstance({ slot: 1 });
    const slotCtx = defaultLaunchContext({
      repoRoots: REPO_ROOTS,
      vendorDir: '/dev/vendor',
      portOverrides: profile.portOverrides,
      meshOffset: profile.meshOffset,
    });
    const { runtime, fakes } = makeRuntime({ launchContext: slotCtx, slot: 1 });
    const api = makeStackApi(manifest, runtime);
    await api.up(['coach-web'] as ServiceId[]);

    const contents = fakes.coachWebWrites[0].contents;
    // slot 1 = base + 1000: iam 4010, coach-api 7105, saga-dash 9900.
    expect(contents).toContain('PUBLIC_IAM_API_URL=http://localhost:4010');
    expect(contents).toContain('PUBLIC_COACH_API_URL=http://localhost:7105');
    expect(contents).toContain('PUBLIC_PROGRAMS_API_URL=http://localhost:4006');
    expect(contents).toContain('PUBLIC_DASHBOARD_URL=http://localhost:9900');
    expect(contents).not.toContain(':6105'); // slot 0's coach-api must not leak
    expect(contents).not.toContain(':3006'); // …nor slot 0's programs-api
  });

  it('soa#300: no coach-web .env.local write when coach-web is not in the closure', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    const closure = computeClosure(manifest, ['scheduling-api'] as ServiceId[]);
    const res = await api.up(closure.services);

    expect(res.coachWeb).toBeUndefined();
    expect(fakes.coachWebWrites).toEqual([]);
  });

  it('soa#300: no coach-web .env.local write under --tunnel (public URLs are a separate concern)', async () => {
    const { runtime, fakes } = makeRuntime({ tunnel: true, tunnelDomain: 'abc.vms.wootdev.com' });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(['coach-web'] as ServiceId[]);

    expect(res.coachWeb?.action).toBe('noop-tunnel');
    expect(fakes.coachWebWrites).toEqual([]);
  });

  it('slot 0: a frontend launch command is byte-identical (no --port appended)', async () => {
    const { runtime, fakes } = makeRuntime(); // default slot (undefined ⇒ 0)
    const api = makeStackApi(manifest, runtime);
    await api.up(['saga-dash'] as ServiceId[]);

    const dash = fakes.launches.find((s) => s.id === 'saga-dash');
    expect(dash?.command).toBe('pnpm');
    expect(dash?.args).toEqual(['dev']); // no --port append at slot 0
  });

  it('slot > 0: appends `--port <base+offset>` to a frontend so it binds its offset port', async () => {
    // Build a slot-1 launch context (offset ports) exactly as the up command does.
    const profile = deriveInstance({ slot: 1 });
    const slotCtx = defaultLaunchContext({
      repoRoots: REPO_ROOTS,
      vendorDir: '/dev/vendor',
      portOverrides: profile.portOverrides,
      meshOffset: profile.meshOffset,
    });
    const { runtime, fakes } = makeRuntime({ launchContext: slotCtx, slot: 1 });
    const api = makeStackApi(manifest, runtime);
    await api.up(['saga-dash', 'coach-web'] as ServiceId[]);

    // saga-dash 8900 + 1000 offset ⇒ appended `--port 9900`; vite honours the last --port.
    const dash = fakes.launches.find((s) => s.id === 'saga-dash');
    expect(dash?.command).toBe('pnpm');
    expect(dash?.args).toEqual(['dev', '--port', '9900']);
    // coach-web 8800 + 1000 ⇒ `--port 9800` (general over isFrontend, not per-service).
    const coach = fakes.launches.find((s) => s.id === 'coach-web');
    expect(coach?.args).toEqual(['dev', '--port', '9800']);
    // coach-web's outbound dep URL offsets too: PUBLIC_COACH_API_URL ← offset coach-api.
    expect(coach?.env.PUBLIC_COACH_API_URL).toBe('http://localhost:7105'); // 6105 + 1000
  });

  it('aborts (ok:false) and stops launching when a wave service never goes healthy', async () => {
    const { runtime, fakes } = makeRuntime({
      launcher: {
        async launch(spec: LaunchSpec): Promise<LaunchResult> {
          fakes.launches.push(spec);
          return { id: spec.id, ok: spec.id !== 'iam-api' }; // iam-api fails health
        },
        async stopServices(): Promise<StopResult[]> {
          return [];
        },
      },
    });
    const api = makeStackApi(manifest, runtime);
    const closure = computeClosure(manifest, ['scheduling-api'] as ServiceId[]);
    const res = await api.up(closure.services);

    expect(res.ok).toBe(false);
    expect(res.failedAt).toBe('iam-api');
    // iam-api is wave 1; dependents are never launched after the wave fails.
    expect(fakes.launches.map((s) => s.id)).toEqual(['iam-api']);
  });

  it('aborts before launch when the mesh preflight finds a port conflict', async () => {
    const { runtime, fakes } = makeRuntime({
      portProbe: {
        async dockerHolder(port: number): Promise<string | null> {
          return port === 5432 ? 'rogue-postgres' : null;
        },
        async listening(): Promise<boolean> {
          return false;
        },
      },
    });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(computeClosure(manifest, ['iam-api'] as ServiceId[]).services);

    expect(res.ok).toBe(false);
    expect(res.mesh.conflicts.map((c) => c.port)).toContain(5432);
    expect(fakes.launches).toEqual([]); // never reached the launch stage
    expect(fakes.runs.some((r) => r.command === 'make')).toBe(false); // never ran make up
  });
});

// ── native prep pass wiring (M8 — R1 build → R2 provision → R3 migrate) ──────

import type { PgProbe } from '../runtime/index.js';

/** A pg probe: DBs absent + table-empty by default (fresh volume). */
function fakePgProbe(
  opts: { exists?: Record<string, boolean>; branch?: Record<string, 'managed' | 'empty' | 'unmanaged'> } = {},
): PgProbe {
  return {
    async databaseExists(_c, db): Promise<boolean> {
      return opts.exists?.[db] ?? false;
    },
    async hasMigrationsTable(_c, db): Promise<boolean> {
      return (opts.branch?.[db] ?? 'empty') === 'managed';
    },
    async publicTableCount(_c, db): Promise<number> {
      return (opts.branch?.[db] ?? 'empty') === 'unmanaged' ? 3 : 0;
    },
    async scalar(): Promise<string> {
      return '';
    },
  };
}

describe('StackApi.up — native prep pass wiring (M8)', () => {
  it('runs R1 build → R2 provision → R3 migrate between mesh-up and launch, in order', async () => {
    const { runtime, fakes } = makeRuntime({ pgProbe: fakePgProbe(), prepIsFresh: () => false });
    const api = makeStackApi(manifest, runtime);
    const closure = computeClosure(manifest, ['scheduling-api'] as ServiceId[]);

    const res = await api.up(closure.services);
    expect(res.ok).toBe(true);

    // all three phases populated + ok.
    expect(res.prep?.ok).toBe(true);
    expect(res.provision?.ok).toBe(true);
    expect(res.migrate?.ok).toBe(true);

    // R1 prepped the closure repos (rostering + program-hub).
    expect(new Set(res.prep?.steps.map((s) => s.repo))).toEqual(new Set(['ROSTERING', 'PROGRAM_HUB']));
    // R2 created the closure DBs (fresh volume: all absent). closure(scheduling-api)
    // = {iam-api, scheduling-api} ⇒ iam_local, iam_pii_local, scheduling.
    expect(res.provision?.dbs.filter((d) => d.action === 'created').map((d) => d.db)).toEqual([
      'iam_local',
      'iam_pii_local',
      'scheduling',
    ]);
    // R3 migrated in canonical order: iam FIXED steps, then the db:deploy target.
    expect(res.migrate?.dbs.map((d) => `${d.db}:${d.branch}`)).toEqual([
      'iam_local:fixed',
      'iam_pii_local:fixed',
      'scheduling:empty',
    ]);

    // ORDER in the runner call log: make up → prep (pnpm install) → provision
    // (docker exec) → migrate (pnpm db:deploy). Launch is via the launcher seam.
    const makeIdx = fakes.runs.findIndex((r) => r.command === 'make');
    const prepIdx = fakes.runs.findIndex((r) => r.command === 'pnpm' && r.args.includes('install'));
    const provIdx = fakes.runs.findIndex((r) => r.command === 'docker');
    const migIdx = fakes.runs.findIndex((r) => r.command === 'pnpm' && r.args.includes('db:deploy'));
    expect(makeIdx).toBeGreaterThanOrEqual(0);
    expect(makeIdx).toBeLessThan(prepIdx);
    expect(prepIdx).toBeLessThan(provIdx);
    expect(provIdx).toBeLessThan(migIdx);
  });

  it('is SKIPPED entirely when no pgProbe is wired (pre-M8 byte-identical path)', async () => {
    const { runtime } = makeRuntime(); // no pgProbe
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(computeClosure(manifest, ['iam-api'] as ServiceId[]).services);
    expect(res.prep).toBeUndefined();
    expect(res.provision).toBeUndefined();
    expect(res.migrate).toBeUndefined();
  });

  it('idempotent re-up is a fast no-op: fresh repos skipped, DBs exist, migrate stays non-destructive', async () => {
    const { runtime, fakes } = makeRuntime({
      prepIsFresh: () => true, // already built
      pgProbe: fakePgProbe({
        exists: { iam_local: true, iam_pii_local: true, programs: true, scheduling: true },
        branch: { programs: 'managed', scheduling: 'managed' },
      }),
    });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(computeClosure(manifest, ['scheduling-api'] as ServiceId[]).services);

    expect(res.ok).toBe(true);
    // R1: every repo fresh ⇒ no prep steps ran.
    expect(res.prep?.steps).toEqual([]);
    // R2: every DB exists ⇒ ZERO docker-exec CREATE statements.
    expect(fakes.runs.some((r) => r.command === 'docker')).toBe(false);
    expect(res.provision?.dbs.every((d) => d.action === 'exists' || d.action === 'skipped')).toBe(true);
    // R3: db:deploy targets are `managed` (apply-pending) — never the destructive reset.
    expect(fakes.runs.some((r) => r.args.includes('reset'))).toBe(false);
  });

  it('aborts the bring-up (ok:false) + never launches when R2 provisioning fails', async () => {
    const { runtime, fakes } = makeRuntime({
      pgProbe: fakePgProbe(),
      prepIsFresh: () => true, // skip prep to isolate the provision failure
      runner: {
        async run(spec: ScriptInvocation): Promise<RunResult> {
          fakes.runs.push(spec);
          return { code: spec.command === 'docker' ? 1 : 0 }; // provision psql fails
        },
      },
    });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(computeClosure(manifest, ['iam-api'] as ServiceId[]).services);
    expect(res.ok).toBe(false);
    expect(res.provision?.ok).toBe(false);
    expect(fakes.launches).toEqual([]); // never reached the launch stage
  });

  it('slot > 0: provision + migrate target the slot pg container and offset DB URL', async () => {
    const { runtime, fakes } = makeRuntime({
      pgProbe: fakePgProbe(),
      prepIsFresh: () => true,
      pgContainer: 'soa-s1-postgres-1',
      meshOffset: 1000,
    });
    const api = makeStackApi(manifest, runtime);
    await api.up(computeClosure(manifest, ['programs-api'] as ServiceId[]).services);

    // provision docker-exec hit the slot container.
    const dockerCall = fakes.runs.find((r) => r.command === 'docker');
    expect(dockerCall?.args[1]).toBe('soa-s1-postgres-1');
    // migrate DATABASE_URL points at the slot's offset mesh port.
    const migCall = fakes.runs.find((r) => r.command === 'pnpm' && r.args.includes('db:deploy'));
    expect(migCall?.env.DATABASE_URL).toBe('postgresql://saga_user:password123@localhost:6432/programs');
  });
});

// ── seed() ─────────────────────────────────────────────────────────────────

describe('StackApi.seed — offline then online via the Runner', () => {
  it('runs the roster offline steps in order, none online, resolved cwds', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    const plan = composeSeedPlan(
      { profile: 'roster' },
      new Set<ServiceId>(['iam-api', 'programs-api', 'scheduling-api', 'sessions-api']),
      new Set<ServiceId>(),
    );
    const res = await api.seed(plan);

    expect(res.ok).toBe(true);
    expect(res.ran.offline).toEqual(['iam-registry', 'iam-dev-user', 'iam', 'sessions']);
    expect(res.ran.online).toEqual([]);
    // iam steps run under the iam-db package in PROGRAM_HUB? No — iam-api repo. Assert cwd is resolved (absolute).
    const iamRun = fakes.runs.find((r) => r.args.includes('db:seed') && r.cwd.includes('iam-db'));
    expect(iamRun?.cwd.startsWith('/dev/')).toBe(true);
  });

  it('a FATAL non-zero step aborts the run; a WARN step continues', async () => {
    // Runner fails the `iam` db:seed (fatal) ⇒ run aborts at it.
    const { runtime } = makeRuntime({
      runner: {
        async run(spec: ScriptInvocation): Promise<RunResult> {
          const isIamSeed = spec.cwd.includes('iam-db') && spec.args.includes('db:seed');
          return { code: isIamSeed ? 1 : 0 };
        },
      },
    });
    const api = makeStackApi(manifest, runtime);
    const plan = composeSeedPlan(
      { profile: 'roster' },
      new Set<ServiceId>(['iam-api', 'sessions-api']),
      new Set<ServiceId>(),
    );
    const res = await api.seed(plan);

    expect(res.ok).toBe(false);
    expect(res.failed).toBe('iam');
    expect(res.ran.offline).toEqual(['iam-registry', 'iam-dev-user']); // ran before the fatal step
  });

  it('a WARN step whose runner THROWS (ENOENT) degrades to a warning, not an unhandled rejection', async () => {
    // The warn-mode dev-user bootstrap spawn-throws (its repo/cwd is missing);
    // seed must swallow it, record the step, and keep going — never reject.
    const { runtime } = makeRuntime({
      runner: {
        async run(spec: ScriptInvocation): Promise<RunResult> {
          if (spec.args.includes('seed-dev-user.js')) {
            throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
          }
          return { code: 0 };
        },
      },
    });
    const api = makeStackApi(manifest, runtime);
    const plan = composeSeedPlan(
      { profile: 'roster' },
      new Set<ServiceId>(['iam-api', 'sessions-api']),
      new Set<ServiceId>(),
    );

    const res = await api.seed(plan); // must resolve, not throw
    expect(res.ok).toBe(true);
    // the throwing warn step is still recorded, and the run continued past it.
    expect(res.ran.offline).toEqual(['iam-registry', 'iam-dev-user', 'iam', 'sessions']);
  });

  it('a FATAL step whose runner THROWS (ENOENT) aborts the run (ok:false)', async () => {
    const { runtime } = makeRuntime({
      runner: {
        async run(spec: ScriptInvocation): Promise<RunResult> {
          // `iam` (fatal) db:seed spawn-throws.
          if (spec.cwd.includes('iam-db') && spec.args.includes('db:seed')) {
            throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
          }
          return { code: 0 };
        },
      },
    });
    const api = makeStackApi(manifest, runtime);
    const plan = composeSeedPlan(
      { profile: 'roster' },
      new Set<ServiceId>(['iam-api', 'sessions-api']),
      new Set<ServiceId>(),
    );

    const res = await api.seed(plan); // resolves with ok:false (no unhandled rejection)
    expect(res.ok).toBe(false);
    expect(res.failed).toBe('iam');
  });

  it('online content step + its warn-mode optional tail (token-expanded env) run after services up', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    const plan = composeSeedPlan(
      { profile: 'full' },
      new Set<ServiceId>(['iam-api', 'programs-api', 'scheduling-api', 'sessions-api', 'content-api']),
      new Set<ServiceId>(),
    );
    const res = await api.seed(plan);

    expect(res.ok).toBe(true);
    expect(res.ran.online).toContain('content');
    // the demo-polls optional step resolves CONTENT_API from the launch tokens.
    const demoPolls = fakes.runs.find((r) => r.args.includes('seed-demo-polls.mjs'));
    expect(demoPolls?.env.CONTENT_API).toBe('http://localhost:3009');
    // and runs from the CLI's VENDORED dir (VENDOR_DIR token), NOT tools/synthetic-dev.
    expect(demoPolls?.cwd).toBe('/dev/vendor'); // VENDORED seed-demo-polls.mjs dir (VENDOR_DIR token)
  });
});

// ── seed() slot-offset port resolution (the :5432 hardcode bugfix) ───────────

describe('StackApi.seed — the mesh postgres port resolves to the slot offset', () => {
  // Compose a full+playback plan over every pg-DATABASE_URL seed service, run it
  // through the fake Runner, and read back the RESOLVED env each seed child got.
  async function seedEnvByStepDb(over: Partial<Runtime>): Promise<Map<string, ScriptInvocation>> {
    const { runtime, fakes } = makeRuntime(over);
    const api = makeStackApi(manifest, runtime);
    const services = [
      'iam-api',
      'sessions-api',
      'programs-api',
      'scheduling-api',
      'content-api',
      'transcripts-api',
      'insights-api',
      'chat-api',
    ] as ServiceId[];
    const plan = composeSeedPlan(
      { profile: 'full', addOns: ['playback'] },
      new Set<ServiceId>(services),
      new Set<ServiceId>(),
    );
    await api.seed(plan);
    // key each seed run by a stable DB marker present in its resolved env.
    const byDb = new Map<string, ScriptInvocation>();
    for (const r of fakes.runs) {
      const url = r.env.DATABASE_URL ?? r.env.PII_DATABASE_URL ?? '';
      const m = /@localhost:\d+\/([a-z_]+)/.exec(url);
      if (m) byDb.set(m[1], r);
      if (r.env.POSTGRES_PORT) byDb.set(`POSTGRES_PORT:${r.env.POSTGRES_DATABASE}`, r);
    }
    return byDb;
  }

  it('slot 0 (meshOffset undefined): every pg seed DATABASE_URL/POSTGRES_PORT is :5432 (byte-identical)', async () => {
    const byDb = await seedEnvByStepDb({});
    // iam carries BOTH DATABASE_URL and PII_DATABASE_URL — assert both ports.
    const iam = byDb.get('iam_local') ?? byDb.get('iam_pii_local');
    expect(iam?.env.DATABASE_URL).toBe('postgresql://iam:iam@localhost:5432/iam_local');
    expect(iam?.env.PII_DATABASE_URL).toBe('postgresql://iam_pii:iam_pii@localhost:5432/iam_pii_local');
    expect(byDb.get('sessions')?.env.DATABASE_URL).toBe('postgresql://saga_user:password123@localhost:5432/sessions');
    expect(byDb.get('programs')?.env.DATABASE_URL).toBe('postgresql://saga_user:password123@localhost:5432/programs');
    expect(byDb.get('scheduling')?.env.DATABASE_URL).toBe('postgresql://saga_user:password123@localhost:5432/scheduling');
    expect(byDb.get('content')?.env.DATABASE_URL).toBe('postgresql://saga_user:password123@localhost:5432/content');
    // playback apps read the POSTGRES_* set — POSTGRES_PORT is the mesh port too.
    expect(byDb.get('POSTGRES_PORT:transcripts_local')?.env.POSTGRES_PORT).toBe('5432');
    // no resolved seed env leaks a dangling ${TOKEN}.
    for (const r of byDb.values()) for (const v of Object.values(r.env)) expect(v).not.toMatch(/\$\{/);
  });

  it('slot 1 (meshOffset 1000): every pg seed DATABASE_URL/POSTGRES_PORT is :6432', async () => {
    const byDb = await seedEnvByStepDb({ meshOffset: 1000, pgContainer: 'soa-s1-postgres-1' });
    const iam = byDb.get('iam_local') ?? byDb.get('iam_pii_local');
    expect(iam?.env.DATABASE_URL).toBe('postgresql://iam:iam@localhost:6432/iam_local');
    expect(iam?.env.PII_DATABASE_URL).toBe('postgresql://iam_pii:iam_pii@localhost:6432/iam_pii_local');
    expect(byDb.get('sessions')?.env.DATABASE_URL).toBe('postgresql://saga_user:password123@localhost:6432/sessions');
    expect(byDb.get('programs')?.env.DATABASE_URL).toBe('postgresql://saga_user:password123@localhost:6432/programs');
    expect(byDb.get('scheduling')?.env.DATABASE_URL).toBe('postgresql://saga_user:password123@localhost:6432/scheduling');
    expect(byDb.get('content')?.env.DATABASE_URL).toBe('postgresql://saga_user:password123@localhost:6432/content');
    expect(byDb.get('POSTGRES_PORT:transcripts_local')?.env.POSTGRES_PORT).toBe('6432');
  });

  it('slot 1: the reset dev-user re-seed also dials the offset mesh port', async () => {
    // reset()'s dev-user re-seed reuses buildSeedRegistry(...)['iam-dev-user'] through
    // the SAME seedEnv path, so its DATABASE_URL must carry the slot offset too.
    const { runtime, fakes } = makeRuntime({ meshOffset: 1000, pgContainer: 'soa-s1-postgres-1' });
    const api = makeStackApi(manifest, runtime);
    await api.reset(['iam-api'] as ServiceId[]);
    const devUser = fakes.runs.find((r) => r.args.includes('dist/seed-dev-user.js'));
    expect(devUser?.env.DATABASE_URL).toBe('postgresql://iam:iam@localhost:6432/iam_local');
    expect(devUser?.env.PII_DATABASE_URL).toBe('postgresql://iam_pii:iam_pii@localhost:6432/iam_pii_local');
  });
});

// ── verify() / down() / reset() / login() ───────────────────────────────────

describe('StackApi.verify — manifest probes + tolerate', () => {
  it('fails on a down required service unless tolerated by id or repo', async () => {
    const { runtime } = makeRuntime(); // prober answers content down
    const api = makeStackApi(manifest, runtime);
    const probes = healthProbes(manifest, ['iam-api', 'content-api'] as ServiceId[]);

    const strict = await api.verify(probes);
    expect(strict.passed).toBe(false);
    expect(strict.rows.find((r) => r.id === 'content-api')?.ok).toBe(false);

    const tolerated = await api.verify(probes, { tolerate: ['content-api'] });
    expect(tolerated.passed).toBe(true);
    expect(tolerated.rows.find((r) => r.id === 'content-api')?.tolerated).toBe(true);
  });
});

describe('StackApi.down — stop in reverse launch order', () => {
  it('stops dependents before dependencies', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    const closure = computeClosure(manifest, ['scheduling-api'] as ServiceId[]);
    await api.down(closure.services);
    // closure(scheduling-api) = {iam-api, scheduling-api}; stop is the reverse.
    expect(fakes.stopped).toEqual(['scheduling-api', 'iam-api']);
  });
});

describe('StackApi.reset — native (M8 R4)', () => {
  /** The `-c "<sql>"` payload of a `docker exec … psql … -c <sql>` run. */
  const sqlOf = (r: ScriptInvocation): string => r.args[r.args.indexOf('-c') + 1];

  it('native: truncates closure DBs preserving _prisma_migrations + re-seeds registry BEFORE the dev user', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    const closure = computeClosure(manifest, ['sessions-api'] as ServiceId[]);

    const res = await api.reset(closure.services);

    expect(res.code).toBe(0);
    // TRUNCATE ran as docker-exec psql, preserving _prisma_migrations, on soa-postgres-1.
    const truncs = fakes.runs.filter((r) => r.command === 'docker' && r.args.includes('psql'));
    expect(truncs.length).toBeGreaterThan(0);
    for (const t of truncs) {
      expect(t.args.slice(0, 3)).toEqual(['exec', 'soa-postgres-1', 'psql']);
      // `NOT IN (…)` so a DB can also spare migration-seeded reference tables.
      expect(sqlOf(t)).toContain("tablename NOT IN ('_prisma_migrations'");
      expect(sqlOf(t)).toContain('RESTART IDENTITY CASCADE');
    }
    // registry + dev-user re-seed ran (iam-api is in the closure) via the seed path.
    expect(res.seed?.ok).toBe(true);
    // soa#253 recurrence guard: the truncate wiped the permission catalog, so
    // `iam-registry` MUST re-seed BEFORE the `iam-dev-user` dev-admin grant.
    const seedRuns = fakes.runs.map((r) => r.args.join(' '));
    const regIdx = seedRuns.findIndex((a) => a.includes('seed-registry.js'));
    const devIdx = seedRuns.findIndex((a) => a.includes('seed-dev-user.js'));
    expect(regIdx).toBeGreaterThanOrEqual(0);
    expect(devIdx).toBeGreaterThan(regIdx);
    expect(res.native?.dbs.some((d) => d.action === 'truncated')).toBe(true);
    // no up.sh delegation on the native path.
    expect(fakes.delegated).toEqual([]);
  });

  it('ledger_local takes migrate-reset (not truncate); connectv3 dropped via mongosh', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);

    const res = await api.reset(['ads-adm-api', 'connect-api', 'iam-api'] as ServiceId[]);
    expect(res.code).toBe(0);

    // ledger_local → `pnpm prisma migrate reset --force` with DATABASE_URL at ledger (NO
    // --skip-seed — prisma 7.8.0's `migrate reset` rejects it; ledger-db configures no seed hook).
    const migReset = fakes.runs.find(
      (r) => r.command === 'pnpm' && r.args.join(' ') === 'prisma migrate reset --force',
    );
    expect(migReset).toBeDefined();
    expect(migReset?.env.DATABASE_URL).toContain('/ledger_local');
    // runs in the ledger-db package (verified schema owner), NOT ads-adm-db.
    expect(migReset?.cwd).toContain('packages/node/ledger-db');
    // ledger_local is NEVER truncated (it's migrate-reset).
    expect(fakes.runs.some((r) => r.command === 'docker' && r.args.includes('ledger_local'))).toBe(false);
    // connectv3 dropped on the mongo container.
    const mongo = fakes.runs.find((r) => r.command === 'docker' && r.args.includes('mongosh'));
    expect(mongo?.args.slice(0, 2)).toEqual(['exec', 'soa-connect-mongo-1']);
    expect(mongo?.args[mongo.args.indexOf('--eval') + 1]).toContain(
      'db.getSiblingDB("connectv3").dropDatabase()',
    );
  });

  it('playback DBs are reset ONLY under withPlayback (idempotent gating)', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    await api.reset(['transcripts-api', 'iam-api'] as ServiceId[]);
    // bare reset leaves the playback DB alone.
    expect(fakes.runs.some((r) => r.command === 'docker' && r.args.includes('transcripts_local'))).toBe(false);

    const { runtime: rt2, fakes: fk2 } = makeRuntime();
    const api2 = makeStackApi(manifest, rt2);
    await api2.reset(['transcripts-api', 'iam-api'] as ServiceId[], { withPlayback: true });
    expect(fk2.runs.some((r) => r.command === 'docker' && r.args.includes('transcripts_local'))).toBe(true);
  });

  it('slot > 0: truncate targets the slot pg container + migrate-reset uses the offset URL', async () => {
    const { runtime, fakes } = makeRuntime({ pgContainer: 'soa-s1-postgres-1', meshOffset: 1000 });
    const api = makeStackApi(manifest, runtime);
    await api.reset(['ads-adm-api', 'iam-api'] as ServiceId[]);
    // truncate hit the slot container.
    const trunc = fakes.runs.find((r) => r.command === 'docker' && r.args.includes('psql'));
    expect(trunc?.args[1]).toBe('soa-s1-postgres-1');
    // ledger migrate-reset URL at the offset mesh port (5432 + 1000).
    const migReset = fakes.runs.find(
      (r) => r.command === 'pnpm' && r.args.join(' ') === 'prisma migrate reset --force',
    );
    expect(migReset?.env.DATABASE_URL).toContain(':6432/ledger_local');
  });

  it('EXIT-CODE CONTRACT: a ledger migrate-reset failure is WARN-only (exit 0) when the core truncates + mongo drop succeeded', async () => {
    // up.sh's reset always exits 0; a wrapper `stack reset && stack up` must not break
    // on the most realistic divergence — a ledger migrate hiccup while every core
    // truncate + the mongo drop succeeded. Only the ledger `pnpm` run fails here.
    const { runtime, fakes } = makeRuntime({
      runner: {
        async run(spec: ScriptInvocation): Promise<RunResult> {
          fakes.runs.push(spec);
          const isLedgerReset = spec.command === 'pnpm' && spec.args.includes('reset');
          return { code: isLedgerReset ? 1 : 0 };
        },
      },
    });
    const api = makeStackApi(manifest, runtime);

    const res = await api.reset(['ads-adm-api', 'connect-api', 'iam-api'] as ServiceId[]);

    // ledger migrate-reset recorded as failed but the command exit is 0 (warn-only).
    const ledger = res.native?.dbs.find((d) => d.action === 'migrate-reset');
    expect(ledger?.ok).toBe(false);
    expect(res.native?.ok).toBe(false); // the runner-level all-ok flag still reflects it
    expect(res.code).toBe(0); // …but the CONTRACT exit code is 0 — core set succeeded
  });

  it('EXIT-CODE CONTRACT: a real TRUNCATE failure DOES flip the exit code to 1', async () => {
    // The core truncate set stays meaningful — a docker psql truncate failure is a
    // real data failure and must surface as exit 1 (unlike the warn-only ledger case).
    const { runtime, fakes } = makeRuntime({
      runner: {
        async run(spec: ScriptInvocation): Promise<RunResult> {
          fakes.runs.push(spec);
          const isTruncate = spec.command === 'docker' && spec.args.includes('psql');
          return { code: isTruncate ? 1 : 0 };
        },
      },
    });
    const api = makeStackApi(manifest, runtime);

    const res = await api.reset(['sessions-api', 'iam-api'] as ServiceId[]);
    expect(res.code).toBe(1);
  });
});

// Coach's curriculum mongoimport used to be the other stdinFile step here. Mongo is
// retired (coach is single-store; curriculum reads come from Postgres content_release),
// so playback's psql-from-stdin now carries the stdinFile + container-token contract.
describe('StackApi.seed — R5 stdinFile steps (playback bootstrap)', () => {
  it('coach seeds from Postgres alone — no mongoimport survives the retirement', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    // full profile, narrowed to coach-api ⇒ coach-pg ONLY (offline).
    const plan = composeSeedPlan(
      { profile: 'full', only: ['coach-api'] },
      new Set(['coach-api'] as ServiceId[]),
      new Set<ServiceId>(),
    );
    const res = await api.seed(plan);
    expect(res.ok).toBe(true);

    expect(fakes.runs.filter((r) => r.args.includes('mongoimport'))).toHaveLength(0);
    // coach-db's db:seed is the whole coach seed (content + the three projections).
    const seed = fakes.runs.find((r) => r.command === 'pnpm' && r.args.includes('db:seed'));
    expect(seed?.env.DATABASE_URL).toContain('coach_api');
  });

  it('playback provisioning: psql bootstrap from stdin + the migrate tail, gated behind --with playback', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    const plan = composeSeedPlan(
      { profile: 'roster', addOns: ['playback'] },
      new Set(['iam-api', 'sessions-api', 'transcripts-api', 'insights-api', 'chat-api'] as ServiceId[]),
      new Set<ServiceId>(),
    );
    const res = await api.seed(plan);
    expect(res.ok).toBe(true);

    // transcripts bootstrap: docker exec -i <pg> psql, reading local-bootstrap.sql from stdin.
    const bootstrap = fakes.runs.find(
      (r) => r.command === 'docker' && r.args.includes('psql') && r.stdinFile?.includes('transcripts-db'),
    );
    expect(bootstrap).toBeDefined();
    expect(bootstrap?.args.slice(0, 3)).toEqual(['exec', '-i', 'soa-postgres-1']);
    expect(bootstrap?.stdinFile).toBe(
      '/dev/student-data-system/packages/node/transcripts-db/seed/local-bootstrap.sql',
    );
    // the migrate tail ran as MASTER (postgres_admin) after the bootstrap.
    const migrate = fakes.runs.find(
      (r) => r.command === 'pnpm' && r.args.includes('db:deploy') && r.env.DATABASE_URL?.includes('transcripts_local'),
    );
    expect(migrate?.env.DATABASE_URL).toContain('postgres_admin');
  });

  it('slot-0 seed steps WITHOUT a stdinFile carry no stdin redirect (unchanged path)', async () => {
    const { runtime, fakes } = makeRuntime();
    const api = makeStackApi(manifest, runtime);
    const plan = composeSeedPlan(
      { profile: 'roster' },
      new Set(['iam-api', 'sessions-api'] as ServiceId[]),
      new Set<ServiceId>(),
    );
    await api.seed(plan);
    // the iam db:seed steps are unaffected — no stdinFile on any of them.
    for (const r of fakes.runs) expect(r.stdinFile).toBeUndefined();
  });
});

// NOTE: `StackApi.login` was REMOVED (Phase-2 FINISH decoupling). `login` is now fully
// NATIVE at the command layer (`BaseCommand.mintNativeLoginJar` + `openVendoredBrowser`,
// covered by `login-native.int.test.ts` + `up-native.int.test.ts`), so the facade no
// longer delegates `up.sh --login`.

// ── M9 — auto-pull, Connect AV, restart ──────────────────────────────────────

/** A GitRunner that reports every proceed-eligible repo up-to-date unless overridden. */
function fakeGitRunner(over: Partial<GitRunner> = {}): { git: GitRunner; ffd: string[] } {
  const ffd: string[] = [];
  const git: GitRunner = {
    async statusPorcelain() {
      return '';
    },
    async branchShowCurrent() {
      return 'main';
    },
    async symbolicRefDefault() {
      return 'main';
    },
    async fetch() {
      return true;
    },
    async hasUpstream() {
      return true;
    },
    async revListCount() {
      return 0;
    },
    async mergeFfOnly(p) {
      ffd.push(p);
      return true;
    },
    ...over,
  };
  return { git, ffd };
}

/** A ViteClear that records the paths it was asked to clear. */
function fakeViteClear(): { seam: ViteClear; cleared: ViteCachePaths[] } {
  const cleared: ViteCachePaths[] = [];
  const seam: ViteClear = {
    async clear(paths: ViteCachePaths): Promise<ViteClearResult> {
      cleared.push(paths);
      return { removed: [...paths.explicit] };
    },
  };
  return { seam, cleared };
}

describe('StackApi.up — M9 auto-pull', () => {
  it('runs the ff-only sync BEFORE the mesh when a git seam + mode are wired', async () => {
    const { git } = fakeGitRunner({ async revListCount() { return 3; } });
    const { runtime } = makeRuntime({ gitRunner: git, autoPull: 'auto', repoDirExists: () => true });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(['scheduling-api'] as ServiceId[]);
    expect(res.autoPull?.mode).toBe('auto');
    // SOA (mesh infra) + program-hub (programs-api) + rostering (iam-api) are synced.
    const names = res.autoPull?.repos.map((r) => r.name);
    expect(names).toContain('soa');
    expect(names).toContain('program-hub');
    // all on main, behind 3 ⇒ every one fast-forwarded.
    expect(res.autoPull?.repos.every((r) => r.action === 'ff')).toBe(true);
  });

  it('M1: NO auto-pull at slot > 0 (shared siblings belong to slot 0 — would race a slot-0 up)', async () => {
    const { git, ffd } = fakeGitRunner({ async revListCount() { return 3; } });
    const { runtime } = makeRuntime({ gitRunner: git, autoPull: 'auto', repoDirExists: () => true, slot: 1 });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(['iam-api'] as ServiceId[]);
    // The ff-only sync is gated to slot 0 (parity with the Connect-AV gate) — a slot-1
    // up must NOT fetch/ff the shared checkouts.
    expect(res.autoPull).toBeUndefined();
    expect(ffd).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it('NO auto-pull when the mode is false (--no-auto-pull / NO_AUTO_PULL)', async () => {
    const { git } = fakeGitRunner();
    const { runtime } = makeRuntime({ gitRunner: git, autoPull: false });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(['iam-api'] as ServiceId[]);
    expect(res.autoPull).toBeUndefined();
  });

  it('NO auto-pull when no git seam is wired (byte-identical to pre-M9)', async () => {
    const { runtime } = makeRuntime({ autoPull: 'auto' }); // gitRunner absent
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(['iam-api'] as ServiceId[]);
    expect(res.autoPull).toBeUndefined();
  });

  it('a fetch failure warns-and-continues (up still ok)', async () => {
    const { git } = fakeGitRunner({ async fetch() { return false; } });
    const { runtime } = makeRuntime({ gitRunner: git, autoPull: 'auto', repoDirExists: () => true });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(['iam-api'] as ServiceId[]);
    expect(res.ok).toBe(true); // fetch failure never aborts
    expect(res.autoPull?.repos.every((r) => r.action === 'skip' && r.reason === 'fetch-failed')).toBe(true);
  });
});

describe('StackApi.up — M9 Connect AV', () => {
  const AV_ARGS = ['compose', '-f', '/dev/qboard/docker-compose.yml', 'up', '-d', 'livekit', 'coturn'];

  it('starts livekit + coturn from qboard compose when connect is in the closure at slot 0', async () => {
    const { runtime, fakes } = makeRuntime({ connectAv: true });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(['connect-api'] as ServiceId[]);
    const av = fakes.runs.find((r) => r.command === 'docker');
    expect(av?.args).toEqual(AV_ARGS);
    expect(res.av).toMatchObject({ attempted: true, ok: true });
  });

  it('does NOT start AV when connect is absent from the closure', async () => {
    const { runtime, fakes } = makeRuntime({ connectAv: true });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(['scheduling-api'] as ServiceId[]);
    expect(fakes.runs.find((r) => r.command === 'docker')).toBeUndefined();
    expect(res.av).toBeUndefined();
  });

  it('NEVER starts AV at slot > 0 (single-node :7880 would split-brain onto slot 0)', async () => {
    const { runtime, fakes } = makeRuntime({ connectAv: true, slot: 1 });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(['connect-api'] as ServiceId[]);
    expect(fakes.runs.find((r) => r.command === 'docker')).toBeUndefined();
    expect(res.av).toBeUndefined();
  });

  it('AV failure is warn-only — never fails the up', async () => {
    // A runner that fails the docker AV call but succeeds `make up`.
    const runs: ScriptInvocation[] = [];
    const runner: Runner = {
      async run(spec): Promise<RunResult> {
        runs.push(spec);
        return { code: spec.command === 'docker' ? 1 : 0 };
      },
    };
    const { runtime } = makeRuntime({ connectAv: true, runner });
    const api = makeStackApi(manifest, runtime);
    const res = await api.up(['connect-api'] as ServiceId[]);
    expect(res.av).toMatchObject({ attempted: true, ok: false });
    expect(res.ok).toBe(true); // AV never aborts the bring-up
  });
});

describe('StackApi.restart — M9 native bounce (down → vite-clear → up, no wipe)', () => {
  it('stops services, clears the vite caches, then brings the stack up — in that order, no reset', async () => {
    const { seam, cleared } = fakeViteClear();
    const { runtime, fakes } = makeRuntime({ viteClear: seam });
    const api = makeStackApi(manifest, runtime);
    const out = await api.restart(['iam-api'] as ServiceId[]);

    // down ran (services stopped by pidfile — not a host-global pkill).
    expect(fakes.stopped).toContain('iam-api');
    // vite-clear ran with the byte-faithful dash + qboard paths.
    expect(cleared).toHaveLength(1);
    expect(cleared[0].explicit).toContain('/dev/saga-dash/apps/web/dash/node_modules/.vite');
    expect(cleared[0].explicit).toContain('/dev/qboard/apps/web/connectv3/node_modules/.vite');
    // up ran (the service was relaunched) and NO reset delegate fired (no data wipe).
    expect(fakes.launches.some((s) => s.id === 'iam-api')).toBe(true);
    expect(fakes.delegated).toEqual([]);
    expect(out.up.ok).toBe(true);
    expect(out.vite?.removed.length).toBeGreaterThan(0);
  });

  it('skips the vite-clear when no seam is wired (still down → up)', async () => {
    const { runtime, fakes } = makeRuntime(); // no viteClear
    const api = makeStackApi(manifest, runtime);
    const out = await api.restart(['iam-api'] as ServiceId[]);
    expect(out.vite).toBeUndefined();
    expect(fakes.stopped).toContain('iam-api');
    expect(fakes.launches.some((s) => s.id === 'iam-api')).toBe(true);
  });

  // B1: restart MUST reap the process GROUP (kill(-pid)) via the dir-scoped
  // stopServices(stateDir) — the SAME group killer down --slot N uses — NOT the
  // leader-only launcher.stopServices(kill(pid)). A naive leader kill leaves the
  // `tsup --watch` child + the port-holding `node dist/main.js` grandchild alive, so
  // the follow-up up() health-probes the STALE server, sees 200, and never launches
  // fresh code — the exact trap restart exists to escape.
  it('B1: routes the stop through the GROUP killer (kill(-pid)) when a stopper+stateDir seam is wired, not the naive leader kill', async () => {
    const STATE = '/tmp/sds-synthetic';
    const signals: Array<{ pid: number; signal: string }> = [];
    const alive = new Set([4242]);
    const deps: StopServicesDeps = {
      listDir: (dir) => (dir === STATE ? ['iam-api.pid'] : []),
      readPid: () => '4242\n',
      isAlive: (pid) => alive.has(pid),
      kill: (pid, signal) => {
        signals.push({ pid, signal }); // NEGATIVE pid ⇒ the process group.
        if (signal === 'SIGTERM') alive.delete(Math.abs(pid));
      },
      removePid: () => {},
      sleep: async () => {},
      graceMs: 100,
      pollIntervalMs: 50,
    };
    const { seam } = fakeViteClear();
    const { runtime, fakes } = makeRuntime({
      viteClear: seam,
      // Wire the REAL group killer against the fake fs/process table (production wires
      // this.getServiceStopper() + the slot's stateDir in buildNativeRuntime).
      serviceStopper: (dir) => stopServices(dir, deps),
      stateDir: STATE,
    });
    const api = makeStackApi(manifest, runtime);
    const out = await api.restart(['iam-api'] as ServiceId[]);

    // The GROUP was signalled (negative pid) — the watcher + port-holding grandchild go
    // down with the leader. This is the fix.
    expect(signals).toContainEqual({ pid: -4242, signal: 'SIGTERM' });
    expect(signals.every((s) => s.pid < 0)).toBe(true);
    // The naive leader-only launcher.stopServices path was NOT taken.
    expect(fakes.stopped).toEqual([]);
    // The reap is surfaced and up() still ran fresh afterwards.
    expect(out.reaped?.map((r) => r.id)).toContain('iam-api');
    expect(out.down.stopped.find((s) => s.id === 'iam-api')?.stopped).toBe(true);
    expect(fakes.launches.some((s) => s.id === 'iam-api')).toBe(true);
  });

  // B1 (leak surfacing): a server that survives SIGTERM+SIGKILL is reported alive and
  // NOT counted as stopped — restart must never claim a stale-serving process dead.
  it('B1: a survivor (alive) is not reported stopped, and the reap carries the leak', async () => {
    const STATE = '/tmp/sds-synthetic';
    const deps: StopServicesDeps = {
      listDir: (dir) => (dir === STATE ? ['iam-api.pid'] : []),
      readPid: () => '9000\n',
      isAlive: () => true, // survives every signal — an under-kill
      kill: () => {},
      removePid: () => {},
      sleep: async () => {},
      graceMs: 100,
      pollIntervalMs: 50,
    };
    const { runtime } = makeRuntime({ serviceStopper: (dir) => stopServices(dir, deps), stateDir: STATE });
    const api = makeStackApi(manifest, runtime);
    const out = await api.restart(['iam-api'] as ServiceId[]);

    expect(out.reaped?.find((r) => r.id === 'iam-api')?.outcome).toBe('alive');
    expect(out.down.stopped.find((s) => s.id === 'iam-api')?.stopped).toBe(false);
  });

  // B2: the group reap above only ever reaches a listener that HAS a pidfile. An
  // orphan that lost its — a previous run, a slot remap, a crashed CLI, a hand-run
  // `pnpm dev` — is invisible to the stopper, survives the bounce, and is then
  // ADOPTED by up() (200 on the port ⇒ alreadyUp), so it rides through every
  // restart serving stale code. Measured 2026-08-05 on slot 0's coach-web.
  const ORPHAN = {
    id: 'iam-api' as ServiceId,
    port: 3010,
    pid: 2703661,
    pgid: 2703660,
    command: 'node vite.js dev',
  };

  function fakeForeignProcs(found: typeof ORPHAN[], killed = true) {
    const find = vi.fn(async () => found);
    const reap = vi.fn(async (fs: typeof found) => fs.map((f) => ({ ...f, killed })));
    return { seam: { find, reap } as unknown as Runtime['foreignProcs'], find, reap };
  }

  it('B2: reaps a FOREIGN listener that holds a stack port with no pidfile', async () => {
    const { seam, reap } = fakeForeignProcs([ORPHAN]);
    const { runtime } = makeRuntime({
      serviceStopper: async () => [],
      stateDir: '/tmp/sds-synthetic',
      foreignProcs: seam,
    });
    const out = await makeStackApi(manifest, runtime).restart(['iam-api'] as ServiceId[]);

    expect(reap).toHaveBeenCalledWith([ORPHAN]);
    expect(out.reapedForeign).toEqual([{ ...ORPHAN, killed: true }]);
  });

  it('B2: surfaces a foreign SURVIVOR rather than claiming a clean bounce', async () => {
    const { seam } = fakeForeignProcs([ORPHAN], false);
    const { runtime } = makeRuntime({
      serviceStopper: async () => [],
      stateDir: '/tmp/sds-synthetic',
      foreignProcs: seam,
    });
    const out = await makeStackApi(manifest, runtime).restart(['iam-api'] as ServiceId[]);

    // up() will adopt it — never report this as a successful bounce.
    expect(out.reapedForeign?.[0]?.killed).toBe(false);
  });

  it('B2: stays SLOT-SAFE — sweeps this slot’s ports against this state dir, never host-globally', async () => {
    const { seam, find, reap } = fakeForeignProcs([]);
    const { runtime } = makeRuntime({
      serviceStopper: async () => [],
      stateDir: '/tmp/sds-synthetic-s2',
      foreignProcs: seam,
      slot: 2,
    });
    const out = await makeStackApi(manifest, runtime).restart(['iam-api'] as ServiceId[]);

    const arg = find.mock.calls[0]?.[0] as {
      stateDir: string;
      services?: ServiceId[];
      portOverrides?: Partial<Record<ServiceId, number>>;
    };
    expect(arg.stateDir).toBe('/tmp/sds-synthetic-s2');
    expect(arg.services).toEqual(['iam-api']);
    // Slot 2's OFFSET port — a host-global sweep would have hit the base 3010.
    expect(arg.portOverrides?.['iam-api' as ServiceId]).toBe(5010);
    // Nothing foreign ⇒ no kills attempted at all.
    expect(reap).not.toHaveBeenCalled();
    expect(out.reapedForeign).toEqual([]);
  });

  it('B2: skips the sweep when no foreignProcs seam is wired (facade parity)', async () => {
    const { runtime } = makeRuntime({ serviceStopper: async () => [], stateDir: '/tmp/x' });
    const out = await makeStackApi(manifest, runtime).restart(['iam-api'] as ServiceId[]);
    expect(out.reapedForeign).toBeUndefined();
  });
});

describe('StackApi.restartOnly — a per-service restart in a running slot', () => {
  const STATE = '/tmp/sds-synthetic-s8';
  const SECRET = { value: 'not-a-real-value', id: 'abc123def456', path: `${STATE}/sessions-read-secret` };

  it('stops JUST the named service (group reap, narrowed) and relaunches JUST it — no vite-clear, no auto-pull, no reset, no seed', async () => {
    const stopperCalls: { dir: string; only?: readonly string[] }[] = [];
    const clear = vi.fn(async () => ({ removed: [] }));
    const git = { fetch: vi.fn(), statusPorcelain: vi.fn(), branchShowCurrent: vi.fn() };
    const { runtime, fakes } = makeRuntime({
      serviceStopper: async (dir, only) => {
        stopperCalls.push({ dir, only });
        return [{ id: 'ads-adm-api', pid: 202, outcome: 'term' }];
      },
      stateDir: STATE,
      slot: 0,
      viteClear: { clear },
      gitRunner: git as never,
      autoPull: 'auto',
      repoDirExists: () => true,
    });
    const out = await makeStackApi(manifest, runtime).restartOnly(['ads-adm-api'] as ServiceId[]);

    expect(stopperCalls).toEqual([{ dir: STATE, only: ['ads-adm-api'] }]);
    expect(fakes.launches.map((s) => s.id)).toEqual(['ads-adm-api']);
    expect(out.survivors).toEqual([]);
    expect(out.up?.ok).toBe(true);
    // Nothing shared was touched: no cache cleared, no checkout pulled (even at slot 0), nothing delegated.
    expect(clear).not.toHaveBeenCalled();
    expect(out.up?.autoPull).toBeUndefined();
    expect(git.fetch).not.toHaveBeenCalled();
    expect(fakes.stopped).toEqual([]);
    expect(fakes.delegated).toEqual([]);
  });

  it('a reader restarted WITHOUT sessions-api still gets the slot’s EXISTING read secret — none is generated', async () => {
    const generate = vi.fn(() => SECRET);
    const existing = vi.fn(() => SECRET);
    const { runtime, fakes } = makeRuntime({
      serviceStopper: async () => [],
      stateDir: STATE,
      sessionsReadSecret: generate,
      sessionsReadSecretExisting: existing,
    });
    await makeStackApi(manifest, runtime).restartOnly(['ads-adm-api'] as ServiceId[]);

    const spec = fakes.launches[0]!;
    expect(spec.env.SESSIONS_READ_SECRET).toBe(SECRET.value);
    expect(spec.env.SAGA_STACK_SESSIONS_READ_SECRET_ID).toBe(SECRET.id);
    expect(spec.adoptEnv).toContain('SAGA_STACK_SESSIONS_READ_SECRET_ID');
    expect(existing).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
  });

  it('a slot with no read secret: the reader is relaunched without one, as it was', async () => {
    const { runtime, fakes } = makeRuntime({
      serviceStopper: async () => [],
      stateDir: STATE,
      sessionsReadSecret: () => SECRET,
      sessionsReadSecretExisting: () => undefined,
    });
    await makeStackApi(manifest, runtime).restartOnly(['ads-adm-api'] as ServiceId[]);
    expect('SESSIONS_READ_SECRET' in fakes.launches[0]!.env).toBe(false);
  });

  it('a plain up of a reader alone is unchanged: no secret without sessions-api in the launch set', async () => {
    const { runtime, fakes } = makeRuntime({ sessionsReadSecret: () => SECRET, sessionsReadSecretExisting: () => SECRET });
    await makeStackApi(manifest, runtime).up(['ads-adm-api'] as ServiceId[]);
    expect('SESSIONS_READ_SECRET' in fakes.launches[0]!.env).toBe(false);
  });

  it('the foreign sweep covers ONLY the named services’ ports at this slot', async () => {
    const find = vi.fn(async () => []);
    const reap = vi.fn(async () => []);
    const { runtime } = makeRuntime({ serviceStopper: async () => [], stateDir: STATE, slot: 8, foreignProcs: { find, reap } });
    await makeStackApi(manifest, runtime).restartOnly(['ads-adm-api'] as ServiceId[]);
    const arg = (find.mock.calls[0] as unknown[])[0] as { stateDir: string; services: ServiceId[]; portOverrides: Record<string, number> };
    expect(arg.services).toEqual(['ads-adm-api']);
    expect(arg.stateDir).toBe(STATE);
    expect(arg.portOverrides['ads-adm-api']).toBe(deriveInstance({ slot: 8 }).portOverrides['ads-adm-api']);
    expect(reap).not.toHaveBeenCalled();
  });

  it('a survivor blocks the relaunch: nothing is launched over a process that still holds the port', async () => {
    const { runtime, fakes } = makeRuntime({
      serviceStopper: async () => [{ id: 'ads-adm-api', pid: 202, outcome: 'alive' }],
      stateDir: STATE,
    });
    const out = await makeStackApi(manifest, runtime).restartOnly(['ads-adm-api'] as ServiceId[]);
    expect(out.survivors).toEqual(['ads-adm-api']);
    expect(out.up).toBeUndefined();
    expect(fakes.launches).toEqual([]);

    const foreign = { id: 'ads-adm-api', port: 5805, pid: 9, pgid: 9, command: 'node', killed: false };
    const second = makeRuntime({
      serviceStopper: async () => [],
      stateDir: STATE,
      foreignProcs: { find: async () => [foreign] as never, reap: async () => [foreign] as never },
    });
    const out2 = await makeStackApi(manifest, second.runtime).restartOnly(['ads-adm-api'] as ServiceId[]);
    expect(out2.survivors).toEqual(['ads-adm-api']);
    expect(second.fakes.launches).toEqual([]);
  });

  it('without a stopper seam it falls back to the launcher’s by-id stop — still only the named ids', async () => {
    const { runtime, fakes } = makeRuntime();
    await makeStackApi(manifest, runtime).restartOnly(['ads-adm-api'] as ServiceId[]);
    expect(fakes.stopped).toEqual(['ads-adm-api']);
    expect(fakes.launches.map((s) => s.id)).toEqual(['ads-adm-api']);
  });
});

describe('StackApi.seed — the programs projection warm-up steps', () => {
  const WARM_UP = ['programs-scope-edges-backfill', 'programs-school-mapping-snapshot'];
  const ACTIVE = new Set<ServiceId>(['iam-api', 'programs-api', 'authz-api']);
  const warmUpPlan = () => {
    const plan = composeSeedPlan({ profile: 'roster' }, ACTIVE, new Set<ServiceId>());
    return { offline: [], online: plan.online.filter((s) => WARM_UP.includes(s.id)), skipped: [] };
  };

  it('runs programs-api’s two backfills from ITS checkout, with the env programs-api gets in this slot plus the apply switch', async () => {
    const slot = deriveInstance({ slot: 8 });
    const launchContext = defaultLaunchContext({
      repoRoots: REPO_ROOTS,
      vendorDir: '/dev/vendor',
      portOverrides: slot.portOverrides,
      meshOffset: slot.meshOffset,
    });
    const { runtime, fakes } = makeRuntime({ launchContext, slot: 8, meshOffset: slot.meshOffset, repoDirExists: () => true });
    const res = await makeStackApi(manifest, runtime).seed(warmUpPlan());

    expect(res).toMatchObject({ ok: true, ran: { offline: [], online: WARM_UP }, skipped: [] });
    expect(res.warnings).toBeUndefined();
    expect(fakes.runs.map((r) => [r.command, ...r.args].join(' '))).toEqual([
      'node dist/prisma/backfill-scope-edges-cli.js',
      'node dist/prisma/backfill-school-mapping-snapshot-cli.js --consumer-ready --allow-empty',
    ]);
    for (const run of fakes.runs) {
      // programs-api's checkout (PROGRAM_HUB) — not the owner authz-api's repo.
      expect(run.cwd).toBe(`${REPO_ROOTS.PROGRAM_HUB}/apps/node/programs-api`);
      // Slot 8's OWN programs database and broker: exactly what the service was launched with.
      expect(run.env?.DATABASE_URL).toContain(`:${5432 + slot.meshOffset}/`);
      expect(run.env?.DATABASE_URL).toContain('programs');
      expect(run.env?.RABBITMQ_URL).toContain(`:${5672 + slot.meshOffset}`);
      expect(run.env?.IAM_API_URL).toBe(`http://localhost:${slot.portOverrides['iam-api']}`);
      expect(run.env?.BACKFILL_APPLY).toBe('true');
      expect(run.env?.EXEC_ENV).toBe('development');
      // Never the mock switch beside EXEC_ENV (programs-api's gate refuses to load): both keys empty.
      expect(run.env?.SAGA_LOCAL_SERVICE_IDENTITY).toBe('');
      expect(run.env?.SAGA_LOCAL_BIND_HOST).toBe('');
      expect(run.env && 'ALLOW_PROD_BACKFILL' in run.env).toBe(false);
    }
  });

  it('a checkout WITHOUT the script: the step is skipped with a message — nothing is run, nothing fails', async () => {
    const missing = 'dist/prisma/backfill-school-mapping-snapshot-cli.js';
    const { runtime, fakes } = makeRuntime({ repoDirExists: (p) => !p.endsWith(missing) });
    const res = await makeStackApi(manifest, runtime).seed(warmUpPlan());

    expect(res.ok).toBe(true);
    expect(res.ran.online).toEqual(['programs-scope-edges-backfill']);
    expect(fakes.runs).toHaveLength(1);
    expect(res.skipped).toEqual([
      {
        id: 'programs-school-mapping-snapshot',
        service: 'authz-api',
        reason: 'script-absent',
        detail: `${REPO_ROOTS.PROGRAM_HUB}/apps/node/programs-api/${missing} is not in the checkout (not built, or the checkout predates it) — step not run`,
      },
    ]);
    expect(seedNoteLines(res)).toEqual([
      `seed skipped: programs-school-mapping-snapshot — ${REPO_ROOTS.PROGRAM_HUB}/apps/node/programs-api/${missing} is not in the checkout (not built, or the checkout predates it) — step not run`,
    ]);
  });

  it('a backfill that exits non-zero does not fail the seed, and is no longer silent', async () => {
    const { runtime } = makeRuntime({
      repoDirExists: () => true,
      runner: { async run(spec: ScriptInvocation): Promise<RunResult> { return { code: spec.args.includes('--consumer-ready') ? 1 : 0 }; } },
    });
    const res = await makeStackApi(manifest, runtime).seed(warmUpPlan());
    expect(res.ok).toBe(true);
    expect(res.warnings).toEqual([{ id: 'programs-school-mapping-snapshot', code: 1 }]);
    expect(seedNoteLines(res)).toEqual(['⚠ seed step programs-school-mapping-snapshot exited 1 (non-fatal, continued)']);
  });

  it('idempotent by construction: a second run issues the same two commands and nothing else', async () => {
    const { runtime, fakes } = makeRuntime({ repoDirExists: () => true });
    const api = makeStackApi(manifest, runtime);
    await api.seed(warmUpPlan());
    await api.seed(warmUpPlan());
    expect(fakes.runs).toHaveLength(4);
    expect(fakes.runs.slice(2).map((r) => r.args)).toEqual(fakes.runs.slice(0, 2).map((r) => r.args));
    // Snapshot re-emits only: no reset, truncate or seed command is among them.
    expect(fakes.runs.every((r) => r.command === 'node' && /backfill-(scope-edges|school-mapping-snapshot)-cli\.js$/.test(r.args[0]!))).toBe(true);
  });
});

// ── slot isolation of peer URLs (docs/slots.md "Peer URLs") ─────────────────

describe('StackApi.up — slot > 0 refuses a launch that points at another slot', () => {
  const SESSIONS_CLOSURE = computeClosure(manifest, ['sessions-api'] as ServiceId[]).services;

  it("slot 8: sessions-api launches with slot 8's scheduling-api and programs-api URLs", async () => {
    const { runtime, fakes } = makeRuntime({ slot: 8, meshOffset: 8000 });
    const res = await makeStackApi(manifest, runtime).up(SESSIONS_CLOSURE);
    expect(res.ok).toBe(true);
    const sessions = fakes.launches.find((s) => s.id === 'sessions-api')!;
    expect(sessions.env.SCHEDULING_API_URL).toBe('http://localhost:11008');
    expect(sessions.env.PROGRAMS_API_URL).toBe('http://localhost:11006');
    expect(sessions.env.AUTHZ_API_URL).toBe('http://localhost:11200');
  });

  it('refuses BEFORE anything runs when the shell that ran ss exports a slot-0 peer URL', async () => {
    const { runtime, fakes } = makeRuntime({
      slot: 8,
      meshOffset: 8000,
      ambientEnv: { SCHEDULING_API_URL: 'http://localhost:3008', UNRELATED_URL: 'https://example.test' },
    });
    // ss sets SCHEDULING_API_URL for sessions-api (its value wins), so the ambient one
    // reaches only the OTHER services in the closure — still a refusal, named per service.
    await expect(makeStackApi(manifest, runtime).up(SESSIONS_CLOSURE)).rejects.toThrow(
      /refusing to launch at slot 8[\s\S]*iam-api SCHEDULING_API_URL=http:\/\/localhost:3008 → port 3008 is slot 0's scheduling-api \(inherited from the shell that ran ss\)/,
    );
    expect(fakes.launches).toEqual([]);
    expect(fakes.runs).toEqual([]); // no mesh `make up`, no prep
  });

  it('refuses a cross-slot value ss itself would set (a manifest bug), naming service and setting', async () => {
    const def = manifest.services['sessions-api'];
    const broken = {
      ...manifest,
      services: {
        ...manifest.services,
        'sessions-api': { ...def, launch: { ...def.launch, env: { ...def.launch.env, SYNTH_PEER_URL: 'http://localhost:3008' } } },
      },
    } as typeof manifest;
    const { runtime, fakes } = makeRuntime({ slot: 8, meshOffset: 8000, manifest: broken });
    await expect(makeStackApi(broken, runtime).up(SESSIONS_CLOSURE)).rejects.toThrow(
      /sessions-api SYNTH_PEER_URL=http:\/\/localhost:3008 → port 3008 is slot 0's scheduling-api\n[\s\S]*manifest bug/,
    );
    expect(fakes.launches).toEqual([]);
  });

  it('slot 0 is never refused (the guard is a slot > 0 check)', async () => {
    const { runtime } = makeRuntime({ ambientEnv: { SCHEDULING_API_URL: 'http://localhost:11008' } });
    const res = await makeStackApi(manifest, runtime).up(SESSIONS_CLOSURE);
    expect(res.ok).toBe(true);
  });
});
