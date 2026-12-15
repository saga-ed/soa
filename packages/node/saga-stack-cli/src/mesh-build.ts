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
import type { WorktreeSet } from './core/set/index.js';
import { REPO_ENV_VAR, repoContextFromFlags } from './runtime/repos.js';
import { resolveRepoRoot } from './runtime/scripts.js';
import type { GitRunner } from './runtime/git.js';
import {
  MESH_TOOLS_ENV,
  checkMeshTool,
  meshGeneratedAt,
  planMeshRepos,
  readToolRepoKeys,
  resolveMeshToolsDir,
  runMeshBuild,
  writeMeshProvenance,
} from './runtime/mesh-artifact.js';
import type {
  MeshBuildOutcome,
  MeshCheckout,
  MeshRepoPlan,
  MeshToolProblem,
  MeshToolProc,
  MeshToolsLocation,
} from './runtime/mesh-artifact.js';

/** `--mesh-tools <dir>` — shared by `mesh build`/`mesh status` and `stack up`. */
export const meshToolsFlag = Flags.string({
  description: `path to a checkout of the tools repository that holds tools/mesh (default: $${MESH_TOOLS_ENV}, else <dev>/town-square-tools)`,
});

/**
 * Apply the worktree set bound to `slot` (when the user gave `--slot N` but no
 * `--set`) to the flag bag, so the artifact describes the checkouts under test.
 * Repos the user typed keep their typed path. Returns the set used, if any.
 */
export function applySlotSet(
  flags: Record<string, unknown>,
  typed: ReadonlySet<string>,
  sets: Record<string, WorktreeSet>,
): WorktreeSet | undefined {
  const slot = flags.slot;
  if (typeof slot !== 'number' || slot <= 0 || typeof flags.set === 'string') return undefined;
  const set = Object.values(sets).find((s) => s.slot === slot);
  if (set === undefined) return undefined;
  for (const [repo, entry] of Object.entries(set.repos)) {
    if (entry !== undefined && !typed.has(repo)) flags[repo] = entry.path;
  }
  return set;
}

/**
 * `applySlotSet` for a parsed command: the typed flags come from oclif's raw
 * tokens; an unreadable sets file degrades to "no set" with a warning (the
 * `stack slots` stance).
 */
export function slotSetFor(
  flags: Record<string, unknown>,
  raw: readonly { type: string; flag?: string }[],
  loadSets: () => Record<string, WorktreeSet>,
  warn: (message: string) => void,
): WorktreeSet | undefined {
  if (typeof flags.slot !== 'number' || flags.slot <= 0 || typeof flags.set === 'string') return undefined;
  const typed = new Set(raw.filter((t) => t.type === 'flag' && typeof t.flag === 'string').map((t) => t.flag as string));
  try {
    return applySlotSet(flags, typed, loadSets());
  } catch (error) {
    warn(`worktree-sets file unreadable — using the default checkouts (${error instanceof Error ? error.message : String(error)})`);
    return undefined;
  }
}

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
  | { kind: 'built'; outcome: MeshBuildOutcome; plan: MeshRepoPlan; outDir: string; elapsedMs: number };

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
  });
  return { kind: 'built', outcome, plan, outDir: req.outDir, elapsedMs: Date.now() - started };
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
