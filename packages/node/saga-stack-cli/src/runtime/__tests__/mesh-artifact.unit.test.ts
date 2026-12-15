/**
 * soa#605 — the pure parts of the service-mesh manifest artifact: where the tool
 * is looked for, which checkouts are passed and how, the tool-check exit-code
 * mapping, and the counts-line parse. All names are invented.
 */

import { describe, expect, it } from 'vitest';
import {
  MESH_EXIT,
  classifyToolCheck,
  countFindings,
  meshArtifactDir,
  meshBuildArgs,
  meshGeneratedAt,
  meshOnUpFromEnv,
  meshRepoArg,
  isAllowPartialUnknown,
  meshCoverage,
  meshPartialLine,
  meshToolAbsent,
  meshToolOutdated,
  parseCountsLine,
  planMeshRepos,
  resolveMeshToolsDir,
  toolRepoKeys,
  MESH_TOOLS_DIR_NAME,
} from '../mesh-artifact.js';

const SHA = 'a'.repeat(40);

describe('resolveMeshToolsDir — flag, then env, then the sibling checkout', () => {
  it('the flag wins over the env and the sibling', () => {
    expect(resolveMeshToolsDir({ flag: '/f', env: '/e', dev: '/d' })).toEqual({ dir: '/f', source: 'flag' });
  });
  it('the env wins over the sibling', () => {
    expect(resolveMeshToolsDir({ env: '/e', dev: '/d' })).toEqual({ dir: '/e', source: 'env' });
  });
  it('falls back to the conventional <dev> sibling checkout', () => {
    expect(resolveMeshToolsDir({ dev: '/d' })).toEqual({ dir: `/d/${MESH_TOOLS_DIR_NAME}`, source: 'sibling' });
  });
});

describe('artifact location', () => {
  it('is a mesh/ folder inside the state dir', () => {
    expect(meshArtifactDir('/tmp/sds-synthetic-s4')).toBe('/tmp/sds-synthetic-s4/mesh');
  });
});

describe('toolRepoKeys', () => {
  it('reads the - key: entries of the tool repository list', () => {
    expect(toolRepoKeys('version: 1\nrepos:\n  - key: alpha\n    repo: x/alpha\n  - key: beta-two\n')).toEqual(['alpha', 'beta-two']);
  });
  it('is null when no key is found (the caller then passes everything)', () => {
    expect(toolRepoKeys('nothing: here\n')).toBeNull();
  });
});

describe('planMeshRepos', () => {
  const checkouts = [
    { key: 'alpha', path: '/w/alpha', exists: true, sha: SHA },
    { key: 'beta', path: '/w/beta', exists: false },
    { key: 'gamma', path: '/w/gamma', exists: true },
  ];
  it('passes existing checkouts the tool knows; skips the rest with why', () => {
    const plan = planMeshRepos(checkouts, ['alpha', 'beta']);
    expect(plan.pass.map((c) => c.key)).toEqual(['alpha']);
    expect(plan.skipped).toEqual([
      { key: 'beta', path: '/w/beta', reason: 'no checkout' },
      { key: 'gamma', path: '/w/gamma', reason: 'not a tool repository' },
    ]);
  });
  it('with no readable key list, passes every existing checkout', () => {
    expect(planMeshRepos(checkouts, null).pass.map((c) => c.key)).toEqual(['alpha', 'gamma']);
  });
});

describe('argument construction', () => {
  it('one --repo <key>=<path>[@<sha>] per checkout; @sha only for a full commit', () => {
    expect(meshRepoArg({ key: 'alpha', path: '/w/alpha', sha: SHA })).toBe(`alpha=/w/alpha@${SHA}`);
    expect(meshRepoArg({ key: 'alpha', path: '/w/alpha', sha: '' })).toBe('alpha=/w/alpha');
    expect(meshRepoArg({ key: 'alpha', path: '/w/alpha', sha: 'abc' })).toBe('alpha=/w/alpha');
  });
  it('non-strict by default, which passes --allow-partial', () => {
    expect(
      meshBuildArgs({ repos: [{ key: 'alpha', path: '/w/alpha' }, { key: 'beta', path: '/w/beta', sha: SHA }], strict: false, generatedAt: '2026-01-02T03:04:05Z', outDir: '/o' }),
    ).toEqual(['build', '--allow-partial', '--repo', 'alpha=/w/alpha', '--repo', `beta=/w/beta@${SHA}`, '--generated-at', '2026-01-02T03:04:05Z', '--out', '/o']);
  });
  it('--strict is passed through, and then --allow-partial is NOT', () => {
    const argv = meshBuildArgs({ repos: [], strict: true, generatedAt: 'T', outDir: '/o' });
    expect(argv.slice(0, 2)).toEqual(['build', '--strict']);
    expect(argv).not.toContain('--allow-partial');
  });
  it('the generated-at time is ISO-8601 UTC to the second', () => {
    expect(meshGeneratedAt(new Date('2026-01-02T03:04:05.678Z'))).toBe('2026-01-02T03:04:05Z');
  });
});

describe('tool problems — one line, a fix, a distinct exit code', () => {
  it('absent: names the location and how to point at one — no repository name, no clone URL', () => {
    const p = meshToolAbsent({ dir: '/d/tools', source: 'env' });
    expect(p.exit).toBe(MESH_EXIT.toolAbsent);
    expect(p.message).toBe('mesh tool not found at /d/tools ($SAGA_STACK_MESH_TOOLS): pass --mesh-tools <checkout> or set $SAGA_STACK_MESH_TOOLS');
    expect(p.message).not.toMatch(/git clone|github/);
    expect(p.message).not.toContain(MESH_TOOLS_DIR_NAME);
  });
  it('outdated: a usage error (exit 2) naming --allow-partial is "update the tool", exit 14; anything else is not', () => {
    expect(isAllowPartialUnknown(2, "mesh: unknown option '--allow-partial'")).toBe(true);
    expect(isAllowPartialUnknown(2, 'mesh: missing repository sds')).toBe(false);
    expect(isAllowPartialUnknown(1, '--allow-partial')).toBe(false);
    expect(meshToolOutdated()).toEqual({ exit: MESH_EXIT.toolOutdated, message: expect.stringMatching(/^mesh tool is too old .*--allow-partial.*update the mesh tool checkout/) });
  });
  it('coverage: reads the top-level coverage; names only keys ss knows, counts the rest', () => {
    const body = JSON.stringify({ coverage: { state: 'partial', repos_absent: ['sds', 'not-an-ss-repo'], repos_out_of_step: ['rostering'], out_of_step_entries: 3 } });
    const c = meshCoverage(body, ['sds', 'rostering', 'soa'])!;
    expect(c).toEqual({ state: 'partial', absent: 2, outOfStep: 1, absentKnown: ['sds'], outOfStepKnown: ['rostering'] });
    expect(meshPartialLine(c)).toBe('mesh manifest is PARTIAL: 2 repositories absent, 1 out of step; absent: sds; out of step: rostering (coverage.state in mesh.json)');
    expect(meshPartialLine(c)).not.toContain('not-an-ss-repo');
    expect(meshCoverage(JSON.stringify({ coverage: { state: 'complete', repos_absent: [], repos_out_of_step: [] } }), [])?.state).toBe('complete');
    expect(meshCoverage('{}', [])).toBeNull();
    expect(meshCoverage('not json', [])).toBeNull();
  });
  it('install.sh --check 0 is ready', () => {
    expect(classifyToolCheck(0, '', '/t')).toBeNull();
  });
  it('10 (no node) and 11 (old node) map to exit 11', () => {
    expect(classifyToolCheck(10, '', '/t')).toEqual({ exit: MESH_EXIT.nodeUnfit, message: expect.stringMatching(/no node is on PATH\. Fix: nvm install 24/) });
    const old = classifyToolCheck(11, 'install.sh: needs Node 24 or later; found v20.1.0 at /x/node.', '/t');
    expect(old).toEqual({ exit: MESH_EXIT.nodeUnfit, message: expect.stringMatching(/found v20\.1\.0 on PATH\. Fix: nvm install 24 && nvm use 24/) });
  });
  it('3 (libraries missing) maps to exit 12 with the install command', () => {
    expect(classifyToolCheck(3, '', '/t')).toEqual({ exit: MESH_EXIT.libsMissing, message: 'mesh tool libraries are not installed. Fix: /t/tools/mesh/install.sh' });
  });
  it('anything else maps to exit 13 with the tool’s last line', () => {
    expect(classifyToolCheck(13, 'first\ninstall.sh: layout not as expected', '/t')).toEqual({
      exit: MESH_EXIT.toolCheckFailed,
      message: 'mesh tool check failed (install.sh --check exit 13: install.sh: layout not as expected). Fix: run /t/tools/mesh/install.sh and follow its message',
    });
  });
  it('the four exit codes are distinct and clear of the tool’s own 0/1/2', () => {
    const codes = Object.values(MESH_EXIT);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.some((c) => c <= 2)).toBe(false);
  });
});

describe('reading the tool output', () => {
  const stderr = 'mesh: 3 members, 2 service links, 1 event links, 0 browser links, 0 jobs; wrote /o\nwarning: E_X: one\nwarning: E_Y: two\n';
  it('finds the counts line', () => {
    expect(parseCountsLine(stderr)).toBe('mesh: 3 members, 2 service links, 1 event links, 0 browser links, 0 jobs; wrote /o');
    expect(parseCountsLine('mesh: --out is required\n')).toBeUndefined();
  });
  it('counts the findings', () => {
    expect(countFindings(stderr)).toBe(2);
  });
});

describe('meshOnUpFromEnv', () => {
  it.each([
    ['1', true],
    ['true', true],
    ['ON', true],
    ['0', false],
    ['', false],
    [undefined, false],
  ])('%s → %s', (v, want) => {
    expect(meshOnUpFromEnv(v)).toBe(want);
  });
});
