/**
 * Launch provenance (PURE) — what `stack status` says about WHERE each running
 * service was started from, and whether the code it serves has gone stale.
 *
 * Two questions that `stack status` used to conflate, kept apart here:
 *
 *   1. "Is this service running STALE code?" — its checkout's HEAD moved, or the
 *      checkout picked up uncommitted changes, after the service started. Worth a
 *      warning, and a restart from the SAME checkout fixes it.
 *   2. "Is it running from the checkout this command line would resolve?" — NOT
 *      a fault. A slot started from a worktree set, or with an explicit repo path,
 *      runs from somewhere other than the default checkouts by design. It is only
 *      a warning when the person ASKED for the comparison on this invocation
 *      (`--set`, `--dev` or a `--<repo>` path flag), and then it is reported as
 *      "not the checkout you named", with no restart advice (a restart from the
 *      named checkout would switch code, which is not what a status check is for).
 *
 * The baseline for (1) is the slot's own LAUNCH RECORD (`claim.json`'s `launch`
 * block, written by the commands that launch services): the checkout path,
 * branch, HEAD and dirty flag per repo at launch. It applies to a process only
 * when that process started AFTER the record was written; a process that predates
 * it (kept running across a later `up`, or not part of a later `restart --only`)
 * falls back to the reflog test: did its checkout's HEAD move after it started?
 *
 * INVARIANT: lives in `core/` and stays PURE — no `/proc`, no git, no clock. The
 * IO layer resolves listeners, checkout state and canonical paths first.
 */

import type { ServiceId } from './manifest/index.js';
import type { ProvenanceRow, ProvenanceVerdict } from './provenance.js';

/** One repo's source as a launch recorded it (the claim's per-repo entry). */
export interface LaunchSource {
  branch: string;
  headSha: string;
  dirty: boolean;
  /** Canonical checkout path; absent in records written before paths were recorded. */
  root?: string;
}

/** The slot's launch record, as `status` reads it. */
export interface LaunchRecordView {
  command: string;
  /** Wall-clock ms the record was written (on entry to the launching command). */
  atMs: number;
  set?: string;
  /** Per manifest service id → that service's repo source at launch (absent ⇒ none recorded). */
  sourceFor: (id: ServiceId) => LaunchSource | undefined;
}

/** A checkout's state now, as read by the IO layer. `null` fields are unknown. */
export interface CheckoutState {
  branch: string | null;
  headSha: string | null;
  dirty: boolean | null;
  /** When HEAD last moved (reflog mtime). */
  refMovedAtMs: number | null;
}

/**
 * How a running service's baseline was established.
 *
 * - `launch-record`                 the launch record's path for this repo is the
 *                                   checkout it runs from: HEAD and dirty flag compared.
 * - `launch-path-not-recorded`      an older record with no path: reflog test only.
 * - `launch-record-other-checkout`  the record names a different checkout than the
 *                                   process runs from (information, never a warning).
 * - `started-before-launch-record`  the process predates the record: reflog test only.
 * - `no-launch-record`              no record at all (services found by pid only).
 */
export type LaunchBasis =
  | 'launch-record'
  | 'launch-path-not-recorded'
  | 'launch-record-other-checkout'
  | 'started-before-launch-record'
  | 'no-launch-record';

/**
 * Why a service is stale.
 *  - `head-moved`             HEAD differs from the launch record's HEAD.
 *  - `became-dirty`           clean at launch, uncommitted changes now.
 *  - `head-moved-since-start` (no usable record) HEAD moved after the process started.
 */
export type StaleReason = 'head-moved' | 'became-dirty' | 'head-moved-since-start';

/** Tolerance for `ps`'s whole-second start time against the record's ms timestamp. */
export const START_TOLERANCE_MS = 2000;

/** One running (or down) service, judged. */
export interface LaunchProvenanceRow {
  id: ServiceId;
  port: number;
  /** `ok` | `down` | `unknown` | `stale` | `wrong-checkout` (only when a comparison was asked for). */
  verdict: ProvenanceVerdict;
  pid: number | null;
  startedAtMs: number | null;
  /** The checkout the process runs from (canonical). */
  actualRoot: string | null;
  /** That checkout's state now. */
  current: CheckoutState | null;
  basis: LaunchBasis;
  /** The launch record's source for this service's repo, when it applies to this process. */
  launch: LaunchSource | null;
  /** The record's path for this repo, whenever one is recorded (even if it does not apply). */
  launchRoot: string | null;
  dirtyAtLaunch: boolean;
  staleReason: StaleReason | null;
  /** The checkout named on THIS invocation (`--set`/`--dev`/`--<repo>`), else `null`. */
  requestedRoot: string | null;
  /** True iff a checkout was named and the process runs from another one. */
  mismatch: boolean;
  /** The checkout the verdict was judged against: named ?? launch record ?? the one it runs from. */
  expectedRoot: string;
}

/** Inputs to {@link judgeLaunchProvenance}. All paths already canonical. */
export interface JudgeInput {
  /** `assess` rows: pid, actual checkout and start time per probed service. */
  rows: ProvenanceRow[];
  launch: LaunchRecordView | null;
  /** Checkout root → its state now. */
  checkouts: Map<string, CheckoutState>;
  /** Service → the checkout named on this invocation (only services it covers). */
  requested: Map<ServiceId, string>;
}

/** True iff this row should draw the operator's attention. */
export function isLaunchProblem(row: LaunchProvenanceRow): boolean {
  return row.mismatch || row.staleReason !== null;
}

/**
 * Judge every row. Order-preserving. `down`/`unknown` rows pass through with no
 * staleness and no mismatch (there is no process, or no checkout, to judge).
 */
export function judgeLaunchProvenance(input: JudgeInput): LaunchProvenanceRow[] {
  return input.rows.map((row) => {
    const requestedRoot = input.requested.get(row.id) ?? null;
    const recorded = input.launch?.sourceFor(row.id);
    const launchRoot = recorded?.root ?? null;
    const base: LaunchProvenanceRow = {
      id: row.id,
      port: row.port,
      verdict: row.verdict === 'down' ? 'down' : 'unknown',
      pid: row.pid,
      startedAtMs: row.startedAtMs,
      actualRoot: row.actualRoot,
      current: null,
      basis: input.launch === null ? 'no-launch-record' : 'launch-path-not-recorded',
      launch: null,
      launchRoot,
      dirtyAtLaunch: false,
      staleReason: null,
      requestedRoot,
      mismatch: false,
      expectedRoot: requestedRoot ?? launchRoot ?? row.actualRoot ?? row.expectedRoot,
    };
    if (row.verdict === 'down' || row.actualRoot === null) return base;

    const actualRoot = row.actualRoot;
    const current = input.checkouts.get(actualRoot) ?? null;
    const basis = basisFor(input.launch, recorded, row.startedAtMs, actualRoot);
    const launch = basis === 'launch-record' ? (recorded ?? null) : null;

    let staleReason: StaleReason | null = null;
    if (launch !== null) {
      if (current?.headSha && launch.headSha && current.headSha !== launch.headSha) staleReason = 'head-moved';
      else if (current?.dirty === true && !launch.dirty) staleReason = 'became-dirty';
    } else {
      const moved = current?.refMovedAtMs ?? null;
      if (moved !== null && row.startedAtMs !== null && row.startedAtMs < moved) {
        staleReason = 'head-moved-since-start';
      }
    }

    const mismatch = requestedRoot !== null && requestedRoot !== actualRoot;
    const verdict: ProvenanceVerdict = mismatch ? 'wrong-checkout' : staleReason !== null ? 'stale' : 'ok';
    return {
      ...base,
      verdict,
      current,
      basis,
      launch,
      dirtyAtLaunch: launch?.dirty === true,
      staleReason,
      mismatch,
      expectedRoot: requestedRoot ?? (basis === 'launch-record' ? launchRoot : null) ?? actualRoot,
    };
  });
}

function basisFor(
  launch: LaunchRecordView | null,
  recorded: LaunchSource | undefined,
  startedAtMs: number | null,
  actualRoot: string,
): LaunchBasis {
  if (launch === null) return 'no-launch-record';
  // A process that started before the record was written was not launched by it.
  // An unreadable start time cannot be gated: the path check below still guards it.
  if (startedAtMs !== null && startedAtMs < launch.atMs - START_TOLERANCE_MS) return 'started-before-launch-record';
  if (recorded === undefined || recorded.root === undefined) return 'launch-path-not-recorded';
  if (recorded.root !== actualRoot) return 'launch-record-other-checkout';
  return 'launch-record';
}

/** `abc1234` from a full sha; '' stays ''. */
export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : '';
}

/** `branch@abc1234`, `@abc1234` (detached), or '' when nothing is known. */
export function refLabel(branch: string | null | undefined, sha: string | null | undefined): string {
  const s = shortSha(sha);
  if (!branch && !s) return '';
  return `${branch ?? ''}${s ? `@${s}` : ''}`;
}
