/**
 * `saga-stack mesh build` — build the service-mesh manifest for a stack or slot
 * as a LOCAL BUILD ARTIFACT (soa#605).
 *
 * Runs the external mesh discovery tool (`tools/mesh/bin/mesh build`, from a
 * checkout of the tools repository) against the checkouts ss resolves for the
 * slot — `--set` / the set bound to `--slot N` / `--<repo>` pins / `$<REPO>` /
 * `<dev>/<dir>` — passing `--repo <key>=<path>[@<sha>]` per checkout, so the
 * manifest describes the branches under test. Writes the tool's three files plus
 * ss's own `ss-mesh-build.json` into `<stateDir>/mesh/` (or `--out`). Non-strict
 * by default (the tool's `--allow-partial`: absent or out-of-step repositories are
 * skipped and the manifest's `coverage.state` says `partial`, reported in one
 * line); `--strict` is passed through instead. Read-only for the slot: no claim, no
 * stack change, and the input checkouts are only read.
 *
 * Exit status: the tool's own (0 written; 1 build error or a finding under
 * --strict; 2 usage, or a missing repository under --strict), or one of the
 * `MESH_EXIT` codes (10 tool absent, 11 Node missing/too old, 12 libraries not
 * installed, 13 other tool-check failure, 14 tool too old for `--allow-partial`)
 * — each with ONE line on stderr. Nothing is cloned or installed.
 *
 *   ss mesh build --slot 3
 *   ss mesh build --set my-set --strict
 *   ss mesh build --out /tmp/my-mesh --mesh-tools <checkout>
 */

import { Flags } from '@oclif/core';
import { BaseCommand } from '../../base-command.js';
import { deriveInstance } from '../../core/derive-instance.js';
import {
  buildMeshArtifact,
  meshBuiltLine,
  meshToolsFlag,
  meshToolsFor,
  resolveMeshCheckouts,
} from '../../mesh-build.js';
import {
  makeRealMeshToolProc,
  meshArtifactDir,
  meshBuildArgs,
  meshGeneratedAt,
  meshPartialLine,
  meshToolPaths,
  planMeshRepos,
  readToolRepoKeys,
} from '../../runtime/mesh-artifact.js';
import type { MeshToolProc } from '../../runtime/mesh-artifact.js';

export default class MeshBuild extends BaseCommand {
  static description =
    'Build the service-mesh manifest (mesh.json, mesh-gaps.json, mesh.md) for a stack or slot as a local build artifact, by running the mesh discovery tool against the checkouts ss resolves (the branches under test). Writes <state-dir>/mesh/ unless --out. Never clones, installs or publishes anything.';

  static examples = [
    '<%= config.bin %> <%= command.id %> --slot 3',
    '<%= config.bin %> <%= command.id %> --set my-set --strict',
    '<%= config.bin %> <%= command.id %> --out /tmp/my-mesh --dry-run',
  ];

  static flags = {
    ...BaseCommand.baseFlags,
    strict: Flags.boolean({
      description: "pass --strict to the tool: every finding is an error, a missing repository fails, and a build with findings writes only <out>/rejected/. Without it ss passes --allow-partial (absent or out-of-step repositories are skipped, listed, and the manifest says coverage partial)",
      default: false,
    }),
    out: Flags.string({
      description: 'write the artifact here instead of <state-dir>/mesh (the slot state dir: /tmp/sds-synthetic[-s<N>])',
    }),
    'mesh-tools': meshToolsFlag,
    'dry-run': Flags.boolean({
      description: 'print the tool location, the checkouts and the exact tool command; check and run nothing',
      default: false,
    }),
  };

  /** Read-only for the slot (builds from its checkouts, writes only its own artifact). */
  protected slotAware(): boolean {
    return true;
  }

  protected setAware(): boolean {
    return true;
  }

  /** A bare `--slot N` builds from the checkouts of the set bound to slot N (the shared BaseCommand resolution). */
  protected resolvesSetFromSlot(): boolean {
    return true;
  }

  /** The tool process seam — production spawns the real tool. */
  protected getMeshToolProc(): MeshToolProc {
    return makeRealMeshToolProc();
  }

  async run(): Promise<void> {
    const parsed = await this.parse(MeshBuild);
    const flags = parsed.flags as typeof parsed.flags & Record<string, unknown>;
    const setName = flags.set ?? this.slotResolvedSet ?? null;
    if (this.slotResolvedSet !== undefined && !flags['output-json']) {
      this.log(`slot ${flags.slot}: using the checkouts of set '${this.slotResolvedSet}' bound to it`);
    }

    const stateDir = flags['state-dir'] ?? deriveInstance({ slot: flags.slot }).stateDir;
    const outDir = flags.out ?? meshArtifactDir(stateDir);
    const tools = meshToolsFor(flags);
    const git = this.getGitRunner();

    if (flags['dry-run']) {
      const checkouts = await resolveMeshCheckouts(flags, git);
      const plan = planMeshRepos(checkouts, readToolRepoKeys(tools.dir));
      const argv = [meshToolPaths(tools.dir).bin, ...meshBuildArgs({ repos: plan.pass, strict: flags.strict, generatedAt: meshGeneratedAt(new Date()), outDir })];
      this.emit(
        flags,
        { dryRun: true, slot: flags.slot, set: setName, tools, outDir, repos: plan.pass.map((c) => ({ key: c.key, path: c.path })), skipped: plan.skipped, command: argv },
        [
          `tool:     ${tools.dir} (${tools.source})`,
          `artifact: ${outDir}`,
          ...plan.pass.map((c) => `  + ${c.key} ${c.path}${c.branch ? ` (${c.branch})` : ''}`),
          ...plan.skipped.map((s) => `  - ${s.key} ${s.path} (${s.reason})`),
          `would run: ${argv.join(' ')}`,
        ],
      );
      return;
    }

    const result = await buildMeshArtifact({
      flags,
      tools,
      outDir,
      strict: flags.strict,
      slot: flags.slot,
      set: setName,
      git,
      proc: this.getMeshToolProc(),
      now: () => new Date(),
    });

    if (result.kind === 'unready') {
      if (flags['output-json']) {
        this.log(JSON.stringify({ ready: false, exit: result.problem.exit, message: result.problem.message }, null, 2));
      } else {
        this.logToStderr(result.problem.message);
      }
      this.exit(result.problem.exit);
      return;
    }

    const { outcome, plan } = result;
    this.emit(
      flags,
      {
        slot: flags.slot,
        set: setName,
        outDir,
        written: outcome.written,
        exitCode: outcome.code,
        countsLine: outcome.countsLine ?? null,
        findings: outcome.findings,
        strict: flags.strict,
        coverage: result.coverage,
        tools,
        repos: plan.pass.map((c) => ({ key: c.key, path: c.path, sha: c.sha || null, branch: c.branch || null })),
        skipped: plan.skipped,
        elapsedMs: result.elapsedMs,
      },
      [
        meshBuiltLine(result),
        ...(result.coverage?.state === 'partial' ? [meshPartialLine(result.coverage)] : []),
        `from ${plan.pass.length} checkout(s): ${plan.pass.map((c) => `${c.key}${c.branch ? `@${c.branch}` : ''}`).join(', ') || '(none)'}`,
        ...(plan.skipped.length > 0 ? [`skipped: ${plan.skipped.map((s) => `${s.key} (${s.reason})`).join(', ')}`] : []),
      ],
    );
    if (outcome.code !== 0) this.exit(outcome.code);
  }
}
