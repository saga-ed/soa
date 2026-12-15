/**
 * `saga-stack mesh status` — where a stack's or slot's service-mesh manifest
 * artifact is, when it was built, and from which checkouts (soa#605).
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
import { MESH_OUTPUT_FILES, meshArtifactDir, meshPartialLine, readMeshProvenance } from '../../runtime/mesh-artifact.js';

export default class MeshStatus extends BaseCommand {
  static description =
    "Show where a stack's or slot's service-mesh manifest artifact is, when it was built, from which checkouts, and whether any checkout has moved since (read-only).";

  static examples = [
    '<%= config.bin %> <%= command.id %> --slot 3',
    '<%= config.bin %> <%= command.id %> --out /tmp/my-mesh --output-json',
  ];

  static flags = {
    ...BaseCommand.baseFlags,
    out: Flags.string({ description: 'the artifact dir to report on instead of <state-dir>/mesh' }),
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

    if (p === null) {
      this.emit(flags, { state: 'absent', outDir }, [`no mesh manifest at ${outDir} — build one with \`ss mesh build\``]);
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
      { state, outDir, coverage: p.coverage ?? null, builtAt: p.builtAt, strict: p.strict, exitCode: p.exitCode, countsLine: p.countsLine, findings: p.findings, files, tools: p.tools, slot: p.slot, set: p.set, repos, skipped: p.skipped },
      [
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
