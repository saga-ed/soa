/**
 * `stack up --for <target…>` in-process against SYNTHETIC mesh manifests written
 * into a temp dir. The members carry generic `example-*` ids; the ones ss runs
 * name the ss service in `also_known_as` (how a real manifest names them too).
 *
 * NOTHING real starts: the dry-run never reaches a launcher, and the real-run cases
 * replace every launch seam with the shared fake battery (`installCoreSeams`, the
 * boundary the `--only` suites stub), so a "launch" is a recorded LaunchSpec.
 *
 * Covers: the dry-run prints exactly what `ss mesh closure` prints, then the plan;
 * every cut reaches the same walk; mapping to an ss service, a stand-in and nothing;
 * refuse (exit 20) vs --allow-missing; no manifest (exit 15, no fallback); --for is
 * exclusive with --only/--with/--workspace/--sandbox and the cut flags need it; the
 * launch set is NOT re-expanded by ss's own closure; the launch record's `for` block.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Config } from '@oclif/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseCommand } from '../../../base-command.js';
import { computeClosure } from '../../../core/closure.js';
import { manifest } from '../../../core/manifest/index.js';
import type { StandInDef } from '../../../core/mesh-launch.js';
import { makeClaimWriter } from '../../../runtime/claim.js';
import type { GitRunner, LaunchSpec } from '../../../runtime/index.js';
import { STACK_UP_FOR_EXIT } from '../../../runtime/mesh-artifact.js';
import { installCoreSeams } from '../../../__tests__/helpers/seams.js';
import MeshClosure from '../../mesh/closure.js';
import StackUp from '../up.js';

const PKG_ROOT = process.cwd();
const SOA_ROOT = resolve(PKG_ROOT, '..', '..', '..');
const WS = ['--soa', SOA_ROOT, '--dev', '/fixed/dev'];
/** A real run that touches nothing but the fake seams. */
const QUIET = ['--no-seed', '--no-auto-pull', '--skip-prep', ...WS];

let config: Config;
let work: string;
let state: string;
let mesh: string;
let out: string[];
let errs: string[];
let launches: LaunchSpec[];

const SHA = 'e'.repeat(40);
const member = (id: string, kind: string, aka: string[] = []) => ({ id, also_known_as: aka, kind, repo: 'example-org/alpha' });

/**
 *   example-web (web)  --browser-->  example-sessions  --call-->  example-iam  --verifies-keyset-->  example-gate (lambda)
 *   example-sessions --call [conditional]--> example-ledger      (ss runs nothing for it)
 *   example-iam      --call [envs: prod]-->  example-ledger
 *   example-feed publishes an event example-sessions consumes   (ss runs nothing for it)
 */
function manifestBody(): string {
  return `${JSON.stringify(
    {
      schema_version: 2,
      generated_at: '2026-01-02T03:04:05Z',
      coverage: { state: 'complete', repos_absent: [], repos_out_of_step: [], repos_read: [{ repo: 'example-org/alpha', commit: SHA }] },
      inputs: [],
      members: [
        member('example-web', 'web', ['saga-dash']),
        member('example-sessions', 'service', ['sessions-api']),
        member('example-iam', 'service', ['iam-api']),
        member('example-gate', 'lambda'),
        member('example-ledger', 'service'),
        member('example-feed', 'worker'),
      ],
      links: [
        { from: 'example-sessions', to: 'example-iam', kind: 'call', sign_in: 'none', conditional: false },
        { from: 'example-iam', to: 'example-gate', kind: 'verifies-keyset', sign_in: 'none', conditional: false },
        { from: 'example-sessions', to: 'example-ledger', kind: 'call', sign_in: 'none', conditional: true },
        { from: 'example-iam', to: 'example-ledger', kind: 'call', sign_in: 'none', conditional: false, envs: ['prod'] },
        { from: 'example-feed', to: 'example-sessions', kind: 'event', sign_in: 'none', via: { event: 'example.feed.v1' }, conditional: true },
      ],
      browser_links: [{ from: 'example-web', to: 'example-sessions', kind: 'browser', sign_in: 'user-cookie', conditional: false }],
      jobs: [],
      datastores: [
        { id: 'postgres', kind: 'datastore', attached_by: ['example-sessions', 'example-iam'] },
        { id: 'example-store', kind: 'datastore', attached_by: ['example-sessions'] },
      ],
    },
    null,
    2,
  )}\n`;
}

const STAND_INS: StandInDef[] = [{ member: 'example-gate', how: 'service', service: 'janus-mock-signer', what: 'janus-mock-signer (example stand-in)' }];

async function run(cmd: typeof StackUp | typeof MeshClosure, argv: string[]): Promise<number> {
  try {
    await cmd.run(argv, config);
    return 0;
  } catch (e) {
    const code = (e as { oclif?: { exit?: number } }).oclif?.exit;
    if (typeof code === 'number') return code;
    throw e;
  }
}

beforeAll(async () => {
  config = await Config.load(PKG_ROOT);
});

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'ss-up-for-int-'));
  state = join(work, 'state');
  mkdirSync(join(state, 'mesh'), { recursive: true });
  mesh = join(state, 'mesh', 'mesh.json');
  writeFileSync(mesh, manifestBody());
  out = [];
  errs = [];
  BaseCommand.resetSlotClaimLatchForTests();
  launches = installCoreSeams({ pidBase: 4000, prepFresh: true }).launches;
  vi.spyOn(StackUp.prototype as unknown as { getMeshStandIns: () => readonly StandInDef[] }, 'getMeshStandIns').mockReturnValue(STAND_INS);
  vi.spyOn(BaseCommand.prototype, 'log').mockImplementation((msg?: string) => void out.push(msg ?? ''));
  vi.spyOn(BaseCommand.prototype, 'logToStderr').mockImplementation((msg?: string) => void errs.push(msg ?? ''));
  vi.spyOn(BaseCommand.prototype, 'warn').mockImplementation(((msg: string) => msg) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(work, { recursive: true, force: true });
});

/** `ss mesh closure <argv>`'s printed lines. */
async function closureLines(argv: string[]): Promise<string[]> {
  out = [];
  expect(await run(MeshClosure, [...argv, '--state-dir', state])).toBe(0);
  const lines = out;
  out = [];
  return lines;
}

describe('stack up --for --dry-run', () => {
  it('prints exactly the `ss mesh closure` report, then the launch plan, and starts nothing', async () => {
    const closure = await closureLines(['example-sessions']);
    expect(closure[0]).toBe('mesh closure for example-sessions: 3 of 6 members');
    expect(await run(StackUp, ['--for', 'example-sessions', '--dry-run', '--state-dir', state, ...WS])).toBe(0);
    expect(out.slice(0, closure.length)).toEqual(closure);
    const rest = out.slice(closure.length);
    expect(rest[0]).toBe('dry-run launch for --for (exactly these; no ss closure): iam-api, janus-mock-signer, sessions-api');
    expect(rest).toContain('launch plan (--for): 3 member(s): 2 ss service(s), 1 stand-in(s), 0 with nothing to start');
    expect(rest).toContain('  example-gate -> janus-mock-signer (example stand-in)  [stand-in]');
    expect(rest).toContain('infrastructure: postgres -> postgres, example-store (no container in ss)');
    expect(rest).toContain('  datastores ss has no container for: example-store (datastore)');
    // The comparison footer (ss's own closure) is part of the closure report printed.
    expect(closure.some((l) => l.startsWith("compared with ss's own closure (stack up --only sessions-api --dry-run)"))).toBe(true);
    expect(launches).toEqual([]);
    expect(errs).toEqual([]);
  });

  it.each([
    ['--via', ['example-web', '--via', 'example-iam']],
    ['--without', ['example-web', '--without', 'example-iam']],
    ['--isolate', ['example-sessions', '--isolate']],
    ['--include-conditional', ['example-sessions', '--include-conditional']],
    ['--include-all-envs', ['example-iam', '--include-all-envs']],
    ['--no-browser', ['example-web', '--no-browser']],
  ])('%s passes through to the same walk', async (_cut, argv) => {
    const [target, ...cut] = argv as [string, ...string[]];
    const closure = await closureLines([target, ...cut]);
    // Exit 0 or 20 (a cut can leave a member nothing starts); the closure part is identical either way.
    const code = await run(StackUp, ['--for', target, ...cut, '--dry-run', '--state-dir', state, '--allow-missing', ...WS]);
    expect(code).toBe(0);
    expect(out.slice(0, closure.length)).toEqual(closure);
    expect(launches).toEqual([]);
  });

  it('carries the closure report and the plan under --output-json', async () => {
    expect(await run(StackUp, ['--for', 'example-sessions', '--include-conditional', '--dry-run', '--allow-missing', '--output-json', '--state-dir', state, ...WS])).toBe(0);
    const j = JSON.parse(out.join('\n'));
    expect(j.dryRun).toBe(true);
    expect(j.services).toEqual(['iam-api', 'janus-mock-signer', 'sessions-api']);
    expect(j.for.closure.options).toMatchObject({ includeConditional: true });
    const starts = Object.fromEntries(j.for.plan.members.map((m: { member: string; start: unknown }) => [m.member, m.start]));
    expect(starts['example-sessions']).toEqual({ how: 'service', service: 'sessions-api' });
    expect(starts['example-iam']).toEqual({ how: 'service', service: 'iam-api' });
    expect(starts['example-gate']).toEqual({ how: 'stand-in', via: 'service', service: 'janus-mock-signer', what: 'janus-mock-signer (example stand-in)' });
    expect(starts['example-ledger']).toEqual({ how: 'none', why: 'ss runs no service and no stand-in for it' });
    expect(starts['example-feed']).toEqual({ how: 'none', why: 'ss runs no service and no stand-in for it' });
    expect(j.for.plan.missing).toEqual([
      { member: 'example-feed', kind: 'worker', why: 'ss runs no service and no stand-in for it' },
      { member: 'example-ledger', kind: 'service', why: 'ss runs no service and no stand-in for it' },
    ]);
    expect(j.for).toMatchObject({ allowMissing: true, refused: false });
  });

  it('a member nothing starts: the dry-run says it would refuse and exits 20', async () => {
    expect(await run(StackUp, ['--for', 'example-sessions', '--include-conditional', '--dry-run', '--state-dir', state, ...WS])).toBe(STACK_UP_FOR_EXIT.missing);
    expect(out).toContain('  example-ledger [service]: NOTHING TO START — ss runs no service and no stand-in for it');
    expect(out.at(-1)).toBe(
      'would REFUSE: 2 member(s) have nothing to start: example-feed [worker], example-ledger [service] (pass --allow-missing to start the rest)',
    );
    expect(launches).toEqual([]);
  });
});

describe('stack up --for — failures before anything starts', () => {
  it('no manifest → 15 pointing at `ss mesh build`; never falls back to the hand-written closure', async () => {
    rmSync(mesh);
    expect(await run(StackUp, ['--for', 'example-sessions', '--state-dir', state, ...QUIET])).toBe(STACK_UP_FOR_EXIT.noManifest);
    expect(errs).toEqual([`no mesh manifest at ${mesh} — build one with \`ss mesh build\``]);
    expect(out).toEqual([]);
    expect(launches).toEqual([]);
    expect(await run(StackUp, ['--for', 'example-sessions', '--dry-run', '--state-dir', state, ...WS])).toBe(15);
    expect(out.some((l) => l.startsWith('dry-run closure for'))).toBe(false);
  });

  it('--manifest picks another file; an unknown target exits 19 as `ss mesh closure`', async () => {
    const other = join(work, 'other.json');
    writeFileSync(other, manifestBody());
    rmSync(mesh);
    expect(await run(StackUp, ['--for', 'example-iam', '--manifest', other, '--dry-run', '--state-dir', state, ...WS])).toBe(0);
    expect(out[0]).toBe('mesh closure for example-iam: 2 of 6 members');
    expect(await run(StackUp, ['--for', 'example-sesions', '--manifest', other, '--dry-run', '--state-dir', state, ...WS])).toBe(STACK_UP_FOR_EXIT.unknownTarget);
    expect(errs.at(-1)).toMatch(/^unknown system 'example-sesions' — close matches: example-sessions/);
  });

  it('refuses a real run while a member has nothing to start (exit 20): nothing launches, nothing is recorded', async () => {
    const recorded: unknown[] = [];
    vi.spyOn(BaseCommand.prototype as unknown as { getClaimWriter: () => unknown }, 'getClaimWriter').mockReturnValue({
      write: async () => {},
      recordLaunchFor: async (x: unknown) => void recorded.push(x),
    });
    expect(await run(StackUp, ['--for', 'example-sessions', '--include-conditional', '--state-dir', state, ...QUIET])).toBe(STACK_UP_FOR_EXIT.missing);
    expect(launches).toEqual([]);
    expect(recorded).toEqual([]);
    expect(errs.at(-1)).toMatch(/^REFUSED: 2 member\(s\) have nothing to start: example-feed \[worker\], example-ledger \[service\]/);
  });

  it.each([
    ['--only', ['--only', 'sessions-api']],
    ['--with', ['--with', 'dash']],
    ['--workspace', ['--workspace', '/nonexistent/ws.json']],
    ['--sandbox', ['--sandbox', 'example']],
  ])('--for is exclusive with %s (usage error, nothing starts)', async (_name, extra) => {
    expect(await run(StackUp, ['--for', 'example-sessions', ...extra, '--dry-run', '--state-dir', state, ...WS])).toBe(2);
    expect(launches).toEqual([]);
  });

  it('the cut flags need --for', async () => {
    expect(await run(StackUp, ['--only', 'sessions-api', '--via', 'example-iam', '--dry-run', ...WS])).toBe(2);
    expect(await run(StackUp, ['--only', 'sessions-api', '--allow-missing', '--dry-run', ...WS])).toBe(2);
  });
});

describe('stack up --for — the launch', () => {
  it('starts EXACTLY the mapped set: nothing ss own closure would add', async () => {
    const handWritten = computeClosure(manifest, ['sessions-api'], {}).services;
    const added = handWritten.filter((id) => !['sessions-api', 'iam-api'].includes(id));
    expect(added.length).toBeGreaterThan(0); // the hand-written closure WOULD add these
    expect(await run(StackUp, ['--for', 'example-sessions', '--state-dir', state, ...QUIET])).toBe(0);
    const ids = launches.map((l) => l.id);
    expect([...ids].sort()).toEqual(['iam-api', 'janus-mock-signer', 'sessions-api']);
    for (const id of added) expect(ids).not.toContain(id);
  });

  it('--allow-missing starts the rest and lists the missing members at the end', async () => {
    expect(await run(StackUp, ['--for', 'example-sessions', '--include-conditional', '--allow-missing', '--state-dir', state, ...QUIET])).toBe(0);
    expect([...launches.map((l) => l.id)].sort()).toEqual(['iam-api', 'janus-mock-signer', 'sessions-api']);
    expect(out.slice(-3)).toEqual([
      '⚠ --allow-missing: 2 member(s) of the mesh closure were NOT started (nothing in ss starts them):',
      '⚠   example-feed [worker]: ss runs no service and no stand-in for it',
      '⚠   example-ledger [service]: ss runs no service and no stand-in for it',
    ]);
  });

  it('records the targets, cuts and manifest in the slot launch record (additively)', async () => {
    const files = new Map<string, string>();
    const git: Pick<GitRunner, 'branchShowCurrent' | 'statusPorcelain'> = { branchShowCurrent: async () => 'main', statusPorcelain: async () => '' };
    const writer = makeClaimWriter({
      readFile: (p) => files.get(p) ?? null,
      writeFile: (p, d) => void files.set(p, d),
      git: git as GitRunner,
      headShaOf: () => SHA,
      dirExists: () => false,
      env: { SS_ACTOR: 'example-actor' },
      now: () => '2026-01-02T03:04:05.000Z',
    });
    vi.spyOn(BaseCommand.prototype as unknown as { getClaimWriter: () => unknown }, 'getClaimWriter').mockReturnValue(writer);
    expect(
      await run(StackUp, ['--for', 'example-web', '--without', 'example-iam', '--include-conditional', '--allow-missing', '--state-dir', state, ...QUIET]),
    ).toBe(0);
    const claim = JSON.parse(files.get(join(state, 'claim.json'))!);
    expect(claim.launch.command).toContain('--for example-web');
    expect(claim.launch.sources).toEqual({});
    expect(claim.launch.for).toEqual({
      targets: ['example-web'],
      cuts: { via: [], without: ['example-iam'], isolate: false, includeConditional: true, includeAllEnvs: false, browser: true },
      manifest: { path: mesh, generatedAt: '2026-01-02T03:04:05Z' },
      services: ['sessions-api', 'saga-dash'],
      allowMissing: true,
      missing: ['example-feed', 'example-ledger'],
    });
  });
});
