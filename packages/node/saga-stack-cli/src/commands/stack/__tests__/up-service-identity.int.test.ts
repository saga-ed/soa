/**
 * `stack up` / `stack verify --service-identity` (soa#605) and the per-slot
 * sessions read secret (qboard#967) — the commands driven end to end against
 * fake seams. Nothing here spawns, fetches or writes a file.
 */

import { resolve } from 'node:path';
import { Config } from '@oclif/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installCoreSeams } from '../../../__tests__/helpers/seams.js';
import { BaseCommand } from '../../../base-command.js';
import { TUNNEL_NOTICE } from '../../../core/service-identity.js';
import type { GitRunner, LaunchSpec, ViteClear } from '../../../runtime/index.js';
import type { IdentityFetch, MockExposureProbe } from '../../../runtime/service-identity.js';
import StackUp from '../up.js';
import StackVerify from '../verify.js';

const PKG_ROOT = process.cwd();
const SOA_ROOT = resolve(PKG_ROOT, '..', '..', '..');
const WS = ['--soa', SOA_ROOT, '--dev', '/fixed/dev'];
const FAST = ['--no-seed', '--no-auto-pull', '--skip-prep'];
const KEY = 'SAGA_LOCAL_SERVICE_IDENTITY';

/** An obviously fake value, easy to grep for in everything the command prints. */
const SENTINEL = 'FAKE-SENTINEL-READ-VALUE-7f3a9c';

let config: Config;
let launches: LaunchSpec[];
let printed: string[];
let fetchFn: IdentityFetch;
let exposure: MockExposureProbe;
let exposureAsked: string[];
let contracts: Record<string, string>;

beforeEach(async () => {
  config = await Config.load(PKG_ROOT);
  printed = [];
  launches = installCoreSeams({ pidBase: 6000, prepFresh: true }).launches;

  const proto = BaseCommand.prototype as unknown as Record<string, (...a: never[]) => unknown>;
  const gitRunner: GitRunner = {
    async statusPorcelain() { return ''; },
    async branchShowCurrent() { return 'main'; },
    async symbolicRefDefault() { return 'main'; },
    async fetch() { return true; },
    async hasUpstream() { return true; },
    async revListCount() { return 0; },
    async mergeFfOnly() { return true; },
  };
  const viteClear: ViteClear = { async clear() { return { removed: [] }; } };
  vi.spyOn(proto, 'getGitRunner').mockReturnValue(gitRunner);
  vi.spyOn(proto, 'getViteClear').mockReturnValue(viteClear);
  vi.spyOn(proto, 'getTunnelMoniker').mockReturnValue(async () => 'testmoniker');
  vi.spyOn(proto, 'getFleekCreds').mockReturnValue(() => ({ key: 'k', secret: 's' }));
  vi.spyOn(proto, 'getTunnelFleetGen').mockReturnValue(() => null);
  vi.spyOn(proto, 'getSlotSecretStore').mockReturnValue((stateDir: string) => ({
    value: SENTINEL,
    id: 'abc123def456',
    path: `${stateDir}/sessions-read-secret`,
  }));
  // Every callee answers as a mock-bound one: a well-formed bare name is accepted,
  // no header and a malformed value are refused.
  fetchFn = async (_url, headers) => (/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(headers['x-service-token'] ?? '') ? 200 : 401);
  vi.spyOn(proto, 'getIdentityFetch').mockImplementation((() => fetchFn) as never);
  exposureAsked = [];
  exposure = async (service) => ({ service, verdict: 'loopback-only', detail: 'not reachable on 192.0.2.10' });
  vi.spyOn(proto, 'getMockExposureProbe').mockImplementation((() => async (service: string, port: number) => {
    exposureAsked.push(`${service}:${port}`);
    return exposure(service as never, port);
  }) as never);
  contracts = {};
  vi.spyOn(proto, 'getTunnelState').mockImplementation((() => ({
    live: () => false,
    mockLaunched: () => [],
    contract: (_dir: string, id: string) => contracts[id] ?? null,
  })) as never);

  // Capture EVERYTHING the command prints: log (stdout, incl. --output-json) + warn (stderr).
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

const out = (): string => printed.join('\n');
const specOf = (id: string): LaunchSpec => launches.find((l) => l.id === id)!;

describe('stack up — the mock service verifier switch', () => {
  it('sets the switch on every launched process, guards it on the two mock binders, and says so', async () => {
    await StackUp.run(['--only', 'ads-adm-api', ...FAST, ...WS], config);

    expect(launches.length).toBeGreaterThan(3);
    for (const spec of launches) expect(spec.env[KEY], spec.id).toBe('mock');
    for (const id of ['programs-api', 'authz-api']) expect(specOf(id).adoptEnv, id).toContain(KEY);
    // ads-adm-api dials THIS slot's authz-api, and no service is told to verify for real.
    expect(specOf('ads-adm-api').env.AUTHZ_API_CLIENT_BASEURL).toBe('http://localhost:3200');
    for (const spec of launches) expect(spec.env.SVCCRED_ENABLED, spec.id).toBeUndefined();
    expect(out()).toContain(`service identity: ${KEY}=mock on every launched service`);
  });

  it('--output-json carries the switch', async () => {
    await StackUp.run(['--only', 'ads-adm-api', '--output-json', ...FAST, ...WS], config);
    const json = JSON.parse(printed.find((l) => l.trimStart().startsWith('{'))!) as Record<string, unknown>;
    expect(json.serviceIdentity).toMatchObject({ mode: 'mock', env: { [KEY]: 'mock' } });
  });

  it('--tunnel does not refuse: it launches with the switch EMPTY and prints the notice once', async () => {
    await StackUp.run(['--tunnel', ...FAST, ...WS], config);

    expect(launches.length).toBeGreaterThan(3);
    for (const spec of launches) expect(spec.env[KEY], spec.id).toBe('');
    expect(printed.filter((l) => l.includes('mock verifier is OFF'))).toEqual([TUNNEL_NOTICE]);
    expect(TUNNEL_NOTICE).toContain('service-only calls into the services that bind it (programs-api, authz-api, sessions-api, …) will be refused');
    expect(out()).not.toContain(`${KEY}=mock on every launched service`);
  });

  it('--dry-run shows the switch, in text and JSON, with and without --tunnel', async () => {
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', ...WS], config);
    expect(out()).toContain(`service identity: ${KEY}=mock on every launched service`);

    printed.length = 0;
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', '--output-json', ...WS], config);
    expect((JSON.parse(out()) as Record<string, unknown>).serviceIdentity).toMatchObject({ mode: 'mock', env: { [KEY]: 'mock' } });

    printed.length = 0;
    await StackUp.run(['--dry-run', '--tunnel', '--output-json', ...WS], config);
    expect((JSON.parse(out()) as Record<string, unknown>).serviceIdentity).toMatchObject({ mode: 'off', env: { [KEY]: '' } });
  });
});

describe('stack up — the per-slot sessions read secret', () => {
  it('gives sessions-api and its readers ONE value under their own names, and prints it nowhere', async () => {
    await StackUp.run(['--only', 'ads-adm-api', ...FAST, ...WS], config);

    expect(specOf('sessions-api').env.LIFECYCLE_READ_SHARED_SECRET).toBe(SENTINEL);
    expect(specOf('ads-adm-api').env.SESSIONS_READ_SECRET).toBe(SENTINEL);
    for (const spec of launches) {
      const holds = Object.values(spec.env).includes(SENTINEL);
      expect(holds, spec.id).toBe(['sessions-api', 'ads-adm-api', 'connect-api'].includes(spec.id));
      // The adopt contract carries the DIGEST marker for a holder — never a value key.
      expect(spec.adoptEnv?.includes('SAGA_STACK_SESSIONS_READ_SECRET_ID') ?? false, spec.id).toBe(holds);
      for (const key of spec.adoptEnv ?? []) expect(spec.env[key], `${spec.id}.${key}`).not.toBe(SENTINEL);
    }
    expect(specOf('sessions-api').env.SAGA_STACK_SESSIONS_READ_SECRET_ID).toBe('abc123def456');

    expect(out()).not.toContain(SENTINEL);
    expect(out()).toContain('sessions read secret: per-slot value in ');
    expect(out()).toContain('(0600, id abc123def456) -> sessions-api, ads-adm-api');
  });

  it('--output-json names the file, the digest and the holders — never the value', async () => {
    await StackUp.run(['--only', 'ads-adm-api', '--output-json', ...FAST, ...WS], config);
    expect(out()).not.toContain(SENTINEL);
    const json = JSON.parse(printed.find((l) => l.trimStart().startsWith('{'))!) as {
      sessionsReadSecret: { id: string; services: string[] };
    };
    expect(json.sessionsReadSecret).toMatchObject({ id: 'abc123def456', services: ['sessions-api', 'ads-adm-api'] });
  });

  it('is not resolved when sessions-api is not launching', async () => {
    await StackUp.run(['--only', 'iam-api', ...FAST, ...WS], config);
    for (const spec of launches) expect(Object.values(spec.env)).not.toContain(SENTINEL);
    expect(out()).not.toContain('sessions read secret');
  });
});

describe('stack up --dry-run — the read secret keys and the seed line', () => {
  const proto = BaseCommand.prototype as unknown as Record<string, (...a: never[]) => unknown>;

  // The test run opts out of the real store globally; these tests are about the opted-in plan.
  beforeEach(() => {
    vi.stubEnv('SAGA_STACK_SESSIONS_READ_SECRET', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shows who would hold the read secret and under which key, masked — as a real up does — and generates nothing', async () => {
    const asked: ({ create?: boolean } | undefined)[] = [];
    vi.spyOn(proto, 'getSlotSecretStore').mockReturnValue(((stateDir: string, opts?: { create?: boolean }) => {
      asked.push(opts);
      return { value: SENTINEL, id: 'abc123def456', path: `${stateDir}/sessions-read-secret` };
    }) as never);
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', ...WS], config);

    expect(asked).toEqual([{ create: false }]);
    expect(out()).not.toContain(SENTINEL);
    const line = printed.find((l) => l.startsWith('sessions read secret:'))!;
    expect(line).toMatch(/per-slot value in .*\/sessions-read-secret \(0600, id abc123def456\) -> /);
    expect(line).toContain('sessions-api LIFECYCLE_READ_SHARED_SECRET=<masked>');
    expect(line).toContain('ads-adm-api SESSIONS_READ_SECRET=<masked>');
    expect(launches).toEqual([]);
  });

  it('a slot with no value yet: says up would generate one, still names the keys; JSON carries names only', async () => {
    vi.spyOn(proto, 'getSlotSecretStore').mockReturnValue((() => undefined) as never);
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', '--slot', '3', ...WS], config);
    expect(out()).toMatch(/sessions read secret: none yet for this slot — up generates one in .*sessions-read-secret \(0600\) -> sessions-api LIFECYCLE_READ_SHARED_SECRET=<masked>/);

    printed.length = 0;
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', '--output-json', ...WS], config);
    const json = JSON.parse(out()) as { sessionsReadSecret: { state: string; id: string | null; services: string[]; env: Record<string, Record<string, string>> } };
    expect(json.sessionsReadSecret).toMatchObject({
      state: 'would-generate',
      id: null,
      services: ['sessions-api', 'ads-adm-api'],
      env: { 'sessions-api': { LIFECYCLE_READ_SHARED_SECRET: '<masked>' }, 'ads-adm-api': { SESSIONS_READ_SECRET: '<masked>' } },
    });
  });

  it('an unusable secret file does not fail the dry-run; no holder in the launch set prints nothing', async () => {
    vi.spyOn(proto, 'getSlotSecretStore').mockReturnValue((() => {
      throw new Error('owned by another user');
    }) as never);
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', ...WS], config);
    expect(out()).toContain('sessions read secret: none yet for this slot');

    printed.length = 0;
    await StackUp.run(['--only', 'iam-api', '--dry-run', ...WS], config);
    expect(out()).not.toContain('sessions read secret');
  });

  it('opted out: says the keys stay unset', async () => {
    vi.stubEnv('SAGA_STACK_SESSIONS_READ_SECRET', 'off');
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', ...WS], config);
    expect(out()).toContain('sessions read secret: opted out (SAGA_STACK_SESSIONS_READ_SECRET=off) — left unset on sessions-api, ads-adm-api');
  });

  it('--no-seed: the dry-run does NOT say it will seed, in text or JSON', async () => {
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', '--no-seed', ...WS], config);
    expect(out()).toMatch(/native partial-stack: would launch \d+ service\(s\); no seed \(--no-seed: launch only\)/);
    expect(out()).not.toMatch(/and seed/);
    expect(out()).not.toMatch(/^ {2}(offline|online):/m);

    printed.length = 0;
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', '--no-seed', '--output-json', ...WS], config);
    expect((JSON.parse(out()) as { seed: unknown }).seed).toEqual({ noSeed: true, offline: [], online: [], skipped: [] });

    // Without the flag the seed plan is still shown.
    printed.length = 0;
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', ...WS], config);
    expect(out()).toMatch(/would launch \d+ service\(s\) and seed/);
  });
});

describe('stack verify --service-identity', () => {
  it('passes when each mock binder accepts the bare name and refuses no header; other callees are skipped', async () => {
    await StackVerify.run(['--only', 'ads-adm-api', '--service-identity', '--porcelain', ...WS], config);
    expect(printed).toEqual(
      expect.arrayContaining([
        'ads-adm-api->programs-api=pass',
        'ads-adm-api->authz-api=pass',
        'ads-adm-api->sessions-api=pass',
        'ads-adm-api->iam-api=skip',
        'passed=true',
      ]),
    );
  });

  it('a callee whose checkout predates the mock is SKIPPED with the reason, and does not fail the run', async () => {
    // sessions-api from a checkout without the mock: it trusts any header value.
    fetchFn = async (url, headers) => {
      const token = headers['x-service-token'];
      if (url.includes('sessions.service.orgsByIds')) return token ? 200 : 401;
      return token && !token.includes('.') ? 200 : 401;
    };
    await StackVerify.run(['--only', 'ads-adm-api', '--service-identity', ...WS], config);
    const row = printed.find((l) => l.includes('ads-adm-api → sessions-api'))!;
    expect(row).toContain('no mock verifier in the callee');
    expect(out()).toContain('verify --service-identity: PASS — 2 link(s) probed, 3 skipped');
  });

  it('asks ads-adm-api directly — no stack service calls it, so no link row would ever show its mock', async () => {
    const asked: string[] = [];
    fetchFn = async (url, headers) => {
      if (url.includes('service.attendance.getBySessionIds')) asked.push(headers['x-service-token'] ?? '(none)');
      return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(headers['x-service-token'] ?? '') ? 200 : 401;
    };
    await StackVerify.run(['--only', 'ads-adm-api', '--service-identity', ...WS], config);
    expect(asked.sort()).toEqual(['(none)', 'ss-verify', 'ss.not-a-client-id']);
    expect(printed.find((l) => l.includes('(no stack caller) → ads-adm-api'))).toContain('no header refused; a malformed value refused');
    expect(out()).toMatch(/PASS — .*; 1 of 1 uncalled binder\(s\) probed directly/);

    // From a checkout without the mock it trusts any value: skipped, the run still passes.
    printed = [];
    fetchFn = async (url, headers) => {
      const token = headers['x-service-token'];
      if (url.includes('service.attendance.getBySessionIds')) return token ? 200 : 401;
      return token && !token.includes('.') ? 200 : 401;
    };
    await StackVerify.run(['--only', 'ads-adm-api', '--service-identity', '--porcelain', ...WS], config);
    expect(printed).toEqual(expect.arrayContaining(['binder:ads-adm-api=skip', 'passed=true']));

    // It answers a call with no header: not gating at all — fails the run.
    printed = [];
    fetchFn = async (url, headers) => {
      if (url.includes('service.attendance.getBySessionIds')) return headers['x-service-token']?.includes('.') ? 401 : 200;
      return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(headers['x-service-token'] ?? '') ? 200 : 401;
    };
    await expect(StackVerify.run(['--only', 'ads-adm-api', '--service-identity', '--porcelain', ...WS], config)).rejects.toThrow();
    expect(printed).toEqual(expect.arrayContaining(['binder:ads-adm-api=fail', 'passed=false']));
  });

  it('probes the slot’s own ports', async () => {
    const urls: string[] = [];
    fetchFn = async (url, headers) => {
      urls.push(url);
      return headers['x-service-token'] ? 200 : 401;
    };
    await StackVerify.run(['--only', 'ads-adm-api', '--service-identity', '--slot', '2', ...WS], config);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).not.toMatch(/localhost:(3200|3006)\//);
  });

  it('fails (exit 1) when a callee refuses the bare name — it did not bind the mock', async () => {
    fetchFn = async () => 401;
    await expect(
      StackVerify.run(['--only', 'ads-adm-api', '--service-identity', '--output-json', ...WS], config),
    ).rejects.toThrow();
    const json = JSON.parse(out()) as { serviceIdentity: { passed: boolean; links: { callee: string; verdict: string }[] } };
    expect(json.serviceIdentity.passed).toBe(false);
    expect(json.serviceIdentity.links.filter((l) => l.verdict === 'fail').map((l) => l.callee).sort()).toEqual([
      'authz-api',
      'programs-api',
      'sessions-api',
    ]);
  });
});

describe('stack up — a mock-verifying service listens on loopback only', () => {
  const BIND = 'SAGA_LOCAL_BIND_HOST';

  it('gives every mock binder the loopback bind with the switch, guards it in their adopt contract, and says so', async () => {
    await StackUp.run(['--only', 'ads-adm-api', ...FAST, ...WS], config);

    for (const spec of launches) {
      const binder = ['programs-api', 'authz-api', 'sessions-api', 'ads-adm-api'].includes(spec.id);
      expect(spec.env[BIND], spec.id).toBe(binder ? '127.0.0.1' : undefined);
      expect(spec.adoptEnv?.includes(BIND) ?? false, spec.id).toBe(binder);
      // The rule itself: never the mock on a mock binder without the bind.
      if (binder) expect(spec.env[KEY], spec.id).toBe('mock');
    }
    expect(out()).toMatch(/service bind: authz-api, programs-api, sessions-api, ads-adm-api on 127\.0\.0\.1 \(SAGA_LOCAL_BIND_HOST; they bind the mock verifier\)/);
    // Each binder was asked, on its own port, once it was up.
    expect(exposureAsked.sort()).toEqual(['ads-adm-api:5005', 'authz-api:3200', 'programs-api:3006', 'sessions-api:3007']);
  });

  it('the whole stack with playback: all eight binders get the bind and the adopt keys; nothing else does', async () => {
    await StackUp.run(['--only', 'ads-adm-api,sis-api', '--with', 'playback', ...FAST, ...WS], config);
    const binders = ['programs-api', 'authz-api', 'sessions-api', 'ads-adm-api', 'sis-api', 'transcripts-api', 'insights-api', 'chat-api'];
    expect(launches.map((l) => l.id)).toEqual(expect.arrayContaining(binders));
    for (const id of binders) {
      expect(specOf(id).env[BIND], id).toBe('127.0.0.1');
      expect(specOf(id).env[KEY], id).toBe('mock');
      expect(specOf(id).adoptEnv, id).toEqual(expect.arrayContaining([KEY, BIND]));
    }
    for (const spec of launches) if (!binders.includes(spec.id)) expect(BIND in spec.env, spec.id).toBe(false);
    // No service-identity link is declared into the playback services: the allow-list key stays unset.
    for (const id of ['transcripts-api', 'insights-api', 'chat-api']) expect('INGEST_CLIENT_IDS' in specOf(id).env, id).toBe(false);
    expect(exposureAsked.map((a) => a.split(':')[0]).sort()).toEqual([...binders].sort());
  });

  it('--tunnel keeps today’s listen address: no bind key, no exposure check', async () => {
    await StackUp.run(['--tunnel', ...FAST, ...WS], config);
    for (const spec of launches) expect(BIND in spec.env, spec.id).toBe(false);
    expect(exposureAsked).toEqual([]);
  });

  it('--dry-run and --output-json show each service’s listen address', async () => {
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', ...WS], config);
    expect(out()).toMatch(/service bind: authz-api, programs-api, sessions-api, ads-adm-api on 127\.0\.0\.1/);
    expect(out()).toMatch(/all interfaces: .*iam-api/);

    printed.length = 0;
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', '--output-json', ...WS], config);
    const dry = (JSON.parse(out()) as { serviceIdentity: { bind: Record<string, { address: string; via: string; loopback: boolean }> } })
      .serviceIdentity.bind;
    expect(dry['programs-api']).toEqual({ address: '127.0.0.1', via: 'SAGA_LOCAL_BIND_HOST=127.0.0.1', loopback: true });
    expect(dry['authz-api']?.address).toBe('127.0.0.1');
    expect(dry['iam-api']?.address).toBe('all interfaces');

    printed.length = 0;
    await StackUp.run(['--dry-run', '--tunnel', '--output-json', ...WS], config);
    const tunnelled = (JSON.parse(out()) as { serviceIdentity: { bind: Record<string, { address: string; via: string }> } }).serviceIdentity.bind;
    expect(tunnelled['programs-api']).toMatchObject({ address: 'all interfaces', via: 'SAGA_LOCAL_BIND_HOST not set (the mock verifier is off)' });

    printed.length = 0;
    await StackUp.run(['--only', 'ads-adm-api', '--output-json', ...FAST, ...WS], config);
    const real = JSON.parse(printed.find((l) => l.trimStart().startsWith('{'))!) as {
      serviceIdentity: { bind: Record<string, { address: string }>; exposure: { service: string; verdict: string }[] };
    };
    expect(real.serviceIdentity.bind['programs-api']?.address).toBe('127.0.0.1');
    expect(real.serviceIdentity.exposure.map((e) => `${e.service}=${e.verdict}`).sort()).toEqual([
      'ads-adm-api=loopback-only',
      'authz-api=loopback-only',
      'programs-api=loopback-only',
      'sessions-api=loopback-only',
    ]);
  });

  it('REFUSES the launch when a mock binder answers beyond loopback: stops it, names the cause, launches nothing after it', async () => {
    exposure = async (service) =>
      service === 'programs-api'
        ? { service, verdict: 'exposed', detail: 'answers a service-only call carrying a bare service name on 192.0.2.10 (HTTP 200) — it binds the mock verifier but is NOT listening on loopback only' }
        : { service, verdict: 'loopback-only', detail: 'not reachable on 192.0.2.10' };
    const stopped: string[] = [];
    const launcher = (BaseCommand.prototype as unknown as { getLauncher: (d: string) => { stopServices: (ids: string[]) => Promise<unknown> } }).getLauncher('x');
    const realStop = launcher.stopServices.bind(launcher);
    launcher.stopServices = async (ids: string[]) => {
      stopped.push(...ids);
      return realStop(ids);
    };

    await expect(StackUp.run(['--only', 'ads-adm-api', ...FAST, ...WS], config)).rejects.toThrow();

    expect(stopped).toEqual(['programs-api']);
    expect(out()).toContain('service launch FAILED at programs-api');
    expect(out()).toContain('SAGA_LOCAL_BIND_HOST=127.0.0.1 and did not honour it');
    expect(out()).toContain('It has been stopped.');
    // ads-adm-api depends on programs-api: it is never started against the exposed process.
    expect(launches.map((l) => l.id)).not.toContain('ads-adm-api');
  });

  it('a checkout without the mock (reachable, bare name refused) and a machine with no other address do not fail the launch', async () => {
    exposure = async (service) =>
      service === 'programs-api'
        ? { service, verdict: 'no-mock', detail: 'reachable beyond loopback, but a bare service name is refused there (no mock verifier is bound)' }
        : { service, verdict: 'unchecked', detail: 'this machine has no non-loopback address to check on' };
    await StackUp.run(['--only', 'ads-adm-api', ...FAST, ...WS], config);
    expect(launches.map((l) => l.id)).toContain('ads-adm-api');
    // The one that could not be checked is said out loud, not passed over.
    expect(out()).toContain('service bind: authz-api not checked from a non-loopback address');
    expect(out()).toContain('service bind: programs-api skipped — reachable beyond loopback, but a bare service name is refused there');
  });

  it('COMPATIBILITY: a binder from a checkout with no mock at all (it trusts any header) is skipped with the reason — the slot comes up', async () => {
    const stopped: string[] = [];
    const launcher = (BaseCommand.prototype as unknown as { getLauncher: (d: string) => { stopServices: (ids: string[]) => Promise<unknown> } }).getLauncher('x');
    const realStop = launcher.stopServices.bind(launcher);
    launcher.stopServices = async (ids: string[]) => {
      stopped.push(...ids);
      return realStop(ids);
    };
    exposure = async (service) =>
      service === 'sessions-api' || service === 'ads-adm-api'
        ? { service, verdict: 'pre-mock', detail: 'no mock verifier in this checkout: on 192.0.2.10 it trusts any x-service-token value' }
        : { service, verdict: 'loopback-only', detail: 'not reachable on 192.0.2.10' };
    await StackUp.run(['--only', 'ads-adm-api', ...FAST, ...WS], config);
    expect(stopped).toEqual([]);
    expect(launches.map((l) => l.id)).toContain('ads-adm-api');
    // It was still handed both settings: a checkout without the mock reads neither.
    expect(specOf('sessions-api').env[BIND]).toBe('127.0.0.1');
    expect(out()).toContain('service bind: sessions-api skipped — no mock verifier in this checkout');
    expect(out()).toContain('service bind: ads-adm-api skipped — no mock verifier in this checkout');
  });
});

describe('stack verify --service-identity — the listen address', () => {
  it('asserts the launch plan statically and checks each mock binder beyond loopback', async () => {
    await StackVerify.run(['--only', 'ads-adm-api', '--service-identity', '--porcelain', ...WS], config);
    expect(printed).toEqual(
      expect.arrayContaining([
        'bind:programs-api=pass',
        'bind:authz-api=pass',
        'bind:sessions-api=pass',
        'bind:ads-adm-api=pass',
        'exposure:programs-api=loopback-only',
        'exposure:authz-api=loopback-only',
        'exposure:sessions-api=loopback-only',
        'exposure:ads-adm-api=loopback-only',
        'passed=true',
      ]),
    );
    expect(exposureAsked.sort()).toEqual(['ads-adm-api:5005', 'authz-api:3200', 'programs-api:3006', 'sessions-api:3007']);
  });

  it('a pre-mock binder beyond loopback is a skipped row, not a failure', async () => {
    exposure = async (service) =>
      service === 'sessions-api'
        ? { service, verdict: 'pre-mock', detail: 'no mock verifier in this checkout: …' }
        : { service, verdict: 'loopback-only', detail: 'not reachable on 192.0.2.10' };
    await StackVerify.run(['--only', 'ads-adm-api', '--service-identity', '--porcelain', ...WS], config);
    expect(printed).toEqual(expect.arrayContaining(['exposure:sessions-api=pre-mock', 'passed=true']));
  });

  it('fails (exit 1) when the recorded launch carries the mock without the loopback bind', async () => {
    contracts['programs-api'] = JSON.stringify({ [KEY]: 'mock' });
    await expect(
      StackVerify.run(['--only', 'ads-adm-api', '--service-identity', '--output-json', ...WS], config),
    ).rejects.toThrow();
    const json = JSON.parse(out()) as { serviceIdentity: { passed: boolean; bind: { service: string; verdict: string; detail: string }[] } };
    expect(json.serviceIdentity.passed).toBe(false);
    expect(json.serviceIdentity.bind.find((b) => b.service === 'programs-api')).toMatchObject({ verdict: 'fail' });
    expect(json.serviceIdentity.bind.find((b) => b.service === 'authz-api')).toMatchObject({ verdict: 'pass' });
  });

  it('fails (exit 1) when a mock binder answers a bare name beyond loopback, even with every link passing', async () => {
    exposure = async (service) => ({ service, verdict: 'exposed', detail: 'answers … on 192.0.2.10' });
    await expect(
      StackVerify.run(['--only', 'ads-adm-api', '--service-identity', ...WS], config),
    ).rejects.toThrow();
    expect(out()).toContain('programs-api beyond loopback');
    expect(out()).toContain('verify --service-identity: FAIL — 4 failed check(s)');
  });

  it('reads the recorded contract from the slot’s own state dir', async () => {
    const asked: string[] = [];
    vi.spyOn(BaseCommand.prototype as never, 'getTunnelState').mockImplementation((() => ({
      live: () => false,
      mockLaunched: () => [],
      contract: (dir: string, id: string) => {
        asked.push(`${dir}:${id}`);
        return null;
      },
    })) as never);
    await StackVerify.run(['--only', 'ads-adm-api', '--service-identity', '--slot', '2', '--porcelain', ...WS], config);
    expect(asked.length).toBe(4);
    for (const a of asked) expect(a).toMatch(/s2|slot-?2|-2/);
  });
});
