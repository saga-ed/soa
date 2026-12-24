/**
 * `stack verify` — the authz programs projection row — through the real oclif
 * parse, every seam faked. No request leaves the process.
 */

import { resolve } from 'node:path';
import { Config } from '@oclif/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installCoreSeams } from '../../../__tests__/helpers/seams.js';
import { BaseCommand } from '../../../base-command.js';
import { deriveInstance } from '../../../core/derive-instance.js';
import type { ProbeResult } from '../../../runtime/index.js';
import StackVerify from '../verify.js';

const PKG_ROOT = process.cwd();
const SOA_ROOT = resolve(PKG_ROOT, '..', '..', '..');
const WS = ['--soa', SOA_ROOT, '--dev', '/fixed/dev'];
const CONSUMER = 'authz-api.programs-projection';

type Proto = Record<string, (...a: never[]) => unknown>;
const proto = BaseCommand.prototype as unknown as Proto;

let config: Config;
let printed: string[];
let asked: string[];
let body: unknown;
let downPorts: Set<number>;

const out = (): string => printed.join('\n');

beforeEach(async () => {
  config = await Config.load(PKG_ROOT);
  printed = [];
  asked = [];
  body = { projection: { warmedAt: { [CONSUMER]: '2026-12-14T10:00:00.000Z' } } };
  downPorts = new Set();
  installCoreSeams({ pidBase: 8000, prepFresh: true });
  vi.spyOn(proto, 'getProber').mockReturnValue({
    async probe(url: string): Promise<ProbeResult> {
      return { ok: !downPorts.has(Number(new URL(url).port)), status: 200 };
    },
  });
  vi.spyOn(proto, 'getRepoDirCheck').mockReturnValue(() => true);
  vi.spyOn(proto, 'getForeignProcs').mockReturnValue({ async find() { return []; }, async reap() { return []; } } as never);
  vi.spyOn(proto, 'getJsonFetch').mockReturnValue((async (url: string) => {
    asked.push(url);
    return body;
  }) as never);
  vi.spyOn(BaseCommand.prototype, 'log').mockImplementation((...args: unknown[]) => {
    printed.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('stack verify — is authz-api’s programs projection warm', () => {
  it('warm: one unauthenticated read of authz-api’s own /health/details, reported with the time', async () => {
    await StackVerify.run(['--only', 'ads-adm-api', ...WS], config);
    expect(asked).toEqual(['http://localhost:3200/health/details']);
    expect(out()).toContain('authz programs projection: warm since 2026-12-14T10:00:00.000Z');
    expect(out()).toContain('verify: PASS');
  });

  it('cold: says so, names the fix for the slot, and does NOT fail the health gate', async () => {
    body = { projection: { warmedAt: { 'authz-api.iam-projection': '2026-12-01T00:00:00.000Z' } } };
    await StackVerify.run(['--only', 'ads-adm-api', '--slot', '8', ...WS], config);
    expect(asked).toEqual([`http://localhost:${deriveInstance({ slot: 8 }).portOverrides['authz-api']}/health/details`]);
    expect(out()).toContain('authz programs projection: COLD');
    expect(out()).toContain('ss stack run-job programs-api scope-edges-backfill --slot 8 && ss stack run-job programs-api school-mapping-snapshot --slot 8');
    expect(out()).toContain('verify: PASS');
  });

  it('--porcelain and --output-json carry the state', async () => {
    body = { projection: { warmedAt: {} } };
    await StackVerify.run(['--only', 'ads-adm-api', '--porcelain', ...WS], config);
    expect(printed).toEqual(expect.arrayContaining(['authz-programs-projection=cold', 'passed=true']));

    printed.length = 0;
    await StackVerify.run(['--only', 'ads-adm-api', '--output-json', ...WS], config);
    const json = JSON.parse(out()) as { passed: boolean; authzProgramsProjection: { state: string; consumer: string; warmedAt: string | null } };
    expect(json.passed).toBe(true);
    expect(json.authzProgramsProjection).toMatchObject({ state: 'cold', consumer: CONSUMER, warmedAt: null });
  });

  it('an authz-api that does not report warmth (an older checkout) or does not answer is "unknown", not cold', async () => {
    body = { status: 'healthy' };
    await StackVerify.run(['--only', 'ads-adm-api', '--porcelain', ...WS], config);
    expect(printed).toContain('authz-programs-projection=unknown');

    printed.length = 0;
    body = null;
    await StackVerify.run(['--only', 'ads-adm-api', ...WS], config);
    expect(out()).toContain('authz programs projection: authz-api did not answer /health/details');
  });

  it('is not asked when authz-api is down, or when either end is outside the verified set', async () => {
    downPorts = new Set([3200]);
    await expect(StackVerify.run(['--only', 'ads-adm-api', ...WS], config)).rejects.toThrow();
    expect(asked).toEqual([]);
    expect(out()).not.toContain('authz programs projection');

    downPorts = new Set();
    printed.length = 0;
    await StackVerify.run(['--only', 'iam-api', ...WS], config);
    expect(asked).toEqual([]);
    expect(out()).not.toContain('authz programs projection');
  });
});

describe('stack up — the projection warm-up is an online seed step', () => {
  const backfills = (runs: { command: string; args: string[] }[]): string[] =>
    runs.filter((r) => r.command === 'node' && /backfill-(scope-edges|school-mapping-snapshot)-cli\.js$/.test(r.args[0] ?? '')).map((r) => r.args.join(' '));
  const FAST = ['--no-auto-pull', '--skip-prep'];

  // Imported lazily so this file's verify-only seams stay minimal above.
  const up = async (argv: string[]): Promise<{ command: string; args: string[] }[]> => {
    const { default: StackUp } = await import('../up.js');
    const seams = installCoreSeams({ pidBase: 8100, prepFresh: true });
    vi.spyOn(proto, 'getGitRunner').mockReturnValue({} as never);
    vi.spyOn(proto, 'getViteClear').mockReturnValue({ async clear() { return { removed: [] }; } } as never);
    vi.spyOn(proto, 'getSlotFleetGen').mockReturnValue((() => null) as never);
    vi.spyOn(BaseCommand.prototype, 'warn').mockImplementation(((m: string) => m) as never);
    await StackUp.run([...argv, ...FAST, ...WS], config);
    return seams.runs;
  };

  it('a seeding up runs both backfills, after programs-api and authz-api are launched, in slot 8’s own env', async () => {
    const runs = await up(['--only', 'ads-adm-api', '--slot', '8']);
    expect(backfills(runs)).toEqual([
      'dist/prisma/backfill-scope-edges-cli.js',
      'dist/prisma/backfill-school-mapping-snapshot-cli.js --consumer-ready --allow-empty',
    ]);
    expect(out()).toMatch(/seed online: .*programs-scope-edges-backfill, programs-school-mapping-snapshot/);
  });

  it('--no-seed runs neither', async () => {
    const runs = await up(['--only', 'ads-adm-api', '--slot', '8', '--no-seed']);
    expect(backfills(runs)).toEqual([]);
    expect(out()).not.toContain('programs-scope-edges-backfill');
  });

  it('--dry-run shows them in the online plan (and not at all with --no-seed)', async () => {
    await up(['--only', 'ads-adm-api', '--dry-run']);
    expect(out()).toMatch(/online: .*programs-scope-edges-backfill, programs-school-mapping-snapshot/);
    printed.length = 0;
    await up(['--only', 'ads-adm-api', '--dry-run', '--no-seed']);
    expect(out()).not.toContain('programs-scope-edges-backfill');
  });
});
