/**
 * `ss mesh closure` in-process against SYNTHETIC manifests written by hand into
 * a temp `--state-dir` (no mesh tool, no stack: closure never runs or touches one).
 *
 * Covers: the default lookup (<state-dir>/mesh/mesh.json), --out, --manifest,
 * several targets, comma lists, every exit code (0, no manifest, unreadable,
 * wrong schema, unknown target, a cut that cannot apply), the --output-json and
 * --porcelain shapes, --explain, the gaps file beside the manifest, the
 * comparison footer against ss's own closure (spied, and the real one), and that
 * the command WRITES NOTHING: the temp dir is byte-for-byte the same after a run.
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '@oclif/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseCommand } from '../../../base-command.js';
import type { SsClosureSide } from '../../../core/mesh-closure.js';
import { MESH_CLOSURE_REPORT_VERSION } from '../../../core/mesh-closure.js';
import { MESH_CLOSURE_EXIT } from '../../../runtime/mesh-artifact.js';
import MeshClosure from '../closure.js';

const PKG_ROOT = process.cwd();

let config: Config;
let work: string;
let state: string;
let out: string[];
let errs: string[];

async function run(argv: string[]): Promise<number> {
  try {
    await MeshClosure.run(argv, config);
    return 0;
  } catch (e) {
    const code = (e as { oclif?: { exit?: number } }).oclif?.exit;
    if (typeof code === 'number') return code;
    throw e;
  }
}

function snapshot(dir: string): Record<string, string> {
  const snap: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) {
        snap[`${p}/`] = `mtime ${statSync(p).mtimeMs}`;
        walk(p);
      } else snap[p] = `${readFileSync(p).toString('base64')} mtime ${statSync(p).mtimeMs}`;
    }
  };
  walk(dir);
  return snap;
}

const SHA = 'd'.repeat(40);
const m = (id: string, kind = 'service') => ({ id, also_known_as: [], kind, repo: 'example-org/alpha' });

function manifestBody(over: Record<string, unknown> = {}): string {
  return `${JSON.stringify(
    {
      schema_version: 2,
      generated_at: '2026-01-02T03:04:05Z',
      coverage: { state: 'complete', repos_absent: [], repos_out_of_step: [], repos_read: [{ repo: 'example-org/alpha', commit: SHA }] },
      inputs: [],
      members: [m('example-web', 'web'), m('example-api'), m('example-auth'), m('example-events'), m('example-reports')],
      links: [
        { from: 'example-api', to: 'example-auth', kind: 'call', sign_in: 'none', conditional: false },
        { from: 'example-events', to: 'example-api', kind: 'event', sign_in: 'none', via: { event: 'example.ping.v1' }, conditional: false },
        { from: 'example-api', to: 'example-reports', kind: 'call', sign_in: 'none', conditional: true },
        { from: 'example-api', to: 'example-local-only', kind: 'call', sign_in: 'none', conditional: false },
        { from: 'example-api', to: 'example-reports', kind: 'call', sign_in: 'none', conditional: false, envs: ['prod'] },
        { from: 'example-api', to: 'example-reports', kind: 'unknown', sign_in: 'unknown', conditional: false, envs: ['dev', 'prod'] },
      ],
      browser_links: [{ from: 'example-web', to: 'example-api', kind: 'browser', sign_in: 'user-cookie', conditional: false }],
      jobs: [{ member: 'example-api', id: 'example-sweep', kind: 'scheduled' }],
      datastores: [{ id: 'example-db', kind: 'datastore', attached_by: ['example-api'] }],
      ...over,
    },
    null,
    2,
  )}\n`;
}

const SS: SsClosureSide = { services: ['example-web', 'example-api', 'example-auth'], closure: () => ['example-auth', 'example-api', 'example-web'] };

function useSs(side: SsClosureSide = SS): void {
  vi.spyOn(MeshClosure.prototype as unknown as { getSsClosureSide: () => SsClosureSide }, 'getSsClosureSide').mockReturnValue(side);
}

function writeArtifact(body: string, dir = join(state, 'mesh'), gaps?: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mesh.json'), body);
  if (gaps !== undefined) writeFileSync(join(dir, 'mesh-gaps.json'), gaps);
  return join(dir, 'mesh.json');
}

const GAPS = JSON.stringify({ known_not_described: [{ id: 'example-local-only', why: 'runs only locally' }] });

beforeAll(async () => {
  config = await Config.load(PKG_ROOT);
});

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'ss-mesh-closure-int-'));
  // these suites cover the LOCAL BUILD lookup; the pulled package (and auto's fallback note) is mesh-package.int.test.ts
  process.env.SAGA_STACK_MESH_SOURCE = 'build';
  state = join(work, 'state');
  out = [];
  errs = [];
  vi.spyOn(BaseCommand.prototype, 'log').mockImplementation((msg?: string) => void out.push(msg ?? ''));
  vi.spyOn(BaseCommand.prototype, 'logToStderr').mockImplementation((msg?: string) => void errs.push(msg ?? ''));
  vi.spyOn(BaseCommand.prototype, 'warn').mockImplementation(((msg: string) => msg) as never);
});

afterEach(() => {
  delete process.env.SAGA_STACK_MESH_SOURCE;
  vi.restoreAllMocks();
  rmSync(work, { recursive: true, force: true });
});

describe('ss mesh closure — lookup and the report', () => {
  it('reads <state-dir>/mesh/mesh.json, prints the closure in start order, and writes nothing', async () => {
    writeArtifact(manifestBody(), undefined, GAPS);
    useSs();
    const before = snapshot(work);
    expect(await run(['example-web', '--state-dir', state])).toBe(0);
    expect(snapshot(work)).toEqual(before);
    expect(errs).toEqual([]);
    expect(out).toEqual([
      'mesh closure for example-web: 4 of 5 members',
      'start order (dependencies first):',
      '    1  example-auth    example-api: calls it',
      '    2  example-events  example-api: consumes event example.ping.v1 from it',
      '    3  example-api     example-web: its browser calls it',
      '    4  example-web     target (web)',
      'skipped conditional links (exist only when a setting is on; --include-conditional to follow):',
      '  example-api -> example-reports: calls it [conditional]',
      "skipped: not in dev (the link's envs lack dev; --include-all-envs to follow):",
      '  example-api -> example-reports: calls it [envs: prod]',
      'skipped: unknown link kind (not followed; only call, token-mint, verifies-keyset, invoke, event, browser are):',
      '  example-api -> example-reports: names it in a setting (kind unknown) [kind: unknown]',
      'needed but not described by the manifest (not added; not started by this closure):',
      '  example-api -> example-local-only: calls it (gaps: known, not described)',
      'jobs (listed, not started): example-api/example-sweep (scheduled)',
      'infrastructure: example-db (datastore; 1 member)',
      "compared with ss's own closure (stack up --only example-web --dry-run): 3 in both, 1 mesh only, 0 ss only",
      '  mesh only: example-events (ss does not run it)',
    ]);
  });

  it('--out <dir> and --manifest <file> pick another manifest; several and comma-separated targets', async () => {
    useSs();
    const dir = join(work, 'elsewhere');
    writeArtifact(manifestBody(), dir);
    expect(await run(['example-auth', 'example-events', '--state-dir', state, '--out', dir])).toBe(0);
    expect(out[0]).toBe('mesh closure for example-auth, example-events: 2 of 5 members');
    const file = join(work, 'my-mesh.json');
    writeFileSync(file, manifestBody());
    out = [];
    expect(await run(['example-auth,example-events', '--state-dir', state, '--manifest', file, '--output-json'])).toBe(0);
    const r = JSON.parse(out.join('\n'));
    expect(r.manifest.path).toBe(file);
    expect(r.targets.map((t: { member: string }) => t.member)).toEqual(['example-auth', 'example-events']);
    expect(r.gaps.state).toBe('absent');
  });

  it('--include-conditional, --via, --without, --isolate and --explain reach the walk', async () => {
    writeArtifact(manifestBody());
    useSs();
    expect(await run(['example-api', '--state-dir', state, '--include-conditional'])).toBe(0);
    expect(out[0]).toBe('mesh closure for example-api: 4 of 5 members (conditional links included)');
    out = [];
    expect(await run(['example-api', '--state-dir', state, '--include-all-envs'])).toBe(0);
    expect(out[0]).toBe('mesh closure for example-api: 4 of 5 members (links of every environment included)');
    expect(out).toContain('links not in dev followed: 1 (--include-all-envs)');
    out = [];
    expect(await run(['example-web', '--state-dir', state, '--via', 'example-api', '--without', 'example-events'])).toBe(0);
    expect(out).toContain('cut --without example-events: dropped 1: example-events');
    expect(out).toContain('cut --via example-api: dropped 0');
    out = [];
    expect(await run(['example-api', '--state-dir', state, '--isolate', '--explain'])).toBe(0);
    expect(out).toContain('isolate: 2 edge(s) out of the targets would need a mock or a running peer:');
    expect(out).toContain('edges followed (0):');
  });

  it('runs against ss own closure by default (no spy): a target ss does not run is named in the footer', async () => {
    writeArtifact(manifestBody());
    const before = snapshot(work);
    expect(await run(['example-api', '--state-dir', state])).toBe(0);
    expect(snapshot(work)).toEqual(before);
    expect(out).toContain('  targets ss does not run: example-api');
  });
});

describe('ss mesh closure — output shapes', () => {
  it('--output-json is the versioned report', async () => {
    writeArtifact(manifestBody(), undefined, GAPS);
    useSs();
    expect(await run(['example-web', '--state-dir', state, '--output-json'])).toBe(0);
    const r = JSON.parse(out.join('\n'));
    expect(r.version).toBe(MESH_CLOSURE_REPORT_VERSION);
    expect(Object.keys(r)).toEqual(['version', 'manifest', 'targets', 'options', 'members', 'edges', 'skipped', 'cycles', 'cuts', 'jobs', 'infrastructure', 'gaps', 'comparison']);
    expect(r.members[0]).toEqual({
      id: 'example-auth',
      ss: 'example-auth',
      kind: 'service',
      order: 1,
      wave: 0,
      role: 'needed',
      why: { dependent: 'example-api', peer: 'example-auth', linkKind: 'call', signIn: 'none', conditional: false, list: 'links', text: 'calls it' },
    });
    expect(r.options).toEqual({ includeConditional: false, browser: true, via: [], without: [], isolate: false, includeAllEnvs: false });
    expect(r.skipped.map((s: { reason: string }) => s.reason)).toEqual(['conditional', 'not-described', 'not-in-dev', 'unknown-kind']);
    expect(r.comparison.counts).toEqual({ both: 3, meshOnly: 1, ssOnly: 0 });
  });

  it('--porcelain is flat key=value lines', async () => {
    writeArtifact(manifestBody());
    useSs();
    expect(await run(['example-web', '--state-dir', state, '--porcelain'])).toBe(0);
    expect(out).toEqual([
      'version=1',
      'coverage=complete',
      'targets=example-web',
      'members=4',
      'order=example-auth,example-events,example-api,example-web',
      'edges=3',
      'conditional_skipped=1',
      'not_described=1',
      'browser_skipped=0',
      'via_dropped=0',
      'without_dropped=0',
      'isolate_needs=0',
      'cycles=0',
      'jobs=1',
      'infrastructure=example-db',
      'both=3',
      'mesh_only=1',
      'ss_only=0',
      'not_in_dev_skipped=1',
      'unknown_kind_skipped=1',
    ]);
  });
});

describe('ss mesh closure — exit codes', () => {
  it('no manifest → 15, one line on stderr; JSON under --output-json', async () => {
    useSs();
    expect(await run(['example-web', '--state-dir', state])).toBe(MESH_CLOSURE_EXIT.noManifest);
    expect(errs[0]).toMatch(/^no mesh manifest at .*mesh\.json — pull the published one with `ss mesh pull`, or build one with `ss mesh build`$/);
    out = [];
    expect(await run(['example-web', '--state-dir', state, '--output-json'])).toBe(15);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ version: 1, error: 'no-manifest', exit: 15 });
  });

  it('unreadable → 16, wrong schema → 17', async () => {
    useSs();
    writeArtifact('{not json');
    expect(await run(['example-web', '--state-dir', state])).toBe(MESH_CLOSURE_EXIT.unreadable);
    writeArtifact(JSON.stringify({ schema_version: 0, members: [] }));
    expect(await run(['example-web', '--state-dir', state])).toBe(MESH_CLOSURE_EXIT.wrongSchema);
    writeArtifact(JSON.stringify({ schema_version: 2, members: [], datastores: 'nope' }));
    expect(await run(['example-web', '--state-dir', state])).toBe(17);
  });

  it('unknown target → 19 with close matches', async () => {
    writeArtifact(manifestBody());
    useSs();
    expect(await run(['example-wb', '--state-dir', state])).toBe(MESH_CLOSURE_EXIT.unknownTarget);
    expect(errs).toEqual(["unknown system 'example-wb' — close matches: example-web, example-api"]);
    out = [];
    expect(await run(['example-wb', '--state-dir', state, '--output-json'])).toBe(19);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ error: 'unknown-target', exit: 19 });
  });

  it('a cut that cannot apply → 2; --isolate with --via is oclif usage (2)', async () => {
    writeArtifact(manifestBody());
    useSs();
    expect(await run(['example-api', '--state-dir', state, '--via', 'example-web'])).toBe(MESH_CLOSURE_EXIT.usage);
    expect(errs[0]).toContain('--via example-web: not in the closure of example-api');
    expect(await run(['example-api', '--state-dir', state, '--without', 'example-api'])).toBe(2);
    expect(await run(['example-api', '--state-dir', state, '--isolate', '--via', 'example-auth'])).toBe(2);
  });
});
