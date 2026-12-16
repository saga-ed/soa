/**
 * `stack status` launch provenance — end to end through the command, with every
 * host seam faked (prober, listener provenance, checkout state, claim reader,
 * set store). Nothing here reads a real slot: the state dir is a made-up path
 * handed to a fake claim reader, and no process, port or git checkout is touched.
 *
 * The rule under test (the case that motivated it): a slot started on purpose
 * from a worktree set, or with an explicit repo path, is NOT reported as wrong.
 * `status` says where each service was started from as information, judges
 * staleness against the slot's own launch record, and warns about a checkout
 * difference only when THIS invocation named checkouts (`--set`, `--<repo>`).
 */

import { Config } from '@oclif/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseCommand } from '../../../base-command.js';
import { deriveInstance } from '../../../core/derive-instance.js';
import { foreignCheckTargets } from '../../../core/foreign-procs.js';
import { healthProbes } from '../../../core/probe-plan.js';
import type { CheckoutState } from '../../../core/launch-provenance.js';
import { manifest } from '../../../core/manifest/index.js';
import type { ServiceId } from '../../../core/manifest/index.js';
import type { ProvenanceRow } from '../../../core/provenance.js';
import { SET_REPO_KEYS } from '../../../core/set/index.js';
import type { HealthProber } from '../../../runtime/health.js';
import { REPO_ENV_VAR, repoContextFromFlags, resolveRepoRoot } from '../../../runtime/index.js';
import type {
  AssessProvenanceOptions,
  CheckoutProbe,
  ClaimReadResult,
  ClaimReader,
  Provenance,
  SlotClaim,
} from '../../../runtime/index.js';
import { spySetStore } from '../../../__tests__/helpers/set-fakes.js';
import StackStatus from '../status.js';

const PKG_ROOT = process.cwd();
const DEV = '/work/dev';
const STATE = '/work/state/status-provenance'; // never read: the claim reader is faked
const ONLY = ['--only', 'iam-api,programs-api'];
const SLOT3 = ['--slot', '3', '--state-dir', STATE, ...ONLY];

const T0 = Date.parse('2026-12-16T08:00:00Z');
const MIN = 60_000;
const SHA_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA_B = 'b2c3d4e5f60718293a4b5c6d7e8f901234567890';
const SHA_C = 'c3d4e5f60718293a4b5c6d7e8f90123456789012';

/** The checkouts this invocation resolves by default (env-var repo defaults included). */
function defaultRoot(id: ServiceId): string {
  const flags: Record<string, unknown> = { dev: DEV };
  for (const k of SET_REPO_KEYS) flags[k] = process.env[REPO_ENV_VAR[k]];
  return resolveRepoRoot(manifest.services[id].repo, repoContextFromFlags(flags));
}

let config: Config;
let out: string[];
let savedDev: string | undefined;
let claimReads: string[];
let downUrls: Set<string>;
/** service → the checkout its (fake) listener runs from; absent ⇒ nothing listens. */
let listeners: Map<ServiceId, { root: string | null; startedAtMs: number }>;
/** checkout root → its (fake) state now. */
let checkouts: Map<string, CheckoutState>;
let claim: SlotClaim | null;

function state(over: Partial<CheckoutState> = {}): CheckoutState {
  return { branch: 'main', headSha: SHA_A, dirty: false, refMovedAtMs: T0 - 60 * MIN, ...over };
}

function source(root: string | undefined, over: { branch?: string; headSha?: string; dirty?: boolean } = {}) {
  return { branch: over.branch ?? 'main', headSha: over.headSha ?? SHA_A, dirty: over.dirty ?? false, ...(root ? { root } : {}) };
}

/** A claim whose launch block records `sources` (kebab repo key → source). */
function launchClaim(sources: SlotClaim['sourceAtLaunch'], over: Partial<SlotClaim> = {}): SlotClaim {
  return {
    version: 1,
    actor: 'tester',
    actorSource: 'env',
    pid: 4242,
    command: 'ss stack:seed --slot 3',
    at: new Date(T0 + 20 * MIN).toISOString(),
    cwd: '/work',
    slot: 3,
    sourceAtLaunch: {},
    launch: { command: 'ss stack:up --set feat-x', at: new Date(T0).toISOString(), set: 'feat-x', sources },
    ...over,
  };
}

function run(args: string[]): Promise<void> {
  return StackStatus.run(args, config);
}

beforeEach(async () => {
  config = await Config.load(PKG_ROOT);
  savedDev = process.env.DEV;
  process.env.DEV = DEV;
  out = [];
  claimReads = [];
  downUrls = new Set();
  listeners = new Map();
  checkouts = new Map();
  claim = null;

  const proto = BaseCommand.prototype as unknown as {
    getProber: () => HealthProber;
    getProvenance: () => Provenance;
    getCheckoutProbe: () => CheckoutProbe;
    getClaimReader: () => ClaimReader;
    getRepoDirCheck: () => (dir: string) => boolean;
    log: (msg?: string) => void;
  };
  vi.spyOn(proto, 'getProber').mockReturnValue({
    async probe(url: string) {
      return downUrls.has(url) ? { ok: false } : { ok: true, status: 200 };
    },
  });
  vi.spyOn(proto, 'getProvenance').mockReturnValue({
    async assess(opts: AssessProvenanceOptions): Promise<ProvenanceRow[]> {
      return foreignCheckTargets(opts.manifest, opts.services, opts.portOverrides).map(({ id, port }) => {
        const l = listeners.get(id);
        const expectedRoot = opts.expectedRoots.get(id) ?? '';
        if (l === undefined) {
          return { id, port, verdict: 'down', pid: null, expectedRoot, actualRoot: null, startedAtMs: null, refMovedAtMs: null };
        }
        return {
          id,
          port,
          verdict: l.root === null ? 'unknown' : l.root === expectedRoot ? 'ok' : 'wrong-checkout',
          pid: 9000 + port % 1000,
          expectedRoot,
          actualRoot: l.root,
          startedAtMs: l.startedAtMs,
          refMovedAtMs: null,
        };
      });
    },
  });
  vi.spyOn(proto, 'getCheckoutProbe').mockReturnValue({
    state: async (root: string) => checkouts.get(root) ?? { branch: null, headSha: null, dirty: null, refMovedAtMs: null },
    canonical: (p: string) => p,
  });
  vi.spyOn(proto, 'getClaimReader').mockReturnValue({
    read(stateDir: string): ClaimReadResult | null {
      claimReads.push(stateDir);
      return claim === null ? null : { claim, live: false };
    },
  });
  vi.spyOn(proto, 'getRepoDirCheck').mockReturnValue(() => true);
  vi.spyOn(proto, 'log').mockImplementation((msg?: string) => {
    out.push(String(msg ?? ''));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedDev === undefined) delete process.env.DEV;
  else process.env.DEV = savedDev;
});

/** Both services listening from the given roots, started after the launch. */
function serving(roots: { rostering: string; programHub: string }, startedAtMs = T0 + 5 * MIN): void {
  listeners.set('iam-api', { root: roots.rostering, startedAtMs });
  listeners.set('programs-api', { root: roots.programHub, startedAtMs });
}

const SET_ROSTERING = '/work/sets/feat-x/rostering';
const CLONE_PROGRAM_HUB = '/work/clones/program-hub-b';

/** The motivating case: a set for one repo, an explicit path to a separate clone for another. */
function observedCase(): void {
  serving({ rostering: SET_ROSTERING, programHub: CLONE_PROGRAM_HUB });
  checkouts.set(SET_ROSTERING, state({ branch: 'feat-x' }));
  checkouts.set(CLONE_PROGRAM_HUB, state({ headSha: SHA_C }));
  claim = launchClaim({
    rostering: source(SET_ROSTERING, { branch: 'feat-x' }),
    'program-hub': source(CLONE_PROGRAM_HUB, { headSha: SHA_C }),
  });
}

const text = (): string => out.join('\n');

describe('stack status — where each service was started from', () => {
  it('default slot, default checkouts, unchanged: one compact source line, no warning', async () => {
    const r = defaultRoot('iam-api');
    const p = defaultRoot('programs-api');
    serving({ rostering: r, programHub: p });
    checkouts.set(r, state());
    checkouts.set(p, state());
    claim = launchClaim({ rostering: source(r), 'program-hub': source(p) });

    await run([...ONLY]);

    expect(out.filter((l) => l.startsWith('✓'))).toHaveLength(2);
    expect(text()).not.toContain('⚠');
    const sourceLines = out.filter((l) => l.startsWith('started from'));
    expect(sourceLines).toEqual([expect.stringContaining('started from  the default checkouts (rostering, program-hub)')]);
    expect(sourceLines[0]).toContain('launch record: `ss stack:up --set feat-x`');
    expect(out.at(-1)).toBe('2/2 services up');
    // slot 0's own state dir is where the record is read from
    expect(claimReads).toEqual(['/tmp/sds-synthetic']);
  });

  it('a typed --provenance lists every checkout even in the common case', async () => {
    const r = defaultRoot('iam-api');
    const p = defaultRoot('programs-api');
    serving({ rostering: r, programHub: p });
    checkouts.set(r, state());
    checkouts.set(p, state());
    claim = launchClaim({ rostering: source(r), 'program-hub': source(p) });

    await run([...ONLY, '--provenance']);

    expect(text()).toContain(`  rostering   ${r}`);
    expect(text()).toContain('main@a1b2c3d');
  });

  it('slot started from a worktree set and an explicit path, status with no flags: clean, paths as information', async () => {
    observedCase();

    await run(SLOT3);

    expect(claimReads).toEqual([STATE]);
    expect(text()).not.toContain('⚠');
    expect(text()).not.toMatch(/WRONG CHECKOUT|unverified|restart/);
    expect(out.filter((l) => l.startsWith('✓'))).toHaveLength(2);
    expect(text()).toContain('started from  (launch record: `ss stack:up --set feat-x`');
    expect(text()).toMatch(new RegExp(`rostering +${SET_ROSTERING} +feat-x@a1b2c3d +1 service$`, 'm'));
    expect(text()).toMatch(new RegExp(`program-hub +${CLONE_PROGRAM_HUB} +main@c3d4e5f +1 service$`, 'm'));
    expect(out.at(-1)).toBe('2/2 services up');
  });

  it('HEAD moved since launch: stale, with the restart from the SAME checkout', async () => {
    observedCase();
    checkouts.set(SET_ROSTERING, state({ branch: 'feat-x', headSha: SHA_B }));

    await run(SLOT3);

    expect(text()).toContain('⚠ iam-api');
    expect(text()).toContain('code changed since start');
    expect(text()).toContain(`checkout      ${SET_ROSTERING}  ·  started at feat-x@a1b2c3d, now feat-x@b2c3d4e`);
    expect(text()).toContain(`ss stack restart --slot 3 --only iam-api --rostering ${SET_ROSTERING}`);
    expect(text()).not.toContain('⚠ programs-api');
    expect(out.at(-1)).toBe('2/2 services up · ⚠ 1 stale (code changed since start)');
  });

  it('became dirty since launch: stale', async () => {
    observedCase();
    checkouts.set(CLONE_PROGRAM_HUB, state({ headSha: SHA_C, dirty: true }));

    await run(SLOT3);

    expect(text()).toContain('⚠ programs-api');
    expect(text()).toContain(`checkout      ${CLONE_PROGRAM_HUB}  ·  clean at launch, uncommitted changes now`);
    expect(text()).toContain(`ss stack restart --slot 3 --only programs-api --program-hub ${CLONE_PROGRAM_HUB}`);
  });

  it('dirty at launch and still dirty: a note, not a warning', async () => {
    observedCase();
    checkouts.set(CLONE_PROGRAM_HUB, state({ headSha: SHA_C, dirty: true }));
    claim = launchClaim({
      rostering: source(SET_ROSTERING, { branch: 'feat-x' }),
      'program-hub': source(CLONE_PROGRAM_HUB, { headSha: SHA_C, dirty: true }),
    });

    await run(SLOT3);

    expect(text()).not.toContain('⚠');
    expect(text()).toMatch(/program-hub .*\(dirty at launch\)$/m);
  });

  it('an old launch record without paths: "launch path not recorded", never a mismatch', async () => {
    observedCase();
    // An older claim: no launch block, no paths, and a recorded sha that differs.
    claim = {
      ...launchClaim({}),
      command: 'ss stack:up --set feat-x',
      at: new Date(T0).toISOString(),
      sourceAtLaunch: { rostering: source(undefined, { headSha: SHA_B }), 'program-hub': source(undefined) },
    };
    delete claim.launch;

    await run(SLOT3);

    expect(text()).not.toContain('⚠');
    expect(text()).toContain('started from  (last claim: `ss stack:up --set feat-x`');
    expect(text()).toMatch(/rostering .*\(launch path not recorded\)$/m);
  });

  it('no launch record at all: services found by pid only, reflog test still catches a moved HEAD', async () => {
    observedCase();
    claim = null;
    checkouts.set(SET_ROSTERING, state({ branch: 'feat-x', refMovedAtMs: T0 + 30 * MIN }));

    await run(SLOT3);

    expect(text()).toContain('no launch record: found by pid only');
    expect(text()).toContain('⚠ iam-api');
    expect(text()).toMatch(/HEAD moved .*, after the service started/);
    expect(text()).not.toContain('⚠ programs-api');
  });

  it('an explicit --set that differs: "not the checkout you named", both paths, no restart advice', async () => {
    observedCase();
    spySetStore({
      version: 1,
      sets: { 'feat-y': { slot: 3, repos: { rostering: '/work/sets/feat-y/rostering', 'program-hub': CLONE_PROGRAM_HUB } } },
    });

    await run(['--set', 'feat-y', '--state-dir', STATE, ...ONLY]);

    expect(text()).toContain('⚠ iam-api');
    expect(text()).toContain('not the checkout you named');
    expect(text()).toContain(`serving from  ${SET_ROSTERING}`);
    expect(text()).toContain('you named     /work/sets/feat-y/rostering');
    expect(text()).not.toContain('restart');
    expect(text()).not.toContain('⚠ programs-api');
    expect(out.at(-1)).toBe('2/2 services up · ⚠ 1 not on the checkout you named');
  });

  it('a typed --<repo> path names only that repo', async () => {
    observedCase();

    await run([...SLOT3, '--program-hub', '/work/dev/program-hub']);

    expect(text()).toContain('⚠ programs-api');
    expect(text()).toContain(`serving from  ${CLONE_PROGRAM_HUB}`);
    expect(text()).not.toContain('⚠ iam-api');
  });

  it('--no-provenance skips the source block and the record', async () => {
    observedCase();
    await run([...SLOT3, '--no-provenance']);
    expect(text()).not.toContain('started from');
    expect(claimReads).toEqual([]);
  });

  it('a down service gets no source line', async () => {
    observedCase();
    listeners.delete('programs-api');
    for (const probe of healthProbes(manifest, ['programs-api'], deriveInstance({ slot: 3 }).portOverrides)) downUrls.add(probe.url);

    await run(SLOT3);

    expect(text()).toContain('✗ programs-api');
    expect(text()).not.toMatch(/^ +program-hub /m);
    expect(out.at(-1)).toBe('1/2 services up (1 down)');
  });
});

describe('stack status — json and porcelain shapes', () => {
  it('--output-json keeps every existing key and adds the launch provenance fields', async () => {
    observedCase();
    checkouts.set(SET_ROSTERING, state({ branch: 'feat-x', headSha: SHA_B }));

    await run([...SLOT3, '--output-json']);
    const json = JSON.parse(out.join(''));

    expect(Object.keys(json)).toEqual(['services', 'notCloned', 'provenance', 'crossSlot', 'launchRecord', 'summary', 'healthy', 'provenanceOk']);
    expect(json.summary).toEqual({ total: 2, up: 2, down: 0, notCloned: 0, suspect: 1, stale: 1, mismatch: 0, crossSlot: 0 });
    // Slot 3: the peer-URL scan ran (hermetic default: nothing listens ⇒ nothing found).
    expect(json.crossSlot).toEqual({ findings: [], unreadable: [] });
    expect(json.healthy).toBe(true);
    expect(json.provenanceOk).toBe(false);
    expect(json.launchRecord).toEqual({ command: 'ss stack:up --set feat-x', at: new Date(T0).toISOString(), set: 'feat-x', kind: 'launch' });

    const iam = json.provenance.find((p: { id: string }) => p.id === 'iam-api');
    expect(iam).toMatchObject({
      id: 'iam-api',
      verdict: 'stale',
      expectedRoot: SET_ROSTERING,
      actualRoot: SET_ROSTERING,
      branch: 'feat-x',
      headSha: SHA_B,
      dirty: false,
      basis: 'launch-record',
      launchRoot: SET_ROSTERING,
      launchBranch: 'feat-x',
      launchHeadSha: SHA_A,
      dirtyAtLaunch: false,
      staleReason: 'head-moved',
      requestedRoot: null,
      restartCommand: `ss stack restart --slot 3 --only iam-api --rostering ${SET_ROSTERING}`,
    });
    for (const key of ['port', 'pid', 'startedAt', 'refMovedAt']) expect(iam).toHaveProperty(key);

    const ph = json.provenance.find((p: { id: string }) => p.id === 'programs-api');
    expect(ph).toMatchObject({ verdict: 'ok', staleReason: null, restartCommand: null, expectedRoot: CLONE_PROGRAM_HUB });
  });

  it('--output-json, observed case: every verdict ok, provenanceOk true', async () => {
    observedCase();
    await run([...SLOT3, '--output-json']);
    const json = JSON.parse(out.join(''));
    expect(json.provenance.map((p: { verdict: string }) => p.verdict)).toEqual(['ok', 'ok']);
    expect(json.provenanceOk).toBe(true);
  });

  it('--porcelain keeps its lines and adds source.<id>=<checkout>', async () => {
    observedCase();
    checkouts.set(SET_ROSTERING, state({ branch: 'feat-x', headSha: SHA_B }));

    await run([...SLOT3, '--porcelain']);

    expect(out).toEqual([
      'iam-api=up',
      'programs-api=up',
      'provenance.iam-api=stale',
      `source.iam-api=${SET_ROSTERING}`,
      `source.programs-api=${CLONE_PROGRAM_HUB}`,
      'healthy=true',
      'provenanceOk=false',
      'crossSlotOk=true',
    ]);
  });
});
