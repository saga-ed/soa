/**
 * `saga-stack mesh diff` — how ss's hand-written topology differs from the
 * service-mesh manifest `ss mesh build` last wrote (soa#605, step 1).
 *
 * A thin shell over the pure comparison in `core/mesh-diff.ts`: read one
 * `mesh.json` (the slot's `<state-dir>/mesh/mesh.json`, as `ss mesh status`
 * locates the artifact, or `--out <dir>`, or `--manifest <file>`), read ss's
 * lists through the link and job seams, print the report. It never runs the
 * mesh tool and WRITES NOTHING — no state, no record, no claim. It changes no
 * list and no bring-up behaviour.
 *
 *   ss mesh diff --slot 3
 *   ss mesh diff --manifest ./mesh.json --all
 *   ss mesh diff --output-json --exit-code
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Flags } from '@oclif/core';
import { BaseCommand } from '../../base-command.js';
import { deriveInstance } from '../../core/derive-instance.js';
import { manifestJobSource } from '../../core/jobs.js';
import { manifest } from '../../core/manifest/index.js';
import { MESH_DIFF_REPORT_VERSION, diffMesh, parseMeshManifest, renderMeshDiff, ssMeshDiffLists } from '../../core/mesh-diff.js';
import type { MeshDiffLists } from '../../core/mesh-diff.js';
import { IDENTITY_TARGETS, UNORDERED_LINKS, manifestLinkSource } from '../../core/service-identity.js';
import { MESH_DIFF_EXIT, meshArtifactDir } from '../../runtime/mesh-artifact.js';
import { REPO_DEFAULT_DIR } from '../../runtime/scripts.js';

export default class MeshDiff extends BaseCommand {
  static description =
    "Report how ss's hand-written topology (services, links, jobs, identity targets) differs from the service-mesh manifest `ss mesh build` wrote. Read-only: never runs the mesh tool, writes nothing, changes no list.";

  static examples = [
    '<%= config.bin %> <%= command.id %> --slot 3',
    '<%= config.bin %> <%= command.id %> --manifest /tmp/my-mesh/mesh.json --all',
    '<%= config.bin %> <%= command.id %> --output-json --exit-code',
  ];

  static flags = {
    ...BaseCommand.baseFlags,
    out: Flags.string({ description: 'the artifact dir to read mesh.json from instead of <state-dir>/mesh', exclusive: ['manifest'] }),
    manifest: Flags.string({ description: 'a mesh.json file to compare against instead of the slot artifact', exclusive: ['out'] }),
    all: Flags.boolean({ default: false, description: 'list every item, including matches and manifest-only items outside the stack' }),
    'exit-code': Flags.boolean({
      default: false,
      description: `exit ${MESH_DIFF_EXIT.drift} when there is within-stack drift (ss-only, kind mismatch, manifest-only in the stack); unknown items do not count`,
    }),
  };

  protected slotAware(): boolean {
    return true;
  }

  protected setAware(): boolean {
    return true;
  }

  /** ss's hand-written lists, through the link and job seams (spied in tests). */
  protected getMeshDiffLists(): MeshDiffLists {
    return ssMeshDiffLists({
      manifest,
      links: manifestLinkSource(manifest),
      unordered: UNORDERED_LINKS,
      jobs: manifestJobSource(manifest),
      identityTargets: Object.keys(IDENTITY_TARGETS),
      repoName: (r) => REPO_DEFAULT_DIR[r],
    });
  }

  async run(): Promise<void> {
    const parsed = await this.parse(MeshDiff);
    const flags = parsed.flags as typeof parsed.flags & Record<string, unknown>;
    const stateDir = flags['state-dir'] ?? deriveInstance({ slot: flags.slot }).stateDir;
    const path = flags.manifest ?? join(flags.out ?? meshArtifactDir(stateDir), 'mesh.json');

    // An error exit: one line on stderr, or under --output-json one JSON object on stdout
    // (as `ss mesh build` does), so a JSON consumer always gets JSON.
    const fail = (error: 'no-manifest' | 'unreadable' | 'wrong-schema', exit: number, message: string): never => {
      if (flags['output-json']) this.log(JSON.stringify({ version: MESH_DIFF_REPORT_VERSION, error, exit, message }, null, 2));
      else this.logToStderr(message);
      return this.exit(exit);
    };

    let body = '';
    try {
      body = readFileSync(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        fail('no-manifest', MESH_DIFF_EXIT.noManifest, `no mesh manifest at ${path} — build one with \`ss mesh build\`${flags.slot ? ` --slot ${flags.slot}` : ''}`);
      }
      fail('unreadable', MESH_DIFF_EXIT.unreadable, `cannot read mesh manifest ${path}: ${(e as Error).message}`);
    }

    const result = parseMeshManifest(body);
    if (!result.ok) {
      const schema = result.problem === 'schema';
      return fail(schema ? 'wrong-schema' : 'unreadable', schema ? MESH_DIFF_EXIT.wrongSchema : MESH_DIFF_EXIT.unreadable, `mesh manifest ${path} ${schema ? 'has the wrong schema' : 'is unreadable'}: ${result.message}`);
    }

    const report = diffMesh(this.getMeshDiffLists(), result.manifest, { path });
    // --porcelain gets the flat counts (one key=value each); --output-json the whole report.
    const json: Record<string, unknown> =
      flags.porcelain && !flags['output-json']
        ? { version: report.version, coverage: report.coverage.state, ...report.summary, drift: report.drift }
        : (report as unknown as Record<string, unknown>);
    this.emit(flags, json, renderMeshDiff(report, { all: flags.all }));
    if (flags['exit-code'] && report.drift) this.exit(MESH_DIFF_EXIT.drift);
  }
}
