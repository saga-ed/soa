/**
 * The pulled mesh package through the commands, in-process: `ss mesh pull`, the
 * readers (`ss mesh diff`, `ss mesh closure`) choosing package → local build, and
 * `ss mesh status` naming the source. A FAKE npm and a temp cache
 * (`mesh-package-stub.ts`); no registry, no real cache, and the real
 * `/tmp/sds-synthetic*` dirs are untouched.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '@oclif/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PKG, makeFakeRegistry, syntheticManifest, versionFor } from '../../../__tests__/helpers/mesh-package-stub.js';
import type { FakeRegistry } from '../../../__tests__/helpers/mesh-package-stub.js';
import { realStateRootSnapshot } from '../../../__tests__/helpers/mesh-tool-stub.js';
import { BaseCommand } from '../../../base-command.js';
import type { MeshDiffLists } from '../../../core/mesh-diff.js';
import { MESH_DIFF_EXIT } from '../../../runtime/mesh-artifact.js';
import { MESH_PULL_EXIT } from '../../../runtime/mesh-package.js';
import MeshClosure from '../closure.js';
import MeshDiff from '../diff.js';
import MeshPull from '../pull.js';
import MeshStatus from '../status.js';

const PKG_ROOT = process.cwd();
const T1 = '2026-12-14T09:00:00Z';
const T2 = '2026-12-16T22:56:26Z';
const V1 = versionFor(T1);
const V2 = versionFor(T2);
const ENV_KEYS = ['SAGA_STACK_NPM', 'SAGA_STACK_MESH_CACHE', 'SAGA_STACK_MESH_VERSION', 'SAGA_STACK_MESH_SOURCE'] as const;

let config: Config;
let work: string;
let state: string;
let reg: FakeRegistry;
let out: string[];
let errs: string[];
let savedEnv: Record<string, string | undefined>;
const realBefore = realStateRootSnapshot();

type Cmd = { run(argv: string[], config: Config): Promise<unknown> };
async function run(cmd: Cmd, argv: string[]): Promise<number> {
  try {
    await cmd.run(argv, config);
    return 0;
  } catch (e) {
    const code = (e as { oclif?: { exit?: number } }).oclif?.exit;
    if (typeof code === 'number') return code;
    throw e;
  }
}

const LISTS: MeshDiffLists = {
  services: [
    { id: 'iam-api', repo: 'alpha', isFrontend: false },
    { id: 'sessions-api', repo: 'alpha', isFrontend: false },
  ],
  links: [{ caller: 'sessions-api', callee: 'iam-api', kind: 'url', origin: 'dependsOn' }],
  jobs: [],
  identityTargets: [],
};

beforeAll(async () => {
  config = await Config.load(PKG_ROOT);
});

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  work = mkdtempSync(join(tmpdir(), 'ss-mesh-pkg-int-'));
  state = join(work, 'state');
  reg = makeFakeRegistry();
  process.env.SAGA_STACK_NPM = reg.npm;
  process.env.SAGA_STACK_MESH_CACHE = reg.cache;
  delete process.env.SAGA_STACK_MESH_VERSION;
  delete process.env.SAGA_STACK_MESH_SOURCE;
  out = [];
  errs = [];
  vi.spyOn(BaseCommand.prototype, 'log').mockImplementation((m?: string) => void out.push(m ?? ''));
  vi.spyOn(BaseCommand.prototype, 'logToStderr').mockImplementation((m?: string) => void errs.push(m ?? ''));
  vi.spyOn(BaseCommand.prototype, 'warn').mockImplementation(((m: string) => m) as never);
  vi.spyOn(MeshDiff.prototype as unknown as { getMeshDiffLists: () => MeshDiffLists }, 'getMeshDiffLists').mockReturnValue(LISTS);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  vi.restoreAllMocks();
  rmSync(work, { recursive: true, force: true });
  rmSync(reg.root, { recursive: true, force: true });
});

afterAll(() => {
  expect(realStateRootSnapshot()).toEqual(realBefore);
});

describe('ss mesh pull', () => {
  it('fetches latest, caches it, selects it, and prints version, age, coverage and where', async () => {
    reg.add(T1);
    reg.add(T2, { latest: true });
    expect(await run(MeshPull, [])).toBe(0);
    expect(out[0]).toMatch(new RegExp(`^pulled: ${PKG}@${V2.replace(/\./g, '\\.')}, built ${T2} \\(\\d+ days? ago\\), coverage complete$`));
    expect(out[1]).toBe(`from 1 repository, tool @ cccccccccccc → ${join(reg.cache, V2)}`);
    expect(JSON.parse(readFileSync(join(reg.cache, 'current.json'), 'utf8'))).toMatchObject({ name: PKG, version: V2, spec: 'latest' });
  });

  it('--version selects an exact version; an already cached one needs no npm call', async () => {
    reg.add(T1);
    reg.add(T2, { latest: true });
    expect(await run(MeshPull, ['--version', V1])).toBe(0);
    expect(await run(MeshPull, ['--version', V1, '--output-json'])).toBe(0);
    expect(JSON.parse(out.slice(2).join('\n'))).toMatchObject({ pulled: true, fetched: false, version: V1 });
    expect(reg.calls()).toHaveLength(1);
  });

  it('exit 21 for an unreachable registry or a refused login, 22 for no such version, 23 for a bad package; one line each', async () => {
    reg.add(T1, { latest: true });
    reg.fail('npm error code E401\nnpm error Unable to authenticate');
    expect(await run(MeshPull, [])).toBe(MESH_PULL_EXIT.registry);
    expect(errs).toEqual([expect.stringMatching(/run scripts\/co-login\.sh from a soa checkout, then retry$/)]);
    reg.fail(undefined);
    errs = [];
    expect(await run(MeshPull, ['--version', '2.1.0'])).toBe(MESH_PULL_EXIT.notFound);
    expect(errs).toHaveLength(1);
    expect(await run(MeshPull, ['--version', 'v2'])).toBe(MESH_PULL_EXIT.notFound);
    const bad = reg.add(T2, { shape: 'no-manifest' });
    expect(await run(MeshPull, ['--version', bad, '--output-json'])).toBe(MESH_PULL_EXIT.badPackage);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ pulled: false, exit: MESH_PULL_EXIT.badPackage });
  });
});

describe('the readers: package first, then the local build', () => {
  it('diff reads the pulled package (no npm call once cached) and names it on stderr', async () => {
    reg.add(T1, { latest: true });
    expect(await run(MeshPull, [])).toBe(0);
    errs = [];
    out = [];
    expect(await run(MeshDiff, ['--state-dir', state, '--output-json'])).toBe(0);
    expect(JSON.parse(out.join('\n')).manifest.path).toBe(join(reg.cache, V1, 'manifest', 'mesh.json'));
    expect(errs[0]).toMatch(new RegExp(`^mesh manifest: ${PKG}@${V1.replace(/\./g, '\\.')}, built ${T1}`));
    expect(reg.calls()).toHaveLength(1);
  });

  it('nothing pulled yet: the first read fetches latest itself', async () => {
    reg.add(T1, { latest: true });
    expect(await run(MeshClosure, ['iam-api', '--state-dir', state, '--output-json'])).toBe(0);
    expect(errs[0]).toMatch(/\(just pulled\)/);
    expect(reg.calls()).toHaveLength(1);
  });

  it('no package anywhere: falls back to the local build with a note; no local build either → 15', async () => {
    mkdirSync(join(state, 'mesh'), { recursive: true });
    writeFileSync(join(state, 'mesh', 'mesh.json'), syntheticManifest(T1));
    expect(await run(MeshDiff, ['--state-dir', state])).toBe(0);
    expect(errs).toEqual([expect.stringMatching(new RegExp(`^note: using the local build ${join(state, 'mesh', 'mesh.json')} \\(mesh package: ${PKG}@latest is not in the registry`))]);
    rmSync(join(state, 'mesh'), { recursive: true });
    errs = [];
    expect(await run(MeshDiff, ['--state-dir', state])).toBe(MESH_DIFF_EXIT.noManifest);
    expect(errs[1]).toMatch(/no mesh manifest at .* — pull the published one with `ss mesh pull`, or build one with `ss mesh build`$/);
  });

  it('--source build ignores the package; --source package with nothing to fetch exits with the pull code', async () => {
    reg.add(T1, { latest: true });
    expect(await run(MeshDiff, ['--state-dir', state, '--source', 'build'])).toBe(MESH_DIFF_EXIT.noManifest);
    expect(reg.calls()).toEqual([]);
    reg.fail('npm error code ENOTFOUND');
    errs = [];
    expect(await run(MeshDiff, ['--state-dir', state, '--source', 'package'])).toBe(MESH_PULL_EXIT.registry);
    expect(errs).toEqual([expect.stringMatching(/^no mesh package: could not fetch/)]);
  });

  it('--manifest still wins over everything', async () => {
    reg.add(T1, { latest: true });
    const p = join(work, 'mine.json');
    writeFileSync(p, syntheticManifest(T2));
    expect(await run(MeshDiff, ['--state-dir', state, '--manifest', p, '--output-json'])).toBe(0);
    expect(JSON.parse(out.join('\n')).manifest.path).toBe(p);
    expect(errs).toEqual([]);
    expect(reg.calls()).toEqual([]);
  });
});

describe('ss mesh status names the source', () => {
  it('the pulled package: version, age, coverage; never fetches', async () => {
    const T1 = '2026-11-01T09:00:00Z'; // more than 7 days before any run of this suite
    const V1 = versionFor(T1);
    reg.add(T1, { latest: true, coverage: 'partial' });
    expect(await run(MeshStatus, ['--state-dir', state, '--output-json'])).toBe(0);
    expect(JSON.parse(out.join('\n')).source).toMatchObject({ kind: 'build' });
    expect(reg.calls()).toEqual([]);

    expect(await run(MeshPull, [])).toBe(0);
    out = [];
    expect(await run(MeshStatus, ['--state-dir', state, '--output-json'])).toBe(0);
    const s = JSON.parse(out.join('\n'));
    expect(s).toMatchObject({ state: 'absent', source: { kind: 'package', name: PKG, version: V1, generatedAt: T1, coverage: { state: 'partial' } } });
    expect(typeof s.source.ageDays).toBe('number');
    expect(typeof s.source.pulledAt).toBe('string');

    out = [];
    expect(await run(MeshStatus, ['--state-dir', state])).toBe(0);
    expect(out[0]).toMatch(new RegExp(`^readers use: ${PKG}@${V1.replace(/\./g, '\\.')}, built ${T1} \\(\\d+ days? ago\\), coverage partial$`));
    expect(out).toContain(`  older than 7 days: \`ss mesh pull\` fetches the latest`);
    expect(out.at(-1)).toMatch(/^local build: none at /);
    expect(reg.calls()).toHaveLength(1);
  });
});
