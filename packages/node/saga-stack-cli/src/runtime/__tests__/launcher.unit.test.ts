/**
 * Native ServiceLauncher seam — contract + real-launcher logic (plan §7.2 M4).
 *
 * The launcher is the seam M4's `stack up --only` tests replace to assert the
 * topo-wave launch order/env WITHOUT spawning. This suite pins (a) the fake
 * contract and (b) `makeRealLauncher`'s OWN logic — already-up short-circuit,
 * spawn+pid-file+poll-until-healthy, poll-timeout, and the stopServices down path
 * — all with injected fakes, so NO real process/fs/network is touched.
 */

import { describe, expect, it, vi } from 'vitest';
import { contractFilePath, downCommand, makeRealLauncher, pidFilePath, stopServices } from '../launcher.js';

// Mock node:child_process so the DEFAULT SpawnFn's options can be pinned (the
// injectable `deps.spawn` seam sits ABOVE the `detached: true` flag, so only a
// module mock can observe it). Every other test in this file injects its own
// fake spawn, so the mock is inert there.
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn: spawnMock }));
import type {
  ChildLike,
  LaunchResult,
  LaunchSpec,
  ServiceLauncher,
  SpawnFn,
  StopServicesDeps,
} from '../launcher.js';
import type { HealthProber, ProbeResult } from '../health.js';

const STATE = '/tmp/test-state';

/** A prober that returns canned results in sequence, then repeats the last. */
function seqProber(results: boolean[]): { prober: HealthProber; calls: string[] } {
  const calls: string[] = [];
  let i = 0;
  const prober: HealthProber = {
    async probe(url: string): Promise<ProbeResult> {
      calls.push(url);
      const ok = results[Math.min(i, results.length - 1)] ?? false;
      i += 1;
      return ok ? { ok: true, status: 200 } : { ok: false };
    },
  };
  return { prober, calls };
}

/** A fake spawn returning a child with a fixed pid; records the call. */
function fakeSpawn(pid: number | undefined): { spawn: SpawnFn; calls: Parameters<SpawnFn>[] } {
  const calls: Parameters<SpawnFn>[] = [];
  const spawn: SpawnFn = (command, args, opts) => {
    calls.push([command, args, opts]);
    const child: ChildLike = { pid, unref: () => {}, on: () => {} };
    return child;
  };
  return { spawn, calls };
}

const SPEC: LaunchSpec = {
  id: 'iam-api',
  cwd: '/repo/iam-api',
  command: 'pnpm',
  args: ['dev'],
  env: { PORT: '3010', AUTH_DEVUSERID: 'beef' },
  healthUrl: 'http://localhost:3010/health',
};

describe('ServiceLauncher contract (fake)', () => {
  it('records each LaunchSpec and returns the canned result', async () => {
    const specs: LaunchSpec[] = [];
    const fake: ServiceLauncher = {
      async launch(spec): Promise<LaunchResult> {
        specs.push(spec);
        return { id: spec.id, ok: true, pid: 999 };
      },
      async stopServices(ids) {
        return ids.map((id) => ({ id, stopped: true }));
      },
    };
    const res = await fake.launch(SPEC);
    expect(res).toEqual({ id: 'iam-api', ok: true, pid: 999 });
    expect(specs[0]).toEqual(SPEC);
  });
});

describe('makeRealLauncher.launch', () => {
  it('short-circuits to alreadyUp when the first probe is healthy (no spawn)', async () => {
    const { prober } = seqProber([true]);
    const { spawn, calls } = fakeSpawn(123);
    const ensureDir = vi.fn();
    const launcher = makeRealLauncher({ stateDir: STATE, prober, spawn, ensureDir });

    const res = await launcher.launch(SPEC);

    expect(res).toEqual({ id: 'iam-api', ok: true, alreadyUp: true, adoptedForeign: true });
    expect(calls).toHaveLength(0); // never spawned
    expect(ensureDir).not.toHaveBeenCalled();
  });

  it('spawns detached, writes the pid file, and polls until healthy', async () => {
    // down, down, then up on the 2nd poll.
    const { prober } = seqProber([false, false, true]);
    const { spawn, calls } = fakeSpawn(4242);
    const writePid = vi.fn();
    const openLog = vi.fn(() => 'ignore' as const);
    const ensureDir = vi.fn();
    const sleep = vi.fn(async () => {});
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn,
      writePid,
      openLog,
      ensureDir,
      sleep,
    });

    const res = await launcher.launch(SPEC);

    expect(res).toEqual({ id: 'iam-api', ok: true, pid: 4242 });
    expect(calls).toHaveLength(1);
    const [command, args, opts] = calls[0];
    expect(command).toBe('pnpm');
    expect(args).toEqual(['dev']);
    expect(opts.cwd).toBe('/repo/iam-api');
    expect(opts.env).toEqual({ PORT: '3010', AUTH_DEVUSERID: 'beef' });
    expect(writePid).toHaveBeenCalledWith(pidFilePath(STATE, 'iam-api'), 4242);
    expect(ensureDir).toHaveBeenCalledWith(STATE);
  });

  it('returns ok:false after the poll window elapses', async () => {
    const { prober, calls } = seqProber([false]); // never healthy
    const { spawn } = fakeSpawn(7);
    const sleep = vi.fn(async () => {});
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn,
      pollAttempts: 3,
      sleep,
      writePid: () => {},
      openLog: () => 'ignore',
      ensureDir: () => {},
    });

    const res = await launcher.launch(SPEC);

    expect(res).toEqual({ id: 'iam-api', ok: false, pid: 7 });
    // 1 initial probe + 3 poll probes.
    expect(calls).toHaveLength(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it('folds a synchronous spawn failure into ok:false', async () => {
    const { prober } = seqProber([false]);
    const spawn: SpawnFn = () => {
      throw new Error('ENOENT');
    };
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn,
      ensureDir: () => {},
      openLog: () => 'ignore',
    });

    const res = await launcher.launch(SPEC);
    expect(res).toEqual({ id: 'iam-api', ok: false });
  });

  it('DEFAULT spawn pins detached:true (own pgid — the group-kill contract, saga-ed/soa#249)', async () => {
    // No `deps.spawn` ⇒ the default node:child_process wrapper runs (mocked above).
    // `detached: true` is LOAD-BEARING: it makes the child a process-group LEADER
    // whose pgid == the recorded pid, which is what lets `stopServices(stateDir)`
    // reap the whole `pnpm dev → tsup --watch → node dist` subtree via kill(-pid).
    spawnMock.mockReset();
    spawnMock.mockReturnValue({ pid: 4242, unref: () => {}, on: () => {} });
    const { prober } = seqProber([false, true]);
    const writePid = vi.fn();
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      writePid,
      openLog: () => 'ignore',
      ensureDir: () => {},
      sleep: async () => {},
    });

    const res = await launcher.launch(SPEC);

    expect(res).toEqual({ id: 'iam-api', ok: true, pid: 4242 });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [command, args, opts] = spawnMock.mock.calls[0] as [
      string,
      string[],
      { cwd: string; env: Record<string, string>; detached: boolean; stdio: unknown[] },
    ];
    expect(command).toBe('pnpm');
    expect(args).toEqual(['dev']);
    expect(opts.cwd).toBe('/repo/iam-api');
    expect(opts.detached).toBe(true); // ← the pin: revert ⇒ this fails
    expect(opts.stdio).toEqual(['ignore', 'ignore', 'ignore']);
    // Parent env first, per-service launch env wins.
    expect(opts.env.PORT).toBe('3010');
    expect(opts.env.AUTH_DEVUSERID).toBe('beef');
    // The pid recorded IS the group leader's pid (pid == pgid under detached).
    expect(writePid).toHaveBeenCalledWith(pidFilePath(STATE, 'iam-api'), 4242);
  });
});

describe('makeRealLauncher.launch adopt-contract guard (soa#305)', () => {
  // iam-api's spec carries adoptEnv:['JWT_ISSUER'] — the key whose stamp coach-api
  // validates. A stale iam launched by an older CLI (no stamp / a different iss)
  // still 200s on /health but mints a token every consumer 401s; the guard refuses
  // to ADOPT such a process instead of silently serving its drifted contract.
  const GUARDED: LaunchSpec = {
    ...SPEC,
    env: { PORT: '3010', JWT_ISSUER: 'https://iam.wootdev.com' },
    adoptEnv: ['JWT_ISSUER'],
  };
  const FINGERPRINT = JSON.stringify({ JWT_ISSUER: 'https://iam.wootdev.com' });

  it('flags an UNGUARDED already-up process as adoptedForeign when it has no pidfile (soa#329)', async () => {
    // A foreign process (another CLI/terminal launched it) 200s on /health and gets
    // adopted — but its env is unverifiable, which silently voids `down`'s relaunch
    // guarantee across lane/tunnel transitions. The flag is the caller's cue to WARN.
    const { prober } = seqProber([true]);
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn: fakeSpawn(1).spawn,
      readPid: () => null, // no pidfile in this slot's state dir ⇒ foreign
    });
    const res = await launcher.launch(SPEC); // no adoptEnv — unguarded service
    expect(res).toMatchObject({ ok: true, alreadyUp: true, adoptedForeign: true });
  });

  it('does NOT flag adoption when OUR pidfile exists (a normal idempotent re-run)', async () => {
    const { prober } = seqProber([true]);
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn: fakeSpawn(1).spawn,
      readPid: () => '4242', // this CLI's own pidfile
    });
    const res = await launcher.launch(SPEC);
    expect(res.alreadyUp).toBe(true);
    expect(res.adoptedForeign).toBeUndefined();
  });

  it('refuses to adopt an already-up process with NO recorded contract fingerprint', async () => {
    const { prober } = seqProber([true]); // already up
    const { spawn, calls } = fakeSpawn(1);
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn,
      readContract: () => null, // launched by a build that wrote no fingerprint
    });

    const res = await launcher.launch(GUARDED);

    expect(res.ok).toBe(false);
    expect(res.alreadyUp).toBeUndefined(); // NOT adopted
    expect(res.reason).toMatch(/contract/);
    expect(calls).toHaveLength(0); // did not spawn (port is held) — a loud fail
  });

  it('refuses to adopt when the recorded fingerprint DISAGREES (drifted issuer)', async () => {
    const { prober } = seqProber([true]);
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn: fakeSpawn(1).spawn,
      readContract: () => JSON.stringify({ JWT_ISSUER: 'https://iam.saga.org' }),
    });

    const res = await launcher.launch(GUARDED);

    expect(res.ok).toBe(false);
    expect(res.reason).toContain('iam.saga.org');
  });

  it('a refused adoption says exactly what to run (the one-time refusal after upgrading ss)', async () => {
    for (const [dir, cmd] of [
      ['/tmp/sds-synthetic', 'ss stack down'],
      ['/tmp/sds-synthetic-s3', 'ss stack down --slot 3'],
      ['/tmp/test-state', 'ss stack down --state-dir /tmp/test-state'],
    ] as const) {
      const { prober } = seqProber([true]);
      const res = await makeRealLauncher({ stateDir: dir, prober, readContract: () => null }).launch(GUARDED);
      expect(res.ok).toBe(false);
      expect(res.reason).toContain(`Run \`${cmd}\`, then re-run this command`);
      expect(res.reason).toContain('Right after upgrading ss');
    }
    expect(downCommand('/tmp/sds-synthetic-s12/')).toBe('ss stack down --slot 12');
  });

  it('adopts when the recorded fingerprint MATCHES what we would stamp', async () => {
    const { prober } = seqProber([true]);
    const readContract = vi.fn(() => FINGERPRINT);
    const launcher = makeRealLauncher({ stateDir: STATE, prober, readContract });

    const res = await launcher.launch(GUARDED);

    expect(res).toEqual({ id: 'iam-api', ok: true, alreadyUp: true });
    expect(readContract).toHaveBeenCalledWith(contractFilePath(STATE, 'iam-api'));
  });

  it('records the contract fingerprint when it spawns a guarded service', async () => {
    const { prober } = seqProber([false, true]); // not up ⇒ spawn, then healthy
    const writeContract = vi.fn();
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn: fakeSpawn(4242).spawn,
      writeContract,
      writePid: () => {},
      openLog: () => 'ignore',
      ensureDir: () => {},
      sleep: async () => {},
    });

    await launcher.launch(GUARDED);

    expect(writeContract).toHaveBeenCalledWith(contractFilePath(STATE, 'iam-api'), FINGERPRINT);
  });

  // saga-dash's guard (soa#328): DASH_CONFIG_LOCAL_JSON is injected only in
  // tunnel / slot > 0 modes, so a MODE SWITCH shows up as the key present in one
  // fingerprint and ABSENT (omitted, not '') from the other. The stale env
  // SHADOWS the corrected static file in a new-enough dash, so adoption across
  // the switch must be refused.
  it('refuses to adopt across a mode switch: guarded key now ABSENT, stamp has it (tunnel → slot-0 dash)', async () => {
    const { prober } = seqProber([true]); // old tunnel dash still healthy on :8900
    const { spawn, calls } = fakeSpawn(1);
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn,
      // stamped by the earlier `up --tunnel`.
      readContract: () =>
        JSON.stringify({ DASH_CONFIG_LOCAL_JSON: '{"localDefaults":{"iam":{"type":"url","url":"https://iam.m.vms.wootdev.com"}}}' }),
    });

    const res = await launcher.launch({
      ...SPEC,
      id: 'saga-dash',
      // plain slot-0 `up`: no injection ⇒ expected fingerprint omits the key ({}).
      env: { PORT: '8900' },
      adoptEnv: ['DASH_CONFIG_LOCAL_JSON'],
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/contract/);
    expect(calls).toHaveLength(0); // loud fail, never a silent stale adoption
  });

  it('adopts a same-mode re-run when the guarded key is absent on BOTH sides (slot-0 → slot-0 dash)', async () => {
    const { prober } = seqProber([true]);
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      readContract: () => JSON.stringify({}), // stamped by a slot-0 non-tunnel spawn
    });

    const res = await launcher.launch({
      ...SPEC,
      id: 'saga-dash',
      env: { PORT: '8900' },
      adoptEnv: ['DASH_CONFIG_LOCAL_JSON'],
    });

    expect(res).toEqual({ id: 'saga-dash', ok: true, alreadyUp: true });
  });

  // coach-web's guard (soa#336): its PUBLIC_* map is INLINED at vite-dev start
  // (launch env > .env.local > .env), so an adopted vite serves the hosts it
  // started with forever — the only correct handling of a mode-mismatched
  // frontend is refuse-or-relaunch, never adopt. Two of the four guarded keys
  // are tunnel-ONLY (PUBLIC_LOGIN_URL / PUBLIC_DASHBOARD_URL): absent from a
  // plain launch env, they're OMITTED from a plain fingerprint but PRESENT in a
  // tunnel one — that presence asymmetry alone mismatches in both directions.
  const COACH_ADOPT = [
    'PUBLIC_COACH_API_URL',
    'PUBLIC_IAM_API_URL',
    'PUBLIC_LOGIN_URL',
    'PUBLIC_DASHBOARD_URL',
    'PUBLIC_PROGRAMS_API_URL',
  ];
  // Plain slot-0 launch env: the three boot-critical keys (manifest launch.env).
  const COACH_PLAIN_ENV = {
    PUBLIC_COACH_API_URL: 'http://localhost:6105',
    PUBLIC_IAM_API_URL: 'http://localhost:3010',
    PUBLIC_PROGRAMS_API_URL: 'http://localhost:3006',
  };
  // Tunnel launch env: all five, rewritten to the public hosts (tunnelOverlay()).
  const COACH_TUNNEL_ENV = {
    PUBLIC_COACH_API_URL: 'https://coach-api.sk.vms.wootdev.com',
    PUBLIC_IAM_API_URL: 'https://iam.sk.vms.wootdev.com',
    PUBLIC_LOGIN_URL: 'https://iam.sk.vms.wootdev.com',
    PUBLIC_DASHBOARD_URL: 'https://dash.sk.vms.wootdev.com',
    PUBLIC_PROGRAMS_API_URL: 'https://programs.sk.vms.wootdev.com',
  };

  it('refuses to adopt a TUNNEL-leftover coach-web on a plain run (the 2026-07-16 slot-0 incident)', async () => {
    const { prober } = seqProber([true]); // the leftover vite still 200s on :8800
    const { spawn, calls } = fakeSpawn(1);
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn,
      readContract: () => JSON.stringify(COACH_TUNNEL_ENV), // stamped by `develop --tunnel`
    });

    const res = await launcher.launch({
      ...SPEC,
      id: 'coach-web',
      env: COACH_PLAIN_ENV, // plain `develop coach`
      adoptEnv: COACH_ADOPT,
    });

    // Pre-#336 this was a silent adoption → browser whoami dialed the dead
    // tunnel iam → the misleading soa#300 503. Now: loud refusal, no spawn.
    expect(res.ok).toBe(false);
    expect(res.alreadyUp).toBeUndefined();
    expect(res.reason).toMatch(/contract/);
    expect(calls).toHaveLength(0);
  });

  it('refuses the REVERSE switch: plain-stamped coach-web vs a tunnel run (presence asymmetry)', async () => {
    const { prober } = seqProber([true]);
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn: fakeSpawn(1).spawn,
      // A plain spawn's stamp OMITS the tunnel-only keys — even if the two
      // boot-critical values somehow agreed, present-vs-omitted still refuses.
      readContract: () => JSON.stringify(COACH_PLAIN_ENV),
    });

    const res = await launcher.launch({
      ...SPEC,
      id: 'coach-web',
      env: COACH_TUNNEL_ENV,
      adoptEnv: COACH_ADOPT,
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/contract/);
  });

  it('adopts a same-mode coach-web re-run (plain → plain: tunnel-only keys omitted on BOTH sides)', async () => {
    const { prober } = seqProber([true]);
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      readContract: () => JSON.stringify(COACH_PLAIN_ENV),
    });

    const res = await launcher.launch({
      ...SPEC,
      id: 'coach-web',
      env: COACH_PLAIN_ENV,
      adoptEnv: COACH_ADOPT,
    });

    expect(res).toEqual({ id: 'coach-web', ok: true, alreadyUp: true });
  });

  it('refuses a PRE-coach#329 coach-web on a plain re-run (plain → plain, no mode change)', async () => {
    // The regression the fifth key exists for. A vite started before
    // PUBLIC_PROGRAMS_API_URL was injected has the .env default
    // (https://programs-api.wootdev.com) INLINED into its bundle, and no on-disk
    // write can reach it. Its stamp is the four-key shape below. Without
    // PUBLIC_PROGRAMS_API_URL in adoptEnv the expected fingerprint would pick the
    // same four keys with the same values — byte-identical — so the launcher
    // would adopt it, `ss stack status` would read 14/14, and the browser would
    // still dial deployed programs-api. Same mode both sides: the other four keys
    // are provably incapable of catching this.
    const { prober } = seqProber([true]);
    const { spawn, calls } = fakeSpawn(1);
    const preFixStamp = {
      PUBLIC_COACH_API_URL: 'http://localhost:6105',
      PUBLIC_IAM_API_URL: 'http://localhost:3010',
    };
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn,
      readContract: () => JSON.stringify(preFixStamp),
    });

    const res = await launcher.launch({
      ...SPEC,
      id: 'coach-web',
      env: COACH_PLAIN_ENV,
      adoptEnv: COACH_ADOPT,
    });

    expect(res.ok).toBe(false);
    expect(res.alreadyUp).toBeUndefined();
    expect(res.reason).toMatch(/contract/);
    // Refuse, don't restart: no spawn and no kill — the operator stops it and re-runs.
    expect(calls).toHaveLength(0);
  });

  it("refuses a tunnel-leftover iam-api whose JWT_ISSUER alone would MATCH (soa#336's finding A)", async () => {
    // The widened iam guard: JWT_ISSUER is lane-independent, so the old
    // single-key fingerprint was byte-identical across modes and a tunnel
    // leftover was silently adopted. The tunnel-rewritten browser-plane trio
    // (CORS_ORIGIN / MAIL_FRONTEND_BASE_URL / tunnel-only
    // AUTH_SESSIONCOOKIEDOMAIN) now makes the modes distinguishable.
    const IAM_ADOPT = [
      'JWT_ISSUER',
      'CORS_ORIGIN',
      'MAIL_FRONTEND_BASE_URL',
      'AUTH_SESSIONCOOKIEDOMAIN',
    ];
    const { prober } = seqProber([true]);
    const { spawn, calls } = fakeSpawn(1);
    const launcher = makeRealLauncher({
      stateDir: STATE,
      prober,
      spawn,
      // Stamped by the earlier `stack tunnel`: same issuer, tunnel browser plane.
      readContract: () =>
        JSON.stringify({
          JWT_ISSUER: 'https://iam.wootdev.com',
          CORS_ORIGIN:
            'http://localhost:8900,http://localhost:6210,https://dash.sk.vms.wootdev.com,https://connect.sk.vms.wootdev.com',
          MAIL_FRONTEND_BASE_URL: 'https://iam.sk.vms.wootdev.com/demo',
          AUTH_SESSIONCOOKIEDOMAIN: '.sk.vms.wootdev.com',
        }),
    });

    const res = await launcher.launch({
      ...SPEC,
      env: {
        // plain-mode launch env: SAME issuer, localhost browser plane, no cookie domain.
        JWT_ISSUER: 'https://iam.wootdev.com',
        CORS_ORIGIN: 'http://localhost:8900,http://localhost:6210,http://localhost:8800',
        MAIL_FRONTEND_BASE_URL: 'http://localhost:3010/demo',
      },
      adoptEnv: IAM_ADOPT,
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/contract/);
    expect(calls).toHaveLength(0);
  });

  it('leaves an UNguarded service (no adoptEnv) adopted unconditionally', async () => {
    const { prober } = seqProber([true]);
    const readContract = vi.fn(() => null);
    const launcher = makeRealLauncher({ stateDir: STATE, prober, readContract });

    const res = await launcher.launch(SPEC); // no adoptEnv

    expect(res).toEqual({ id: 'iam-api', ok: true, alreadyUp: true, adoptedForeign: true });
    expect(readContract).not.toHaveBeenCalled(); // guard never consulted
  });
});

describe('makeRealLauncher.stopServices', () => {
  it('kills the pid from each pid file; clean no-op when absent', async () => {
    const killed: number[] = [];
    const pids: Record<string, string> = {
      [pidFilePath(STATE, 'iam-api')]: '4242\n',
      // sis-api has no pid file
    };
    const launcher = makeRealLauncher({
      stateDir: STATE,
      readPid: (path) => pids[path] ?? null,
      kill: (pid) => killed.push(pid),
    });

    const res = await launcher.stopServices(['iam-api', 'sis-api']);

    expect(res).toEqual([
      { id: 'iam-api', stopped: true, pid: 4242 },
      { id: 'sis-api', stopped: false },
    ]);
    expect(killed).toEqual([4242]);
  });

  it('treats an already-dead process (kill throws) as a clean stop:false', async () => {
    const launcher = makeRealLauncher({
      stateDir: STATE,
      readPid: () => '99\n',
      kill: () => {
        throw new Error('ESRCH');
      },
    });
    const res = await launcher.stopServices(['iam-api']);
    expect(res).toEqual([{ id: 'iam-api', stopped: false, pid: 99 }]);
  });
});

// ── native slot-safe stopServices(stateDir) — M7 Phase 3 ─────────────────────
//
// The pidfile-enumeration teardown that `down --slot N` drives. These pin its
// slot-safety (kills ONLY the given dir's recorded pids) and the SIGTERM→grace→
// SIGKILL escalation, all with a fake fs of pidfiles + a fake killer — no real
// process/fs is touched.

/**
 * A fake fs of pidfiles + a fake process table. `tree` maps a state dir to its
 * `{ serviceId → pid }`. `stubborn` pids survive SIGTERM (need SIGKILL); `unkillable`
 * pids survive even SIGKILL (an under-kill); `dead` pids are already gone before the
 * teardown starts.
 *
 * NB the fake `kill` is invoked with the NEGATIVE (process-group) pid — that is the
 * group-kill contract `stopServices` must honour — so the harness normalises with
 * `Math.abs` against the positive process table. `isAlive` is called with the
 * positive recorded pid (the group negation is the default probe's concern).
 */
function stopHarness(
  tree: Record<string, Record<string, number>>,
  opts: {
    stubborn?: number[];
    unkillable?: number[];
    dead?: number[];
    extraFiles?: Record<string, string[]>;
  } = {},
): { deps: StopServicesDeps; signals: Array<{ pid: number; signal: string }>; removed: string[]; alive: Set<number> } {
  const raw: Record<string, string> = {}; // pidfile path → contents
  const entries: Record<string, string[]> = {}; // dir → filenames
  const alive = new Set<number>();
  for (const [dir, svcs] of Object.entries(tree)) {
    entries[dir] = [...(opts.extraFiles?.[dir] ?? [])];
    for (const [id, pid] of Object.entries(svcs)) {
      entries[dir].push(`${id}.pid`);
      raw[pidFilePath(dir, id)] = `${pid}\n`;
      alive.add(pid);
    }
  }
  for (const d of opts.dead ?? []) alive.delete(d);
  const stubborn = new Set(opts.stubborn ?? []);
  const unkillable = new Set(opts.unkillable ?? []);

  const signals: Array<{ pid: number; signal: string }> = [];
  const removed: string[] = [];
  const deps: StopServicesDeps = {
    listDir: (dir) => entries[dir] ?? [],
    readPid: (path) => (path in raw ? raw[path] : null),
    removePid: (path) => {
      removed.push(path);
      delete raw[path];
    },
    kill: (pid, signal) => {
      signals.push({ pid, signal }); // pid is NEGATIVE — the process group.
      const bare = Math.abs(pid);
      if (signal === 'SIGTERM' && !stubborn.has(bare) && !unkillable.has(bare)) alive.delete(bare);
      if (signal === 'SIGKILL' && !unkillable.has(bare)) alive.delete(bare);
    },
    isAlive: (pid) => alive.has(pid),
    sleep: async () => {},
    graceMs: 100,
    pollIntervalMs: 50, // ⇒ 2 liveness polls per service
  };
  return { deps, signals, removed, alive };
}

const S0 = '/tmp/sds-synthetic';
const S1 = '/tmp/sds-synthetic-s1';

describe('stopServices(stateDir) — native slot-safe teardown', () => {
  it('SIGTERMs the GROUP of EXACTLY the given dir\'s pids and unlinks them — never another slot\'s', async () => {
    const { deps, signals, removed } = stopHarness({
      // slot 0 is live and MUST NOT be touched by a slot-1 teardown.
      [S0]: { 'iam-api': 100, 'sis-api': 101 },
      [S1]: { 'iam-api': 200, 'programs-api': 201 },
    });

    const res = await stopServices(S1, deps);

    // The signal target is the process GROUP (negative pid), reaching the watcher +
    // port-holding grandchild — not just the leader. Only slot 1's groups were
    // signalled; slot 0's (100/101, i.e. -100/-101) never appear.
    expect(signals.map((s) => s.pid).sort((a, b) => a - b)).toEqual([-201, -200]);
    expect(signals.every((s) => s.signal === 'SIGTERM')).toBe(true);
    // Only slot 1's pidfiles were unlinked.
    expect(removed.sort()).toEqual([pidFilePath(S1, 'iam-api'), pidFilePath(S1, 'programs-api')]);
    expect(res).toEqual([
      { id: 'iam-api', pid: 200, outcome: 'term' },
      { id: 'programs-api', pid: 201, outcome: 'term' },
    ]);
  });

  it('`only`: stops JUST the named services — every other pidfile in the dir is not read, signalled or removed', async () => {
    const { deps, signals, removed, alive } = stopHarness({
      [S0]: { 'ads-adm-api': 100 },
      [S1]: { 'iam-api': 200, 'programs-api': 201, 'ads-adm-api': 202, 'sessions-api': 203 },
    });
    const read: string[] = [];
    const readPid = deps.readPid!;
    deps.readPid = (path) => {
      read.push(path);
      return readPid(path);
    };

    const res = await stopServices(S1, { ...deps, only: ['ads-adm-api'] });

    expect(signals).toEqual([{ pid: -202, signal: 'SIGTERM' }]);
    expect(removed).toEqual([pidFilePath(S1, 'ads-adm-api')]);
    expect(read).toEqual([pidFilePath(S1, 'ads-adm-api')]);
    expect(res).toEqual([{ id: 'ads-adm-api', pid: 202, outcome: 'term' }]);
    // The slot's other services, and slot 0's same-named one, are still running.
    expect([...alive].sort()).toEqual([100, 200, 201, 203]);

    // A named service with no pidfile is simply absent from the result; an empty list stops nothing.
    expect(await stopServices(S1, { ...deps, only: ['rtsm-api'] })).toEqual([]);
    expect(await stopServices(S1, { ...deps, only: [] })).toEqual([]);
    expect(signals).toHaveLength(1);
  });

  it('escalates to a GROUP SIGKILL when a process outlives the grace window', async () => {
    const { deps, signals } = stopHarness({ [S1]: { 'rtsm-api': 300 } }, { stubborn: [300] });

    const res = await stopServices(S1, deps);

    // Both signals target the group (-300), not the bare leader.
    expect(signals).toEqual([
      { pid: -300, signal: 'SIGTERM' },
      { pid: -300, signal: 'SIGKILL' },
    ]);
    expect(res).toEqual([{ id: 'rtsm-api', pid: 300, outcome: 'kill' }]);
  });

  it('reports `alive` (leak) when a process survives BOTH SIGTERM and SIGKILL — keeps the pidfile', async () => {
    const { deps, signals, removed } = stopHarness(
      { [S1]: { 'rtsm-api': 300 } },
      { unkillable: [300] },
    );

    const res = await stopServices(S1, deps);

    // Escalated all the way and STILL alive on the final re-check ⇒ under-kill.
    expect(signals).toEqual([
      { pid: -300, signal: 'SIGTERM' },
      { pid: -300, signal: 'SIGKILL' },
    ]);
    // The pidfile is KEPT so the leak is visible and a re-run retries.
    expect(removed).toEqual([]);
    expect(res).toEqual([{ id: 'rtsm-api', pid: 300, outcome: 'alive' }]);
  });

  it('falls back to the bare pid when the group signal throws ESRCH (not a group leader)', async () => {
    const targets: number[] = [];
    const deps: StopServicesDeps = {
      listDir: (dir) => (dir === S1 ? ['iam-api.pid'] : []),
      readPid: () => '700\n',
      isAlive: (() => {
        // alive for the initial check, then gone on the first grace poll (the bare-pid
        // fallback SIGTERM landed) ⇒ a graceful `term`, no SIGKILL.
        let calls = 0;
        return () => {
          calls += 1;
          return calls <= 1;
        };
      })(),
      kill: (pid, _signal) => {
        targets.push(pid);
        if (pid < 0) {
          const err = new Error('ESRCH') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err; // group is gone / pid was never a group leader
        }
        // positive-pid fallback lands
      },
      removePid: () => {},
      sleep: async () => {},
      graceMs: 100,
      pollIntervalMs: 50,
    };

    const res = await stopServices(S1, deps);

    // Tried the group first (-700), then degraded to the bare pid (700).
    expect(targets).toEqual([-700, 700]);
    expect(res).toEqual([{ id: 'iam-api', pid: 700, outcome: 'term' }]);
  });

  it('tolerates a stale pidfile (process already dead) — no signal, unlinks it', async () => {
    const { deps, signals, removed } = stopHarness({ [S1]: { 'iam-api': 400 } }, { dead: [400] });

    const res = await stopServices(S1, deps);

    expect(signals).toEqual([]); // never signalled a dead pid
    expect(removed).toEqual([pidFilePath(S1, 'iam-api')]);
    expect(res).toEqual([{ id: 'iam-api', pid: 400, outcome: 'stale' }]);
  });

  it('tolerates an unparseable pidfile and an absent state dir', async () => {
    const deps: StopServicesDeps = {
      listDir: (dir) => (dir === S1 ? ['iam-api.pid'] : []),
      readPid: () => 'not-a-pid\n',
      kill: () => {
        throw new Error('should not be called');
      },
      isAlive: () => true,
      removePid: () => {},
      sleep: async () => {},
    };

    expect(await stopServices(S1, deps)).toEqual([{ id: 'iam-api', outcome: 'stale' }]);
    // absent dir ⇒ nothing to do.
    expect(await stopServices('/tmp/does-not-exist', deps)).toEqual([]);
  });

  it('ignores non-.pid files under the state dir (logs etc.)', async () => {
    const { deps, signals } = stopHarness(
      { [S1]: { 'iam-api': 500 } },
      { extraFiles: { [S1]: ['iam-api.log', 'notes.txt'] } },
    );

    const res = await stopServices(S1, deps);

    expect(signals).toEqual([{ pid: -500, signal: 'SIGTERM' }]);
    expect(res).toEqual([{ id: 'iam-api', pid: 500, outcome: 'term' }]);
  });
});
