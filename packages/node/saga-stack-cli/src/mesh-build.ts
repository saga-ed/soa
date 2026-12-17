/**
 * Shared command-layer orchestration for the service-mesh manifest artifact
 * (soa#605): `ss mesh build`, `ss mesh status` and `stack up`'s opt-in
 * post-bring-up build all go through here, so the three resolve the tool, the
 * checkouts and the artifact location identically. The IO lives in
 * `runtime/mesh-artifact.ts`; this file composes it with the ss repo resolution
 * (`--<repo>` pins / `--set` / `$<REPO>` / `<dev>/<dir>`) and the git seam.
 */

import { existsSync } from 'node:fs';
import { Flags } from '@oclif/core';
import { SET_REPO_KEYS } from './core/set/index.js';
import { REPO_ENV_VAR, repoContextFromFlags } from './runtime/repos.js';
import { resolveRepoRoot } from './runtime/scripts.js';
import type { GitRunner } from './runtime/git.js';
import {
  MESH_TOOLS_ENV,
  checkMeshTool,
  meshGeneratedAt,
  meshToolOutdated,
  planMeshRepos,
  readMeshCoverage,
  readToolRepoKeys,
  resolveMeshToolsDir,
  runMeshBuild,
  writeMeshProvenance,
} from './runtime/mesh-artifact.js';
import { MESH_SOURCE_CHOICES, MESH_SOURCE_ENV, MeshPackageCache, makeRealMeshPackageFetcher, meshSourceLine, resolveMeshManifest } from './runtime/mesh-package.js';
import type { MeshManifestSource, MeshSourceChoice } from './runtime/mesh-package.js';
import type {
  MeshBuildOutcome,
  MeshCheckout,
  MeshCoverage,
  MeshRepoPlan,
  MeshToolProblem,
  MeshToolProc,
  MeshToolsLocation,
} from './runtime/mesh-artifact.js';

/** `--mesh-tools <dir>` — shared by `mesh build`/`mesh status` and `stack up`. */
export const meshToolsFlag = Flags.string({
  description: `path to the checkout that holds tools/mesh (default: $${MESH_TOOLS_ENV}, else the conventional sibling checkout under <dev>)`,
});

/** Every repo ss knows, at the path ss resolves for these flags, with HEAD + branch when it is a checkout. */
export async function resolveMeshCheckouts(flags: Record<string, unknown>, git: GitRunner): Promise<MeshCheckout[]> {
  const ctx = repoContextFromFlags(flags);
  return Promise.all(
    SET_REPO_KEYS.map(async (key) => {
      const path = resolveRepoRoot(REPO_ENV_VAR[key], ctx);
      const exists = existsSync(path);
      if (!exists) return { key, path, exists };
      const [sha, branch] = await Promise.all([git.headSha(path), git.branchShowCurrent(path)]);
      return { key, path, exists, sha: sha.trim(), branch: branch.trim() };
    }),
  );
}

export interface MeshBuildRequest {
  flags: Record<string, unknown>;
  tools: MeshToolsLocation;
  outDir: string;
  strict: boolean;
  slot: number;
  set: string | null;
  git: GitRunner;
  proc: MeshToolProc;
  now: () => Date;
}

export type MeshBuildResult =
  | { kind: 'unready'; problem: MeshToolProblem }
  | { kind: 'built'; outcome: MeshBuildOutcome; plan: MeshRepoPlan; outDir: string; elapsedMs: number; coverage: MeshCoverage | null };

/** Check the tool, resolve checkouts, run the build and record provenance. Never throws for tool problems. */
export async function buildMeshArtifact(req: MeshBuildRequest): Promise<MeshBuildResult> {
  const started = Date.now();
  const problem = await checkMeshTool(req.tools, req.proc);
  if (problem) return { kind: 'unready', problem };

  const checkouts = await resolveMeshCheckouts(req.flags, req.git);
  const plan = planMeshRepos(checkouts, readToolRepoKeys(req.tools.dir));
  const generatedAt = meshGeneratedAt(req.now());
  const outcome = await runMeshBuild({
    toolsDir: req.tools.dir,
    repos: plan.pass,
    strict: req.strict,
    generatedAt,
    outDir: req.outDir,
    proc: req.proc,
  });
  // A tool from before `--allow-partial` answers it with a usage error: say "update it", not "build failed".
  if (outcome.toolOutdated) return { kind: 'unready', problem: meshToolOutdated() };
  const coverage = outcome.written ? readMeshCoverage(req.outDir, SET_REPO_KEYS) : null;
  const toolsSha = (await req.git.headSha(req.tools.dir)).trim();
  writeMeshProvenance(req.outDir, {
    version: 1,
    builtAt: generatedAt,
    outDir: req.outDir,
    strict: req.strict,
    exitCode: outcome.code,
    countsLine: outcome.countsLine ?? null,
    findings: outcome.findings,
    tools: { dir: req.tools.dir, source: req.tools.source, sha: toolsSha || null },
    slot: req.slot,
    set: req.set,
    repos: plan.pass.map((c) => ({ key: c.key, path: c.path, sha: c.sha || null, branch: c.branch || null })),
    skipped: plan.skipped,
    coverage,
  });
  return { kind: 'built', outcome, plan, outDir: req.outDir, elapsedMs: Date.now() - started, coverage };
}

/** The tool location for a parsed flag bag. */
export function meshToolsFor(flags: { 'mesh-tools'?: string; dev?: string }): MeshToolsLocation {
  return resolveMeshToolsDir({
    flag: flags['mesh-tools'],
    env: process.env[MESH_TOOLS_ENV],
    dev: flags.dev ?? `${process.env.HOME ?? ''}/dev`,
  });
}

/** One human line for a finished build (counts line + where it landed). */
export function meshBuiltLine(r: Extract<MeshBuildResult, { kind: 'built' }>): string {
  const counts = r.outcome.countsLine ?? 'mesh: (no counts line)';
  if (r.outcome.written) {
    const f = r.outcome.findings;
    return `${counts}${f > 0 ? ` (${f} finding${f === 1 ? '' : 's'}, see mesh-gaps.json)` : ''} → ${r.outDir}`;
  }
  if (r.outcome.countsLine) return `${r.outcome.countsLine} (tool exit ${r.outcome.code})`;
  return `mesh build failed (tool exit ${r.outcome.code}${r.outcome.lastLine ? `: ${r.outcome.lastLine}` : ''})`;
}

/** `--source` for the manifest readers (`mesh diff`, `mesh closure`, `mesh status`). */
export const meshSourceFlag = Flags.string({
  options: [...MESH_SOURCE_CHOICES],
  default: 'auto',
  env: MESH_SOURCE_ENV,
  description:
    'which manifest to read when neither --manifest nor --out is given: auto (the pulled package, else the local build), package (only the pulled package; fetched when not cached) or build (only the local build `ss mesh build` wrote). Default: $SAGA_STACK_MESH_SOURCE, else auto',
});

/**
 * The manifest a reader uses: `--manifest`, `--out`, then the pulled package (cached
 * versions need no network), then the slot's local build. Says on stderr which one,
 * and why when it fell back to the local build. `none` only under `--source package`.
 */
export async function resolveReaderManifest(opts: {
  flags: { manifest?: string; out?: string; source?: string };
  localBuild: string;
  noManifestExit: number;
  stderr: (line: string) => void;
}): Promise<MeshManifestSource> {
  const source = await resolveMeshManifest({
    manifest: opts.flags.manifest,
    out: opts.flags.out,
    localBuild: opts.localBuild,
    source: (opts.flags.source ?? 'auto') as MeshSourceChoice,
    cache: MeshPackageCache.fromEnv(),
    fetcher: makeRealMeshPackageFetcher(),
    fetch: true,
    noManifestExit: opts.noManifestExit,
  });
  if (source.kind === 'package') opts.stderr(`mesh manifest: ${meshSourceLine(source, new Date())}`);
  if ((source.kind === 'package' || source.kind === 'build') && source.note) opts.stderr(`note: ${source.note}`);
  return source;
}
