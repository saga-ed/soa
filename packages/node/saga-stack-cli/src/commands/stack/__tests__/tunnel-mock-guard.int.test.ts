/**
 * The mock service verifier never sits behind the tunnel (soa#605) — whatever
 * ORDER the stack and the tunnel are started in. `--tunnel` on one `up` is not
 * the tunnel's state: frpc is started and stopped on its own and outlives
 * `down`/`restart`. Each sequence below once left programs-api mock-verifying
 * behind the public name.
 *
 * The world is modelled with one fake `TunnelState` wired to the fakes the
 * commands already drive: a `tunnel.sh up|down` through the Runner flips frpc,
 * and the recorded contracts are what the fake launcher was last asked to
 * launch. Nothing here spawns, fetches or touches /tmp.
 */

import { resolve } from 'node:path';
import { Config } from '@oclif/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installCoreSeams } from '../../../__tests__/helpers/seams.js';
import { BaseCommand } from '../../../base-command.js';
import { computeClosure } from '../../../core/closure.js';
import { deriveInstance } from '../../../core/derive-instance.js';
import { getService, manifest } from '../../../core/manifest/index.js';
import type { ServiceId } from '../../../core/manifest/index.js';
import { TUNNEL_ATTACHED_NOTICE, TUNNEL_NOTICE } from '../../../core/service-identity.js';
import type { HttpOutcome } from '../../../core/service-identity.js';
import { makeTunnelBinderProbe } from '../../../runtime/service-identity.js';
import { buildStackContext } from '../../../e2e-orchestrate.js';
import type { StackSeams } from '../../../e2e-orchestrate.js';
import type { GitRunner, LaunchSpec, RunResult, Runner, ScriptInvocation, ViteClear } from '../../../runtime/index.js';
import type { TunnelState } from '../../../runtime/tunnel-state.js';
import { makeStackApi } from '../../../stack-api.js';
import StackDown from '../down.js';
import StackRestart from '../restart.js';
import StackTunnel from '../tunnel.js';
import StackUp from '../up.js';

const PKG_ROOT = process.cwd();
const SOA_ROOT = resolve(PKG_ROOT, '..', '..', '..');
const WS = ['--soa', SOA_ROOT, '--dev', '/fixed/dev'];
const FAST = ['--no-seed', '--no-auto-pull', '--skip-prep'];
const KEY = 'SAGA_LOCAL_SERVICE_IDENTITY';
const MOCK_BINDERS = ['programs-api', 'authz-api'];

type Proto = Record<string, (...a: never[]) => unknown>;
const proto = BaseCommand.prototype as unknown as Proto;

let config: Config;
let launches: LaunchSpec[];
let printed: string[];
/** Is frpc running — flipped by `tunnel.sh up|down` going through the Runner. */
let frpc: boolean;
/** Every `tunnel.sh <verb>` the commands ran. */
let tunnelVerbs: string[];
/** What is running: the last spec launched per service since the last stop. */
let running: Map<string, LaunchSpec>;

const tunnelState: TunnelState = {
  live: () => frpc,
  mockLaunched: () =>
    [...running.values()]
      .filter((s) => s.adoptEnv?.includes(KEY) && s.env[KEY] === 'mock')
      .map((s) => ({ id: s.id as ServiceId, pidAlive: true })),
  contract: () => null,
};

/** Fold the launches made since the last call into `running`, and return them. */
function settle(): LaunchSpec[] {
  const batch = launches.splice(0);
  for (const spec of batch) running.set(spec.id, spec);
  return batch;
}

beforeEach(async () => {
  config = await Config.load(PKG_ROOT);
  printed = [];
  frpc = false;
  tunnelVerbs = [];
  running = new Map();
  launches = installCoreSeams({ pidBase: 7000, prepFresh: true }).launches;

  const inner = (proto.getRunner as () => Runner)();
  const runner: Runner = {
    async run(spec: ScriptInvocation): Promise<RunResult> {
      if (spec.command.endsWith('tunnel.sh')) {
        tunnelVerbs.push(spec.args[0]);
        if (spec.args[0] === 'up') frpc = true;
        if (spec.args[0] === 'down') frpc = false;
      }
      return inner.run(spec);
    },
  };
  vi.spyOn(proto, 'getRunner').mockReturnValue(runner);
  vi.spyOn(proto, 'getTunnelState').mockReturnValue(tunnelState);

  const gitRunner = {
    async statusPorcelain() { return ''; },
    async branchShowCurrent() { return 'main'; },
    async symbolicRefDefault() { return 'main'; },
    async fetch() { return true; },
    async hasUpstream() { return true; },
    async revListCount() { return 0; },
    async mergeFfOnly() { return true; },
  } as unknown as GitRunner;
  const viteClear: ViteClear = { async clear() { return { removed: [] }; } };
  vi.spyOn(proto, 'getGitRunner').mockReturnValue(gitRunner);
  vi.spyOn(proto, 'getViteClear').mockReturnValue(viteClear);
  vi.spyOn(proto, 'getTunnelMoniker').mockReturnValue(async () => 'testmoniker');
  vi.spyOn(proto, 'getFleekCreds').mockReturnValue(() => ({ key: 'k', secret: 's' }));
  vi.spyOn(proto, 'getTunnelFleetGen').mockReturnValue(() => null);
  // `down` / `restart`: every recorded process stops; nothing foreign survives.
  vi.spyOn(proto, 'getServiceStopper').mockReturnValue(async () => {
    const stopped = [...running.keys()].map((id) => ({ id, outcome: 'term' as const }));
    running.clear();
    return stopped;
  });
  vi.spyOn(proto, 'getForeignProcs').mockReturnValue({
    async find() { return []; },
    async reap() { return []; },
  });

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

const switchOf = (specs: LaunchSpec[]): string[] => [...new Set(specs.map((s) => s.env[KEY]))];

describe('sequence (a): `stack up`, then `stack tunnel up`', () => {
  it('REFUSES to attach: the mock binders were launched with the switch and are still running', async () => {
    await StackUp.run([...FAST, ...WS], config);
    expect(switchOf(settle())).toEqual(['mock']);

    await expect(StackTunnel.run(['up', ...WS], config)).rejects.toThrow(
      /refusing to attach the tunnel: .*programs-api.* launched with SAGA_LOCAL_SERVICE_IDENTITY=mock/,
    );
    expect(tunnelVerbs).toEqual([]); // tunnel.sh never ran
    expect(frpc).toBe(false);
  });

  it('the documented way out works: `down`, then `up --tunnel` — and a later bare `tunnel up` re-attaches', async () => {
    await StackUp.run([...FAST, ...WS], config);
    settle();
    await StackDown.run([...WS], config);
    await StackUp.run(['--tunnel', ...FAST, ...WS], config);
    expect(switchOf(settle())).toEqual(['']);
    expect(tunnelVerbs).toEqual(['up']);

    // frp drop / laptop sleep: re-attach a tunnel-launched stack.
    await StackTunnel.run(['down', ...WS], config);
    await StackTunnel.run(['up', ...WS], config);
    expect(tunnelVerbs).toEqual(['up', 'down', 'up']);
  });

  it('the other verbs are never gated', async () => {
    await StackUp.run([...FAST, ...WS], config);
    settle();
    for (const verb of ['status', 'urls', 'moniker', 'down']) await StackTunnel.run([verb, ...WS], config);
    expect(tunnelVerbs).toEqual(['status', 'urls', 'moniker', 'down']);
  });

  it('a binder whose recorded pid is gone but which still answers its health check is still refused', async () => {
    vi.spyOn(proto, 'getTunnelState').mockReturnValue({
      live: () => false,
      mockLaunched: () => [{ id: 'programs-api', pidAlive: false }],
      contract: () => null,
    });
    const probed: string[] = [];
    let healthy = true;
    vi.spyOn(proto, 'getProber').mockReturnValue({
      async probe(url: string) {
        probed.push(url);
        return healthy ? { ok: true, status: 200 } : { ok: false, status: 0 };
      },
    });
    await expect(StackTunnel.run(['up', ...WS], config)).rejects.toThrow(/refusing to attach the tunnel: programs-api was/);
    expect(probed).toEqual(['http://localhost:3006/health']);

    // Really down (stale contract file only): nothing is behind the name — attach.
    healthy = false;
    await StackTunnel.run(['up', ...WS], config);
    expect(tunnelVerbs).toEqual(['up']);
  });

  it('`up --tunnel --only …` does not attach over a mock binder OUTSIDE its launch set', async () => {
    await StackUp.run([...FAST, ...WS], config);
    settle();
    // Everything but the two binders stops; then a partial tunnelled up that launches neither.
    for (const id of [...running.keys()]) if (!MOCK_BINDERS.includes(id)) running.delete(id);
    await expect(StackUp.run(['--tunnel', '--only', 'iam-api', ...FAST, ...WS], config)).rejects.toThrow(
      /refusing to attach the tunnel/,
    );
    expect(tunnelVerbs).toEqual([]);
  });
});

describe('sequence (b): `stack up --tunnel`, then `stack restart`', () => {
  it('relaunches with the switch EMPTY (restart has no --tunnel, but frpc is still running) and says so', async () => {
    await StackUp.run(['--tunnel', ...FAST, ...WS], config);
    expect(switchOf(settle())).toEqual(['']);
    expect(frpc).toBe(true);

    printed.length = 0;
    await StackRestart.run([...WS], config);
    const relaunched = settle();
    expect(relaunched.map((s) => s.id)).toEqual(expect.arrayContaining(MOCK_BINDERS));
    expect(switchOf(relaunched)).toEqual(['']);
    expect(printed.filter((l) => l.includes('mock verifier is OFF'))).toEqual([TUNNEL_ATTACHED_NOTICE]);
  });
});

describe('sequence (c): `stack up --tunnel`, then `stack down && stack up`', () => {
  it('the plain `up` launches with the switch EMPTY: `down` does not stop frpc', async () => {
    await StackUp.run(['--tunnel', ...FAST, ...WS], config);
    settle();
    await StackDown.run([...WS], config);
    expect(frpc).toBe(true);

    printed.length = 0;
    await StackUp.run(['--output-json', ...FAST, ...WS], config);
    const relaunched = settle();
    expect(relaunched.map((s) => s.id)).toEqual(expect.arrayContaining(MOCK_BINDERS));
    expect(switchOf(relaunched)).toEqual(['']);
    expect(printed.filter((l) => l.includes('mock verifier is OFF'))).toEqual([TUNNEL_ATTACHED_NOTICE]);
    expect(printed.join('\n')).not.toContain(TUNNEL_NOTICE);
    const json = JSON.parse(printed.find((l) => l.trimStart().startsWith('{'))!) as Record<string, unknown>;
    expect(json.serviceIdentity).toMatchObject({ mode: 'off', env: { [KEY]: '' } });
  });

  it('--dry-run reports the same thing', async () => {
    frpc = true;
    await StackUp.run(['--dry-run', '--output-json', ...WS], config);
    expect((JSON.parse(printed.join('\n')) as Record<string, unknown>).serviceIdentity).toMatchObject({
      mode: 'off',
      env: { [KEY]: '' },
    });
  });

  it('once the tunnel is taken down, a relaunch gets the mock back', async () => {
    await StackUp.run(['--tunnel', ...FAST, ...WS], config);
    settle();
    await StackTunnel.run(['down', ...WS], config);
    await StackDown.run([...WS], config);
    await StackUp.run([...FAST, ...WS], config);
    expect(switchOf(settle())).toEqual(['mock']);
  });

  it('a peer slot is never behind the tunnel (it fronts the fixed slot-0 ports)', async () => {
    frpc = true;
    await StackUp.run(['--slot', '2', ...FAST, ...WS], config);
    expect(switchOf(settle())).toEqual(['mock']);
  });
});

// ── the second runtime builder (`e2e run`, `develop …`) ──────────────────────

/** The StackSeams the e2e/develop commands assemble, from the same fakes. */
function e2eSeams(over: Partial<StackSeams> = {}): StackSeams {
  const seam = <T>(name: string): T => (proto[name] as () => T)();
  return {
    launcher: seam('getLauncher'),
    meshExec: seam('getMeshExec'),
    portProbe: seam('getPortProbe'),
    dashFs: seam('getDashFs'),
    prober: seam('getProber'),
    runner: seam('getRunner'),
    pgProbe: seam('getPgProbe'),
    prepIsFresh: () => true,
    prepDbGenerateScan: () => [],
    repoDirExists: () => true,
    skipPrep: true,
    slotSecretStore: seam('getSlotSecretStore'),
    tunnelAttached: false,
    mockExposure: async (service) => ({ service, verdict: 'loopback-only', detail: 'not reachable' }),
    ...over,
  };
}

const E2E_FLAGS = { dev: '/fixed/dev', soa: SOA_ROOT } as Record<string, unknown>;
const FULL_STACK = computeClosure(
  manifest,
  Object.values(manifest.services).filter((s) => !s.optional).map((s) => s.id),
  {},
).services;

async function e2eUp(seams: StackSeams): Promise<LaunchSpec[]> {
  const { runtime } = buildStackContext(E2E_FLAGS, seams, async () => 0, deriveInstance({ slot: 0 }));
  await makeStackApi(manifest, runtime).up(FULL_STACK);
  return launches.splice(0);
}

describe('`e2e run` / `develop` launches (buildStackContext)', () => {
  it('with the tunnel attached, they too launch with the switch EMPTY', async () => {
    expect(switchOf(await e2eUp(e2eSeams()))).toEqual(['mock']);
    expect(switchOf(await e2eUp(e2eSeams({ tunnelAttached: true })))).toEqual(['']);
  });

  it('fail, like `stack up`, when a mock binder answers a bare name beyond loopback (soa#605 listen address)', async () => {
    const asked: string[] = [];
    const seams = e2eSeams({
      mockExposure: async (service, port) => {
        asked.push(`${service}:${port}`);
        return service === 'authz-api'
          ? { service, verdict: 'exposed', detail: 'answers a service-only call carrying a bare service name on 192.0.2.10 (HTTP 200)' }
          : { service, verdict: 'loopback-only', detail: 'not reachable' };
      },
    });
    const { runtime } = buildStackContext(E2E_FLAGS, seams, async () => 0, deriveInstance({ slot: 0 }));
    const up = await makeStackApi(manifest, runtime).up(FULL_STACK);
    const started = launches.splice(0).map((l) => l.id);

    expect(up.ok).toBe(false);
    expect(up.failedAt).toBe('authz-api');
    expect(up.failedReason).toContain('SAGA_LOCAL_BIND_HOST=127.0.0.1 and did not honour it');
    expect(asked).toContain('authz-api:3200');
    // Nothing that depends on authz-api was started after the refusal.
    expect(started).not.toContain('ads-adm-api');

    // Tunnel attached: no mock, so nothing is asked and the launch goes through.
    asked.length = 0;
    const tunnelled = buildStackContext(E2E_FLAGS, { ...seams, tunnelAttached: true }, async () => 0, deriveInstance({ slot: 0 }));
    expect((await makeStackApi(manifest, tunnelled.runtime).up(FULL_STACK)).ok).toBe(true);
    expect(asked).toEqual([]);
    launches.splice(0);
  });

  it('stamp the SAME adopt contract as `stack up` on every guarded service (one adopts what the other launched)', async () => {
    vi.spyOn(proto, 'getSlotSecretStore').mockReturnValue((stateDir: string) => ({
      value: 'FAKE-SENTINEL-READ-VALUE',
      id: 'abc123def456',
      path: `${stateDir}/sessions-read-secret`,
    }));
    /** The launcher's own fingerprint: the guarded keys present in the launch env, in adoptEnv order. */
    const contracts = (specs: LaunchSpec[]): Record<string, string> =>
      Object.fromEntries(
        specs
          .filter((s) => (s.adoptEnv ?? []).length > 0)
          .map((s) => [s.id, JSON.stringify(Object.fromEntries(s.adoptEnv!.filter((k) => k in s.env).map((k) => [k, s.env[k]])))]),
      );

    await StackUp.run([...FAST, ...WS], config);
    const viaStackUp = contracts(settle());
    const viaE2e = contracts(await e2eUp(e2eSeams()));

    expect(Object.keys(viaStackUp)).toEqual(expect.arrayContaining(['sessions-api', 'ads-adm-api', 'connect-api', ...MOCK_BINDERS]));
    expect(viaE2e).toEqual(viaStackUp);
    for (const id of ['sessions-api', 'ads-adm-api', 'connect-api']) {
      expect(viaE2e[id], id).toContain('"SAGA_STACK_SESSIONS_READ_SECRET_ID":"abc123def456"');
    }
  });
});

// ── review S1: the binder ports are asked, whatever the state files say ──────

describe('S1: `tunnel up` asks every mock binder on its slot-0 port', () => {
  /** What each port answers; absent ⇒ nothing listens. */
  let answers: Map<number, (headers: Record<string, string>) => HttpOutcome>;
  const portOf = (id: ServiceId): number => getService(id).port;
  const takesBareName = (): HttpOutcome => ({ status: 200 });

  beforeEach(() => {
    answers = new Map();
    const fetchFn = async (url: string, headers: Record<string, string>): Promise<HttpOutcome> => {
      const u = new URL(url);
      if (u.hostname !== '127.0.0.1') return { absent: true };
      return answers.get(Number(u.port))?.(headers) ?? { absent: true };
    };
    vi.spyOn(proto, 'getTunnelBinderProbe').mockReturnValue(makeTunnelBinderProbe(fetchFn));
  });

  it('(a) --state-dir pointing elsewhere no longer skips the check: a binder taking a bare name refuses', async () => {
    answers.set(portOf('programs-api'), takesBareName);
    await expect(StackTunnel.run(['up', '--state-dir', '/some/other/dir', ...WS], config)).rejects.toThrow(
      /refusing to attach the tunnel[\s\S]*programs-api: mock verifier bound/,
    );
    expect(tunnelVerbs).toEqual([]);
  });

  it('(b) a binder with NO contract file is asked too', async () => {
    // The fake tunnel state records nothing at all.
    answers.set(portOf('authz-api'), takesBareName);
    await expect(StackTunnel.run(['up', ...WS], config)).rejects.toThrow(/authz-api: mock verifier bound/);
    expect(tunnelVerbs).toEqual([]);
  });

  it('a check that cannot decide refuses: a timeout, a 5xx, a live pid with nothing on the port', async () => {
    answers.set(portOf('programs-api'), () => ({ error: 'no answer within 2000 ms' }));
    await expect(StackTunnel.run(['up', ...WS], config)).rejects.toThrow(/programs-api: cannot tell — no readable answer/);

    answers.clear();
    answers.set(portOf('authz-api'), () => ({ status: 502 }));
    await expect(StackTunnel.run(['up', ...WS], config)).rejects.toThrow(/authz-api: cannot tell — HTTP 502/);

    answers.clear();
    vi.spyOn(proto, 'getTunnelState').mockReturnValue({ ...tunnelState, servicePidAlive: (_d, id) => id === 'sessions-api' });
    await expect(StackTunnel.run(['up', ...WS], config)).rejects.toThrow(/sessions-api: cannot tell — its recorded pid is alive/);
    expect(tunnelVerbs).toEqual([]);
  });

  it('binders that refuse a bare name (launched with the mock off) let the tunnel attach', async () => {
    for (const id of ['programs-api', 'authz-api', 'sessions-api', 'ads-adm-api'] as ServiceId[]) {
      answers.set(portOf(id), () => ({ status: 401 }));
    }
    await StackTunnel.run(['up', ...WS], config);
    expect(tunnelVerbs).toEqual(['up']);
  });

  it('a checkout from before the mock (trusts ANY value) is reported, not refused — as it behaved before', async () => {
    answers.set(portOf('sessions-api'), () => ({ status: 200 }));
    await StackTunnel.run(['up', ...WS], config);
    expect(tunnelVerbs).toEqual(['up']);
    expect(printed.join('\n')).toMatch(/sessions-api: no mock verifier in its checkout/);
  });

  it('chat-api (no read-only probe) listening with no record of the switch off refuses; with one, attaches', async () => {
    answers.set(portOf('chat-api'), () => ({ status: 200 }));
    await expect(StackTunnel.run(['up', ...WS], config)).rejects.toThrow(/chat-api: cannot tell/);
    vi.spyOn(proto, 'getTunnelState').mockReturnValue({
      ...tunnelState,
      contract: (_d, id) => (id === 'chat-api' ? JSON.stringify({ [KEY]: '' }) : null),
    });
    await StackTunnel.run(['up', ...WS], config);
    expect(tunnelVerbs).toEqual(['up']);
  });

  it('(c) race, tunnel side: a binder that comes up while frpc attaches takes the tunnel straight back down', async () => {
    const inner = (proto.getRunner as () => Runner)();
    vi.spyOn(proto, 'getRunner').mockReturnValue({
      async run(spec: ScriptInvocation): Promise<RunResult> {
        const r = await inner.run(spec);
        // A racing plain `up` brings programs-api up with the mock while tunnel.sh runs.
        if (spec.command.endsWith('tunnel.sh') && spec.args[0] === 'up') answers.set(portOf('programs-api'), takesBareName);
        return r;
      },
    });
    await expect(StackTunnel.run(['up', ...WS], config)).rejects.toThrow(/tunnel was taken down again[\s\S]*programs-api: mock verifier bound/);
    expect(tunnelVerbs).toEqual(['up', 'down']);
    expect(frpc).toBe(false);
  });

  it('(c) race, launch side: frpc attaching mid-launch stops the mock binders this launch started and fails it', async () => {
    let waves = 0;
    vi.spyOn(proto, 'getTunnelState').mockReturnValue({
      ...tunnelState,
      // Read once to build the env (no tunnel), then true from the first post-wave check on.
      live: () => {
        waves += 1;
        return waves > 1;
      },
    });
    await expect(StackUp.run([...FAST, ...WS], config)).rejects.toThrow();
    const out = printed.join('\n');
    expect(out).toMatch(/the tunnel attached while this launch was running: .*launched with SAGA_LOCAL_SERVICE_IDENTITY=mock/);
    settle();
  });
});
