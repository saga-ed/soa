/**
 * soa#605 — `ss mesh build` / `ss mesh status` in-process against a STUB mesh
 * tool (helpers/mesh-tool-stub.ts) in a temp dir. Every repo path is pinned to a
 * temp dir and every artifact goes to a temp `--state-dir`/`--out`, so no
 * suite reads a developer's checkouts or touches a real slot's state; the last
 * test asserts the real `/tmp/sds-synthetic*` dirs were left untouched.
 *
 * Covers: per-repository argument construction (tool keys only, missing
 * checkouts skipped, @sha when HEAD is known), the default artifact location
 * (<state-dir>/mesh) and --out, each tool-problem line + exit code (10..13),
 * the tool's exit passed through, --strict pass-through, the env and sibling
 * tool locations, the set bound to --slot N, --dry-run, status
 * (absent/built/stale), and teardown (`stack wipe`'s state-dir removal takes the
 * artifact with it).
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '@oclif/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spySetStore } from '../../../__tests__/helpers/set-fakes.js';
import { STUB_ENV_KEYS, makeStubMeshTools, pinRepos, realStateRootSnapshot } from '../../../__tests__/helpers/mesh-tool-stub.js';
import { BaseCommand } from '../../../base-command.js';
import { SET_REPO_KEYS } from '../../../core/set/index.js';
import { makeSlotWipe } from '../../../runtime/index.js';
import { MESH_EXIT, MESH_ON_UP_ENV, MESH_PROVENANCE_FILE, MESH_TOOLS_DIR_NAME, MESH_TOOLS_ENV } from '../../../runtime/mesh-artifact.js';
import type { GitRunner } from '../../../runtime/index.js';
import MeshBuild from '../build.js';
import MeshStatus from '../status.js';

const PKG_ROOT = process.cwd();
const TOOL_KEYS = ['rostering', 'sds', 'qboard'];
const SHA_R = '1'.repeat(40);
const SHA_S = '2'.repeat(40);

let config: Config;
let work: string;
let tools: string;
let state: string;
let argvFile: string;
let repoArgv: string[];
let out: string[];
let errs: string[];
let heads: Record<string, string>;
const realBefore = realStateRootSnapshot();

function installGit(): void {
  const fake: Partial<GitRunner> = {
    headSha: async (p: string) => heads[p] ?? '',
    branchShowCurrent: async (p: string) => (heads[p] ? 'feature-x' : ''),
  };
  vi.spyOn(BaseCommand.prototype as unknown as { getGitRunner: () => GitRunner }, 'getGitRunner').mockReturnValue(fake as GitRunner);
}

/** Run a command; returns its exit code (0 unless it exited). */
async function run(cmd: { run: (argv: string[], c: Config) => Promise<unknown> }, argv: string[]): Promise<number> {
  try {
    await cmd.run(argv, config);
    return 0;
  } catch (e) {
    const code = (e as { oclif?: { exit?: number } }).oclif?.exit;
    if (typeof code === 'number') return code;
    throw e;
  }
}

function toolArgv(): string[] {
  return readFileSync(argvFile, 'utf8').trimEnd().split('\n');
}

beforeAll(async () => {
  config = await Config.load(PKG_ROOT);
});

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'ss-mesh-int-'));
  tools = makeStubMeshTools(TOOL_KEYS, work, 'tools-checkout');
  state = join(work, 'state');
  argvFile = join(work, 'argv.txt');
  // soa + rostering + sds exist; qboard (a tool key) and the rest do not.
  repoArgv = pinRepos(join(work, 'repos'), SET_REPO_KEYS, ['soa', 'rostering', 'sds']);
  heads = { [join(work, 'repos', 'rostering')]: SHA_R, [join(work, 'repos', 'sds')]: SHA_S };
  for (const k of STUB_ENV_KEYS) delete process.env[k];
  delete process.env[MESH_TOOLS_ENV];
  delete process.env[MESH_ON_UP_ENV];
  process.env.STUB_ARGV_FILE = argvFile;
  out = [];
  errs = [];
  vi.spyOn(BaseCommand.prototype, 'log').mockImplementation((m?: string) => void out.push(m ?? ''));
  vi.spyOn(BaseCommand.prototype, 'logToStderr').mockImplementation((m?: string) => void errs.push(m ?? ''));
  vi.spyOn(BaseCommand.prototype, 'warn').mockImplementation(((m: string) => m) as never);
  spySetStore({ version: 1, sets: {} });
  installGit();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of STUB_ENV_KEYS) delete process.env[k];
  delete process.env[MESH_TOOLS_ENV];
  rmSync(work, { recursive: true, force: true });
});

afterAll(() => {
  // The real slot state dirs: nothing created, nothing modified.
  expect(realStateRootSnapshot()).toEqual(realBefore);
});

describe('ss mesh build', () => {
  it('passes one --repo per existing checkout the tool knows, with @sha, non-strict; writes <state-dir>/mesh', async () => {
    const code = await run(MeshBuild, ['--state-dir', state, '--mesh-tools', tools, ...repoArgv]);
    expect(code).toBe(0);
    const argv = toolArgv();
    expect(argv.slice(0, 2)).toEqual(['build', '--allow-partial']);
    expect(argv).not.toContain('--strict');
    const repos = argv.flatMap((a, i) => (argv[i - 1] === '--repo' ? [a] : []));
    expect(repos).toEqual([`rostering=${join(work, 'repos', 'rostering')}@${SHA_R}`, `sds=${join(work, 'repos', 'sds')}@${SHA_S}`]);
    expect(argv[argv.indexOf('--out') + 1]).toBe(join(state, 'mesh'));
    expect(argv[argv.indexOf('--generated-at') + 1]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    for (const f of ['mesh.json', 'mesh-gaps.json', 'mesh.md', MESH_PROVENANCE_FILE]) expect(existsSync(join(state, 'mesh', f))).toBe(true);
    expect(out[0]).toBe(`mesh: 3 members, 2 service links, 1 event links, 0 browser links, 0 jobs; wrote ${join(state, 'mesh')} (1 finding, see mesh-gaps.json) → ${join(state, 'mesh')}`);
    expect(out.join('\n')).toMatch(/skipped: .*soa \(not a tool repository\).*qboard \(no checkout\)/);
  });

  it('--out overrides the location; --strict is passed through', async () => {
    const dest = join(work, 'elsewhere');
    expect(await run(MeshBuild, ['--state-dir', state, '--out', dest, '--strict', '--mesh-tools', tools, ...repoArgv])).toBe(0);
    expect(toolArgv().slice(0, 2)).toEqual(['build', '--strict']);
    expect(toolArgv()).not.toContain('--allow-partial');
    expect(existsSync(join(dest, 'mesh.json'))).toBe(true);
    expect(existsSync(join(state, 'mesh'))).toBe(false);
  });

  it('records provenance: when, from which checkouts, with which tool', async () => {
    await run(MeshBuild, ['--state-dir', state, '--mesh-tools', tools, ...repoArgv]);
    const p = JSON.parse(readFileSync(join(state, 'mesh', MESH_PROVENANCE_FILE), 'utf8'));
    expect(p).toMatchObject({ version: 1, strict: false, exitCode: 0, findings: 1, tools: { dir: tools, source: 'flag' } });
    expect(p.repos.map((r: { key: string; sha: string; branch: string }) => [r.key, r.sha, r.branch])).toEqual([
      ['rostering', SHA_R, 'feature-x'],
      ['sds', SHA_S, 'feature-x'],
    ]);
  });

  it("passes the tool's failure exit through, says so in one line, and leaves no artifact", async () => {
    await run(MeshBuild, ['--state-dir', state, '--mesh-tools', tools, ...repoArgv]);
    process.env.STUB_BUILD_EXIT = '1';
    expect(await run(MeshBuild, ['--state-dir', state, '--mesh-tools', tools, ...repoArgv])).toBe(1);
    expect(out).toContain('mesh build failed (tool exit 1: mesh: an invented build error)');
    expect(existsSync(join(state, 'mesh', 'mesh.json'))).toBe(false);
  });

  it('absent tool: one line saying how to point at it, exit 10, nothing spawned', async () => {
    const missing = join(work, 'no-tools');
    expect(await run(MeshBuild, ['--state-dir', state, '--mesh-tools', missing, ...repoArgv])).toBe(MESH_EXIT.toolAbsent);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toBe(`mesh tool not found at ${missing} (--mesh-tools): pass --mesh-tools <checkout> or set $SAGA_STACK_MESH_TOOLS`);
    expect(existsSync(argvFile)).toBe(false);
    expect(existsSync(join(state, 'mesh'))).toBe(false);
  });

  it.each([
    ['10', MESH_EXIT.nodeUnfit, /no node is on PATH\. Fix: nvm install 24/],
    ['11', MESH_EXIT.nodeUnfit, /found v18\.0\.0 on PATH\. Fix: nvm install 24 && nvm use 24/],
    ['3', MESH_EXIT.libsMissing, /^mesh tool libraries are not installed\. Fix: \S+\/tools\/mesh\/install\.sh$/],
    ['13', MESH_EXIT.toolCheckFailed, /^mesh tool check failed \(install\.sh --check exit 13: .*\)\. Fix: run \S+install\.sh/],
  ])('install.sh --check exit %s → one line, exit %i, no build', async (checkExit, want, re) => {
    process.env.STUB_CHECK_EXIT = checkExit;
    process.env.STUB_CHECK_STDERR = 'install.sh: invented message, found v18.0.0 at /x/node';
    expect(await run(MeshBuild, ['--state-dir', state, '--mesh-tools', tools, ...repoArgv])).toBe(want);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(re);
    expect(existsSync(argvFile)).toBe(false);
  });

  it('finds the tool through $SAGA_STACK_MESH_TOOLS, then the <dev> sibling checkout', async () => {
    process.env[MESH_TOOLS_ENV] = tools;
    expect(await run(MeshBuild, ['--state-dir', state, ...repoArgv])).toBe(0);
    delete process.env[MESH_TOOLS_ENV];

    const dev = join(work, 'dev');
    mkdirSync(dev);
    makeStubMeshTools(TOOL_KEYS, dev, MESH_TOOLS_DIR_NAME);
    rmSync(argvFile, { force: true });
    expect(await run(MeshBuild, ['--state-dir', state, '--dev', dev, ...repoArgv])).toBe(0);
    expect(existsSync(argvFile)).toBe(true);
    const p = JSON.parse(readFileSync(join(state, 'mesh', MESH_PROVENANCE_FILE), 'utf8'));
    expect(p.tools).toMatchObject({ dir: join(dev, MESH_TOOLS_DIR_NAME), source: 'sibling' });
  });

  it('--slot N uses the checkouts of the set bound to slot N (typed --<repo> pins still win)', async () => {
    const wt = join(work, 'wt-sds');
    mkdirSync(wt);
    spySetStore({ version: 1, sets: { 'invented-set': { slot: 6, repos: { sds: wt } } } });
    const pins = repoArgv.filter((_, i, a) => !(a[i] === '--sds' || a[i - 1] === '--sds'));
    expect(await run(MeshBuild, ['--slot', '6', '--state-dir', state, '--mesh-tools', tools, ...pins])).toBe(0);
    expect(out[0]).toBe("slot 6: using the checkouts of set 'invented-set' bound to it");
    expect(toolArgv()).toContain(`sds=${wt}`);
    const p = JSON.parse(readFileSync(join(state, 'mesh', MESH_PROVENANCE_FILE), 'utf8'));
    expect(p).toMatchObject({ slot: 6, set: 'invented-set' });
  });

  it('--output-json stays pure JSON with --slot N (the set is a field, not a line)', async () => {
    spySetStore({ version: 1, sets: { 'invented-set': { slot: 6, repos: {} } } });
    expect(await run(MeshBuild, ['--slot', '6', '--output-json', '--state-dir', state, '--mesh-tools', tools, ...repoArgv])).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ slot: 6, set: 'invented-set', written: true, exitCode: 0 });
  });

  it('--dry-run prints the exact command and runs nothing', async () => {
    expect(await run(MeshBuild, ['--dry-run', '--state-dir', state, '--mesh-tools', tools, ...repoArgv])).toBe(0);
    expect(existsSync(argvFile)).toBe(false);
    expect(existsSync(join(state, 'mesh'))).toBe(false);
    expect(out.at(-1)).toMatch(new RegExp(`^would run: ${tools}/tools/mesh/bin/mesh build --allow-partial --repo rostering=\\S+@${SHA_R} --repo sds=\\S+@${SHA_S} --generated-at \\S+ --out ${state}/mesh$`));
  });
});

describe('ss mesh build — partial builds (--allow-partial)', () => {
  const PARTIAL = JSON.stringify({ coverage: { state: 'partial', repos_absent: ['sds', 'invented-other'], repos_out_of_step: ['rostering'], out_of_step_entries: 2 } });

  it('a partial manifest is one line (counts, and names only ss repo keys), recorded in the build record and shown by mesh status', async () => {
    process.env.STUB_MESH_JSON = PARTIAL;
    expect(await run(MeshBuild, ['--state-dir', state, '--mesh-tools', tools, ...repoArgv])).toBe(0);
    const line = 'mesh manifest is PARTIAL: 2 repositories absent, 1 out of step; absent: sds; out of step: rostering (coverage.state in mesh.json)';
    expect(out).toContain(line);
    expect(out.join('\n')).not.toContain('invented-other');
    const p = JSON.parse(readFileSync(join(state, 'mesh', MESH_PROVENANCE_FILE), 'utf8'));
    expect(p.coverage).toEqual({ state: 'partial', absent: 2, outOfStep: 1, absentKnown: ['sds'], outOfStepKnown: ['rostering'] });

    out = [];
    expect(await run(MeshStatus, ['--state-dir', state])).toBe(0);
    expect(out).toContain(`coverage: ${line}`);
    out = [];
    expect(await run(MeshStatus, ['--state-dir', state, '--output-json'])).toBe(0);
    expect(JSON.parse(out.join('\n')).coverage).toMatchObject({ state: 'partial', absent: 2 });
  });

  it('a complete manifest prints no partial line; status says complete', async () => {
    process.env.STUB_MESH_JSON = JSON.stringify({ coverage: { state: 'complete', repos_absent: [], repos_out_of_step: [] } });
    expect(await run(MeshBuild, ['--state-dir', state, '--mesh-tools', tools, ...repoArgv])).toBe(0);
    expect(out.join('\n')).not.toContain('PARTIAL');
    out = [];
    await run(MeshStatus, ['--state-dir', state]);
    expect(out).toContain('coverage: complete');
  });

  it('a tool from before --allow-partial: one line telling the person to update it, exit 14, no build record', async () => {
    process.env.STUB_OLD_TOOL = '1';
    expect(await run(MeshBuild, ['--state-dir', state, '--mesh-tools', tools, ...repoArgv])).toBe(MESH_EXIT.toolOutdated);
    expect(errs).toEqual([expect.stringMatching(/^mesh tool is too old for this ss \(it does not know --allow-partial\): update the mesh tool checkout/)]);
    expect(existsSync(join(state, 'mesh', MESH_PROVENANCE_FILE))).toBe(false);
  });

  it('the same old tool under --strict is not asked for --allow-partial, and builds', async () => {
    process.env.STUB_OLD_TOOL = '1';
    expect(await run(MeshBuild, ['--state-dir', state, '--strict', '--mesh-tools', tools, ...repoArgv])).toBe(0);
  });
});

describe('ss mesh status', () => {
  it('absent before a build', async () => {
    expect(await run(MeshStatus, ['--state-dir', state, '--output-json', ...repoArgv])).toBe(0);
    const s = JSON.parse(out.join('\n'));
    expect(s).toMatchObject({ state: 'absent', outDir: join(state, 'mesh'), source: { kind: 'build', path: join(state, 'mesh', 'mesh.json') } });
    // nothing pulled (the suite's cache is empty): readers fall back to the local build, and say why
    expect(s.source.note).toMatch(/mesh package: @saga-ed\/mesh-manifest@latest is not cached \(ss mesh pull fetches it\)/);
  });

  it('built, then stale once a recorded checkout moves', async () => {
    await run(MeshBuild, ['--state-dir', state, '--mesh-tools', tools, ...repoArgv]);
    out = [];
    await run(MeshStatus, ['--state-dir', state, '--output-json', ...repoArgv]);
    const s = JSON.parse(out.join('\n'));
    expect(s).toMatchObject({ state: 'built', outDir: join(state, 'mesh'), exitCode: 0, findings: 1, files: ['mesh.json', 'mesh-gaps.json', 'mesh.md'] });
    expect(s.countsLine).toMatch(/^mesh: 3 members/);

    heads[join(work, 'repos', 'sds')] = '3'.repeat(40);
    out = [];
    await run(MeshStatus, ['--state-dir', state, ...repoArgv]);
    expect(out[0]).toBe(`readers use: local build ${join(state, 'mesh', 'mesh.json')}`);
    expect(out).toContain(`mesh manifest: stale — ${join(state, 'mesh')}`);
    expect(out.join('\n')).toMatch(/sds\s+feature-x @ 222222222222 → now 333333333333 \(moved\)/);
  });
});

describe('teardown', () => {
  it("`stack wipe`'s state-dir removal takes the artifact with it", async () => {
    await run(MeshBuild, ['--state-dir', state, '--mesh-tools', tools, ...repoArgv]);
    expect(existsSync(join(state, 'mesh', 'mesh.json'))).toBe(true);
    expect(makeSlotWipe().remove(state)).toBe(true);
    expect(existsSync(join(state, 'mesh'))).toBe(false);
  });
});
