/**
 * The service-mesh manifest as a PULLED PACKAGE: a versioned npm package in the
 * `@saga-ed` registry, built and published by the mesh discovery tool's own
 * repository. ss fetches it with the user's npm (so the registry and its login are
 * whatever `npm` already uses for `@saga-ed` — the same login the soa packages
 * need, refreshed by `scripts/co-login.sh`), unpacks it into a cache under
 * `~/.saga-stack/`, and reads `manifest/mesh.json` (and `mesh-gaps.json` beside it)
 * from there.
 *
 * Which manifest a reader (`ss mesh diff`, `ss mesh closure`) uses, in order:
 *   1. `--manifest <file>` / `--out <dir>`: exactly that.
 *   2. the package: the pinned version (`$SAGA_STACK_MESH_VERSION`), else the one
 *      `ss mesh pull` last selected, else `latest`. A version already in the cache
 *      is used with NO network call; only a version not yet cached is fetched.
 *      Offline, `latest` falls back to the newest cached version (a pinned exact
 *      version never falls back to a different one).
 *   3. the slot's local build (`ss mesh build`), with a note saying why. When the
 *      package wins and the slot HAS a local build, a note says so (`--source build`).
 *   The first read that fetches the default `latest` selects it (as `ss mesh pull`
 *   would), so later reads need no network.
 * `--source package|build` (or `$SAGA_STACK_MESH_SOURCE`) forces one of 2 or 3.
 *
 * The package's layout is the contract (`package/manifest/{mesh.json,
 * mesh-gaps.json, mesh.md, build-meta.json}`); ss never runs its JavaScript.
 *
 * The real side-effects (spawning npm and tar, writing the cache) live here; the
 * suites drive them with a fake `npm` (`$SAGA_STACK_NPM`) and a temp cache
 * (`$SAGA_STACK_MESH_CACHE`), so no suite touches a registry or the real cache.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeRealMeshToolProc } from './mesh-artifact.js';
import type { MeshToolProc } from './mesh-artifact.js';

/** The package name. Override (a fork, a test registry): `$SAGA_STACK_MESH_PACKAGE`. */
export const MESH_PACKAGE_NAME = '@saga-ed/mesh-manifest';
export const MESH_PACKAGE_ENV = 'SAGA_STACK_MESH_PACKAGE';
/** Pin: an exact version, or `latest`. Wins over the version `ss mesh pull` selected. */
export const MESH_VERSION_ENV = 'SAGA_STACK_MESH_VERSION';
/** The cache dir (default `~/.saga-stack/mesh-package`). */
export const MESH_CACHE_ENV = 'SAGA_STACK_MESH_CACHE';
/** The npm executable (default `npm` on PATH). */
export const MESH_NPM_ENV = 'SAGA_STACK_NPM';
/** The cache's record of the version `ss mesh pull` last selected. */
export const MESH_CURRENT_FILE = 'current.json';
/** A package older than this is reported as old by `ss mesh status` (it never blocks a read). */
export const MESH_PACKAGE_OLD_DAYS = 7;

/**
 * Exit codes of `ss mesh pull` (and of a reader forced to `--source package` that
 * could not fetch). 20 is `ss stack up --for`'s (refused: missing systems).
 */
export const MESH_PULL_EXIT = {
  /** The registry could not be reached or refused the login (offline, expired token: run co-login.sh). */
  registry: 21,
  /** The registry has no such package or version. */
  notFound: 22,
  /** The tarball is not a mesh manifest package (no manifest/mesh.json, unreadable build-meta.json, version mismatch). */
  badPackage: 23,
  /** The cache dir cannot be written (permissions, disk full). */
  cache: 24,
} as const;

/** What `build-meta.json` says (the fields ss reads; the package may carry more). */
export interface MeshPackageMeta {
  version: string;
  schema_version: number;
  generated_at: string;
  coverage: { state: string; repos_absent: string[]; repos_out_of_step: string[] };
  repos_read: { repo: string; commit: string }[];
  tools_commit: string;
  counts?: Record<string, number>;
}

/** One cached version. */
export interface MeshPackageEntry {
  name: string;
  version: string;
  /** `<cache>/<version>` (the unpacked `package/` folder). */
  dir: string;
  /** `<dir>/manifest/mesh.json`. */
  manifest: string;
  meta: MeshPackageMeta;
}

/** The cache's `current.json`. */
export interface MeshPackageCurrent {
  name: string;
  version: string;
  /** What was asked for (`latest` or an exact version). */
  spec: string;
  pulledAt: string;
}

export type MeshFetchFailure = { ok: false; kind: 'registry' | 'not-found' | 'bad-package' | 'cache'; message: string };

/** PURE: the `MESH_PULL_EXIT` code for a fetch failure. */
export function pullExit(kind: MeshFetchFailure['kind']): number {
  return { registry: MESH_PULL_EXIT.registry, 'not-found': MESH_PULL_EXIT.notFound, 'bad-package': MESH_PULL_EXIT.badPackage, cache: MESH_PULL_EXIT.cache }[kind];
}
export type MeshFetchResult = { ok: true; entry: MeshPackageEntry } | MeshFetchFailure;

export function meshPackageName(env: NodeJS.ProcessEnv = process.env): string {
  return env[MESH_PACKAGE_ENV]?.trim() || MESH_PACKAGE_NAME;
}

export function meshCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return env[MESH_CACHE_ENV]?.trim() || join(homedir(), '.saga-stack', 'mesh-package');
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** PURE: is this a plain `x.y.z` version (the only shape the package publishes)? */
export function isExactVersion(v: string): boolean {
  return SEMVER.test(v);
}

/** PURE: numeric `x.y.z` order (a version that is not `x.y.z` sorts first). */
export function compareVersions(a: string, b: string): number {
  const p = (v: string): number[] => (SEMVER.test(v) ? v.split('.').map(Number) : [-1, -1, -1]);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

/** PURE: whole days between an ISO time and now (null when the time does not parse). */
export function ageDays(iso: string, now: Date): number | null {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.floor((now.getTime() - t) / 86_400_000);
}

/**
 * PURE: classify an npm failure — a missing package/version, or anything else
 * (network, login). Under `--json` npm prints the error as JSON on STDOUT
 * (`{"error":{"code","summary"}}`) and only "a complete log…" on stderr, so both
 * streams are read; the detail is the JSON summary, else the last stderr line that
 * is not the log pointer.
 */
export function classifyNpmFailure(code: number, stderr: string, spec: string, stdout = ''): MeshFetchFailure {
  let json: { code?: string; summary?: string } | undefined;
  try {
    json = (JSON.parse(stdout) as { error?: { code?: string; summary?: string } }).error;
  } catch {
    json = undefined;
  }
  const detail = json?.summary
    ? `${json.code ? `${json.code}: ` : ''}${json.summary}`
    : stderr.trim().split('\n').map((l) => l.trim()).filter((l) => l && !/complete log of this run/.test(l)).pop();
  const text = `${json?.code ?? ''}\n${stderr}`;
  if (/\bE404\b|404 Not Found|No matching version|ETARGET/.test(text)) {
    return { ok: false, kind: 'not-found', message: `${spec} is not in the registry${detail ? ` (${detail})` : ''}` };
  }
  const login = /\bE401\b|\bE403\b|Unable to authenticate|ENEEDAUTH/.test(text);
  return {
    ok: false,
    kind: 'registry',
    message: `could not fetch ${spec} (npm exit ${code}${detail ? `: ${detail}` : ''})${login ? ': the registry login has expired; run scripts/co-login.sh from a soa checkout, then retry' : ': offline, or the registry login has expired (scripts/co-login.sh in soa)'}`,
  };
}

/** Read `build-meta.json` from an unpacked package dir; `null` when absent or not the expected shape. */
export function readPackageMeta(dir: string): MeshPackageMeta | null {
  try {
    const m = JSON.parse(readFileSync(join(dir, 'manifest', 'build-meta.json'), 'utf8')) as MeshPackageMeta;
    if (typeof m?.version !== 'string' || !Number.isInteger(m.schema_version) || typeof m.generated_at !== 'string') return null;
    return {
      ...m,
      coverage: m.coverage ?? { state: 'unknown', repos_absent: [], repos_out_of_step: [] },
      repos_read: Array.isArray(m.repos_read) ? m.repos_read : [],
    };
  } catch {
    return null;
  }
}

/** The cache: what is there, which version is selected, and how to add one. */
export class MeshPackageCache {
  constructor(
    readonly dir: string,
    readonly name: string,
  ) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): MeshPackageCache {
    return new MeshPackageCache(meshCacheDir(env), meshPackageName(env));
  }

  /** A cached version, or null when absent or broken (a broken entry is never read). */
  entry(version: string): MeshPackageEntry | null {
    const dir = join(this.dir, version);
    const manifest = join(dir, 'manifest', 'mesh.json');
    const meta = readPackageMeta(dir);
    if (meta === null || meta.version !== version || !existsSync(manifest)) return null;
    return { name: this.name, version, dir, manifest, meta };
  }

  /** Every usable cached version, newest first. */
  versions(): MeshPackageEntry[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    return names
      .filter(isExactVersion)
      .sort((a, b) => compareVersions(b, a))
      .map((v) => this.entry(v))
      .filter((e): e is MeshPackageEntry => e !== null);
  }

  current(): MeshPackageCurrent | null {
    try {
      const c = JSON.parse(readFileSync(join(this.dir, MESH_CURRENT_FILE), 'utf8')) as MeshPackageCurrent;
      return typeof c?.version === 'string' && c.name === this.name ? c : null;
    } catch {
      return null;
    }
  }

  setCurrent(c: MeshPackageCurrent): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, MESH_CURRENT_FILE), `${JSON.stringify(c, null, 2)}\n`);
  }
}

/** Fetches one version into the cache. The seam the readers and `ss mesh pull` share. */
export interface MeshPackageFetcher {
  /** `spec` is `latest` or an exact version. */
  fetch(spec: string, cache: MeshPackageCache): Promise<MeshFetchResult>;
}

/**
 * The real fetcher: `npm pack <name>@<spec> --json --pack-destination <tmp>` (the
 * user's npm config supplies the `@saga-ed` registry and its login), then
 * `tar -xzf` into a temp dir inside the cache, a check that it is a mesh manifest
 * package of the version npm resolved, and a rename into `<cache>/<version>`.
 */
export function makeRealMeshPackageFetcher(proc: MeshToolProc = makeRealMeshToolProc(), env: NodeJS.ProcessEnv = process.env): MeshPackageFetcher {
  const npm = env[MESH_NPM_ENV]?.trim() || 'npm';
  return {
    async fetch(spec, cache) {
      const want = `${cache.name}@${spec}`;
      const unwritable = (e: unknown): MeshFetchFailure => ({
        ok: false,
        kind: 'cache',
        message: `cannot write the mesh package cache ${cache.dir}: ${(e as Error).message} (set $${MESH_CACHE_ENV} to move it)`,
      });
      let tmp: string;
      try {
        mkdirSync(cache.dir, { recursive: true });
        tmp = mkdtempSync(join(cache.dir, '.pull-'));
      } catch (e) {
        return unwritable(e);
      }
      try {
        const packed = await proc.run(npm, ['pack', want, '--json', '--pack-destination', tmp, '--fetch-retries', '1', '--fetch-timeout', '20000']);
        if (packed.code !== 0) return classifyNpmFailure(packed.code, packed.stderr, want, packed.stdout);
        let info: { version?: string; filename?: string } | undefined;
        try {
          info = (JSON.parse(packed.stdout) as { version?: string; filename?: string }[])[0];
        } catch {
          info = undefined;
        }
        if (!info?.version || !info.filename || !isExactVersion(info.version)) {
          return { ok: false, kind: 'bad-package', message: `npm pack ${want} printed no version and file name` };
        }
        const unpack = join(tmp, 'x');
        mkdirSync(unpack);
        const tar = await proc.run('tar', ['-xzf', join(tmp, info.filename), '-C', unpack]);
        if (tar.code !== 0) return { ok: false, kind: 'bad-package', message: `cannot unpack ${info.filename}: ${tar.stderr.trim()}` };
        const pkgDir = join(unpack, 'package');
        const meta = readPackageMeta(pkgDir);
        if (meta === null || !existsSync(join(pkgDir, 'manifest', 'mesh.json'))) {
          return { ok: false, kind: 'bad-package', message: `${cache.name}@${info.version} is not a mesh manifest package (no manifest/mesh.json or build-meta.json)` };
        }
        if (meta.version !== info.version) {
          return { ok: false, kind: 'bad-package', message: `${cache.name}@${info.version} says it is ${meta.version} in build-meta.json` };
        }
        // A version is immutable: one already cached (by an earlier or a concurrent pull) is kept,
        // never replaced, so a reader that resolved it is never left with a deleted file.
        const existing = cache.entry(info.version);
        if (existing) return { ok: true, entry: existing };
        const dest = join(cache.dir, info.version);
        rmSync(dest, { recursive: true, force: true }); // only a broken leftover reaches here (cache.entry rejected it)
        try {
          renameSync(pkgDir, dest);
        } catch (e) {
          // another process renamed the same version into place first: read theirs
          if (!['EEXIST', 'ENOTEMPTY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
        }
        const entry = cache.entry(info.version);
        return entry ? { ok: true, entry } : { ok: false, kind: 'bad-package', message: `${dest} is unreadable after unpacking` };
      } catch (e) {
        return unwritable(e);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  };
}

/** `auto` follows the order in the header; `package` / `build` use only that one. */
export type MeshSourceChoice = 'auto' | 'package' | 'build';
export const MESH_SOURCE_CHOICES: readonly MeshSourceChoice[] = ['auto', 'package', 'build'];
/** The default for a reader's `--source` (`auto` when unset). */
export const MESH_SOURCE_ENV = 'SAGA_STACK_MESH_SOURCE';

/** Where a reader's manifest came from. */
export type MeshManifestSource =
  | { kind: 'path'; path: string }
  | { kind: 'package'; path: string; entry: MeshPackageEntry; fetched: boolean; note?: string }
  | { kind: 'build'; path: string; note?: string }
  | { kind: 'none'; exit: number; message: string };

/** The version a reader wants: the pin, else what `ss mesh pull` selected, else `latest`. */
export function wantedVersion(cache: MeshPackageCache, env: NodeJS.ProcessEnv = process.env): { spec: string; from: 'pin' | 'pulled' | 'default' } {
  const pin = env[MESH_VERSION_ENV]?.trim();
  if (pin) return { spec: pin, from: 'pin' };
  const cur = cache.current();
  if (cur) return { spec: cur.version, from: 'pulled' };
  return { spec: 'latest', from: 'default' };
}

/**
 * Resolve the package side only: a cached copy of the wanted version (no network),
 * else fetch it (only when `fetch` is allowed), else — for `latest` only — the
 * newest cached version. Returns the entry or why there is none.
 */
export async function resolveMeshPackage(opts: {
  cache: MeshPackageCache;
  fetcher: MeshPackageFetcher;
  fetch: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{ ok: true; entry: MeshPackageEntry; fetched: boolean; note?: string } | { ok: false; reason: string; kind: MeshFetchFailure['kind'] | 'not-cached' }> {
  const { spec, from } = wantedVersion(opts.cache, opts.env);
  if (spec !== 'latest') {
    if (!isExactVersion(spec)) return { ok: false, kind: 'not-found', reason: `$${MESH_VERSION_ENV} '${spec}' is not an exact version (x.y.z) or 'latest'` };
    const cached = opts.cache.entry(spec);
    if (cached) return { ok: true, entry: cached, fetched: false };
  }
  const newest = opts.cache.versions()[0];
  if (!opts.fetch) {
    if (spec === 'latest' && newest) return { ok: true, entry: newest, fetched: false };
    return { ok: false, kind: 'not-cached', reason: `${opts.cache.name}@${spec} is not cached (ss mesh pull fetches it)` };
  }
  const r = await opts.fetcher.fetch(spec, opts.cache);
  if (r.ok) {
    // Nothing was pinned or pulled: this first fetch is the selection, as `ss mesh pull` would
    // make it, so the next read uses the cache with no network call.
    if (from === 'default') {
      try {
        opts.cache.setCurrent({ name: opts.cache.name, version: r.entry.version, spec, pulledAt: new Date().toISOString() });
      } catch {
        // an unwritable selection only costs the next read another fetch
      }
    }
    return { ok: true, entry: r.entry, fetched: true };
  }
  if (spec === 'latest' && newest && r.kind === 'registry') {
    return { ok: true, entry: newest, fetched: false, note: `${r.message}; using the newest cached version ${newest.version}` };
  }
  return { ok: false, kind: r.kind, reason: r.message };
}

/**
 * Resolve the manifest a reader uses (the order in the header). `localBuild` is the
 * slot's `<state-dir>/mesh/mesh.json`. Never throws; `none` carries the exit code.
 */
export async function resolveMeshManifest(opts: {
  manifest?: string;
  out?: string;
  localBuild: string;
  source: MeshSourceChoice;
  cache: MeshPackageCache;
  fetcher: MeshPackageFetcher;
  /** May a reader fetch a version that is not cached? (`ss mesh status` never does.) */
  fetch: boolean;
  noManifestExit: number;
  env?: NodeJS.ProcessEnv;
}): Promise<MeshManifestSource> {
  if (opts.manifest) return { kind: 'path', path: opts.manifest };
  if (opts.out) return { kind: 'path', path: join(opts.out, 'mesh.json') };
  if (opts.source === 'build') return { kind: 'build', path: opts.localBuild };

  const pkg = await resolveMeshPackage({ cache: opts.cache, fetcher: opts.fetcher, fetch: opts.fetch, env: opts.env });
  if (pkg.ok) {
    // The package describes main; the slot's own build (its branches) is not read in auto. Say it exists.
    const local = existsSync(opts.localBuild) ? `a local build exists at ${opts.localBuild} and is not read; --source build reads it` : undefined;
    const note = [pkg.note, local].filter(Boolean).join('; ');
    return { kind: 'package', path: pkg.entry.manifest, entry: pkg.entry, fetched: pkg.fetched, ...(note ? { note } : {}) };
  }
  if (opts.source === 'package') {
    return { kind: 'none', exit: pkg.kind === 'not-cached' ? opts.noManifestExit : pullExit(pkg.kind), message: `no mesh package: ${pkg.reason}` };
  }
  return { kind: 'build', path: opts.localBuild, note: `using the local build ${opts.localBuild} (mesh package: ${pkg.reason})` };
}

/** PURE: what a resolved source is, in one phrase (`<name>@<v>, built …, coverage …` / `local build <path>` / the path). */
export function meshSourceLine(s: Exclude<MeshManifestSource, { kind: 'none' }>, now: Date): string {
  if (s.kind === 'path') return s.path;
  if (s.kind === 'build') return `local build ${s.path}`;
  const m = s.entry.meta;
  const age = ageDays(m.generated_at, now);
  return `${s.entry.name}@${s.entry.version}${s.fetched ? ' (just pulled)' : ''}, built ${m.generated_at}${age !== null ? ` (${age} day${age === 1 ? '' : 's'} ago)` : ''}, coverage ${m.coverage.state}`;
}
