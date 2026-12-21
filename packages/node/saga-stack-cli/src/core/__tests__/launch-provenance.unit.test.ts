/**
 * Launch provenance — PURE judgement of where a running service was started
 * from and whether its code went stale. The rule under test: staleness is
 * judged against the slot's OWN launch record (HEAD / dirty at launch), and a
 * checkout difference is a problem ONLY when this invocation named a checkout.
 * Running from a worktree set or an explicit repo path is never a fault.
 */

import { describe, expect, it } from 'vitest';
import {
  isLaunchProblem,
  judgeLaunchProvenance,
  refLabel,
  type CheckoutState,
  type LaunchRecordView,
  type LaunchSource,
} from '../launch-provenance.js';
import type { ProvenanceRow } from '../provenance.js';
import type { ServiceId } from '../manifest/index.js';

const SVC: ServiceId = 'iam-api';
const T0 = Date.parse('2026-12-16T08:00:00Z');
const MIN = 60_000;
const SHA_A = 'aaaaaaa1111111111111111111111111111111111';
const SHA_B = 'bbbbbbb2222222222222222222222222222222222';

/** An `assess` row for a listener running from `root`, started at `startedAtMs`. */
function located(root: string | null, startedAtMs: number | null = T0 + 5 * MIN): ProvenanceRow {
  return {
    id: SVC,
    port: 3010,
    verdict: 'ok',
    pid: 4242,
    expectedRoot: '/work/default/repo-a',
    actualRoot: root,
    startedAtMs,
    refMovedAtMs: null,
  };
}

function record(source: LaunchSource | undefined, atMs = T0): LaunchRecordView {
  return { command: 'ss stack up --slot 3', atMs, sourceFor: () => source };
}

function state(over: Partial<CheckoutState> = {}): CheckoutState {
  return { branch: 'main', headSha: SHA_A, dirty: false, refMovedAtMs: T0 - 60 * MIN, ...over };
}

function judge(
  row: ProvenanceRow,
  launch: LaunchRecordView | null,
  current: CheckoutState,
  requested: Map<ServiceId, string> = new Map(),
) {
  const checkouts = new Map<string, CheckoutState>();
  if (row.actualRoot !== null) checkouts.set(row.actualRoot, current);
  const [out] = judgeLaunchProvenance({ rows: [row], launch, checkouts, requested });
  return out!;
}

describe('judgeLaunchProvenance', () => {
  it('default checkouts, unchanged since launch ⇒ ok, judged against the launch record', () => {
    const root = '/work/default/repo-a';
    const p = judge(located(root), record({ branch: 'main', headSha: SHA_A, dirty: false, root }), state());
    expect(p).toMatchObject({ verdict: 'ok', basis: 'launch-record', staleReason: null, mismatch: false, expectedRoot: root });
    expect(isLaunchProblem(p)).toBe(false);
  });

  it('started from a worktree set, no checkout named ⇒ ok (a non-default checkout is not a fault)', () => {
    const root = '/work/sets/feat-x/repo-a';
    const p = judge(located(root), record({ branch: 'feat-x', headSha: SHA_A, dirty: false, root }), state({ branch: 'feat-x' }));
    expect(p).toMatchObject({ verdict: 'ok', basis: 'launch-record', mismatch: false, expectedRoot: root, launchRoot: root });
  });

  it('started with an explicit repo path to a separate clone ⇒ ok', () => {
    const root = '/work/clones/repo-a-second';
    const p = judge(located(root), record({ branch: 'main', headSha: SHA_A, dirty: false, root }), state());
    expect(p.verdict).toBe('ok');
    expect(isLaunchProblem(p)).toBe(false);
  });

  it('HEAD moved since launch ⇒ stale (head-moved)', () => {
    const root = '/work/repo-a';
    const p = judge(located(root), record({ branch: 'main', headSha: SHA_A, dirty: false, root }), state({ headSha: SHA_B }));
    expect(p).toMatchObject({ verdict: 'stale', staleReason: 'head-moved', mismatch: false });
    expect(p.launch?.headSha).toBe(SHA_A);
    expect(p.current?.headSha).toBe(SHA_B);
  });

  it('clean at launch, dirty now ⇒ stale (became-dirty)', () => {
    const root = '/work/repo-a';
    const p = judge(located(root), record({ branch: 'main', headSha: SHA_A, dirty: false, root }), state({ dirty: true }));
    expect(p).toMatchObject({ verdict: 'stale', staleReason: 'became-dirty', dirtyAtLaunch: false });
  });

  it('dirty at launch and still dirty ⇒ ok, noted as dirty at launch (not a new warning)', () => {
    const root = '/work/repo-a';
    const p = judge(located(root), record({ branch: 'main', headSha: SHA_A, dirty: true, root }), state({ dirty: true }));
    expect(p).toMatchObject({ verdict: 'ok', staleReason: null, dirtyAtLaunch: true });
  });

  it('a record HEAD match wins over a reflog touch (checked out away and back)', () => {
    const root = '/work/repo-a';
    const p = judge(
      located(root, T0 + 5 * MIN),
      record({ branch: 'main', headSha: SHA_A, dirty: false, root }),
      state({ refMovedAtMs: T0 + 30 * MIN }),
    );
    expect(p.verdict).toBe('ok');
  });

  it('an old record without paths ⇒ "launch path not recorded", never a mismatch, reflog test only', () => {
    const root = '/work/sets/feat-x/repo-a';
    // The recorded sha differs, but without a path it may describe another checkout:
    // it must not be read as "HEAD moved".
    const p = judge(located(root), record({ branch: 'main', headSha: SHA_B, dirty: false }), state());
    expect(p).toMatchObject({ verdict: 'ok', basis: 'launch-path-not-recorded', mismatch: false, launchRoot: null, expectedRoot: root });

    const moved = judge(located(root, T0 + 5 * MIN), record({ branch: 'main', headSha: SHA_B, dirty: false }), state({ refMovedAtMs: T0 + 30 * MIN }));
    expect(moved).toMatchObject({ verdict: 'stale', staleReason: 'head-moved-since-start', basis: 'launch-path-not-recorded' });
  });

  it('no launch record at all (found by pid only) ⇒ reflog test against the checkout it runs from', () => {
    const root = '/work/repo-a';
    expect(judge(located(root), null, state())).toMatchObject({ verdict: 'ok', basis: 'no-launch-record', expectedRoot: root });
    expect(judge(located(root, T0), null, state({ refMovedAtMs: T0 + MIN }))).toMatchObject({
      verdict: 'stale',
      staleReason: 'head-moved-since-start',
    });
  });

  it('a process that predates the launch record is not judged by it', () => {
    const root = '/work/repo-a';
    const p = judge(
      located(root, T0 - 30 * MIN),
      record({ branch: 'main', headSha: SHA_A, dirty: false, root }),
      state({ headSha: SHA_B, refMovedAtMs: T0 - 60 * MIN }),
    );
    expect(p).toMatchObject({ verdict: 'ok', basis: 'started-before-launch-record', launch: null });
  });

  it('tolerates ps\'s whole-second start time against the record timestamp', () => {
    const root = '/work/repo-a';
    const p = judge(located(root, T0 - 900), record({ branch: 'main', headSha: SHA_A, dirty: false, root }), state());
    expect(p.basis).toBe('launch-record');
  });

  it('a record naming another checkout is information, not a warning', () => {
    const p = judge(
      located('/work/repo-a'),
      record({ branch: 'main', headSha: SHA_B, dirty: false, root: '/work/other/repo-a' }),
      state(),
    );
    expect(p).toMatchObject({ verdict: 'ok', basis: 'launch-record-other-checkout', mismatch: false, launchRoot: '/work/other/repo-a' });
  });

  it('a checkout named on this invocation that differs ⇒ wrong-checkout (mismatch), both paths kept', () => {
    const root = '/work/sets/feat-x/repo-a';
    const p = judge(
      located(root),
      record({ branch: 'feat-x', headSha: SHA_A, dirty: false, root }),
      state(),
      new Map([[SVC, '/work/sets/feat-y/repo-a']]),
    );
    expect(p).toMatchObject({
      verdict: 'wrong-checkout',
      mismatch: true,
      staleReason: null,
      requestedRoot: '/work/sets/feat-y/repo-a',
      actualRoot: root,
      expectedRoot: '/work/sets/feat-y/repo-a',
    });
    expect(isLaunchProblem(p)).toBe(true);
  });

  it('a named checkout that matches is not a mismatch', () => {
    const root = '/work/repo-a';
    const p = judge(located(root), null, state(), new Map([[SVC, root]]));
    expect(p).toMatchObject({ verdict: 'ok', mismatch: false });
  });

  it('down and unreadable-origin rows pass through with nothing to judge', () => {
    const down = judge({ ...located(null), verdict: 'down', pid: null }, null, state());
    expect(down).toMatchObject({ verdict: 'down', staleReason: null, mismatch: false });
    const unknown = judge({ ...located(null), verdict: 'unknown' }, null, state(), new Map([[SVC, '/x']]));
    expect(unknown).toMatchObject({ verdict: 'unknown', staleReason: null, mismatch: false });
  });
});

describe('refLabel', () => {
  it('renders branch@short-sha, tolerating either half missing', () => {
    expect(refLabel('main', SHA_A)).toBe('main@aaaaaaa');
    expect(refLabel('', SHA_A)).toBe('@aaaaaaa');
    expect(refLabel('main', null)).toBe('main');
    expect(refLabel(null, null)).toBe('');
  });
});
