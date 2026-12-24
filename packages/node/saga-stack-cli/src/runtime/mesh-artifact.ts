/**
 * The service-mesh manifest as a LOCAL BUILD ARTIFACT (soa#605).
 *
 * `ss mesh build` runs the separate mesh discovery tool (a checkout of the tools
 * repository: `tools/mesh/bin/mesh`, prepared by `tools/mesh/install.sh`) against
 * the checkouts ss already resolves for a stack or slot, and writes the tool's
 * three files (`mesh.json`, `mesh-gaps.json`, `mesh.md`) into the slot's own
 * state dir (`<stateDir>/mesh/`, beside its pids/logs/claim). Nothing is fetched,
 * published or committed: the artifact is regenerated on demand and dies with the
 * slot's state dir (`stack wipe`).
 *
 * NOT the docker infrastructure "mesh" (postgres/redis/rabbitmq — `runtime/mesh.ts`,
 * `stack down --mesh`): this is the description of which services exist and which
 * talk to each other, produced by an external tool. Only `ss mesh diff` and `ss mesh closure` read it (a
 * report); nothing in bring-up does.
 *
 * The tool is located, in order: `--mesh-tools <dir>`, `$SAGA_STACK_MESH_TOOLS`,
 * then the conventional sibling checkout under `<dev>` (the same `<dev>/<repo>`
 * convention every other sibling repo uses). ss never clones or installs it: a
 * missing or unready tool is ONE line saying what is missing, with a distinct
 * exit code (`MESH_EXIT`).
 *
 * A non-strict build passes the tool's `--allow-partial`: repositories that are
 * absent or out of step with the tool's data are skipped and listed, and the
 * manifest's top-level `coverage.state` says `partial`. ss reads that one field
 * and reports it (`readMeshCoverage`).
 *
 * The real side-effects (spawning the tool, writing the provenance file, clearing
 * a previous artifact) live here; tests drive them against a stub tool in a temp
 * dir, so no suite ever needs the real tool.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Env var naming the tools checkout (second in the lookup order, after `--mesh-tools`). */
export const MESH_TOOLS_ENV = 'SAGA_STACK_MESH_TOOLS';
/** Env var opting `stack up` into building the artifact after a healthy bring-up (`1`/`true`/`on`). */
export const MESH_ON_UP_ENV = 'SAGA_STACK_MESH_ON_UP';
/** The conventional sibling checkout dir name of the tools repository (`<dev>/<this>`). */
export const MESH_TOOLS_DIR_NAME = 'town-square-tools';
/** The artifact folder inside a slot's state dir. */
export const MESH_ARTIFACT_DIR = 'mesh';
/** ss's own record of a build (when, from which checkouts, with which tool) — beside the tool's files. */
export const MESH_PROVENANCE_FILE = 'ss-mesh-build.json';
/** The files the tool writes into `--out`. */
export const MESH_OUTPUT_FILES = ['mesh.json', 'mesh-gaps.json', 'mesh.md'] as const;

/**
 * Exit codes for a tool that is not ready to run (`ss mesh build`). A build that
 * ran passes the TOOL's own status through (0 written, 1 build error / finding
 * under --strict, 2 usage or missing repository under --strict).
 */
export const MESH_EXIT = {
  /** No tool at the resolved location. */
  toolAbsent: 10,
  /** No `node` on PATH, or Node older than the tool needs. */
  nodeUnfit: 11,
  /** The tool's two libraries are not installed. */
  libsMissing: 12,
  /** `install.sh --check` failed for another reason (layout, the tool will not run). */
  toolCheckFailed: 13,
  /** The tool predates `--allow-partial` (it answered the flag with a usage error). */
  toolOutdated: 14,
} as const;

/**
 * Exit codes of `ss mesh diff` (read-only; never runs the tool). 0 = the report
 * was printed, with or without drift. oclif's own usage errors exit 2, and an
 * uncaught error exits 1 — which is why drift has its own code, not 1.
 */
export const MESH_DIFF_EXIT = {
  /** No manifest where `ss mesh build` writes it (or at `--manifest` / `--out`). */
  noManifest: 15,
  /** The manifest file could not be read or is not a JSON object. */
  unreadable: 16,
  /** The manifest has no usable `schema_version` (an integer of 1 or more) or a list is malformed. */
  wrongSchema: 17,
  /** `--exit-code` and the report has within-stack drift (unknown and known-local items are not drift). Not 1, so a crash never reads as drift. */
  drift: 18,
} as const;

/**
 * Exit codes of `ss mesh closure` (read-only; never runs the tool, never touches a
 * stack). The manifest codes are `ss mesh diff`'s; 2 is a usage error (oclif's, or a
 * cut that cannot apply).
 */
export const MESH_CLOSURE_EXIT = {
  noManifest: MESH_DIFF_EXIT.noManifest,
  unreadable: MESH_DIFF_EXIT.unreadable,
  wrongSchema: MESH_DIFF_EXIT.wrongSchema,
  /** A target, `--via` or `--without` name resolves to no member (the message lists close matches). */
  unknownTarget: 19,
  /** A cut that cannot apply (`--isolate` with a cut, `--without` naming a target, `--via` outside the closure). */
  usage: 2,
} as const;

/**
 * Exit codes of `ss stack up --for` before anything starts: the closure's (a manifest
 * or target problem exits exactly as `ss mesh closure`), plus one of its own.
 */
export const STACK_UP_FOR_EXIT = {
  ...MESH_CLOSURE_EXIT,
  /** A closure member maps to nothing ss can start, and `--allow-missing` was not given (also from `--dry-run`, which says it would refuse). */
  missing: 20,
} as const;

/** The tool flag a non-strict build passes: skip and list absent / out-of-step repositories. */
export const MESH_ALLOW_PARTIAL = '--allow-partial';

/** Where the tools checkout came from (printed in messages and recorded in provenance). */
export type MeshToolsSource = 'flag' | 'env' | 'sibling';

export interface MeshToolsLocation {
  dir: string;
  source: MeshToolsSource;
}

/** PURE: resolve the tools checkout — `--mesh-tools`, then `$SAGA_STACK_MESH_TOOLS`, then the `<dev>` sibling. */
export function resolveMeshToolsDir(opts: { flag?: string; env?: string; dev: string }): MeshToolsLocation {
  if (opts.flag) return { dir: opts.flag, source: 'flag' };
  if (opts.env) return { dir: opts.env, source: 'env' };
  return { dir: join(opts.dev, MESH_TOOLS_DIR_NAME), source: 'sibling' };
}

/** PURE: the tool's files inside a tools checkout. */
export function meshToolPaths(toolsDir: string): { install: string; bin: string; reposYaml: string } {
  return {
    install: join(toolsDir, 'tools', 'mesh', 'install.sh'),
    bin: join(toolsDir, 'tools', 'mesh', 'bin', 'mesh'),
    reposYaml: join(toolsDir, 'tools', 'mesh', 'data', 'repos.yaml'),
  };
}

/** PURE: the artifact dir for a state dir (`<stateDir>/mesh`). */
export function meshArtifactDir(stateDir: string): string {
  return join(stateDir, MESH_ARTIFACT_DIR);
}

/**
 * PURE: the repository keys the tool accepts for `--repo <key>=…`, read from its
 * own repository list (`- key: <name>` entries). The tool rejects an unknown key,
 * so ss passes only the checkouts the tool knows. `null` when no key is found
 * (the list moved or changed shape) — the caller then passes every checkout and
 * lets the tool say which key it does not know.
 */
export function toolRepoKeys(reposYaml: string): string[] | null {
  const keys = [...reposYaml.matchAll(/^\s*-\s*key:\s*["']?([a-z0-9][a-z0-9-]*)["']?\s*$/gm)].map((m) => m[1]!);
  return keys.length > 0 ? keys : null;
}

/** One checkout ss resolved for the stack or slot. */
export interface MeshCheckout {
  /** The ss repo key (`--<repo>` flag name), which is also the tool's repository key. */
  key: string;
  /** Absolute checkout path. */
  path: string;
  /** Does the checkout exist on disk? */
  exists: boolean;
  /** HEAD sha (40 hex) when it is a git checkout; else empty. */
  sha?: string;
  /** Current branch ('' when detached or not a checkout). */
  branch?: string;
}

export interface MeshRepoPlan {
  /** Passed to the tool as `--repo <key>=<path>[@<sha>]`. */
  pass: MeshCheckout[];
  /** Left out, with why (no checkout on disk, or a repository the tool does not describe). */
  skipped: { key: string; path: string; reason: 'no checkout' | 'not a tool repository' }[];
}

/** PURE: which resolved checkouts go to the tool. */
export function planMeshRepos(checkouts: readonly MeshCheckout[], toolKeys: readonly string[] | null): MeshRepoPlan {
  const plan: MeshRepoPlan = { pass: [], skipped: [] };
  for (const c of checkouts) {
    if (toolKeys !== null && !toolKeys.includes(c.key)) {
      plan.skipped.push({ key: c.key, path: c.path, reason: 'not a tool repository' });
    } else if (!c.exists) {
      plan.skipped.push({ key: c.key, path: c.path, reason: 'no checkout' });
    } else {
      plan.pass.push(c);
    }
  }
  return plan;
}

/** PURE: `<key>=<path>[@<sha>]` — the sha is appended only when it is a full 40-hex commit. */
export function meshRepoArg(c: Pick<MeshCheckout, 'key' | 'path' | 'sha'>): string {
  return /^[0-9a-f]{40}$/.test(c.sha ?? '') ? `${c.key}=${c.path}@${c.sha}` : `${c.key}=${c.path}`;
}

/** PURE: the argv after the tool's path for one build: `--strict`, else `--allow-partial`. */
export function meshBuildArgs(opts: {
  repos: readonly Pick<MeshCheckout, 'key' | 'path' | 'sha'>[];
  strict: boolean;
  generatedAt: string;
  outDir: string;
}): string[] {
  return [
    'build',
    ...(opts.strict ? ['--strict'] : [MESH_ALLOW_PARTIAL]),
    ...opts.repos.flatMap((r) => ['--repo', meshRepoArg(r)]),
    '--generated-at',
    opts.generatedAt,
    '--out',
    opts.outDir,
  ];
}

/** PURE: an ISO-8601 UTC time to the second (`2026-12-15T10:00:00Z`) — the shape the tool requires. */
export function meshGeneratedAt(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** PURE: the tool's one counts line (`mesh: N members, …`) from its stderr. */
export function parseCountsLine(stderr: string): string | undefined {
  return stderr.split('\n').find((l) => /^mesh: \d+ members\b/.test(l));
}

/** PURE: how many findings the tool reported (`warning: …` / `error: …` lines). */
export function countFindings(stderr: string): number {
  return stderr.split('\n').filter((l) => /^(warning|error): /.test(l)).length;
}

/** A tool that is not ready: the ss exit code and the ONE line that says what to do. */
export interface MeshToolProblem {
  exit: number;
  message: string;
}

/** PURE: the "absent" problem for a location (no launcher under it). */
export function meshToolAbsent(loc: MeshToolsLocation): MeshToolProblem {
  const where = loc.source === 'flag' ? '--mesh-tools' : loc.source === 'env' ? `$${MESH_TOOLS_ENV}` : 'the default sibling checkout';
  return {
    exit: MESH_EXIT.toolAbsent,
    message: `mesh tool not found at ${loc.dir} (${where}): pass --mesh-tools <checkout> or set $${MESH_TOOLS_ENV}`,
  };
}

/** PURE: the "outdated" problem — the tool answered `--allow-partial` with a usage error. */
export function meshToolOutdated(): MeshToolProblem {
  return {
    exit: MESH_EXIT.toolOutdated,
    message: `mesh tool is too old for this ss (it does not know ${MESH_ALLOW_PARTIAL}): update the mesh tool checkout, then re-run`,
  };
}

/** PURE: did a build fail because the tool does not know `--allow-partial` (usage error, exit 2, naming the flag)? */
export function isAllowPartialUnknown(code: number, stderr: string): boolean {
  return code === 2 && stderr.includes(MESH_ALLOW_PARTIAL);
}

/** What the manifest says about its own coverage (its top-level `coverage`), as ss records it. */
export interface MeshCoverage {
  state: 'complete' | 'partial' | 'unknown';
  /** How many repositories were absent / out of step. */
  absent: number;
  outOfStep: number;
  /** The absent / out-of-step repositories that are keys ss itself knows (others are only counted). */
  absentKnown: string[];
  outOfStepKnown: string[];
}

/** PURE: read `coverage` from a manifest body; `null` when the body is not JSON or has no `coverage.state`. */
export function meshCoverage(body: string, knownKeys: readonly string[]): MeshCoverage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const cov = (parsed as { coverage?: unknown } | null)?.coverage as Record<string, unknown> | undefined | null;
  if (cov === undefined || cov === null || typeof cov !== 'object' || typeof cov.state !== 'string') return null;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const absent = list(cov.repos_absent);
  const outOfStep = list(cov.repos_out_of_step);
  const known = (xs: string[]): string[] => xs.filter((x) => knownKeys.includes(x));
  return {
    state: cov.state === 'complete' || cov.state === 'partial' ? cov.state : 'unknown',
    absent: absent.length,
    outOfStep: outOfStep.length,
    absentKnown: known(absent),
    outOfStepKnown: known(outOfStep),
  };
}

/** The manifest's coverage in `outDir`; `null` when there is no readable `mesh.json` or it has no coverage. */
export function readMeshCoverage(outDir: string, knownKeys: readonly string[]): MeshCoverage | null {
  try {
    return meshCoverage(readFileSync(join(outDir, 'mesh.json'), 'utf8'), knownKeys);
  } catch {
    return null;
  }
}

/** PURE: the one line for a partial build. */
export function meshPartialLine(c: MeshCoverage): string {
  const names = (label: string, xs: string[]): string => (xs.length > 0 ? `; ${label}: ${xs.join(', ')}` : '');
  return (
    `mesh manifest is PARTIAL: ${c.absent} repositor${c.absent === 1 ? 'y' : 'ies'} absent, ${c.outOfStep} out of step` +
    `${names('absent', c.absentKnown)}${names('out of step', c.outOfStepKnown)} (coverage.state in mesh.json)`
  );
}

/**
 * PURE: map `install.sh --check`'s exit status (its documented codes) to the ss
 * problem line. `null` = ready (0).
 */
export function classifyToolCheck(code: number, stderr: string, toolsDir: string): MeshToolProblem | null {
  const install = meshToolPaths(toolsDir).install;
  switch (code) {
    case 0:
      return null;
    case 10:
      return {
        exit: MESH_EXIT.nodeUnfit,
        message: 'mesh tool needs Node 24 or later and no node is on PATH. Fix: nvm install 24 (or install Node 24+ from nodejs.org), then re-run',
      };
    case 11: {
      const found = /v\d+\.\d+\.\d+/.exec(stderr)?.[0] ?? 'an older Node';
      return {
        exit: MESH_EXIT.nodeUnfit,
        message: `mesh tool needs Node 24 or later; found ${found} on PATH. Fix: nvm install 24 && nvm use 24, then re-run`,
      };
    }
    case 3:
      return {
        exit: MESH_EXIT.libsMissing,
        message: `mesh tool libraries are not installed. Fix: ${install}`,
      };
    default: {
      const last = stderr.trim().split('\n').pop()?.trim();
      return {
        exit: MESH_EXIT.toolCheckFailed,
        message: `mesh tool check failed (install.sh --check exit ${code}${last ? `: ${last}` : ''}). Fix: run ${install} and follow its message`,
      };
    }
  }
}

/** The result of one child process. */
export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The process seam for the tool (production spawns; tests run it against a stub tool). */
export interface MeshToolProc {
  run(command: string, args: readonly string[]): Promise<ProcResult>;
}

/** The real spawner: captures stdout/stderr, never throws (a spawn error folds to code 127). */
export function makeRealMeshToolProc(): MeshToolProc {
  return {
    run(command, args) {
      return new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        const done = (r: ProcResult): void => {
          if (!settled) {
            settled = true;
            resolve(r);
          }
        };
        try {
          const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
          child.stdout.on('data', (b: Buffer) => (stdout += b.toString()));
          child.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
          child.on('error', (e) => done({ code: 127, stdout, stderr: `${stderr}${e.message}\n` }));
          child.on('close', (code) => done({ code: code ?? 1, stdout, stderr }));
        } catch (e) {
          done({ code: 127, stdout, stderr: (e as Error).message });
        }
      });
    },
  };
}

/** Is the tool present and ready? Absent ⇒ no spawn; else `install.sh --check`. */
export async function checkMeshTool(loc: MeshToolsLocation, proc: MeshToolProc): Promise<MeshToolProblem | null> {
  const paths = meshToolPaths(loc.dir);
  if (!existsSync(paths.bin) || !existsSync(paths.install)) return meshToolAbsent(loc);
  const r = await proc.run(paths.install, ['--check', '--quiet']);
  return classifyToolCheck(r.code, r.stderr, loc.dir);
}

/** The repository keys the tool knows, from its own list; `null` when unreadable. */
export function readToolRepoKeys(toolsDir: string): string[] | null {
  try {
    return toolRepoKeys(readFileSync(meshToolPaths(toolsDir).reposYaml, 'utf8'));
  } catch {
    return null;
  }
}

/** Remove a previous build's files from `outDir` (only the files this feature writes). */
export function clearMeshArtifact(outDir: string): void {
  for (const f of [...MESH_OUTPUT_FILES, MESH_PROVENANCE_FILE]) rmSync(join(outDir, f), { force: true });
  rmSync(join(outDir, 'rejected'), { recursive: true, force: true });
}

/** ss's record of a build, written beside the tool's files. Holds no manifest content. */
export interface MeshProvenance {
  version: 1;
  builtAt: string;
  outDir: string;
  strict: boolean;
  exitCode: number;
  countsLine: string | null;
  findings: number;
  tools: { dir: string; source: MeshToolsSource; sha: string | null };
  slot: number;
  set: string | null;
  repos: { key: string; path: string; sha: string | null; branch: string | null }[];
  skipped: MeshRepoPlan['skipped'];
  /** The manifest's own coverage (absent in a record from an older ss, or when the tool wrote none). */
  coverage?: MeshCoverage | null;
}

export function writeMeshProvenance(outDir: string, p: MeshProvenance): void {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, MESH_PROVENANCE_FILE), `${JSON.stringify(p, null, 2)}\n`);
}

/** Read a previous build's record; `null` when absent or unreadable. */
export function readMeshProvenance(outDir: string): MeshProvenance | null {
  try {
    const p = JSON.parse(readFileSync(join(outDir, MESH_PROVENANCE_FILE), 'utf8')) as MeshProvenance;
    return p && p.version === 1 ? p : null;
  } catch {
    return null;
  }
}

/** The outcome of one `runMeshBuild`. */
export interface MeshBuildOutcome {
  /** The tool's exit status (0 written; 1 build error / finding under --strict; 2 usage). */
  code: number;
  countsLine: string | undefined;
  findings: number;
  /** The tool's last stderr line, for a failure message. */
  lastLine: string | undefined;
  /** True iff the three files are now in `outDir` (not in `rejected/`). */
  written: boolean;
  /** True when the tool refused `--allow-partial` as an unknown flag (it predates it). */
  toolOutdated: boolean;
}

/**
 * Run one build: clear the previous artifact in `outDir`, run the tool, and
 * report. The tool writes `outDir` itself (under `--strict` with findings it
 * writes `<outDir>/rejected/` instead — never the artifact).
 */
export async function runMeshBuild(opts: {
  toolsDir: string;
  repos: readonly Pick<MeshCheckout, 'key' | 'path' | 'sha'>[];
  strict: boolean;
  generatedAt: string;
  outDir: string;
  proc: MeshToolProc;
}): Promise<MeshBuildOutcome> {
  mkdirSync(opts.outDir, { recursive: true });
  clearMeshArtifact(opts.outDir);
  const r = await opts.proc.run(meshToolPaths(opts.toolsDir).bin, meshBuildArgs(opts));
  const written = r.code === 0 && existsSync(join(opts.outDir, 'mesh.json'));
  return {
    code: r.code,
    countsLine: parseCountsLine(r.stderr),
    findings: countFindings(r.stderr),
    lastLine: r.stderr.trim().split('\n').pop()?.trim() || undefined,
    written,
    toolOutdated: !opts.strict && isAllowPartialUnknown(r.code, r.stderr),
  };
}

/** Is a value an opt-in for `$SAGA_STACK_MESH_ON_UP`? */
export function meshOnUpFromEnv(value: string | undefined): boolean {
  return value !== undefined && /^(1|true|on|yes)$/i.test(value.trim());
}
