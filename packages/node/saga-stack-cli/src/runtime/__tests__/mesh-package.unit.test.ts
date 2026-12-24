/**
 * The pulled mesh package (runtime/mesh-package.ts): the pure helpers, the cache,
 * the real fetcher driven through a FAKE npm and the system tar (no registry), and
 * the reader's resolution order.
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PKG, makeFakeRegistry, versionFor } from '../../__tests__/helpers/mesh-package-stub.js';
import type { FakeRegistry } from '../../__tests__/helpers/mesh-package-stub.js';
import {
  MESH_PULL_EXIT,
  MeshPackageCache,
  ageDays,
  classifyNpmFailure,
  compareVersions,
  isExactVersion,
  makeRealMeshPackageFetcher,
  meshCacheDir,
  meshPackageName,
  meshSourceLine,
  pullExit,
  resolveMeshManifest,
  wantedVersion,
} from '../mesh-package.js';
import type { MeshPackageFetcher } from '../mesh-package.js';

const T1 = '2026-12-14T09:00:00Z';
const T2 = '2026-12-16T22:56:26Z';
const V1 = versionFor(T1);
const V2 = versionFor(T2);

describe('pure helpers', () => {
  it('versions: exact x.y.z only; numeric order, not string order', () => {
    expect(isExactVersion('2.20261216225626.0')).toBe(true);
    for (const v of ['latest', '2.0', '02.1.0', '^2', '2.1.0-rc.1', '']) expect(isExactVersion(v)).toBe(false);
    expect(['2.9.0', '2.10.0', '3.1.0', '2.20261216225626.0'].sort(compareVersions)).toEqual(['2.9.0', '2.10.0', '2.20261216225626.0', '3.1.0']);
  });

  it('ageDays: whole days, null for a bad time', () => {
    expect(ageDays('2026-12-14T00:00:00Z', new Date('2026-12-16T12:00:00Z'))).toBe(2);
    expect(ageDays('nope', new Date())).toBeNull();
  });

  it('name and cache dir: the env overrides, else the defaults', () => {
    expect(meshPackageName({})).toBe(PKG);
    expect(meshPackageName({ SAGA_STACK_MESH_PACKAGE: '@example/other' })).toBe('@example/other');
    expect(meshCacheDir({ SAGA_STACK_MESH_CACHE: '/x/y' })).toBe('/x/y');
    expect(meshCacheDir({})).toMatch(/\.saga-stack\/mesh-package$/);
  });

  it('classifyNpmFailure: 404 → not-found; 401 → registry with the login hint; anything else → registry', () => {
    expect(classifyNpmFailure(1, 'npm error code E404\nnpm error 404 Not Found', 'p@1.2.3')).toMatchObject({ kind: 'not-found' });
    expect(classifyNpmFailure(1, 'npm error code ETARGET', 'p@9.9.9')).toMatchObject({ kind: 'not-found' });
    const login = classifyNpmFailure(1, 'npm error code E401\nnpm error Unable to authenticate', 'p@latest');
    expect(login.kind).toBe('registry');
    expect(login.message).toMatch(/login has expired; run scripts\/co-login\.sh/);
    // npm --json: the error is JSON on stdout, stderr only points at the log
    const asJson = classifyNpmFailure(1, 'npm error A complete log of this run can be found in: /x.log', 'p@latest', JSON.stringify({ error: { code: 'E401', summary: 'Unable to authenticate, your authentication token seems to be invalid.' } }));
    expect(asJson.message).toBe('could not fetch p@latest (npm exit 1: E401: Unable to authenticate, your authentication token seems to be invalid.): the registry login has expired; run scripts/co-login.sh from a soa checkout, then retry');
    expect(classifyNpmFailure(1, 'npm error A complete log of this run can be found in: /x.log', 'p@1.2.3', '{"error":{"code":"E404","summary":"Not Found"}}')).toMatchObject({ kind: 'not-found', message: 'p@1.2.3 is not in the registry (E404: Not Found)' });
    expect(classifyNpmFailure(1, 'npm error code ENOTFOUND', 'p@latest')).toMatchObject({ kind: 'registry', message: expect.stringMatching(/offline, or the registry login has expired/) });
  });

  it('exit codes do not clash with the other mesh codes (10-20)', () => {
    expect(Object.values(MESH_PULL_EXIT)).toEqual([21, 22, 23, 24]);
  });
});

describe('the real fetcher against a fake npm', () => {
  let reg: FakeRegistry;
  let cache: MeshPackageCache;
  const fetcher = (): MeshPackageFetcher => makeRealMeshPackageFetcher(undefined, { SAGA_STACK_NPM: reg.npm });

  beforeEach(() => {
    reg = makeFakeRegistry();
    cache = new MeshPackageCache(reg.cache, PKG);
  });

  it('latest: npm pack with the exact argv, unpacked into <cache>/<version>, temp dir removed', async () => {
    reg.add(T1);
    reg.add(T2, { latest: true });
    const r = await fetcher().fetch('latest', cache);
    expect(r).toMatchObject({ ok: true, entry: { name: PKG, version: V2, dir: join(reg.cache, V2), manifest: join(reg.cache, V2, 'manifest', 'mesh.json') } });
    expect(reg.calls()).toHaveLength(1);
    expect(reg.calls()[0]).toMatch(new RegExp(`^pack ${PKG}@latest --json --pack-destination ${reg.cache}/\\.pull-\\S+ --fetch-retries 1 --fetch-timeout 20000$`));
    expect(readdirSync(reg.cache)).toEqual([V2]);
    expect(cache.entry(V2)?.meta.coverage.state).toBe('complete');
  });

  it('an exact version; a version the registry lacks is not-found', async () => {
    reg.add(T1);
    expect(await fetcher().fetch(V1, cache)).toMatchObject({ ok: true, entry: { version: V1 } });
    expect(await fetcher().fetch('2.1.0', cache)).toMatchObject({ ok: false, kind: 'not-found' });
  });

  it('offline / login refused → registry; nothing left in the cache', async () => {
    reg.add(T1, { latest: true });
    reg.fail('npm error code E401\nnpm error Unable to authenticate, need: Bearer');
    const r = await fetcher().fetch('latest', cache);
    expect(r).toMatchObject({ ok: false, kind: 'registry' });
    expect(readdirSync(reg.cache)).toEqual([]);
  });

  it('a tarball that is not a mesh manifest package, or says another version, is bad-package and never cached', async () => {
    const noManifest = reg.add(T1, { shape: 'no-manifest' });
    expect(await fetcher().fetch(noManifest, cache)).toMatchObject({ ok: false, kind: 'bad-package', message: expect.stringMatching(/not a mesh manifest package/) });
    const mismatch = reg.add(T2, { shape: 'meta-mismatch' });
    expect(await fetcher().fetch(mismatch, cache)).toMatchObject({ ok: false, kind: 'bad-package', message: expect.stringMatching(/says it is 9\.9\.9/) });
    expect(readdirSync(reg.cache)).toEqual([]);
  });

  it('npm printing no JSON is bad-package', async () => {
    const odd = makeRealMeshPackageFetcher({ run: async () => ({ code: 0, stdout: 'not json', stderr: '' }) });
    expect(await odd.fetch('latest', cache)).toMatchObject({ ok: false, kind: 'bad-package' });
  });
});

describe('the cache', () => {
  let reg: FakeRegistry;
  let cache: MeshPackageCache;
  beforeEach(async () => {
    reg = makeFakeRegistry();
    cache = new MeshPackageCache(reg.cache, PKG);
  });

  it('versions(): usable entries only, newest first; a broken entry is ignored', async () => {
    reg.add(T1);
    reg.add(T2);
    const f = makeRealMeshPackageFetcher(undefined, { SAGA_STACK_NPM: reg.npm });
    await f.fetch(V1, cache);
    await f.fetch(V2, cache);
    mkdirSync(join(reg.cache, '3.1.0'));
    writeFileSync(join(reg.cache, 'stray.txt'), '');
    expect(cache.versions().map((e) => e.version)).toEqual([V2, V1]);
    expect(cache.entry('3.1.0')).toBeNull();
  });

  it('current(): written by setCurrent, ignored for another package name', () => {
    expect(cache.current()).toBeNull();
    cache.setCurrent({ name: PKG, version: V1, spec: 'latest', pulledAt: T2 });
    expect(cache.current()?.version).toBe(V1);
    expect(new MeshPackageCache(reg.cache, '@example/other').current()).toBeNull();
  });
});

describe('resolution order (readers)', () => {
  let reg: FakeRegistry;
  let cache: MeshPackageCache;
  const LOCAL = '/nonexistent/state/mesh/mesh.json';
  const resolve = (o: { manifest?: string; out?: string; source?: 'auto' | 'package' | 'build'; fetch?: boolean; env?: NodeJS.ProcessEnv } = {}) =>
    resolveMeshManifest({
      manifest: o.manifest,
      out: o.out,
      localBuild: LOCAL,
      source: o.source ?? 'auto',
      cache,
      fetcher: makeRealMeshPackageFetcher(undefined, { SAGA_STACK_NPM: reg.npm }),
      fetch: o.fetch ?? true,
      noManifestExit: 15,
      env: o.env ?? {},
    });

  beforeEach(() => {
    reg = makeFakeRegistry();
    cache = new MeshPackageCache(reg.cache, PKG);
  });

  it('1. --manifest / --out win, with no npm call', async () => {
    reg.add(T1, { latest: true });
    expect(await resolve({ manifest: '/a/mesh.json' })).toEqual({ kind: 'path', path: '/a/mesh.json' });
    expect(await resolve({ out: '/b' })).toEqual({ kind: 'path', path: '/b/mesh.json' });
    expect(reg.calls()).toEqual([]);
  });

  it('2. nothing cached: fetch latest; then the cached copy is used with NO further npm call', async () => {
    reg.add(T1, { latest: true });
    expect(await resolve()).toMatchObject({ kind: 'package', fetched: true, entry: { version: V1 } });
    cache.setCurrent({ name: PKG, version: V1, spec: 'latest', pulledAt: T2 });
    reg.add(T2, { latest: true });
    expect(await resolve()).toMatchObject({ kind: 'package', fetched: false, entry: { version: V1 } });
    expect(reg.calls()).toHaveLength(1);
  });

  it('a pin ($SAGA_STACK_MESH_VERSION) beats what was pulled; a cached pin needs no network', async () => {
    reg.add(T1);
    reg.add(T2, { latest: true });
    cache.setCurrent({ name: PKG, version: V2, spec: 'latest', pulledAt: T2 });
    expect(wantedVersion(cache, { SAGA_STACK_MESH_VERSION: V1 })).toEqual({ spec: V1, from: 'pin' });
    expect(await resolve({ env: { SAGA_STACK_MESH_VERSION: V1 } })).toMatchObject({ kind: 'package', fetched: true, entry: { version: V1 } });
    expect(await resolve({ env: { SAGA_STACK_MESH_VERSION: V1 } })).toMatchObject({ kind: 'package', fetched: false });
    expect(reg.calls()).toHaveLength(1);
  });

  it('offline: latest falls back to the newest cached version, with a note', async () => {
    reg.add(T1);
    reg.add(T2);
    const f = makeRealMeshPackageFetcher(undefined, { SAGA_STACK_NPM: reg.npm });
    await f.fetch(V1, cache);
    await f.fetch(V2, cache);
    reg.fail('npm error code ENOTFOUND');
    const r = await resolve();
    expect(r).toMatchObject({ kind: 'package', fetched: false, entry: { version: V2 } });
    expect(r.kind === 'package' && r.note).toMatch(/using the newest cached version/);
  });

  it('offline: a pinned exact version that is not cached never falls back to another version', async () => {
    reg.add(T1);
    await makeRealMeshPackageFetcher(undefined, { SAGA_STACK_NPM: reg.npm }).fetch(V1, cache);
    reg.fail('npm error code ENOTFOUND');
    const r = await resolve({ env: { SAGA_STACK_MESH_VERSION: V2 } });
    expect(r).toMatchObject({ kind: 'build', path: LOCAL });
    expect(r.kind === 'build' && r.note).toMatch(new RegExp(`^using the local build ${LOCAL} \\(mesh package: could not fetch ${PKG}@${V2.replace(/\./g, '\\.')}`));
  });

  it('3. no package at all: the local build, with a note saying why', async () => {
    const r = await resolve();
    expect(r).toMatchObject({ kind: 'build', path: LOCAL, note: expect.stringMatching(/mesh package: .*is not in the registry/) });
  });

  it('--source build never calls npm; --source package never falls back', async () => {
    expect(await resolve({ source: 'build' })).toEqual({ kind: 'build', path: LOCAL });
    expect(reg.calls()).toEqual([]);
    reg.fail('npm error code E401');
    expect(await resolve({ source: 'package' })).toMatchObject({ kind: 'none', exit: MESH_PULL_EXIT.registry });
    reg.fail(undefined);
    expect(await resolve({ source: 'package' })).toMatchObject({ kind: 'none', exit: MESH_PULL_EXIT.notFound });
    expect(await resolve({ source: 'package', fetch: false })).toMatchObject({ kind: 'none', exit: 15 });
  });

  it('fetch: false (status) never calls npm', async () => {
    reg.add(T1, { latest: true });
    expect(await resolve({ fetch: false })).toMatchObject({ kind: 'build', note: expect.stringMatching(/is not cached \(ss mesh pull fetches it\)/) });
    expect(reg.calls()).toEqual([]);
  });

  it('a pin that is not x.y.z or latest is named', async () => {
    expect(await resolve({ env: { SAGA_STACK_MESH_VERSION: '^2' } })).toMatchObject({ kind: 'build', note: expect.stringMatching(/'\^2' is not an exact version/) });
  });

  it('meshSourceLine names the version, build time, age and coverage', async () => {
    reg.add(T1, { latest: true });
    const r = await resolve();
    if (r.kind !== 'package') throw new Error('expected package');
    expect(meshSourceLine(r, new Date('2026-12-16T09:00:00Z'))).toBe(`${PKG}@${V1} (just pulled), built ${T1} (2 days ago), coverage complete`);
    expect(existsSync(r.entry.manifest)).toBe(true);
  });
});

describe('review follow-ups', () => {
  let reg: FakeRegistry;
  let cache: MeshPackageCache;
  const fetcher = (): MeshPackageFetcher => makeRealMeshPackageFetcher(undefined, { SAGA_STACK_NPM: reg.npm });
  const resolve = (localBuild = '/nonexistent/mesh.json') =>
    resolveMeshManifest({ localBuild, source: 'auto', cache, fetcher: fetcher(), fetch: true, noManifestExit: 15, env: {} });
  beforeEach(() => {
    reg = makeFakeRegistry();
    cache = new MeshPackageCache(reg.cache, PKG);
  });

  it('the first read that fetches the default latest selects it: the next read makes no npm call', async () => {
    reg.add(T1, { latest: true });
    expect(await resolve()).toMatchObject({ kind: 'package', fetched: true, entry: { version: V1 } });
    expect(cache.current()).toMatchObject({ version: V1, spec: 'latest' });
    expect(await resolve()).toMatchObject({ kind: 'package', fetched: false, entry: { version: V1 } });
    expect(reg.calls()).toHaveLength(1);
  });

  it('a version already cached is kept, never replaced, by a second fetch (a concurrent reader keeps its files)', async () => {
    reg.add(T1, { latest: true });
    const first = await fetcher().fetch('latest', cache);
    if (!first.ok) throw new Error(first.message);
    const marker = join(first.entry.dir, 'marker');
    writeFileSync(marker, 'still here');
    expect(await fetcher().fetch('latest', cache)).toMatchObject({ ok: true, entry: { dir: first.entry.dir } });
    expect(existsSync(marker)).toBe(true);
  });

  it('an unwritable cache is a cache failure (exit 24), and auto falls back to the local build instead of throwing', async () => {
    reg.add(T1, { latest: true });
    writeFileSync(join(reg.root, 'a-file'), '');
    const blocked = new MeshPackageCache(join(reg.root, 'a-file', 'cache'), PKG);
    const r = await fetcher().fetch('latest', blocked);
    expect(r).toMatchObject({ ok: false, kind: 'cache', message: expect.stringMatching(/cannot write the mesh package cache .*SAGA_STACK_MESH_CACHE/) });
    cache = blocked;
    expect(await resolve('/some/local/mesh.json')).toMatchObject({ kind: 'build', path: '/some/local/mesh.json', note: expect.stringMatching(/cannot write the mesh package cache/) });
    expect(pullExit('cache')).toBe(24);
  });

  it('when the package wins and the slot has a local build, a note says it was not read', async () => {
    reg.add(T1, { latest: true });
    const local = join(reg.root, 'mesh.json');
    writeFileSync(local, '{}');
    expect(await resolve(local)).toMatchObject({ kind: 'package', note: `a local build exists at ${local} and is not read; --source build reads it` });
  });
});
