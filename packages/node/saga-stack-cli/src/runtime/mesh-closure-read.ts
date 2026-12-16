/**
 * Read a mesh manifest and compute its closure — the ONE path `ss mesh closure`
 * and `ss stack up --for` share, so both resolve the manifest, read the gaps
 * file, call the pure walk (`core/mesh-closure.ts`) and fail with the same
 * messages and exit codes. Reads files; writes nothing; starts nothing.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { closureOptsFor } from '../core/bundles.js';
import { computeClosure } from '../core/closure.js';
import { manifest } from '../core/manifest/index.js';
import type { ServiceId } from '../core/manifest/index.js';
import { meshClosure } from '../core/mesh-closure.js';
import type { ClosureOptions, MeshClosureReport, SsClosureSide } from '../core/mesh-closure.js';
import { parseMeshGaps, parseMeshManifest } from '../core/mesh-diff.js';
import type { MeshGapsInfo } from '../core/mesh-diff.js';
import { MESH_CLOSURE_EXIT, meshArtifactDir } from './mesh-artifact.js';

export type MeshClosureError = 'no-manifest' | 'unreadable' | 'wrong-schema' | 'unknown-target' | 'usage';

export type MeshClosureRead =
  | { ok: true; report: MeshClosureReport; path: string }
  | { ok: false; error: MeshClosureError; exit: number; message: string };

/** `--via a,b --via c` → [a, b, c]: repeatable and comma-separated system names. */
export const systemNames = (xs: readonly string[] | undefined): string[] =>
  (xs ?? []).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean);

/** ss's own side: its service ids and the closure `stack up --only … --dry-run` prints. */
export function defaultSsClosureSide(): SsClosureSide {
  return {
    services: Object.keys(manifest.services),
    closure: (ids: string[]) => computeClosure(manifest, ids as ServiceId[], closureOptsFor(undefined, ids.join(','))).services,
  };
}

/** Where the manifest is: `--manifest <file>`, else `<--out dir | the slot's artifact dir>/mesh.json`. */
export function meshClosurePath(opts: { manifest?: string; out?: string; stateDir: string }): string {
  return opts.manifest ?? join(opts.out ?? meshArtifactDir(opts.stateDir), 'mesh.json');
}

/** The gaps file, never fatal (as `ss mesh diff` reads it); `warn` hears when it is unusable. */
export function readMeshGaps(gapsPath: string, warn: (message: string) => void): MeshGapsInfo {
  let info: MeshGapsInfo;
  try {
    info = parseMeshGaps(readFileSync(gapsPath, 'utf8'), gapsPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent', path: gapsPath, known: [] };
    info = { state: 'unreadable', path: gapsPath, known: [], message: (e as Error).message };
  }
  if (info.state !== 'read') warn(`gaps file ${gapsPath} is ${info.state} (${info.message ?? 'no detail'}); read as absent`);
  return info;
}

/** Read the manifest at `path` and close over `targets`. `slot` only shapes the no-manifest hint. */
export function readMeshClosure(opts: {
  path: string;
  gapsPath?: string;
  slot?: number;
  targets: readonly string[];
  closure: ClosureOptions;
  ss: SsClosureSide;
  warn: (message: string) => void;
}): MeshClosureRead {
  const { path } = opts;
  let body: string;
  try {
    body = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, error: 'no-manifest', exit: MESH_CLOSURE_EXIT.noManifest, message: `no mesh manifest at ${path} — build one with \`ss mesh build\`${opts.slot ? ` --slot ${opts.slot}` : ''}` };
    }
    return { ok: false, error: 'unreadable', exit: MESH_CLOSURE_EXIT.unreadable, message: `cannot read mesh manifest ${path}: ${(e as Error).message}` };
  }
  const parsed = parseMeshManifest(body);
  if (!parsed.ok) {
    const schema = parsed.problem === 'schema';
    return {
      ok: false,
      error: schema ? 'wrong-schema' : 'unreadable',
      exit: schema ? MESH_CLOSURE_EXIT.wrongSchema : MESH_CLOSURE_EXIT.unreadable,
      message: `mesh manifest ${path} ${schema ? 'has the wrong schema' : 'is unreadable'}: ${parsed.message}`,
    };
  }
  const result = meshClosure(parsed.manifest, opts.targets, {
    ...opts.closure,
    path,
    gaps: readMeshGaps(opts.gapsPath ?? join(dirname(path), 'mesh-gaps.json'), opts.warn),
    ss: opts.ss,
  });
  if (!result.ok) {
    return result.problem === 'unknown-target'
      ? { ok: false, error: 'unknown-target', exit: MESH_CLOSURE_EXIT.unknownTarget, message: result.message }
      : { ok: false, error: 'usage', exit: MESH_CLOSURE_EXIT.usage, message: result.message };
  }
  return { ok: true, report: result.report, path };
}
