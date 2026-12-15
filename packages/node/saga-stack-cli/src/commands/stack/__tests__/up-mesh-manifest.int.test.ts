/**
 * soa#605 — `stack up`'s OPT-IN post-bring-up mesh manifest build: the REAL
 * StackUp command with the core seam battery, a STUB mesh tool in a temp dir
 * (helpers/mesh-tool-stub.ts), every repo pinned to a temp dir and `--state-dir`
 * a temp dir, so the bring-up, its claim and the artifact all stay in the test's
 * own directory; the last check asserts the real `/tmp/sds-synthetic*` dirs were
 * left untouched.
 *
 * Covers: off by default (no tool run, no artifact, the JSON unchanged), on via
 * --mesh-manifest or $SAGA_STACK_MESH_ON_UP, --no-mesh-manifest beating the env,
 * and FAIL-SOFT: an absent/unready tool or a failed build is one informational
 * line and up still exits 0.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '@oclif/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { installCoreSeams } from '../../../__tests__/helpers/seams.js';
import { STUB_ENV_KEYS, makeStubMeshTools, pinRepos, realStateRootSnapshot } from '../../../__tests__/helpers/mesh-tool-stub.js';
import { BaseCommand } from '../../../base-command.js';
import { SET_REPO_KEYS } from '../../../core/set/index.js';
import { MESH_ON_UP_ENV, MESH_TOOLS_ENV } from '../../../runtime/mesh-artifact.js';
import type { GitRunner, RunResult, Runner } from '../../../runtime/index.js';
import StackUp from '../up.js';

const PKG_ROOT = process.cwd();
let config: Config;
let work: string;
let tools: string;
let state: string;
let argvFile: string;
let base: string[];
let out: string[];
const realBefore = realStateRootSnapshot();

/** Run `stack up`; returns its exit code (0 unless it exited). */
async function up(extra: string[]): Promise<number> {
  try {
    await StackUp.run([...base, ...extra], config);
    return 0;
  } catch (e) {
    const code = (e as { oclif?: { exit?: number } }).oclif?.exit;
    if (typeof code === 'number') return code;
    throw e;
  }
}

/** Re-run the same `up` with `--output-json` and return its report (stdout is the JSON alone). */
async function report(extra: string[]): Promise<Record<string, unknown>> {
  out = [];
  expect(await up([...extra, '--output-json'])).toBe(0);
  return JSON.parse(out.join('\n')) as Record<string, unknown>;
}

const meshLines = (): string[] => out.filter((l) => l.startsWith('ⓘ mesh manifest'));

beforeAll(async () => {
  config = await Config.load(PKG_ROOT);
});

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'ss-up-mesh-'));
  tools = makeStubMeshTools(['rostering', 'sds'], work, 'tools-checkout');
  state = join(work, 'state');
  argvFile = join(work, 'argv.txt');
  for (const k of STUB_ENV_KEYS) delete process.env[k];
  delete process.env[MESH_TOOLS_ENV];
  delete process.env[MESH_ON_UP_ENV];
  process.env.STUB_ARGV_FILE = argvFile;
  base = [
    '--only', 'iam-api', '--no-auto-pull', '--state-dir', state, '--dev', join(work, 'dev'),
    ...pinRepos(join(work, 'repos'), SET_REPO_KEYS, ['soa', 'rostering', 'sds']),
  ];
  installCoreSeams({ pidBase: 2000, prepFresh: true });
  const git: Partial<GitRunner> = { headSha: async () => '', branchShowCurrent: async () => '' };
  vi.spyOn(BaseCommand.prototype as unknown as { getGitRunner: () => GitRunner }, 'getGitRunner').mockReturnValue(git as GitRunner);
  out = [];
  vi.spyOn(BaseCommand.prototype, 'log').mockImplementation((m?: string) => void out.push(m ?? ''));
  vi.spyOn(BaseCommand.prototype, 'warn').mockImplementation(((m: string) => m) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of STUB_ENV_KEYS) delete process.env[k];
  delete process.env[MESH_ON_UP_ENV];
  rmSync(work, { recursive: true, force: true });
});

afterAll(() => {
  expect(realStateRootSnapshot()).toEqual(realBefore);
});

describe('stack up — mesh manifest (opt-in, fail-soft)', () => {
  it('is OFF by default: no tool run, no artifact, no meshManifest in the report', async () => {
    expect(await up(['--mesh-tools', tools])).toBe(0);
    expect(existsSync(argvFile)).toBe(false);
    expect(existsSync(join(state, 'mesh'))).toBe(false);
    expect(meshLines()).toEqual([]);
    expect(await report(['--mesh-tools', tools])).not.toHaveProperty('meshManifest');
  });

  it('--mesh-manifest builds into <state-dir>/mesh from the resolved checkouts, non-strict', async () => {
    expect(await up(['--mesh-manifest', '--mesh-tools', tools])).toBe(0);
    const argv = readFileSync(argvFile, 'utf8').trimEnd().split('\n');
    expect(argv).not.toContain('--strict');
    expect(argv).toContain('--allow-partial');
    expect(argv).toContain(`sds=${join(work, 'repos', 'sds')}`);
    expect(argv[argv.indexOf('--out') + 1]).toBe(join(state, 'mesh'));
    expect(existsSync(join(state, 'mesh', 'mesh.json'))).toBe(true);
    expect(meshLines()).toEqual([expect.stringMatching(/^ⓘ mesh manifest: mesh: 3 members, .* → .*\/state\/mesh$/)]);
    expect((await report(['--mesh-manifest', '--mesh-tools', tools])).meshManifest).toMatchObject({ built: true, outDir: join(state, 'mesh'), exitCode: 0 });
  });

  it('$SAGA_STACK_MESH_ON_UP=1 opts in; --no-mesh-manifest beats it', async () => {
    process.env[MESH_ON_UP_ENV] = '1';
    expect(await up(['--mesh-tools', tools])).toBe(0);
    expect(existsSync(join(state, 'mesh', 'mesh.json'))).toBe(true);

    rmSync(join(state, 'mesh'), { recursive: true });
    rmSync(argvFile);
    out = [];
    expect(await up(['--no-mesh-manifest', '--mesh-tools', tools])).toBe(0);
    expect(existsSync(argvFile)).toBe(false);
    expect(meshLines()).toEqual([]);
  });

  it('an absent tool is ONE informational line; up still exits 0', async () => {
    expect(await up(['--mesh-manifest', '--mesh-tools', join(work, 'nowhere')])).toBe(0);
    expect(meshLines()).toEqual([expect.stringMatching(/^ⓘ mesh manifest skipped: mesh tool not found at .*: pass --mesh-tools <checkout> or set \$SAGA_STACK_MESH_TOOLS$/)]);
    const r = await report(['--mesh-manifest', '--mesh-tools', join(work, 'nowhere')]);
    expect(r.meshManifest).toMatchObject({ built: false, reason: expect.stringMatching(/^mesh tool not found/) });
    expect(r.seed).toMatchObject({ ok: true });
  });

  it('libraries missing is ONE informational line; up still exits 0', async () => {
    process.env.STUB_CHECK_EXIT = '3';
    expect(await up(['--mesh-manifest', '--mesh-tools', tools])).toBe(0);
    expect(meshLines()).toEqual([expect.stringMatching(/^ⓘ mesh manifest skipped: mesh tool libraries are not installed\. Fix: /)]);
  });

  it('a failed build is ONE informational line; up still exits 0', async () => {
    process.env.STUB_BUILD_EXIT = '1';
    expect(await up(['--mesh-manifest', '--mesh-tools', tools])).toBe(0);
    expect(meshLines()).toEqual(['ⓘ mesh manifest: mesh build failed (tool exit 1: mesh: an invented build error)']);
    expect((await report(['--mesh-manifest', '--mesh-tools', tools])).meshManifest).toMatchObject({ built: false, exitCode: 1 });
  });

  it('a build that THROWS (a git failure inside it) is one line, and up still exits 0 (review M13)', async () => {
    const git: Partial<GitRunner> = {
      headSha: async () => { throw new Error('git: an invented failure'); },
      branchShowCurrent: async () => '',
    };
    vi.spyOn(BaseCommand.prototype as unknown as { getGitRunner: () => GitRunner }, 'getGitRunner').mockReturnValue(git as GitRunner);
    expect(await up(['--mesh-manifest', '--mesh-tools', tools])).toBe(0);
    expect(meshLines()).toEqual(['ⓘ mesh manifest skipped: git: an invented failure']);
    const r = await report(['--mesh-manifest', '--mesh-tools', tools]);
    expect(r.meshManifest).toEqual({ built: false, reason: 'git: an invented failure' });
  });

  it('is NOT built when the seed failed: up exits 1 and the tool never runs', async () => {
    const inner = (BaseCommand.prototype as unknown as { getRunner: () => Runner }).getRunner();
    vi.spyOn(BaseCommand.prototype as unknown as { getRunner: () => Runner }, 'getRunner').mockReturnValue({
      // The stack comes up; every seed step fails.
      async run(spec): Promise<RunResult> { return /seed/i.test(spec.args.join(' ')) ? ({ code: 1 } as RunResult) : inner.run(spec); },
    });
    expect(await up(['--mesh-manifest', '--mesh-tools', tools])).toBe(1);
    expect(existsSync(argvFile)).toBe(false);
    expect(meshLines()).toEqual(['ⓘ mesh manifest skipped: the bring-up did not finish (seed failed)']);
  });

  it('a partial manifest adds one line; the JSON carries the coverage', async () => {
    process.env.STUB_MESH_JSON = JSON.stringify({ coverage: { state: 'partial', repos_absent: ['coach'], repos_out_of_step: [] } });
    expect(await up(['--mesh-manifest', '--mesh-tools', tools])).toBe(0);
    expect(meshLines()).toHaveLength(2); // the build line, then the partial line
    expect(out).toContain('ⓘ mesh manifest is PARTIAL: 1 repository absent, 0 out of step; absent: coach (coverage.state in mesh.json)');
    expect((await report(['--mesh-manifest', '--mesh-tools', tools])).meshManifest).toMatchObject({ coverage: { state: 'partial', absent: 1 } });
  });

  it('a tool too old for --allow-partial: one "update it" line, up still exits 0', async () => {
    process.env.STUB_OLD_TOOL = '1';
    expect(await up(['--mesh-manifest', '--mesh-tools', tools])).toBe(0);
    expect(meshLines()).toEqual([expect.stringMatching(/^ⓘ mesh manifest skipped: mesh tool is too old for this ss/)]);
  });

  it('--dry-run says a build would run (and runs nothing)', async () => {
    expect(await up(['--dry-run', '--mesh-manifest', '--mesh-tools', tools])).toBe(0);
    expect(existsSync(argvFile)).toBe(false);
    expect(out.join('\n')).toMatch(/mesh manifest: would build into .*\/state\/mesh after a healthy bring-up/);
  });
});

