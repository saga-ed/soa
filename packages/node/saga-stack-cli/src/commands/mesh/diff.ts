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
 * It also reads the gaps file the mesh tool writes beside `mesh.json`
 * (`mesh-gaps.json`, or `--gaps <file>`): the items it names as known and not
 * described land in the `known-local` bucket, not drift. A missing, unreadable or
 * malformed gaps file is never an error — it is read as absent and said in one line.
 *
 *   ss mesh diff --slot 3
 *   ss mesh diff --manifest ./mesh.json --all
 *   ss mesh diff --output-json --exit-code
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Flags } from '@oclif/core';
import { BaseCommand } from '../../base-command.js';
import { meshSourceFlag, resolveReaderManifest } from '../../mesh-build.js';
import { deriveInstance } from '../../core/derive-instance.js';
import { manifestJobSource } from '../../core/jobs.js';
import { manifest } from '../../core/manifest/index.js';
import { MESH_DIFF_REPORT_VERSION, diffMesh, parseMeshGaps, parseMeshManifest, renderMeshDiff, ssMeshDiffLists } from '../../core/mesh-diff.js';
import type { MeshDiffLists, MeshGapsInfo } from '../../core/mesh-diff.js';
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
    '<%= config.bin %> <%= command.id %> --manifest ./mesh.json --gaps ./mesh-gaps.json',
  ];

  static flags = {
    ...BaseCommand.baseFlags,
    out: Flags.string({ description: 'the artifact dir to read mesh.json from instead of <state-dir>/mesh', exclusive: ['manifest'] }),
    source: meshSourceFlag,
    manifest: Flags.string({ description: 'a mesh.json file to compare against instead of the slot artifact', exclusive: ['out'] }),
    gaps: Flags.string({
      description:
        "the mesh tool's gaps file (default: mesh-gaps.json beside the manifest); items its known_not_described list names are known-local, not drift. Missing, unreadable or malformed: read as absent, never an error",
    }),
    all: Flags.boolean({ default: false, description: 'list every item, including matches, known-local items and manifest-only items outside the stack' }),
    'exit-code': Flags.boolean({
      default: false,
      description: `exit ${MESH_DIFF_EXIT.drift} when there is within-stack drift (ss-only, kind mismatch, manifest-only in the stack); unknown and known-local items do not count`,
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

    // An error exit: one line on stderr, or under --output-json one JSON object on stdout
    // (as `ss mesh build` does), so a JSON consumer always gets JSON.
    const fail = (error: 'no-manifest' | 'unreadable' | 'wrong-schema', exit: number, message: string): never => {
      if (flags['output-json']) this.log(JSON.stringify({ version: MESH_DIFF_REPORT_VERSION, error, exit, message }, null, 2));
      else this.logToStderr(message);
      return this.exit(exit);
    };

    const source = await resolveReaderManifest({
      flags,
      localBuild: join(meshArtifactDir(stateDir), 'mesh.json'),
      noManifestExit: MESH_DIFF_EXIT.noManifest,
      stderr: (line) => this.logToStderr(line),
    });
    if (source.kind === 'none') return fail('no-manifest', source.exit, source.message);
    const path = source.path;

    let body = '';
    try {
      body = readFileSync(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        fail('no-manifest', MESH_DIFF_EXIT.noManifest, `no mesh manifest at ${path} — pull the published one with \`ss mesh pull\`, or build one with \`ss mesh build\`${flags.slot ? ` --slot ${flags.slot}` : ''}`);
      }
      fail('unreadable', MESH_DIFF_EXIT.unreadable, `cannot read mesh manifest ${path}: ${(e as Error).message}`);
    }

    const result = parseMeshManifest(body);
    if (!result.ok) {
      const schema = result.problem === 'schema';
      return fail(schema ? 'wrong-schema' : 'unreadable', schema ? MESH_DIFF_EXIT.wrongSchema : MESH_DIFF_EXIT.unreadable, `mesh manifest ${path} ${schema ? 'has the wrong schema' : 'is unreadable'}: ${result.message}`);
    }

    const gaps = this.readGaps(flags.gaps ?? join(dirname(path), 'mesh-gaps.json'));
    const report = diffMesh(this.getMeshDiffLists(), result.manifest, { path, gaps });
    // --porcelain gets the flat counts (one key=value each); --output-json the whole report.
    const json: Record<string, unknown> =
      flags.porcelain && !flags['output-json']
        ? { version: report.version, coverage: report.coverage.state, ...report.summary, drift: report.drift, gaps: report.gaps.state }
        : (report as unknown as Record<string, unknown>);
    this.emit(flags, json, renderMeshDiff(report, { all: flags.all }));
    if (flags['exit-code'] && report.drift) this.exit(MESH_DIFF_EXIT.drift);
  }

  /**
   * The gaps file, never fatal: missing → `absent`; any read error → `unreadable`,
   * a bad body → `malformed` — each warned on stderr and then read as absent, so
   * the exit code keeps its meaning.
   */
  private readGaps(gapsPath: string): MeshGapsInfo {
    let info: MeshGapsInfo;
    try {
      info = parseMeshGaps(readFileSync(gapsPath, 'utf8'), gapsPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent', path: gapsPath, known: [] };
      info = { state: 'unreadable', path: gapsPath, known: [], message: (e as Error).message };
    }
    if (info.state !== 'read') this.warn(`gaps file ${gapsPath} is ${info.state} (${info.message ?? 'no detail'}); read as absent`);
    return info;
  }
}
