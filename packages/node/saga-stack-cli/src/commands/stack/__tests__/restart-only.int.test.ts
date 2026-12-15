/**
 * `stack restart --only <service>` — the per-service restart that works in
 * slots 1-9 — through the real oclif parse, every seam faked: nothing is
 * spawned, signalled, fetched, or read from /tmp.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { Config } from '@oclif/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installCoreSeams } from '../../../__tests__/helpers/seams.js';
import { spySetStore } from '../../../__tests__/helpers/set-fakes.js';
import { BaseCommand } from '../../../base-command.js';
import { deriveInstance } from '../../../core/derive-instance.js';
import type { ServiceId } from '../../../core/manifest/index.js';
import type { ProvenanceRow } from '../../../core/provenance.js';
import type { GitRunner, LaunchSpec, ProbeResult, ScriptInvocation } from '../../../runtime/index.js';
import type { TunnelState } from '../../../runtime/tunnel-state.js';
import StackRestart from '../restart.js';
import StackUp from '../up.js';

const PKG_ROOT = process.cwd();
const SOA_ROOT = resolve(PKG_ROOT, '..', '..', '..');
const WS = ['--soa', SOA_ROOT, '--dev', '/fixed/dev'];
const KEY = 'SAGA_LOCAL_SERVICE_IDENTITY';
const BIND = 'SAGA_LOCAL_BIND_HOST';
const SECRET = { value: 'FAKE-SENTINEL-READ-VALUE-91c2', id: 'abc123def456' };

type Proto = Record<string, (...a: never[]) => unknown>;
const proto = BaseCommand.prototype as unknown as Proto;

let config: Config;
let launches: LaunchSpec[];
let runs: ScriptInvocation[];
let printed: string[];
/** Services that do NOT answer their health check at `slot`. */
let down: Set<string>;
let slot: number;
let frpc: boolean;
let stopCalls: { dir: string; only?: readonly string[] }[];
let stopOutcome: 'term' | 'alive';
let secretAsked: ({ create?: boolean } | undefined)[];
/** The checkout the slot's services really serve from (null ⇒ whatever is resolved). */
let servesFrom: string | null;
let gitCalls: number;
let viteCleared: number;

const portOf = (id: ServiceId): number => deriveInstance({ slot }).portOverrides[id] as number;
const out = (): string => printed.join('\n');
const restart = (argv: string[], at = 8): Promise<unknown> => {
  slot = at;
  return StackRestart.run([...(at > 0 ? ['--slot', String(at)] : []), ...WS, ...argv], config);
};

beforeEach(async () => {
  config = await Config.load(PKG_ROOT);
  BaseCommand.resetSlotClaimLatchForTests();
  printed = [];
  // The overlay services are not running unless a test says so.
  down = new Set(['authz-sync', 'janus-mock']);
  slot = 8;
  frpc = false;
  stopCalls = [];
  stopOutcome = 'term';
  secretAsked = [];
  servesFrom = null;
  gitCalls = 0;
  viteCleared = 0;
  const seams = installCoreSeams({ pidBase: 7000, prepFresh: true });
  launches = seams.launches;
  runs = seams.runs;

  vi.spyOn(proto, 'getProber').mockReturnValue({
    async probe(url: string): Promise<ProbeResult> {
      const port = Number(new URL(url).port);
      return { ok: ![...down].some((id) => portOf(id as ServiceId) === port), status: 200 };
    },
  });
  vi.spyOn(proto, 'getServiceStopper').mockReturnValue((async (dir: string, only?: readonly string[]) => {
    stopCalls.push({ dir, only });
    return (only ?? []).map((id, i) => ({ id, pid: 500 + i, outcome: stopOutcome }));
  }) as never);
  vi.spyOn(proto, 'getForeignProcs').mockReturnValue({ async find() { return []; }, async reap() { return []; } } as never);
  vi.spyOn(proto, 'getSlotSecretStore').mockReturnValue(((stateDir: string, opts?: { create?: boolean }) => {
    secretAsked.push(opts);
    return { ...SECRET, path: `${stateDir}/sessions-read-secret` };
  }) as never);
  const tunnelState: TunnelState = { live: () => frpc, mockLaunched: () => [], contract: () => null };
  vi.spyOn(proto, 'getTunnelState').mockReturnValue(tunnelState);
  vi.spyOn(proto, 'getSlotFleetGen').mockReturnValue((() => null) as never);
  vi.spyOn(proto, 'getMockExposureProbe').mockReturnValue((async (service: string) => ({
    service, verdict: 'loopback-only', detail: 'not reachable on 192.0.2.10',
  })) as never);
  vi.spyOn(proto, 'getProvenance').mockReturnValue({
    async assess(opts: { services?: ServiceId[]; expectedRoots: Map<ServiceId, string> }) {
      return (opts.services ?? []).map((id) => {
        const expected = opts.expectedRoots.get(id) ?? '';
        const actual = servesFrom ?? expected;
        return { id, port: 0, pid: 1, expectedRoot: expected, actualRoot: actual, startedAtMs: null, refMovedAtMs: null,
          verdict: actual === expected ? 'ok' : 'wrong-checkout' };
      }) as ProvenanceRow[];
    },
  });
  const counting = new Proxy({}, { get: () => async () => { gitCalls += 1; return ''; } });
  vi.spyOn(proto, 'getGitRunner').mockReturnValue(counting as GitRunner);
  vi.spyOn(proto, 'getViteClear').mockReturnValue({ async clear() { viteCleared += 1; return { removed: [] }; } } as never);
  spySetStore({ version: 1, sets: {} });

  vi.spyOn(BaseCommand.prototype, 'log').mockImplementation((...args: unknown[]) => {
    printed.push(args.map(String).join(' '));
  });
  vi.spyOn(BaseCommand.prototype, 'warn').mockImplementation(((input: string | Error) => {
    printed.push(String(input instanceof Error ? input.message : input));
    return input;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('restart --only in a slot', () => {
  it('slot 8: stops JUST that service and relaunches JUST it, with exactly the env `stack up` gave it', async () => {
    slot = 8;
    await StackUp.run(['--only', 'ads-adm-api', '--no-seed', '--no-auto-pull', '--skip-prep', '--slot', '8', ...WS], config);
    const original = launches.find((s) => s.id === 'ads-adm-api')!;
    const upCount = launches.length;
    expect(upCount).toBeGreaterThan(3);

    await restart(['--only', 'ads-adm-api']);

    // One stop, narrowed to the one id, in slot 8's own state dir.
    expect(stopCalls).toEqual([{ dir: deriveInstance({ slot: 8 }).stateDir, only: ['ads-adm-api'] }]);
    // One launch: nothing else was started (or adopted).
    const relaunched = launches.slice(upCount);
    expect(relaunched.map((s) => s.id)).toEqual(['ads-adm-api']);
    const again = relaunched[0]!;
    expect(again.env).toEqual(original.env);
    expect(again.cwd).toBe(original.cwd);
    expect(again.adoptEnv).toEqual(original.adoptEnv);
    // Slot 8's URLs, the mock with its loopback bind, and the slot's EXISTING read secret.
    expect(again.env.SESSIONS_API_CLIENT_BASEURL).toBe(`http://localhost:${portOf('sessions-api')}`);
    expect(again.env[KEY]).toBe('mock');
    expect(again.env[BIND]).toBe('127.0.0.1');
    expect(again.env.SESSIONS_READ_SECRET).toBe(SECRET.value);
    expect(secretAsked.at(-1)).toEqual({ create: false });
    expect(out()).not.toContain(SECRET.value);
    expect(out()).toContain('restart --only: OK');
    expect(out()).toContain('stopped: ads-adm-api');
  });

  it('touches no data, cache or checkout: no seed, reset, vite-clear or pull — at slot 0 too', async () => {
    await restart(['--only', 'programs-api'], 0);
    expect(launches.map((s) => s.id)).toEqual(['programs-api']);
    expect(viteCleared).toBe(0);
    expect(gitCalls).toBe(0);
    const text = runs.map((r) => [r.command, ...r.args].join(' ')).join('\n');
    expect(text).not.toMatch(/TRUNCATE|DROP |db:seed|seed/i);
  });

  it('several services: each is stopped and relaunched, in dependency order', async () => {
    await restart(['--only', 'ads-adm-api,sessions-api']);
    expect(stopCalls[0]!.only).toEqual(['ads-adm-api', 'sessions-api']);
    expect(launches.map((s) => s.id)).toEqual(['sessions-api', 'ads-adm-api']);
    // sessions-api restarted alone keeps the slot's value, so its readers keep working.
    expect(launches[0]!.env.LIFECYCLE_READ_SHARED_SECRET).toBe(SECRET.value);
  });

  it('--dry-run names what would happen and changes nothing', async () => {
    await restart(['--only', 'ads-adm-api', '--dry-run']);
    expect(stopCalls).toEqual([]);
    expect(launches).toEqual([]);
    expect(out()).toContain('restart --only (slot 8): ads-adm-api');
    expect(out()).toContain('ads-adm-api: /fixed/dev/student-data-system');
    expect(out()).toMatch(/left running, untouched: .*sessions-api/);
    expect(out()).toContain('dry-run: nothing stopped, nothing launched');
  });
});

describe('review S2: --dry-run writes nothing and previews a slot that is down', () => {
  /** Every file under `dir`: relative path → sha256 + size + mtime. */
  function snapshot(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else {
          const st = statSync(p);
          out[relative(dir, p)] = `${createHash('sha256').update(readFileSync(p)).digest('hex')} ${st.size} ${st.mtimeMs}`;
        }
      }
    };
    walk(dir);
    return out;
  }

  it('the state dir is byte-unchanged after a dry run, with the REAL fleet generator wired (control: a real run writes)', async () => {
    vi.mocked(proto.getSlotFleetGen).mockRestore();
    const stateDir = mkdtempSync(join(tmpdir(), 'ss-restart-dry-'));
    try {
      writeFileSync(join(stateDir, 'claim.json'), '{"keep":"me"}\n');
      const before = snapshot(stateDir);
      await restart(['--only', 'ads-adm-api', '--dry-run', '--state-dir', stateDir]);
      expect(snapshot(stateDir)).toEqual(before);
      expect(existsSync(join(stateDir, 'rtsm-fleet-s8.json'))).toBe(false);
      expect(out()).toContain('dry-run: nothing stopped, nothing launched, nothing written');

      // Control: the same command without --dry-run generates the slot's fleet file there.
      await restart(['--only', 'ads-adm-api', '--state-dir', stateDir]);
      expect(existsSync(join(stateDir, 'rtsm-fleet-s8.json'))).toBe(true);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('a slot whose dependencies are down is previewed (names what would refuse) instead of erroring', async () => {
    down.add('sessions-api');
    await restart(['--only', 'ads-adm-api', '--dry-run']);
    expect(out()).toMatch(/would REFUSE: sessions-api does not answer its health check/);
    expect(stopCalls).toEqual([]);
    expect(launches).toEqual([]);
  });
});

describe('the reasons the whole-stack restart is slot-0 only stay satisfied', () => {
  it('a bare `restart --slot N` is still refused; so is --set without --only', async () => {
    await expect(restart([], 1)).rejects.toThrow(/--slot is not supported|slot/i);
    await expect(StackRestart.run(['--set', 'x', ...WS], config)).rejects.toThrow(/--set is not supported for this command/);
    expect(stopCalls).toEqual([]);
    expect(launches).toEqual([]);
  });

  it('SET: --slot N relaunches from the set bound to slot N, never the primary checkout', async () => {
    spySetStore({ version: 1, sets: { adm: { slot: 8, repos: { sds: '/sets/adm/student-data-system' } } } });
    servesFrom = '/sets/adm/student-data-system';
    await restart(['--only', 'ads-adm-api']);
    expect(launches[0]!.cwd).toBe('/sets/adm/student-data-system/apps/node/ads-adm-api');
    expect(out()).toContain("checkout: slot 8 is bound to set 'adm'");
  });

  it('SET: a service serving from another checkout than the one resolved is refused BEFORE anything is stopped', async () => {
    servesFrom = '/sets/adm/student-data-system';
    await expect(restart(['--only', 'ads-adm-api'])).rejects.toThrow(
      /ads-adm-api in slot 8 is serving from \/sets\/adm\/student-data-system, but this command resolves its checkout to \/fixed\/dev\/student-data-system/,
    );
    expect(stopCalls).toEqual([]);
    expect(launches).toEqual([]);
  });

  it('OVERLAY: a slot running authz-sync gets the authz overlay back on the relaunched service', async () => {
    await restart(['--only', 'iam-api']);
    expect(launches[0]!.env.FGA_ENABLED).toBe('false');

    launches.length = 0;
    down = new Set(['janus-mock']); // authz-sync answers: the slot was brought up --with authz
    await restart(['--only', 'iam-api']);
    expect(launches[0]!.env.FGA_ENABLED).toBe('true');
    expect(out()).toContain('overlay (read off the running slot): authz');
  });

  it('OVERLAY: authz-sync itself, and anything under the tunnel, is refused', async () => {
    await expect(restart(['--only', 'authz-sync'])).rejects.toThrow(/authz-sync cannot be restarted on its own: .*ss stack up --with authz/);
    frpc = true;
    await expect(restart(['--only', 'iam-api'], 0)).rejects.toThrow(/the tunnel is attached to slot 0/);
    expect(stopCalls).toEqual([]);
    expect(launches).toEqual([]);
  });

  it('SHARED STATE: only the named pidfiles are reaped — the stopper is never asked for the whole dir', async () => {
    await restart(['--only', 'programs-api']);
    for (const call of stopCalls) expect(call.only).toEqual(['programs-api']);
  });
});

describe('refusals — nothing is stopped unless it can be relaunched', () => {
  it('unknown id, empty list, a service the slot does not run', async () => {
    await expect(restart(['--only', 'nope-api'])).rejects.toThrow(/unknown service id\(s\): nope-api/);
    await expect(restart(['--only', ','])).rejects.toThrow(/at least one service id/);
    await expect(restart(['--only', 'chat-api'])).rejects.toThrow(/slot 8 does not run chat-api/);
    expect(stopCalls).toEqual([]);
  });

  it('a dependency that is down: names it and starts nothing else', async () => {
    down.add('sessions-api');
    await expect(restart(['--only', 'ads-adm-api'])).rejects.toThrow(
      /slot 8 is not ready: sessions-api does not answer its health check, and ads-adm-api depends on it\. A per-service restart starts nothing else/,
    );
    expect(stopCalls).toEqual([]);
    expect(launches).toEqual([]);
  });

  it('the service itself being down is fine — that is what a restart is for', async () => {
    down.add('ads-adm-api');
    await restart(['--only', 'ads-adm-api']);
    expect(launches.map((s) => s.id)).toEqual(['ads-adm-api']);
  });

  it('a process that survives the stop: exit 1, and nothing is launched over it', async () => {
    stopOutcome = 'alive';
    await expect(restart(['--only', 'ads-adm-api'])).rejects.toThrow();
    expect(launches).toEqual([]);
    expect(out()).toContain('STILL ALIVE after SIGTERM+SIGKILL: ads-adm-api — nothing was relaunched');
    expect(out()).toContain('restart --only: FAILED');
  });

  it('--dry-run without --only is refused', async () => {
    await expect(restart(['--dry-run'], 0)).rejects.toThrow(/--dry-run applies to the per-service form/);
  });
});
