/**
 * `saga-stack mesh closure <target...>` — what the named systems need, according
 * to the service-mesh manifest `ss mesh build` wrote, and why.
 *
 * A thin shell over the pure walk in `core/mesh-closure.ts`: read one `mesh.json`
 * (the slot's `<state-dir>/mesh/mesh.json`, or `--out <dir>`, or `--manifest
 * <file>`, located exactly as `ss mesh diff` does), read the gaps file beside it,
 * print the closure in start order with one line of why per member, then a footer
 * comparing it with ss's own closure for the same targets (`stack up --only …
 * --dry-run`). It PRINTS ONLY: it never runs the mesh tool, never starts, stops,
 * reads or writes any stack, and writes no file.
 *
 *   ss mesh closure example-web --slot 3
 *   ss mesh closure example-web --via example-api --explain
 *   ss mesh closure example-api --isolate --output-json
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Args, Flags } from '@oclif/core';
import { BaseCommand } from '../../base-command.js';
import { meshSourceFlag, resolveReaderManifest } from '../../mesh-build.js';
import { closureOptsFor } from '../../core/bundles.js';
import { computeClosure } from '../../core/closure.js';
import { deriveInstance } from '../../core/derive-instance.js';
import { manifest } from '../../core/manifest/index.js';
import type { ServiceId } from '../../core/manifest/index.js';
import { MESH_CLOSURE_REPORT_VERSION, meshClosure, porcelainMeshClosure, renderMeshClosure } from '../../core/mesh-closure.js';
import type { SsClosureSide } from '../../core/mesh-closure.js';
import { parseMeshGaps, parseMeshManifest } from '../../core/mesh-diff.js';
import type { MeshGapsInfo } from '../../core/mesh-diff.js';
import { MESH_CLOSURE_EXIT, meshArtifactDir } from '../../runtime/mesh-artifact.js';

/** `--via a,b --via c` → [a, b, c]. */
const names = (xs: string[] | undefined): string[] => (xs ?? []).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean);

export default class MeshClosure extends BaseCommand {
  static description =
    "Print what the named systems need to run, according to the service-mesh manifest `ss mesh build` wrote: the members in start order with one line of why each, skipped conditional links, cuts, jobs and infrastructure, and how it compares with ss's own closure. Read-only: starts nothing, touches no stack, writes nothing.";

  static examples = [
    '<%= config.bin %> <%= command.id %> example-web --slot 3',
    '<%= config.bin %> <%= command.id %> example-web --via example-api --explain',
    '<%= config.bin %> <%= command.id %> example-web --without example-worker',
    '<%= config.bin %> <%= command.id %> example-api --isolate --output-json',
    '<%= config.bin %> <%= command.id %> example-api --manifest /tmp/my-mesh/mesh.json --include-conditional',
  ];

  static strict = false;

  static args = {
    target: Args.string({ description: "a system to close over: an ss service name or a manifest member id (or alias); several may be given", required: true }),
  };

  static flags = {
    ...BaseCommand.baseFlags,
    out: Flags.string({ description: 'the artifact dir to read mesh.json from instead of <state-dir>/mesh', exclusive: ['manifest'] }),
    source: meshSourceFlag,
    manifest: Flags.string({ description: 'a mesh.json file to read instead of the slot artifact', exclusive: ['out'] }),
    gaps: Flags.string({ description: "the mesh tool's gaps file (default: mesh-gaps.json beside the manifest). Missing, unreadable or malformed: read as absent, never an error" }),
    'include-conditional': Flags.boolean({ default: false, description: 'follow links the manifest marks conditional (they exist only when a setting is on); skipped by default and always listed' }),
    'include-all-envs': Flags.boolean({ default: false, description: "also follow links whose manifest `envs` lacks dev (skipped by default and always listed); a link with no `envs` is in every environment and always followed" }),
    browser: Flags.boolean({ default: true, allowNo: true, description: "follow browser links out of a front-end target (and pages its browser reaches); --no-browser never follows them" }),
    via: Flags.string({ multiple: true, multipleNonGreedy: true, description: 'keep only what passes through these systems: a target, a via system, a member on a path from a target to one, or a member reachable from one (repeatable, or comma-separated)' }),
    without: Flags.string({ multiple: true, multipleNonGreedy: true, description: 'drop these systems and everything reachable only through them; each dropped member is listed against the system that drops it (repeatable, or comma-separated)' }),
    isolate: Flags.boolean({ default: false, exclusive: ['via', 'without'], description: 'the targets alone: list every edge out of them as needing a mock or a running peer' }),
    explain: Flags.boolean({ default: false, description: 'also print every edge followed (and every edge a cut removed)' }),
  };

  protected slotAware(): boolean {
    return true;
  }

  protected setAware(): boolean {
    return true;
  }

  /** ss's own side (spied in tests): its service ids and the closure `stack up --only … --dry-run` prints. */
  protected getSsClosureSide(): SsClosureSide {
    return {
      services: Object.keys(manifest.services),
      closure: (ids: string[]) => computeClosure(manifest, ids as ServiceId[], closureOptsFor(undefined, ids.join(','))).services,
    };
  }

  async run(): Promise<void> {
    const parsed = await this.parse(MeshClosure);
    const flags = parsed.flags as typeof parsed.flags & Record<string, unknown>;
    const targets = names(parsed.argv as string[]);
    const stateDir = flags['state-dir'] ?? deriveInstance({ slot: flags.slot }).stateDir;

    const fail = (error: 'no-manifest' | 'unreadable' | 'wrong-schema' | 'unknown-target' | 'usage', exit: number, message: string): never => {
      if (flags['output-json']) this.log(JSON.stringify({ version: MESH_CLOSURE_REPORT_VERSION, error, exit, message }, null, 2));
      else this.logToStderr(message);
      return this.exit(exit);
    };

    const source = await resolveReaderManifest({
      flags,
      localBuild: join(meshArtifactDir(stateDir), 'mesh.json'),
      noManifestExit: MESH_CLOSURE_EXIT.noManifest,
      stderr: (line) => this.logToStderr(line),
    });
    if (source.kind === 'none') return fail('no-manifest', source.exit, source.message);
    const path = source.path;

    let body = '';
    try {
      body = readFileSync(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        fail('no-manifest', MESH_CLOSURE_EXIT.noManifest, `no mesh manifest at ${path} — pull the published one with \`ss mesh pull\`, or build one with \`ss mesh build\`${flags.slot ? ` --slot ${flags.slot}` : ''}`);
      }
      fail('unreadable', MESH_CLOSURE_EXIT.unreadable, `cannot read mesh manifest ${path}: ${(e as Error).message}`);
    }
    const result = parseMeshManifest(body);
    if (!result.ok) {
      const schema = result.problem === 'schema';
      return fail(schema ? 'wrong-schema' : 'unreadable', schema ? MESH_CLOSURE_EXIT.wrongSchema : MESH_CLOSURE_EXIT.unreadable, `mesh manifest ${path} ${schema ? 'has the wrong schema' : 'is unreadable'}: ${result.message}`);
    }

    const closure = meshClosure(result.manifest, targets, {
      path,
      gaps: this.readGaps(flags.gaps ?? join(dirname(path), 'mesh-gaps.json')),
      ss: this.getSsClosureSide(),
      includeConditional: flags['include-conditional'],
      includeAllEnvs: flags['include-all-envs'],
      browser: flags.browser,
      via: names(flags.via),
      without: names(flags.without),
      isolate: flags.isolate,
    });
    if (!closure.ok) {
      return closure.problem === 'unknown-target'
        ? fail('unknown-target', MESH_CLOSURE_EXIT.unknownTarget, closure.message)
        : fail('usage', MESH_CLOSURE_EXIT.usage, closure.message);
    }
    const report = closure.report;
    const json: Record<string, unknown> = flags.porcelain && !flags['output-json'] ? porcelainMeshClosure(report) : (report as unknown as Record<string, unknown>);
    this.emit(flags, json, renderMeshClosure(report, { explain: flags.explain }));
  }

  /** The gaps file, never fatal (as `ss mesh diff` reads it). */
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
