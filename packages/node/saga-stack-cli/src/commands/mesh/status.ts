/**
 * `saga-stack mesh status` — which service-mesh manifest the readers (`ss mesh
 * diff`, `ss mesh closure`) would use (the pulled package at a version, the local
 * build, or a path), its age and coverage; then where the stack's or slot's local
 * build artifact is, when it was built, and from which checkouts (soa#605).
 *
 * Never fetches: the package side reports only what is cached.
 *
 * Reads only ss's own `ss-mesh-build.json` beside the artifact (never the
 * manifest itself) and each recorded checkout's current HEAD, so it can say
 * whether a checkout has moved since the build (`stale`). Read-only; exits 0
 * whether or not an artifact exists (`state: absent|built|failed|stale`).
 *
 *   ss mesh status --slot 3
 *   ss mesh status --out /tmp/my-mesh --output-json
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Flags } from '@oclif/core';
import { BaseCommand } from '../../base-command.js';
import { deriveInstance } from '../../core/derive-instance.js';
import { meshSourceFlag } from '../../mesh-build.js';
import { MESH_OUTPUT_FILES, meshArtifactDir, meshPartialLine, readMeshProvenance } from '../../runtime/mesh-artifact.js';
import {
  MESH_PACKAGE_OLD_DAYS,
  MeshPackageCache,
  ageDays,
  makeRealMeshPackageFetcher,
  meshSourceLine,
  resolveMeshManifest,
} from '../../runtime/mesh-package.js';
import type { MeshSourceChoice } from '../../runtime/mesh-package.js';

export default class MeshStatus extends BaseCommand {
  static description =
    "Show which service-mesh manifest `ss mesh diff`/`closure` would read (the pulled package and its version, age and coverage, or the local build), then where the stack's or slot's local build is, when it was built, from which checkouts, and whether any checkout has moved since (read-only; never fetches).";

  static examples = [
    '<%= config.bin %> <%= command.id %> --slot 3',
    '<%= config.bin %> <%= command.id %> --out /tmp/my-mesh --output-json',
  ];

  static flags = {
    ...BaseCommand.baseFlags,
    out: Flags.string({ description: 'the artifact dir to report on instead of <state-dir>/mesh' }),
    source: meshSourceFlag,
  };

  protected slotAware(): boolean {
    return true;
  }

  protected setAware(): boolean {
    return true;
  }

  async run(): Promise<void> {
    const parsed = await this.parse(MeshStatus);
    const flags = parsed.flags as typeof parsed.flags & Record<string, unknown>;
    const stateDir = flags['state-dir'] ?? deriveInstance({ slot: flags.slot }).stateDir;
    const outDir = flags.out ?? meshArtifactDir(stateDir);
    const p = readMeshProvenance(outDir);

    // Which manifest a reader would use now, resolved exactly as they do but with no fetch.
    const now = new Date();
    const cache = MeshPackageCache.fromEnv();
    const resolved = await resolveMeshManifest({
      out: flags.out,
      localBuild: join(meshArtifactDir(stateDir), 'mesh.json'),
      source: flags.source as MeshSourceChoice,
      cache,
      fetcher: makeRealMeshPackageFetcher(),
      fetch: false,
      noManifestExit: 0,
    });
    const age = resolved.kind === 'package' ? ageDays(resolved.entry.meta.generated_at, now) : null;
    const old = age !== null && age > MESH_PACKAGE_OLD_DAYS;
    const source =
      resolved.kind === 'package'
        ? { kind: 'package', path: resolved.path, name: resolved.entry.name, version: resolved.entry.version, generatedAt: resolved.entry.meta.generated_at, ageDays: age, old, coverage: resolved.entry.meta.coverage, reposRead: resolved.entry.meta.repos_read, toolsCommit: resolved.entry.meta.tools_commit, pulledAt: cache.current()?.pulledAt ?? null }
        : resolved.kind === 'none'
          ? { kind: 'none', message: resolved.message }
          : { kind: resolved.kind, path: resolved.path, ...(resolved.kind === 'build' && resolved.note ? { note: resolved.note } : {}) };
    const sourceLines =
      resolved.kind === 'none'
        ? [`readers use: nothing (${resolved.message})`]
        : [
            `readers use: ${meshSourceLine(resolved, now).replace(/^mesh manifest: /, '')}`,
            ...(old ? [`  older than ${MESH_PACKAGE_OLD_DAYS} days: \`ss mesh pull\` fetches the latest`] : []),
            ...(resolved.kind === 'build' && resolved.note ? [`  note: ${resolved.note}`] : []),
          ];

    if (p === null) {
      this.emit(flags, { state: 'absent', outDir, source }, [...sourceLines, `local build: none at ${outDir} — build one with \`ss mesh build\``]);
      return;
    }

    const git = this.getGitRunner();
    const repos = await Promise.all(
      p.repos.map(async (r) => {
        const head = existsSync(r.path) ? (await git.headSha(r.path)).trim() : '';
        const moved = r.sha !== null && head !== '' && head !== r.sha;
        return { ...r, head: head || null, moved };
      }),
    );
    const files = MESH_OUTPUT_FILES.filter((f) => existsSync(join(outDir, f)));
    const state = p.exitCode !== 0 || files.length < MESH_OUTPUT_FILES.length ? 'failed' : repos.some((r) => r.moved) ? 'stale' : 'built';

    this.emit(
      flags,
      { state, outDir, source, coverage: p.coverage ?? null, builtAt: p.builtAt, strict: p.strict, exitCode: p.exitCode, countsLine: p.countsLine, findings: p.findings, files, tools: p.tools, slot: p.slot, set: p.set, repos, skipped: p.skipped },
      [
        ...sourceLines,
        `mesh manifest: ${state} — ${outDir}`,
        `built:  ${p.builtAt}${p.strict ? ' (--strict)' : ''}, tool exit ${p.exitCode}${p.set ? `, set '${p.set}'` : ''}`,
        ...(p.countsLine ? [`counts: ${p.countsLine}`] : []),
        ...(p.coverage ? [p.coverage.state === 'partial' ? `coverage: ${meshPartialLine(p.coverage)}` : `coverage: ${p.coverage.state}`] : []),
        `tool:   ${p.tools.dir}${p.tools.sha ? ` @ ${p.tools.sha.slice(0, 12)}` : ''}`,
        'from:',
        ...repos.map(
          (r) => `  ${r.key.padEnd(12)} ${r.branch ?? '(detached)'} @ ${r.sha ? r.sha.slice(0, 12) : '(unknown)'}${r.moved ? ` → now ${r.head?.slice(0, 12)} (moved)` : ''}  ${r.path}`,
        ),
        ...(p.skipped.length > 0 ? [`skipped: ${p.skipped.map((s) => `${s.key} (${s.reason})`).join(', ')}`] : []),
      ],
    );
  }
}
