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
import type { IdentityFetch } from '../../../runtime/service-identity.js';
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
  fetchFn = async (_url, headers) => (headers['x-service-token'] ? 200 : 401);
  vi.spyOn(proto, 'getIdentityFetch').mockImplementation((() => fetchFn) as never);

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
    expect(json.serviceIdentity).toEqual({ mode: 'mock', env: { [KEY]: 'mock' } });
  });

  it('--tunnel does not refuse: it launches with the switch EMPTY and prints the notice once', async () => {
    await StackUp.run(['--tunnel', ...FAST, ...WS], config);

    expect(launches.length).toBeGreaterThan(3);
    for (const spec of launches) expect(spec.env[KEY], spec.id).toBe('');
    expect(printed.filter((l) => l.includes('mock verifier is OFF'))).toEqual([TUNNEL_NOTICE]);
    expect(TUNNEL_NOTICE).toContain('service-only calls into programs-api and authz-api will be refused');
    expect(out()).not.toContain(`${KEY}=mock on every launched service`);
  });

  it('--dry-run shows the switch, in text and JSON, with and without --tunnel', async () => {
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', ...WS], config);
    expect(out()).toContain(`service identity: ${KEY}=mock on every launched service`);

    printed.length = 0;
    await StackUp.run(['--only', 'ads-adm-api', '--dry-run', '--output-json', ...WS], config);
    expect((JSON.parse(out()) as Record<string, unknown>).serviceIdentity).toEqual({ mode: 'mock', env: { [KEY]: 'mock' } });

    printed.length = 0;
    await StackUp.run(['--dry-run', '--tunnel', '--output-json', ...WS], config);
    expect((JSON.parse(out()) as Record<string, unknown>).serviceIdentity).toEqual({ mode: 'off', env: { [KEY]: '' } });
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

describe('stack verify --service-identity', () => {
  it('passes when each mock binder accepts the bare name and refuses no header; other callees are skipped', async () => {
    await StackVerify.run(['--only', 'ads-adm-api', '--service-identity', '--porcelain', ...WS], config);
    expect(printed).toEqual(
      expect.arrayContaining([
        'ads-adm-api->programs-api=pass',
        'ads-adm-api->authz-api=pass',
        'ads-adm-api->sessions-api=skip',
        'ads-adm-api->iam-api=skip',
        'passed=true',
      ]),
    );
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
    ]);
  });
});
