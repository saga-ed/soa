/**
 * soa#605 step 1 — `ss mesh diff` in-process against SYNTHETIC manifests written
 * by hand into a temp `--state-dir` (no mesh tool: diff never runs one).
 *
 * Covers: the default lookup (<state-dir>/mesh/mesh.json), --out, --manifest,
 * every exit code (0, drift under --exit-code, no manifest, unreadable, wrong
 * schema, oclif's usage error), the --output-json shape, --porcelain, the help
 * text, and that the command WRITES NOTHING: the temp state dir is byte-for-byte
 * the same before and after every run, and the real `/tmp/sds-synthetic*` dirs
 * are untouched.
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config, Help } from '@oclif/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { realStateRootSnapshot } from '../../../__tests__/helpers/mesh-tool-stub.js';
import { BaseCommand } from '../../../base-command.js';
import type { MeshDiffLists } from '../../../core/mesh-diff.js';
import { MESH_DIFF_REPORT_VERSION } from '../../../core/mesh-diff.js';
import { MESH_DIFF_EXIT } from '../../../runtime/mesh-artifact.js';
import MeshDiff from '../diff.js';

const PKG_ROOT = process.cwd();

let config: Config;
let work: string;
let state: string;
let out: string[];
let errs: string[];
const realBefore = realStateRootSnapshot();

/** Run a command; returns its exit code (0 unless it exited). */
async function run(argv: string[]): Promise<number> {
  try {
    await MeshDiff.run(argv, config);
    return 0;
  } catch (e) {
    const code = (e as { oclif?: { exit?: number } }).oclif?.exit;
    if (typeof code === 'number') return code;
    throw e;
  }
}

/** Every path under `dir` with its bytes (dirs as `<dir>/`), sorted — the byte snapshot. */
function snapshot(dir: string): Record<string, string> {
  const snap: Record<string, string> = {};
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d).sort();
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) {
        snap[`${p}/`] = `mtime ${statSync(p).mtimeMs}`;
        walk(p);
      } else {
        snap[p] = `${readFileSync(p).toString('base64')} mtime ${statSync(p).mtimeMs}`;
      }
    }
  };
  walk(dir);
  return snap;
}

const SHA = 'b'.repeat(40);

/** A small SYNTHETIC v2 manifest over public service names; repos alpha/beta read. */
function manifestBody(over: Record<string, unknown> = {}): string {
  const m = (id: string, repo: string) => ({ id, also_known_as: [], kind: 'service', repo: `example-org/${repo}` });
  return `${JSON.stringify(
    {
      schema_version: 2,
      generated_at: '2026-01-02T03:04:05Z',
      coverage: {
        state: 'complete',
        repos_absent: [],
        repos_out_of_step: [],
        repos_read: [
          { repo: 'example-org/alpha', commit: SHA },
          { repo: 'example-org/beta', commit: SHA },
        ],
      },
      inputs: [],
      members: [m('iam-api', 'alpha'), m('sessions-api', 'beta'), m('example-worker', 'beta')],
      links: [
        { from: 'sessions-api', to: 'iam-api', kind: 'call', sign_in: 'none' },
        { from: 'example-worker', to: 'iam-api', kind: 'call', sign_in: 'none' },
      ],
      browser_links: [],
      jobs: [],
      ...over,
    },
    null,
    2,
  )}\n`;
}

/** ss lists that agree with `manifestBody()` within the stack. */
const AGREEING: MeshDiffLists = {
  services: [
    { id: 'iam-api', repo: 'alpha', isFrontend: false },
    { id: 'sessions-api', repo: 'beta', isFrontend: false },
  ],
  links: [{ caller: 'sessions-api', callee: 'iam-api', kind: 'url', origin: 'dependsOn' }],
  jobs: [],
  identityTargets: [],
};

/** The same, with one ss-only link (drift). */
const DRIFTING: MeshDiffLists = { ...AGREEING, links: [...AGREEING.links, { caller: 'iam-api', callee: 'sessions-api', kind: 's2s', origin: 'dependsOn' }] };

function useLists(l: MeshDiffLists): void {
  vi.spyOn(MeshDiff.prototype as unknown as { getMeshDiffLists: () => MeshDiffLists }, 'getMeshDiffLists').mockReturnValue(l);
}

function writeArtifact(body: string, dir = join(state, 'mesh')): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mesh.json'), body);
  return join(dir, 'mesh.json');
}

beforeAll(async () => {
  config = await Config.load(PKG_ROOT);
});

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'ss-mesh-diff-int-'));
  state = join(work, 'state');
  out = [];
  errs = [];
  vi.spyOn(BaseCommand.prototype, 'log').mockImplementation((m?: string) => void out.push(m ?? ''));
  vi.spyOn(BaseCommand.prototype, 'logToStderr').mockImplementation((m?: string) => void errs.push(m ?? ''));
  vi.spyOn(BaseCommand.prototype, 'warn').mockImplementation(((m: string) => m) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(work, { recursive: true, force: true });
});

afterAll(() => {
  expect(realStateRootSnapshot()).toEqual(realBefore);
});

describe('ss mesh diff — lookup and the report', () => {
  it('reads <state-dir>/mesh/mesh.json (where `ss mesh build` writes it) and prints coverage, summary, differences', async () => {
    writeArtifact(manifestBody());
    useLists(DRIFTING);
    const before = snapshot(work);
    expect(await run(['--state-dir', state])).toBe(0);
    expect(snapshot(work)).toEqual(before);
    expect(errs).toEqual([]);
    expect(out).toEqual([
      'mesh manifest coverage: complete (2 repositories read)',
      'mesh diff: 3 match, 1 ss-only, 0 manifest-only in the stack, 0 kind mismatch, 0 unknown (repository not read); 2 manifest-only outside the stack',
      'ss-only (in ss, not in the manifest):',
      '  link      iam-api -> sessions-api: ss s2s',
      'outside the stack: 2 manifest-only item(s) not listed (--all to list)',
    ]);
  });

  it('--all lists matches and the outside-the-stack items', async () => {
    writeArtifact(manifestBody());
    useLists(AGREEING);
    expect(await run(['--state-dir', state, '--all'])).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('match:\n  service   iam-api (service)');
    expect(text).toContain('manifest-only, outside the stack (informational):');
    expect(text).toContain('  link      example-worker -> iam-api: manifest call/none');
    expect(text).toContain('no within-stack drift');
  });

  it('--out <dir> and --manifest <file> pick another manifest', async () => {
    useLists(AGREEING);
    const dir = join(work, 'elsewhere');
    writeArtifact(manifestBody(), dir);
    expect(await run(['--state-dir', state, '--out', dir])).toBe(0);
    const file = join(work, 'my-mesh.json');
    writeFileSync(file, manifestBody());
    out = [];
    expect(await run(['--state-dir', state, '--manifest', file, '--output-json'])).toBe(0);
    expect(JSON.parse(out.join('\n')).manifest.path).toBe(file);
  });

  it('runs against ss own lists by default (no spy) and still writes nothing', async () => {
    writeArtifact(manifestBody());
    const before = snapshot(work);
    expect(await run(['--state-dir', state])).toBe(0);
    expect(snapshot(work)).toEqual(before);
    expect(out[0]).toBe('mesh manifest coverage: complete (2 repositories read)');
    expect(out.join('\n')).toMatch(/unmapped ss names \(no member, not guessed\): .*connect-api/);
  });
});

describe('ss mesh diff — --output-json', () => {
  it('a stable, versioned shape', async () => {
    writeArtifact(manifestBody());
    useLists(DRIFTING);
    expect(await run(['--state-dir', state, '--output-json'])).toBe(0);
    const j = JSON.parse(out.join('\n'));
    expect(Object.keys(j)).toEqual(['version', 'manifest', 'coverage', 'names', 'summary', 'drift', 'services', 'links', 'jobs', 'identityTargets']);
    expect(j.version).toBe(MESH_DIFF_REPORT_VERSION);
    expect(j.manifest).toEqual({ path: join(state, 'mesh', 'mesh.json'), schemaVersion: 2, generatedAt: '2026-01-02T03:04:05Z' });
    expect(j.coverage).toEqual({ state: 'complete', absent: [], outOfStep: [], read: ['alpha', 'beta'] });
    expect(j.summary).toEqual({ match: 3, 'ss-only': 1, 'manifest-only': 0, 'kind-mismatch': 0, unknown: 0, outside: 2 });
    expect(j.drift).toBe(true);
    expect(j.links).toContainEqual({ bucket: 'ss-only', scope: 'stack', caller: 'iam-api', callee: 'sessions-api', ss: { kind: 's2s', origin: 'dependsOn' } });
    expect(j.links).toContainEqual({
      bucket: 'match',
      scope: 'stack',
      caller: 'sessions-api',
      callee: 'iam-api',
      ss: { kind: 'url', origin: 'dependsOn' },
      manifest: [{ from: 'sessions-api', to: 'iam-api', kind: 'call', signIn: 'none', list: 'links' }],
    });
  });

  it('--porcelain prints the flat counts', async () => {
    writeArtifact(manifestBody());
    useLists(DRIFTING);
    expect(await run(['--state-dir', state, '--porcelain'])).toBe(0);
    expect(out).toEqual(['version=1', 'coverage=complete', 'match=3', 'ss-only=1', 'manifest-only=0', 'kind-mismatch=0', 'unknown=0', 'outside=2', 'drift=true']);
  });
});

describe('ss mesh diff — exit codes', () => {
  it('0 with drift by default; 1 with --exit-code and drift; 0 with --exit-code and none', async () => {
    writeArtifact(manifestBody());
    useLists(DRIFTING);
    expect(await run(['--state-dir', state])).toBe(0);
    expect(await run(['--state-dir', state, '--exit-code'])).toBe(MESH_DIFF_EXIT.drift);
    vi.restoreAllMocks();
    vi.spyOn(BaseCommand.prototype, 'log').mockImplementation((m?: string) => void out.push(m ?? ''));
    useLists(AGREEING);
    expect(await run(['--state-dir', state, '--exit-code'])).toBe(0);
  });

  it('unknown items alone do not trip --exit-code', async () => {
    writeArtifact(
      manifestBody({
        coverage: { state: 'partial', repos_absent: ['example-org/beta'], repos_out_of_step: [], repos_read: [{ repo: 'example-org/alpha', commit: SHA }] },
        members: [{ id: 'iam-api', also_known_as: [], kind: 'service', repo: 'example-org/alpha' }],
        links: [],
      }),
    );
    useLists(AGREEING);
    expect(await run(['--state-dir', state, '--exit-code'])).toBe(0);
    expect(out[0]).toMatch(/^mesh manifest is PARTIAL: 1 repository absent, 0 out of step; absent: beta/);
    expect(out[1]).toContain('2 unknown');
  });

  it(`${MESH_DIFF_EXIT.noManifest}: no manifest — one line naming \`ss mesh build\`; creates nothing`, async () => {
    const before = snapshot(work);
    expect(await run(['--state-dir', state])).toBe(MESH_DIFF_EXIT.noManifest);
    expect(errs).toEqual([`no mesh manifest at ${join(state, 'mesh', 'mesh.json')} — build one with \`ss mesh build\``]);
    expect(out).toEqual([]);
    expect(snapshot(work)).toEqual(before);
  });

  it(`${MESH_DIFF_EXIT.unreadable}: not JSON, or not a readable file`, async () => {
    writeArtifact('{ not json');
    expect(await run(['--state-dir', state])).toBe(MESH_DIFF_EXIT.unreadable);
    expect(errs[0]).toMatch(/^mesh manifest .*mesh\.json is unreadable: not JSON/);
    errs = [];
    expect(await run(['--state-dir', state, '--manifest', work])).toBe(MESH_DIFF_EXIT.unreadable);
    expect(errs[0]).toMatch(/^cannot read mesh manifest /);
  });

  it(`${MESH_DIFF_EXIT.wrongSchema}: no usable schema_version`, async () => {
    writeArtifact(manifestBody({ schema_version: 0 }));
    const before = snapshot(work);
    expect(await run(['--state-dir', state])).toBe(MESH_DIFF_EXIT.wrongSchema);
    expect(errs).toEqual([`mesh manifest ${join(state, 'mesh', 'mesh.json')} has the wrong schema: schema_version is 0; this ss reads 1 or later`]);
    expect(snapshot(work)).toEqual(before);
  });

  it('a schema_version 1 manifest (no coverage block) is read, with coverage UNKNOWN said first', async () => {
    const body = JSON.parse(manifestBody());
    delete body.coverage;
    body.schema_version = 1;
    writeArtifact(JSON.stringify(body));
    useLists(AGREEING);
    expect(await run(['--state-dir', state])).toBe(0);
    expect(out[0]).toBe('mesh manifest coverage is UNKNOWN (schema_version 1, no coverage block) — not read as complete; repositories it names: alpha, beta');
  });

  it('2: a usage error (--out with --manifest) is oclif’s', async () => {
    expect(await run(['--state-dir', state, '--out', work, '--manifest', join(work, 'x.json')])).toBe(2);
  });
});

describe('ss mesh diff — review follow-ups (PR#612)', () => {
  it('the drift exit is its own code, never 1 (what oclif exits on an uncaught error), so --exit-code cannot mistake a crash for drift', async () => {
    expect(MESH_DIFF_EXIT.drift).not.toBe(1);
    expect(new Set(Object.values(MESH_DIFF_EXIT)).size).toBe(Object.values(MESH_DIFF_EXIT).length);
    writeArtifact(manifestBody());
    vi.spyOn(MeshDiff.prototype as unknown as { getMeshDiffLists: () => MeshDiffLists }, 'getMeshDiffLists').mockImplementation(() => {
      throw new Error('boom');
    });
    // an uncaught error is thrown out of run() (oclif then exits 1), not turned into the drift exit
    await expect(MeshDiff.run(['--state-dir', state, '--exit-code'], config)).rejects.toThrow('boom');
  });

  it('under --output-json the error exits print one JSON object on stdout, not plain text on stderr', async () => {
    const before = snapshot(work);
    expect(await run(['--state-dir', state, '--output-json'])).toBe(MESH_DIFF_EXIT.noManifest);
    expect(errs).toEqual([]);
    expect(JSON.parse(out.join('\n'))).toEqual({
      version: MESH_DIFF_REPORT_VERSION,
      error: 'no-manifest',
      exit: MESH_DIFF_EXIT.noManifest,
      message: `no mesh manifest at ${join(state, 'mesh', 'mesh.json')} — build one with \`ss mesh build\``,
    });
    expect(snapshot(work)).toEqual(before);

    out = [];
    writeArtifact('{ not json');
    expect(await run(['--state-dir', state, '--output-json'])).toBe(MESH_DIFF_EXIT.unreadable);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ error: 'unreadable', exit: MESH_DIFF_EXIT.unreadable });

    out = [];
    expect(await run(['--state-dir', state, '--output-json', '--manifest', work])).toBe(MESH_DIFF_EXIT.unreadable);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ error: 'unreadable', exit: MESH_DIFF_EXIT.unreadable });

    out = [];
    writeArtifact(manifestBody({ schema_version: '2' }));
    expect(await run(['--state-dir', state, '--output-json'])).toBe(MESH_DIFF_EXIT.wrongSchema);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ error: 'wrong-schema', exit: MESH_DIFF_EXIT.wrongSchema });
    expect(errs).toEqual([]);
  });
});

describe('ss mesh diff — help', () => {
  it('documents the flags and that it is read-only', async () => {
    const cmd = config.findCommand('mesh:diff');
    expect(cmd).toBeDefined();
    const text = new Help(config, { stripAnsi: true }).formatCommand(cmd!);
    expect(text).toContain('Read-only: never runs the mesh tool, writes nothing, changes no list.');
    for (const f of ['--manifest', '--out', '--all', '--exit-code', '--output-json', '--slot', '--state-dir']) expect(text).toContain(f);
  });
});
