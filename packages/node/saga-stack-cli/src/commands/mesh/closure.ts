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

import { Args, Flags } from '@oclif/core';
import { BaseCommand } from '../../base-command.js';
import { deriveInstance } from '../../core/derive-instance.js';
import { MESH_CLOSURE_REPORT_VERSION, porcelainMeshClosure, renderMeshClosure } from '../../core/mesh-closure.js';
import type { SsClosureSide } from '../../core/mesh-closure.js';
import { defaultSsClosureSide, meshClosurePath, readMeshClosure, systemNames as names } from '../../runtime/mesh-closure-read.js';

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
    return defaultSsClosureSide();
  }

  async run(): Promise<void> {
    const parsed = await this.parse(MeshClosure);
    const flags = parsed.flags as typeof parsed.flags & Record<string, unknown>;
    const targets = names(parsed.argv as string[]);
    const stateDir = flags['state-dir'] ?? deriveInstance({ slot: flags.slot }).stateDir;
    const closure = readMeshClosure({
      path: meshClosurePath({ manifest: flags.manifest, out: flags.out, stateDir }),
      gapsPath: flags.gaps,
      slot: flags.slot,
      targets,
      ss: this.getSsClosureSide(),
      warn: (m) => this.warn(m),
      closure: {
        includeConditional: flags['include-conditional'],
        includeAllEnvs: flags['include-all-envs'],
        browser: flags.browser,
        via: names(flags.via),
        without: names(flags.without),
        isolate: flags.isolate,
      },
    });
    if (!closure.ok) {
      if (flags['output-json']) this.log(JSON.stringify({ version: MESH_CLOSURE_REPORT_VERSION, error: closure.error, exit: closure.exit, message: closure.message }, null, 2));
      else this.logToStderr(closure.message);
      return this.exit(closure.exit);
    }
    const report = closure.report;
    const json: Record<string, unknown> = flags.porcelain && !flags['output-json'] ? porcelainMeshClosure(report) : (report as unknown as Record<string, unknown>);
    this.emit(flags, json, renderMeshClosure(report, { explain: flags.explain }));
  }
}
