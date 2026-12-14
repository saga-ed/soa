/**
 * `stack run-job` / `stack jobs` (soa#605) through the real oclif parse, every
 * seam faked: nothing is spawned, fetched, or read from /tmp.
 *
 * The parity test launches the stack (fake launcher) and runs the job (fake job
 * runner) in the SAME slot, then compares what each process was handed.
 */

import { resolve } from 'node:path';
import { Config } from '@oclif/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installCoreSeams } from '../../../__tests__/helpers/seams.js';
import { spySetStore } from '../../../__tests__/helpers/set-fakes.js';
import { BaseCommand } from '../../../base-command.js';
import { deriveInstance } from '../../../core/derive-instance.js';
import type { ServiceId } from '../../../core/manifest/index.js';
import { READ_SECRET_ID_KEY } from '../../../core/sessions-read-secret.js';
import type { ProvenanceRow } from '../../../core/provenance.js';
import type { GitRunner, LaunchSpec, ProbeResult } from '../../../runtime/index.js';
import type { JobInvocation } from '../../../runtime/job-runner.js';
import type { TunnelState } from '../../../runtime/tunnel-state.js';
import StackJobs from '../jobs.js';
import StackRunJob from '../run-job.js';
import StackUp from '../up.js';

const PKG_ROOT = process.cwd();
const SOA_ROOT = resolve(PKG_ROOT, '..', '..', '..');
const WS = ['--soa', SOA_ROOT, '--dev', '/fixed/dev'];
const KEY = 'SAGA_LOCAL_SERVICE_IDENTITY';
const SENTINEL = 'c0ffee'.repeat(10) + 'beef';
const SECRET_ID = 'abc123def456';
const SWEEP = ['ads-adm-api', 'attendance-sweep'];
const SDS_DIR = '/fixed/dev/student-data-system/apps/node/ads-adm-api';

type Proto = Record<string, (...a: never[]) => unknown>;
const proto = BaseCommand.prototype as unknown as Proto;

let config: Config;
let launches: LaunchSpec[];
let printed: string[];
let jobRuns: JobInvocation[];
/** Exit codes the fake job returns, in order (last one repeats). */
let jobCodes: number[];
let down: Set<string>;
let frpc: boolean;
let secretAsked: { stateDir: string; create: boolean | undefined }[];
let secretPresent: boolean;
let missingPaths: Set<string>;
let provenance: Partial<ProvenanceRow>;
let interrupt: AbortController;
let active: number;
let maxActive: number;
/** Called at the end of each fake run (the `--every` tests interrupt from here). */
let afterRun: (n: number) => void;

const exitCode = (err: unknown): number | undefined => (err as { oclif?: { exit?: number } }).oclif?.exit;
const out = (): string => printed.join('\n');

beforeEach(async () => {
  config = await Config.load(PKG_ROOT);
  printed = [];
  jobRuns = [];
  jobCodes = [0];
  down = new Set();
  frpc = false;
  secretAsked = [];
  secretPresent = true;
  missingPaths = new Set();
  provenance = { verdict: 'ok' };
  interrupt = new AbortController();
  active = 0;
  maxActive = 0;
  afterRun = () => {};
  launches = installCoreSeams({ pidBase: 9000, prepFresh: true }).launches;

  vi.spyOn(proto, 'getProber').mockReturnValue({
    async probe(url: string): Promise<ProbeResult> {
      const port = Number(new URL(url).port);
      return { ok: ![...down].some((id) => portOf(id as ServiceId) === port), status: 200 };
    },
  });
  vi.spyOn(proto, 'getRepoDirCheck').mockReturnValue((p: string) => !missingPaths.has(p) && !p.includes('rtsm-fleet-s'));
  vi.spyOn(proto, 'getSlotSecretStore').mockReturnValue(((stateDir: string, opts?: { create?: boolean }) => {
    secretAsked.push({ stateDir, create: opts?.create });
    return secretPresent ? { value: SENTINEL, id: SECRET_ID, path: `${stateDir}/sessions-read-secret` } : undefined;
  }) as never);
  const tunnelState: TunnelState = { live: () => frpc, mockLaunched: () => [], contract: () => null };
  vi.spyOn(proto, 'getTunnelState').mockReturnValue(tunnelState);
  vi.spyOn(proto, 'getSlotFleetGen').mockReturnValue((() => null) as never);
  vi.spyOn(proto, 'getProvenance').mockReturnValue({
    async assess(opts: { services?: ServiceId[]; expectedRoots: Map<ServiceId, string> }) {
      return (opts.services ?? []).map((id) => ({
        id, port: 0, pid: 1, expectedRoot: opts.expectedRoots.get(id) ?? '', actualRoot: opts.expectedRoots.get(id) ?? null,
        startedAtMs: null, refMovedAtMs: null, verdict: 'ok', ...provenance,
      })) as ProvenanceRow[];
    },
  });
  vi.spyOn(proto, 'getJobRunner').mockReturnValue({
    async run(spec: JobInvocation): Promise<number> {
      active++;
      maxActive = Math.max(maxActive, active);
      jobRuns.push(spec);
      await new Promise((r) => setImmediate(r));
      active--;
      const n = jobRuns.length;
      afterRun(n);
      return jobCodes[Math.min(n, jobCodes.length) - 1] as number;
    },
  });
  vi.spyOn(proto, 'getInterrupt').mockImplementation((() => ({ signal: interrupt.signal, dispose() {} })) as never);
  vi.spyOn(StackRunJob.prototype as unknown as Proto, 'waitOrInterrupt').mockImplementation((async () => {
    expect(active).toBe(0);
  }) as never);
  vi.spyOn(proto, 'getGitRunner').mockReturnValue({} as GitRunner);
  // No set is bound to any slot unless a test says so (never the developer's own sets file).
  spySetStore({ version: 1, sets: {} });

  vi.spyOn(BaseCommand.prototype, 'log').mockImplementation((...args: unknown[]) => {
    printed.push(args.map(String).join(' '));
  });
  vi.spyOn(BaseCommand.prototype, 'warn').mockImplementation(((input: string | Error) => {
    printed.push(String(input instanceof Error ? input.message : input));
    return input;
  }) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    printed.push(String(chunk).trimEnd());
    return true;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

let currentSlot = 0;
function portOf(id: ServiceId): number {
  return deriveInstance({ slot: currentSlot }).portOverrides[id] as number;
}
const runJob = (argv: string[], slot = 8): Promise<unknown> => {
  currentSlot = slot;
  // Flags first: everything after a `--` in `argv` belongs to the job.
  return StackRunJob.run([...(slot > 0 ? ['--slot', String(slot)] : []), ...WS, ...argv], config);
};

describe('env parity with the service', () => {
  it("slot 8: the job gets exactly what `stack up` hands ads-adm-api's process, plus its own key", async () => {
    currentSlot = 8;
    await StackUp.run(['--only', 'ads-adm-api', '--no-seed', '--no-auto-pull', '--skip-prep', '--slot', '8', ...WS], config);
    const service = launches.find((s) => s.id === 'ads-adm-api')!;
    expect(service.env.SESSIONS_READ_SECRET).toBe(SENTINEL);

    await runJob(SWEEP);
    expect(jobRuns).toHaveLength(1);
    const job = jobRuns[0]!;
    expect(job.env).toEqual({ ...service.env, ADS_ADM_ATTENDANCE_SWEEP_ENABLED: 'true' });
    expect(job.cwd).toBe(service.cwd);
    expect(job.cwd).toBe(SDS_DIR);
    expect(job.command).toEqual(['node', 'dist/bin/attendance-sweep.js', '--mode', 'sweep']);
    // Slot 8's own URLs, mock switch, read secret and digest marker.
    expect(job.env.SESSIONS_API_CLIENT_BASEURL).toBe(`http://localhost:${portOf('sessions-api')}`);
    expect(job.env[KEY]).toBe('mock');
    expect(job.env[READ_SECRET_ID_KEY]).toBe(SECRET_ID);
    // The secret is READ, never generated, by a job.
    expect(secretAsked.at(-1)).toEqual({ stateDir: deriveInstance({ slot: 8 }).stateDir, create: false });
    // A job launches nothing.
    expect(launches.filter((s) => s.id === 'ads-adm-api')).toHaveLength(1);
  });

  it('the plan pass and the job arguments after -- reach the command', async () => {
    await runJob(['ads-adm-api', 'attendance-sweep-plan']);
    await runJob([...SWEEP, '--', '--orphan-since', '2026-11-01']);
    expect(jobRuns.map((r) => r.command.join(' '))).toEqual([
      'node dist/bin/attendance-sweep.js --mode plan',
      'node dist/bin/attendance-sweep.js --mode sweep --orphan-since 2026-11-01',
    ]);
    await expect(runJob([...SWEEP, '--', '--mode', 'audit'])).rejects.toThrow(/'--mode' is not allowed/);
    await expect(runJob(['ads-adm-api', 'nope'])).rejects.toThrow(/unknown job 'nope'/);
    expect(jobRuns).toHaveLength(2);
  });
});

describe('masking', () => {
  it('--dry-run prints the command and key names; never the secret or any value, and runs nothing', async () => {
    down = new Set(['ads-adm-api']); // a dry run does not need the slot
    await runJob([...SWEEP, '--dry-run']);
    expect(jobRuns).toHaveLength(0);
    expect(out()).toContain('command: node dist/bin/attendance-sweep.js --mode sweep');
    expect(out()).toContain(`cwd: ${SDS_DIR}`);
    expect(out()).toContain('SESSIONS_READ_SECRET (masked)');
    expect(out()).toContain(`(id ${SECRET_ID})`);
    expect(out()).toContain('env added by the job: ADS_ADM_ATTENDANCE_SWEEP_ENABLED');
    expect(out()).not.toContain(SENTINEL);
    expect(out()).not.toContain('postgresql://');
  });

  it('--dry-run --json and a real --json run carry key names only', async () => {
    await runJob([...SWEEP, '--dry-run', '--json']);
    const dry = JSON.parse(printed.join('\n')) as { env: { key: string; masked: boolean }[]; dryRun: boolean; sessionsReadSecretId: string };
    expect(dry.dryRun).toBe(true);
    expect(dry.sessionsReadSecretId).toBe(SECRET_ID);
    expect(dry.env.filter((e) => e.masked).map((e) => e.key)).toEqual(['SESSIONS_READ_SECRET']);
    expect(Object.keys(dry.env[0]!).sort()).toEqual(['key', 'masked', 'source']);

    printed = [];
    await runJob([...SWEEP, '--json']);
    expect(jobRuns[0]!.stdoutToStderr).toBe(true);
    const real = JSON.parse(printed.join('\n')) as { exitCode: number; runs: unknown[] };
    expect(real.exitCode).toBe(0);
    expect(real.runs).toHaveLength(1);
    expect(printed.join('\n')).not.toContain(SENTINEL);
    expect(printed.join('\n')).not.toContain('postgresql://');
  });
});

describe('exit code', () => {
  it("the job's exit code is the command's", async () => {
    await expect(runJob(SWEEP)).resolves.toBeUndefined();
    for (const code of [1, 2, 143]) {
      jobCodes = [code];
      const err = await runJob(SWEEP).catch((e: unknown) => e);
      expect(exitCode(err), String(code)).toBe(code);
    }
  });
});

describe('preconditions — refuse, never fix', () => {
  it('slot down: refuses with a clear message and starts nothing', async () => {
    down = new Set(['iam-api', 'authz-api', 'programs-api', 'scheduling-api', 'sessions-api', 'ads-adm-api']);
    await expect(runJob(SWEEP)).rejects.toThrow(/slot 8 is not up: .*`ss stack up --slot 8`.*a job never starts services/);
    expect(jobRuns).toHaveLength(0);
    expect(launches).toHaveLength(0);
  });

  it('a dependency down: names it', async () => {
    down = new Set(['sessions-api']);
    await expect(runJob(SWEEP)).rejects.toThrow(/slot 8 is not ready: sessions-api does not answer its health check/);
    expect(jobRuns).toHaveLength(0);
    expect(launches).toHaveLength(0);
  });

  it('the slot serves another checkout: refuses rather than run the wrong code', async () => {
    provenance = { verdict: 'wrong-checkout', actualRoot: '/elsewhere/student-data-system' };
    await expect(runJob(SWEEP)).rejects.toThrow(/serving from \/elsewhere\/student-data-system, but this command resolves its checkout to \/fixed\/dev\/student-data-system/);
    expect(jobRuns).toHaveLength(0);
  });

  it('checkout absent or not built: refuses', async () => {
    missingPaths = new Set([`${SDS_DIR}/dist/bin/attendance-sweep.js`]);
    await expect(runJob(SWEEP)).rejects.toThrow(/dist\/bin\/attendance-sweep\.js, which does not exist — the checkout is not built/);
    missingPaths = new Set([SDS_DIR]);
    await expect(runJob(SWEEP)).rejects.toThrow(/checkout is not present/);
    expect(jobRuns).toHaveLength(0);
  });

  it('no slot secret: runs with the key unset and says so', async () => {
    secretPresent = false;
    await runJob(SWEEP);
    expect('SESSIONS_READ_SECRET' in jobRuns[0]!.env).toBe(false);
    expect(out()).toMatch(/sessions read secret: none for slot 8/);
  });
});

describe("programs-api's projection backfills", () => {
  const BACKFILL = ['programs-api', 'scope-edges-backfill'];

  it('run WITHOUT the mock switch (their EXEC_ENV would make the service gate refuse to load), and say so', async () => {
    await runJob(BACKFILL);
    expect(jobRuns).toHaveLength(1);
    const env = jobRuns[0]!.env;
    expect(env.EXEC_ENV).toBe('development');
    expect(env.SAGA_LOCAL_SERVICE_IDENTITY).toBe('');
    expect(env.SAGA_LOCAL_BIND_HOST).toBe('');
    expect(out()).toMatch(/programs-api\/scope-edges-backfill runs WITHOUT the mock switch/);
    expect(out()).not.toMatch(/tunnel is attached/);

    printed = [];
    await runJob([...BACKFILL, '--dry-run']);
    expect(out()).toContain('service identity: off (this job runs without the mock)');
  });

  it('authz-api down: refused, nothing runs — its queue must be bound before a snapshot is emitted', async () => {
    down = new Set(['authz-api']);
    await expect(runJob(BACKFILL)).rejects.toThrow(/authz-api/);
    expect(jobRuns).toHaveLength(0);

    printed = [];
    await StackJobs.run(['--slot', '8', '--output-json', ...WS], config);
    const listed = JSON.parse(printed.join('\n')) as { jobs: { service: string; ready: boolean; notHealthy: string[] }[] };
    const backfills = listed.jobs.filter((j) => j.service === 'programs-api');
    expect(backfills.every((j) => !j.ready && j.notHealthy.join() === 'authz-api')).toBe(true);
    // The sweep depends on authz-api through its own service, as before.
    expect(listed.jobs.filter((j) => j.service === 'ads-adm-api').every((j) => j.notHealthy.includes('authz-api'))).toBe(true);
  });
});

describe('--slot N alone resolves the set bound to that slot', () => {
  const SET_SDS = '/sets/adm/student-data-system';
  const SETS = {
    version: 1,
    sets: {
      adm: { slot: 8, repos: { sds: SET_SDS } },
      other: { slot: 3, repos: { sds: '/sets/other/student-data-system' } },
    },
  };
  /** The slot's ads-adm-api really serves from `root`: anything else is the wrong checkout. */
  const slotServesFrom = (root: string): void => {
    vi.spyOn(proto, 'getProvenance').mockReturnValue({
      async assess(opts: { services?: ServiceId[]; expectedRoots: Map<ServiceId, string> }) {
        return (opts.services ?? []).map((id) => ({
          id, port: 0, pid: 1, expectedRoot: opts.expectedRoots.get(id) ?? '', actualRoot: root,
          startedAtMs: null, refMovedAtMs: null,
          verdict: opts.expectedRoots.get(id) === root ? 'ok' : 'wrong-checkout',
        })) as ProvenanceRow[];
      },
    });
  };

  it('runs from the set’s checkout with no --set and no repo pin, and says which set', async () => {
    spySetStore(SETS);
    slotServesFrom(SET_SDS);
    await runJob(SWEEP);
    expect(jobRuns).toHaveLength(1);
    expect(jobRuns[0]!.cwd).toBe(`${SET_SDS}/apps/node/ads-adm-api`);
    expect(out()).toContain("checkout: slot 8 is bound to set 'adm' — running from its checkouts.");
  });

  it('is the same run as --set <name> (which needs no --slot)', async () => {
    spySetStore(SETS);
    slotServesFrom(SET_SDS);
    await runJob(SWEEP);
    currentSlot = 8;
    await StackRunJob.run(['--set', 'adm', ...WS, ...SWEEP], config);
    expect(jobRuns).toHaveLength(2);
    expect(jobRuns[1]!.cwd).toBe(jobRuns[0]!.cwd);
    expect(jobRuns[1]!.env).toEqual(jobRuns[0]!.env);
  });

  it('--dry-run --json names the set', async () => {
    spySetStore(SETS);
    await runJob([...SWEEP, '--dry-run', '--json']);
    const json = JSON.parse(out()) as { set: string | null; cwd: string; slot: number };
    expect(json).toMatchObject({ set: 'adm', slot: 8, cwd: `${SET_SDS}/apps/node/ads-adm-api` });
  });

  it('a typed repo pin still beats the set', async () => {
    spySetStore(SETS);
    slotServesFrom('/pinned/student-data-system');
    await runJob(['--sds', '/pinned/student-data-system', ...SWEEP]);
    expect(jobRuns[0]!.cwd).toBe('/pinned/student-data-system/apps/node/ads-adm-api');
  });

  it('KEEPS the refusal when the slot truly serves a different checkout than its set', async () => {
    spySetStore(SETS);
    slotServesFrom('/elsewhere/student-data-system');
    await expect(runJob(SWEEP)).rejects.toThrow(
      /serving from \/elsewhere\/student-data-system, but this command resolves its checkout to \/sets\/adm\/student-data-system\. \(That is set 'adm', bound to slot 8\.\)/,
    );
    expect(jobRuns).toHaveLength(0);
  });

  it('a slot with no set bound is left as typed — and is still refused when the slot runs other code', async () => {
    spySetStore(SETS);
    slotServesFrom(SET_SDS);
    // Slot 5 has no set: the checkout stays the --dev default, which is not what serves.
    await expect(runJob(SWEEP, 5)).rejects.toThrow(/resolves its checkout to \/fixed\/dev\/student-data-system\. Run the job from the checkout the slot runs/);
    expect(out()).not.toContain('is bound to set');
    expect(jobRuns).toHaveLength(0);
  });

  it('an unreadable sets file does not fail a run that did not ask for a set', async () => {
    vi.spyOn(proto, 'getSetStore').mockReturnValue({
      path: () => '/canned/worktree-sets.json',
      load: () => {
        throw new Error('not valid JSON');
      },
    } as never);
    await runJob(SWEEP);
    expect(jobRuns[0]!.cwd).toBe(SDS_DIR);
  });

  it('--set with a --slot that disagrees is still a hard error', async () => {
    spySetStore(SETS);
    await expect(StackRunJob.run(['--set', 'adm', '--slot', '3', ...WS, ...SWEEP], config)).rejects.toThrow(/set 'adm' is bound to slot 8/);
  });
});

describe('tunnel', () => {
  it('slot 0 with the tunnel attached: the job gets the EMPTY switch a service would, and says so', async () => {
    frpc = true;
    await runJob(SWEEP, 0);
    expect(jobRuns[0]!.env[KEY]).toBe('');
    expect(out()).toMatch(/tunnel is attached to slot 0, so the job runs WITHOUT the mock switch/);

    printed = [];
    await runJob([...SWEEP, '--dry-run'], 0);
    expect(out()).toContain('service identity: off (tunnel attached)');
  });

  it('a peer slot is never behind the tunnel; slot 0 without it keeps the mock', async () => {
    frpc = true;
    await runJob(SWEEP, 8);
    frpc = false;
    await runJob(SWEEP, 0);
    expect(jobRuns.map((r) => r.env[KEY])).toEqual(['mock', 'mock']);
  });
});

describe('--every', () => {
  it('repeats one run at a time until interrupted, prints each exit code, exits 130', async () => {
    jobCodes = [0, 1, 0];
    afterRun = (n) => {
      if (n === 3) interrupt.abort();
    };
    const err = await runJob([...SWEEP, '--every', '15m']).catch((e: unknown) => e);
    expect(exitCode(err)).toBe(130);
    expect(jobRuns).toHaveLength(3);
    expect(maxActive).toBe(1);
    expect(printed.filter((l) => /run \d+ exited/.test(l)).map((l) => l.replace(/ \(\d+s\)$/, ''))).toEqual([
      'ads-adm-api/attendance-sweep: run 1 exited 0',
      'ads-adm-api/attendance-sweep: run 2 exited 1',
      'ads-adm-api/attendance-sweep: run 3 exited 0',
    ]);
    // Each run was handed the interruption signal, so an interrupt reaches the child.
    expect(jobRuns.every((r) => r.signal === interrupt.signal)).toBe(true);
  });

  it('a bad duration is refused before anything runs', async () => {
    await expect(runJob([...SWEEP, '--every', 'soon'])).rejects.toThrow(/--every needs a duration/);
    expect(jobRuns).toHaveLength(0);
  });
});

describe('stack jobs', () => {
  it('lists the jobs with readiness for the slot, and never fails on a slot that is down', async () => {
    currentSlot = 8;
    down = new Set(['sessions-api']);
    await StackJobs.run(['--slot', '8', '--output-json', ...WS], config);
    const listed = JSON.parse(printed.join('\n')) as { slot: number; jobs: { service: string; job: string; ready: boolean; notHealthy: string[]; args: { flag: string }[] }[] };
    expect(listed.slot).toBe(8);
    expect(listed.jobs.map((j) => j.job)).toEqual([
      'attendance-sweep-plan',
      'attendance-sweep',
      'attendance-sweep-audit',
      'scope-edges-backfill',
      'school-mapping-snapshot',
    ]);
    const sweeps = listed.jobs.filter((j) => j.service === 'ads-adm-api');
    expect(sweeps.every((j) => !j.ready && j.notHealthy.join() === 'sessions-api')).toBe(true);
    // programs-api does not depend on sessions-api: its jobs are ready.
    expect(listed.jobs.filter((j) => j.service === 'programs-api').every((j) => j.ready)).toBe(true);
    expect(listed.jobs[1]!.args.map((a) => a.flag)).toEqual(['--orphan-since']);

    printed = [];
    down = new Set();
    await StackJobs.run(['--slot', '8', ...WS], config);
    expect(out()).toContain('✓ ads-adm-api attendance-sweep-plan');
    expect(out()).toContain('ss stack run-job ads-adm-api attendance-sweep --slot 8');
    expect(out()).toContain('-- --orphan-since <YYYY-MM-DD>');
    expect(jobRuns).toHaveLength(0);
  });
});
