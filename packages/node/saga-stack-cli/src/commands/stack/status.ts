/**
 * `saga-stack stack status` — NATIVE manifest-derived health report (plan §2.4,
 * §7.2 "M2").
 *
 * RE-IMPLEMENTED in M2: instead of shelling out to `up.sh --status`, status now
 * derives its probe list straight from the MANIFEST (`core/probe-plan`) and GETs
 * each service's `<stack-lane>/<healthPath>` through the injectable HealthProber
 * (`this.getProber()`). Deriving the list from the manifest closes the gap that
 * verify.sh had (it hand-maintained ~10 endpoints and missed content-api
 * `:3009/health`); here content-api is covered automatically because it is in
 * the manifest.
 *
 * SCOPE: `--only <svc,…>` scopes the report to a dependency closure (so you can
 * status just the subset you brought up); `--with <bundle>` is sugar over
 * `--only` that unions a named bundle's services into that closure (`--with
 * playback` scopes to the optional playback services). With neither, status
 * probes every NON-optional service.
 *
 * PROVENANCE (on by default): where each running service was started from, and
 * whether its code changed since — judged against the slot's OWN launch record
 * (`claim.json`'s `launch` block), never against this invocation's default
 * checkouts. A checkout difference warns only when this invocation names
 * checkouts (`--set`, `--dev`, `--<repo>`). See `core/launch-provenance`.
 *
 * READ-ONLY: status never exits non-zero on its own — a down service is REPORTED
 * (and reflected in the JSON `healthy` field / exit-free text), not raised as an
 * error of the command. The injectable prober NEVER throws (a down endpoint is
 * `{ ok:false }`), so the table always renders.
 *
 *   node bin/dev.js stack status
 *   node bin/dev.js stack status --only connect-web --output-json
 */

import { Flags } from '@oclif/core';
import { BaseCommand } from '../../base-command.js';
import { BUNDLE_NAMES, closureOptsFor, combineRequested } from '../../core/bundles.js';
import { computeClosure } from '../../core/closure.js';
import { deriveInstance } from '../../core/derive-instance.js';
import { healthProbes } from '../../core/probe-plan.js';
import { manifest } from '../../core/manifest/index.js';
import type { RepoKey, ServiceId } from '../../core/manifest/index.js';
import { REPO_ENV_VAR, repoContextFromFlags, resolveRepoRoot } from '../../runtime/index.js';
import type { RunningEnvScanResult, ScriptContext } from '../../runtime/index.js';
import { findingLine } from '../../core/slot-isolation.js';
import {
  isLaunchProblem,
  judgeLaunchProvenance,
  refLabel,
  type LaunchBasis,
  type LaunchProvenanceRow,
  type LaunchRecordView,
} from '../../core/launch-provenance.js';
import type { SetRepoKey } from '../../core/set/index.js';

export default class StackStatus extends BaseCommand {
  static description =
    'Show per-service health, probing manifest-derived endpoints (native; read-only).';

  static examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --only connect-web',
    '<%= config.bin %> <%= command.id %> --output-json',
  ];

  static flags = {
    ...BaseCommand.baseFlags,
    only: Flags.string({
      description:
        'scope the health report to the dependency closure of these services (comma-list)',
    }),
    with: Flags.string({
      multiple: true,
      options: [...BUNDLE_NAMES],
      description:
        "convenience bundle(s) to include — sugar over --only (unions the bundle's services into the closure). Repeatable/composable: --with dash --with coach. Bundles: dash, connect, coach, playback.",
    }),
    provenance: Flags.boolean({
      default: true,
      allowNo: true,
      description:
        'also report where each running service was started from (checkout, branch, short sha) and warn when its code changed since it started — judged against the slot\'s own launch record. ' +
        'A checkout difference is a warning only when you name checkouts on this invocation (--set, --dev, --<repo>). ' +
        'Typed explicitly, always lists every checkout; --no-provenance skips it. --output-json carries every verdict.',
    }),
  };

  /** M7 Phase 2: `stack status` probes a slot's offset ports at slot > 0. */
  protected slotAware(): boolean {
    return true;
  }

  /** M13-A: `--set` probes the set's slot with the set's repo pins. */
  protected setAware(): boolean {
    return true;
  }

  async run(): Promise<void> {
    const parsed = await this.parse(StackStatus);
    const { flags } = parsed;

    // M7: the slot profile drives the offset probe ports + the slot>0 exclusion.
    // At slot 0 it's the byte-identical no-offset default (base ports, no exclusion).
    const profile = deriveInstance({ slot: flags.slot });
    let ids = resolveServiceSet(flags.only, flags.with, (msg) => this.error(msg));
    // At slot > 0 the literal-port services aren't brought up (see `stack up`), so
    // don't report them as down here either.
    if (profile.slot > 0) {
      const excluded = new Set(profile.excludedServices);
      ids = ids.filter((id) => !excluded.has(id));
    }

    // A service whose sibling repo isn't cloned is reported not-cloned, not probed
    // (and excluded from the healthy verdict) — consistent with `stack up`'s skip.
    const ctx = repoContextFromFlags(flags as unknown as Record<string, unknown>);
    const { probe, notCloned } = partitionByRepoPresence(ids, ctx, this.getRepoDirCheck());
    const probes = healthProbes(manifest, probe, profile.portOverrides);

    const prober = this.getProber();
    const rows = await Promise.all(
      probes.map(async (probe) => {
        const result = await prober.probe(probe.url);
        return { ...probe, ok: result.ok, status: result.status };
      }),
    );

    const up = rows.filter((r) => r.ok).length;
    const down = rows.length - up;
    const healthy = down === 0; // not-cloned services do NOT count as down

    // Provenance is a SEPARATE question from health: a 200 says something is
    // answering, not WHERE it was started from or whether that code has since
    // moved. Assessed only for services we actually probed, and never folded
    // into `healthy` — see the note on the JSON payload below.
    //
    // `expectedRoots` here only seeds `assess` (pid, checkout, start time); the
    // verdict is re-derived by `judgeLaunchProvenance` against the slot's OWN
    // launch record, never against this invocation's default checkouts.
    const stateDir = flags['state-dir'] ?? profile.stateDir;
    const launch = flags.provenance ? this.readLaunchRecord(stateDir) : null;
    const requested = flags.provenance ? requestedRoots(parsed.raw, flags.set, probe, ctx) : new Map<ServiceId, string>();
    const provenance = flags.provenance
      ? await this.judge(probe, profile.portOverrides, ctx, launch, requested)
      : [];
    const problems = provenance.filter(isLaunchProblem);
    const stale = provenance.filter((p) => p.staleReason !== null);
    const mismatched = provenance.filter((p) => p.mismatch);
    const byId = new Map(provenance.map((p) => [p.id, p]));

    // Slot isolation of peer URLs (docs/slots.md "Peer URLs"): at slot > 0, does a
    // running service's environment point at another slot's port? Report-only,
    // like provenance, and never folded into `healthy`.
    const crossSlot =
      profile.slot > 0 && probe.length > 0
        ? await this.getRunningEnvScan().scan({ manifest, slot: profile.slot, services: probe, portOverrides: profile.portOverrides })
        : null;

    if (flags['output-json']) {
      this.log(
        JSON.stringify(
          {
            services: rows.map((r) => ({
              id: r.id,
              url: r.url,
              ok: r.ok,
              status: r.status ?? null,
            })),
            notCloned: notCloned.map((n) => ({ id: n.id, repo: n.repo, repoDir: n.repoDir })),
            // `healthy` deliberately still means "every probed service answered".
            // Provenance gets its OWN verdict so anything gating on `healthy`
            // keeps its existing meaning instead of silently tightening.
            provenance: provenance.map((p) => ({
              id: p.id,
              port: p.port,
              verdict: p.verdict,
              pid: p.pid,
              expectedRoot: p.expectedRoot,
              actualRoot: p.actualRoot,
              startedAt: iso(p.startedAtMs),
              refMovedAt: iso(p.current?.refMovedAtMs ?? null),
              // Additive (launch provenance): where it was started from, the
              // launch record's view of that repo, and why it is stale, if it is.
              branch: p.current?.branch ?? null,
              headSha: p.current?.headSha ?? null,
              dirty: p.current?.dirty ?? null,
              basis: p.basis,
              launchRoot: p.launchRoot,
              launchBranch: p.launch?.branch ?? null,
              launchHeadSha: p.launch?.headSha ?? null,
              dirtyAtLaunch: p.dirtyAtLaunch,
              staleReason: p.staleReason,
              requestedRoot: p.requestedRoot,
              restartCommand: p.staleReason !== null ? restartCommand(p, profile.slot) : null,
            })),
            // Additive: null at slot 0 (not checked there).
            crossSlot:
              crossSlot === null
                ? null
                : {
                    findings: crossSlot.findings.map((f) => ({
                      service: f.service,
                      key: f.key,
                      value: f.value,
                      port: f.port,
                      ownerSlot: f.owner.slot,
                      owner: f.owner.id,
                    })),
                    unreadable: crossSlot.unreadable,
                  },
            launchRecord:
              launch === null
                ? null
                : { command: launch.command, at: new Date(launch.atMs).toISOString(), set: launch.set ?? null, kind: launch.kind },
            summary: {
              total: rows.length,
              up,
              down,
              notCloned: notCloned.length,
              suspect: problems.length,
              stale: stale.length,
              mismatch: mismatched.length,
              crossSlot: crossSlot?.findings.length ?? 0,
            },
            healthy,
            provenanceOk: problems.length === 0,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (flags.porcelain) {
      for (const r of rows) this.log(`${r.id}=${r.ok ? 'up' : 'down'}`);
      for (const n of notCloned) this.log(`${n.id}=not-cloned`);
      for (const p of problems) this.log(`provenance.${p.id}=${p.verdict}`);
      for (const p of provenance) if (p.actualRoot !== null) this.log(`source.${p.id}=${p.actualRoot}`);
      this.log(`healthy=${healthy}`);
      this.log(`provenanceOk=${problems.length === 0}`);
      if (crossSlot !== null) {
        for (const f of crossSlot.findings) this.log(`crossSlot.${f.service}.${f.key}=${f.port}`);
        this.log(`crossSlotOk=${crossSlot.findings.length === 0}`);
      }
      return;
    }

    for (const r of rows) {
      const p = byId.get(r.id);
      this.log(formatRow(r, p));
      for (const line of provenanceDetail(p, profile.slot)) this.log(line);
    }
    for (const n of notCloned) {
      this.log(`⚠ ${n.id.padEnd(16)} ${n.repoDir}  (not cloned: ${n.repo} repo not present)`);
    }
    const typedProvenance = parsed.raw.some((t) => t.type === 'flag' && t.flag === 'provenance');
    const canonical = this.getCheckoutProbe().canonical;
    const defaultRoot = (repo: SetRepoKey): string => canonical(resolveRepoRoot(REPO_ENV_VAR[repo], ctx));
    for (const line of sourceBlock(provenance, launch, defaultRoot, typedProvenance)) this.log(line);
    for (const line of crossSlotLines(crossSlot)) this.log(line);
    this.log(
      `${up}/${rows.length} services up${healthy ? '' : ` (${down} down)`}` +
        (crossSlot?.findings.length ? ` · ⚠ ${crossSlot.findings.length} setting(s) point at another slot` : '') +
        (notCloned.length ? `, ${notCloned.length} not cloned` : '') +
        (stale.length ? ` · ⚠ ${stale.length} stale (code changed since start)` : '') +
        (mismatched.length ? ` · ⚠ ${mismatched.length} not on the checkout you named` : ''),
    );
  }

  /**
   * The slot's launch record: the claim's `launch` block, or — for a claim
   * written before that block existed — the claim's own command + sources
   * (`kind: 'claim'`). The start-time gate in `judgeLaunchProvenance` keeps a
   * non-launching claimant's record from being applied to older processes.
   */
  private readLaunchRecord(stateDir: string): LaunchRecord | null {
    const read = this.getClaimReader().read(stateDir);
    if (read === null) return null;
    const { claim } = read;
    const src = claim.launch ?? { command: claim.command, at: claim.at, set: claim.set, sources: claim.sourceAtLaunch };
    const atMs = Date.parse(src.at);
    if (Number.isNaN(atMs)) return null;
    const canonical = this.getCheckoutProbe().canonical;
    return {
      command: src.command,
      atMs,
      set: src.set,
      kind: claim.launch !== undefined ? 'launch' : 'claim',
      sourceFor: (id) => {
        const entry = src.sources[SET_KEY_OF[manifest.services[id].repo]];
        if (entry === undefined) return undefined;
        return { ...entry, root: entry.root === undefined ? undefined : canonical(entry.root) };
      },
    };
  }

  /** Locate each listener, read the checkouts they serve from, and judge them. */
  private async judge(
    probe: ServiceId[],
    portOverrides: Partial<Record<ServiceId, number>>,
    ctx: ScriptContext,
    launch: LaunchRecord | null,
    requested: Map<ServiceId, string>,
  ): Promise<LaunchProvenanceRow[]> {
    const located = await this.getProvenance().assess({
      manifest,
      services: probe,
      portOverrides,
      expectedRoots: new Map(probe.map((id) => [id, resolveRepoRoot(manifest.services[id].repo, ctx)])),
    });
    const checkoutProbe = this.getCheckoutProbe();
    const roots = [...new Set(located.map((r) => r.actualRoot).filter((r): r is string => r !== null))];
    const states = await Promise.all(roots.map((root) => checkoutProbe.state(root)));
    const checkouts = new Map(roots.map((root, i) => [root, states[i]!]));
    const canonicalRequested = new Map([...requested].map(([id, root]) => [id, checkoutProbe.canonical(root)]));
    return judgeLaunchProvenance({ rows: located, launch, checkouts, requested: canonicalRequested });
  }
}

/** The launch record as `status` renders it. */
interface LaunchRecord extends LaunchRecordView {
  /** `launch`: a launch block; `claim`: an older claim with no launch block. */
  kind: 'launch' | 'claim';
}

/** Manifest repo key (`SOA`) → the CLI / claim repo key (`soa`). */
const SET_KEY_OF = Object.fromEntries(
  (Object.entries(REPO_ENV_VAR) as [SetRepoKey, RepoKey][]).map(([kebab, env]) => [env, kebab]),
) as Record<RepoKey, SetRepoKey>;

/**
 * The checkouts named on THIS invocation, per probed service — the only case in
 * which a checkout difference is a warning. `--set` and a typed `--dev` name
 * every repo's checkout; a typed `--<repo>` names that repo's. Repo flags filled
 * from environment variables (oclif defaults) are not "typed" and name nothing.
 */
export function requestedRoots(
  raw: ReadonlyArray<{ type: string; flag?: string }>,
  set: string | undefined,
  ids: ServiceId[],
  ctx: ScriptContext,
): Map<ServiceId, string> {
  const typed = new Set(raw.filter((t) => t.type === 'flag' && t.flag !== undefined).map((t) => t.flag as string));
  const all = set !== undefined || typed.has('dev');
  const out = new Map<ServiceId, string>();
  for (const id of ids) {
    const repo = manifest.services[id].repo;
    if (all || typed.has(SET_KEY_OF[repo])) out.set(id, resolveRepoRoot(repo, ctx));
  }
  return out;
}

/** A rendered probe row (probe + its outcome). */
interface StatusRow {
  id: ServiceId;
  url: string;
  ok: boolean;
  status?: number;
}

/**
 * Human line: `✓ id   url   (200)` for up, `✗ id   url   (down)` for down. A
 * service whose code changed since it started, or that is not on the checkout
 * named on this invocation, is marked `⚠` and labelled: a bare `✓` on a process
 * serving week-old code is exactly the false reassurance this check removes.
 * Running from a non-default checkout is NOT a label — see the source block.
 */
function formatRow(r: StatusRow, p?: LaunchProvenanceRow): string {
  const flagged = p !== undefined && isLaunchProblem(p);
  const mark = flagged ? '⚠' : r.ok ? '✓' : '✗';
  const code = r.status !== undefined ? `(${r.status})` : '(down)';
  const labels = flagged
    ? [p.staleReason !== null ? 'code changed since start' : '', p.mismatch ? 'not the checkout you named' : ''].filter(
        (l) => l !== '',
      )
    : [];
  return `${mark} ${r.id.padEnd(16)} ${r.url}  ${code}${labels.length ? `  ${labels.join(' · ')}` : ''}`;
}

/** Render `ms` as a local `YYYY-MM-DD HH:MM`, or `?` when unknown. */
function stamp(ms: number | null): string {
  if (ms === null) return '?';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * The command that restarts ONE service from the checkout it is running from
 * now — the repo path is passed explicitly, so neither a set bound to the slot
 * nor the default checkout can move it onto different code.
 */
/**
 * The human lines for a running slot's peer-URL check (shared with `verify`):
 * one ⚠ line per setting that points at another slot, and a note for services
 * whose environment could not be read. Nothing at slot 0 or when all is well.
 */
export function crossSlotLines(scan: RunningEnvScanResult | null): string[] {
  if (scan === null) return [];
  const lines = scan.findings.map((f) => `⚠ cross-slot: ${findingLine(f)}`);
  if (scan.findings.length > 0) {
    lines.push('  A running service with such a setting reads or writes another slot: restart it with an ss that sets it (docs/slots.md "Peer URLs").');
  }
  if (scan.unreadable.length > 0) lines.push(`· peer URLs not checked (environment unreadable): ${scan.unreadable.join(', ')}`);
  return lines;
}

export function restartCommand(p: LaunchProvenanceRow, slot: number): string {
  const repo = SET_KEY_OF[manifest.services[p.id].repo];
  return `ss stack restart${slot > 0 ? ` --slot ${slot}` : ''} --only ${p.id} --${repo} ${p.actualRoot ?? '?'}`;
}

/**
 * The indented explanation under a flagged service: what changed, against what,
 * and — for stale code only — the restart that serves what is on disk from the
 * SAME checkout. A "not the checkout you named" gets both paths and no restart
 * advice: restarting from the named checkout would switch code.
 */
function provenanceDetail(p: LaunchProvenanceRow | undefined, slot: number): string[] {
  if (p === undefined || !isLaunchProblem(p)) return [];
  const out: string[] = [];
  if (p.mismatch) {
    out.push(`    serving from  ${p.actualRoot ?? '?'}`);
    out.push(`    you named     ${p.requestedRoot ?? '?'}`);
  }
  if (p.staleReason !== null) {
    const now = refLabel(p.current?.branch, p.current?.headSha);
    if (p.staleReason === 'head-moved') {
      const then = refLabel(p.launch?.branch, p.launch?.headSha);
      out.push(`    checkout      ${p.actualRoot ?? '?'}  ·  started at ${then || '?'}, now ${now || '?'}`);
    } else if (p.staleReason === 'became-dirty') {
      out.push(`    checkout      ${p.actualRoot ?? '?'}  ·  clean at launch, uncommitted changes now`);
    } else {
      out.push(`    checkout      ${p.actualRoot ?? '?'}  ·  HEAD moved ${stamp(p.current?.refMovedAtMs ?? null)}, after the service started ${stamp(p.startedAtMs)}`);
    }
    out.push(`    pid ${p.pid ?? '?'} — to serve what is on disk, restart it from the same checkout:`);
    out.push(`      ${restartCommand(p, slot)}`);
  }
  return out;
}

/** Short human note for a basis that is worth a word. */
function basisNote(b: LaunchBasis): string {
  switch (b) {
    case 'launch-path-not-recorded':
      return 'launch path not recorded';
    case 'launch-record-other-checkout':
      return 'launch record names another checkout';
    case 'started-before-launch-record':
      return 'started before the launch record';
    default:
      return '';
  }
}

/**
 * Where the running services were started from — information, never a warning.
 * One line per checkout (not per service). When every running service runs from
 * the checkout this invocation resolves by default and nothing needs a note, it
 * collapses to ONE line; a typed `--provenance` always lists every checkout.
 */
function sourceBlock(
  rows: LaunchProvenanceRow[],
  launch: LaunchRecord | null,
  defaultRoot: (repo: SetRepoKey) => string,
  verbose: boolean,
): string[] {
  const running = rows.filter((r) => r.verdict !== 'down');
  if (running.length === 0) return [];

  const header =
    launch === null
      ? 'no launch record: found by pid only'
      : `${launch.kind === 'launch' ? 'launch record' : 'last claim'}: \`${launch.command}\`, ${stamp(launch.atMs)}`;

  type Group = { repo: SetRepoKey; root: string | null; rows: LaunchProvenanceRow[] };
  const groups = new Map<string, Group>();
  for (const r of running) {
    const repo = SET_KEY_OF[manifest.services[r.id].repo];
    const key = `${repo}\0${r.actualRoot ?? ''}`;
    const g = groups.get(key) ?? { repo, root: r.actualRoot, rows: [] };
    g.rows.push(r);
    groups.set(key, g);
  }

  const notesOf = (g: Group): string[] => {
    const notes = new Set<string>();
    if (g.root === null) notes.add('origin unreadable');
    for (const r of g.rows) {
      if (r.dirtyAtLaunch) notes.add('dirty at launch');
      else if (r.launch === null && r.current?.dirty === true) notes.add('uncommitted changes');
      const n = basisNote(r.basis);
      if (n !== '') notes.add(n);
    }
    return [...notes];
  };

  const allDefault = [...groups.values()].every((g) => g.root !== null && g.root === defaultRoot(g.repo));
  const quiet = [...groups.values()].every((g) => notesOf(g).length === 0);
  if (!verbose && allDefault && quiet) {
    const repos = [...new Set([...groups.values()].map((g) => g.repo))];
    return [`started from  the default checkouts (${repos.join(', ')}) · ${header}`];
  }

  const ordered = [...groups.values()];
  const width = Math.max(...ordered.map((g) => (g.root ?? '?').length));
  const lines = [`started from  (${header})`];
  for (const g of ordered) {
    const ref = refLabel(g.rows[0]?.current?.branch, g.rows[0]?.current?.headSha);
    const notes = notesOf(g);
    const count = `${g.rows.length} service${g.rows.length === 1 ? '' : 's'}`;
    lines.push(
      `  ${g.repo.padEnd(11)} ${(g.root ?? '?').padEnd(width)}  ${(ref || '?').padEnd(20)} ${count}` +
        (notes.length ? `  (${notes.join('; ')})` : ''),
    );
  }
  return lines;
}

/**
 * Turn the `--only`/`--with` flags into the ordered service-id list to probe.
 * The requested set is `parseOnly(only) ∪ expandBundles(with)`; `--with playback`
 * sets `withPlayback` and `--with authz` sets `withAuthz` so their optional
 * service ids survive the closure's optional filter.
 *  - EMPTY requested (no `--only`, no `--with`) ⇒ every NON-optional service.
 *  - else ⇒ the dependency closure of the requested set (launch order).
 * `fail` renders a friendly oclif error and does not return. Shared by
 * `stack status` and `stack verify` (and mirrors `stack up`'s resolution).
 */
export function resolveServiceSet(
  only: string | undefined,
  withBundles: string[] | undefined,
  fail: (msg: string) => never,
): ServiceId[] {
  const requested = combineRequested(only, withBundles, fail);

  if (requested.length === 0) {
    return (Object.keys(manifest.services) as ServiceId[]).filter(
      (id) => !manifest.services[id].optional,
    );
  }

  const known = new Set(Object.keys(manifest.services));
  const unknown = requested.filter((s) => !known.has(s));
  if (unknown.length > 0) {
    fail(`unknown service id(s): ${unknown.join(', ')}\nknown: ${[...known].join(', ')}`);
  }

  return computeClosure(manifest, requested, closureOptsFor(withBundles, only)).services;
}

/** A service excluded from the health pass because its sibling repo isn't cloned. */
export interface NotClonedService {
  id: ServiceId;
  repo: RepoKey;
  repoDir: string;
}

// M15: the ScriptContext builder is now THE shared one in runtime/repos.ts —
// re-exported so verify/overlay/bootstrap's existing imports keep working.
export { repoContextFromFlags };

/**
 * Partition a resolved service set by whether each service's sibling-repo checkout
 * is present on disk. A service whose repo dir is ABSENT is reported as
 * not-cloned (and excluded from the health pass/fail) rather than probed-and-down,
 * so `status`/`verify` stay consistent with `stack up`'s skip guard: a missing
 * coach checkout does not redden the stack. Shared by both commands.
 */
export function partitionByRepoPresence(
  ids: ServiceId[],
  ctx: ScriptContext,
  repoDirExists: (dir: string) => boolean,
): { probe: ServiceId[]; notCloned: NotClonedService[] } {
  const probe: ServiceId[] = [];
  const notCloned: NotClonedService[] = [];
  for (const id of ids) {
    const repo = manifest.services[id].repo;
    const repoDir = resolveRepoRoot(repo, ctx);
    if (repoDirExists(repoDir)) probe.push(id);
    else notCloned.push({ id, repo, repoDir });
  }
  return { probe, notCloned };
}
