/**
 * soa#605 step 1 — the pure `ss mesh diff` comparison (core/mesh-diff.ts).
 *
 * Every fixture is a small SYNTHETIC manifest written here by hand, with
 * made-up members (`example-*`) and service names already public in this
 * package. Covers: every bucket, the name table, aliases, the stack / outside
 * scope split, partial coverage (and the unknown bucket), jobs, identity
 * targets, the kind map, a wrong schema version, a schema_version 1
 * manifest (no coverage block → coverage unknown), and the gaps file's
 * known-not-described list (the known-local bucket, synthetic `example-*` ids).
 */

import { describe, expect, it } from 'vitest';
import { manifestJobSource } from '../jobs.js';
import { manifest } from '../manifest/index.js';
import {
  MESH_DIFF_REPORT_VERSION,
  SS_TO_MESH_NAMES,
  compatibleSsKinds,
  coverageLine,
  diffMesh,
  gapsLine,
  mapNames,
  parseMeshGaps,
  parseMeshManifest,
  renderMeshDiff,
  ssMeshDiffLists,
  summaryLine,
} from '../mesh-diff.js';
import type { MeshDiffLists, MeshGapsInfo, MeshManifestView } from '../mesh-diff.js';
import { IDENTITY_TARGETS, UNORDERED_LINKS, manifestLinkSource } from '../service-identity.js';

const SHA = 'a'.repeat(40);

type Raw = Record<string, unknown>;

function member(id: string, repo: string, extra: Raw = {}): Raw {
  return { id, also_known_as: [], kind: 'service', repo: `example-org/${repo}`, ...extra };
}

function link(from: string, to: string, kind: string, signIn: string, extra: Raw = {}): Raw {
  return { from, to, kind, sign_in: signIn, ...extra };
}

/** A synthetic v2 manifest; repos `alpha` and `beta` read, complete. */
function v2(over: Raw = {}): Raw {
  return {
    schema_version: 2,
    generated_at: '2026-01-02T03:04:05Z',
    coverage: {
      state: 'complete',
      repos_absent: [],
      repos_out_of_step: [],
      repos_read: [
        { repo: 'example-org/alpha', commit: SHA },
        { repo: 'example-org/beta', commit: 'unpinned' },
      ],
    },
    inputs: [],
    members: [],
    links: [],
    browser_links: [],
    jobs: [],
    ...over,
  };
}

function parse(raw: Raw): MeshManifestView {
  const r = parseMeshManifest(JSON.stringify(raw));
  if (!r.ok) throw new Error(r.message);
  return r.manifest;
}

/** Synthetic ss lists over public service names, all in repos alpha / beta. */
function lists(over: Partial<MeshDiffLists> = {}): MeshDiffLists {
  return {
    services: [
      { id: 'iam-api', repo: 'alpha', isFrontend: false },
      { id: 'sessions-api', repo: 'beta', isFrontend: false },
      { id: 'programs-api', repo: 'beta', isFrontend: false },
    ],
    links: [],
    jobs: [],
    identityTargets: [],
    ...over,
  };
}

const MEMBERS = [member('iam-api', 'alpha'), member('sessions-api', 'beta'), member('programs-api', 'beta')];

describe('parseMeshManifest', () => {
  it('reads a v2 manifest (coverage, members, links, browser links, jobs)', () => {
    const m = parse(v2({ members: MEMBERS, links: [link('sessions-api', 'iam-api', 'call', 'none', { to_read: false })] }));
    expect(m.schemaVersion).toBe(2);
    expect(m.coverage?.state).toBe('complete');
    expect(m.coverage?.repos_read.map((r) => r.repo)).toEqual(['example-org/alpha', 'example-org/beta']);
    expect(m.links[0]).toMatchObject({ from: 'sessions-api', to: 'iam-api', kind: 'call', sign_in: 'none', to_read: false });
  });

  it('refuses a wrong schema_version (missing, 0, a string) as `schema`', () => {
    for (const v of [undefined, 0, '2', 1.5]) {
      const r = parseMeshManifest(JSON.stringify({ ...v2(), schema_version: v }));
      expect(r).toMatchObject({ ok: false, problem: 'schema' });
    }
  });

  it('refuses non-JSON and non-objects as `unreadable`; a non-array list as `schema`', () => {
    expect(parseMeshManifest('{not json')).toMatchObject({ ok: false, problem: 'unreadable' });
    expect(parseMeshManifest('[1,2]')).toMatchObject({ ok: false, problem: 'unreadable' });
    expect(parseMeshManifest(JSON.stringify(v2({ links: {} })))).toMatchObject({ ok: false, problem: 'schema' });
  });

  it('accepts a later schema_version and ignores keys it does not know', () => {
    const m = parse({ ...v2({ members: MEMBERS }), schema_version: 3, something_new: [1] });
    expect(m.schemaVersion).toBe(3);
    expect(m.members).toHaveLength(3);
  });
});

describe('names', () => {
  it('the table is seeded with the four known differences', () => {
    expect(SS_TO_MESH_NAMES).toEqual({ 'connect-api': 'connectv3-api', 'connect-web': 'connectv3-web', 'rtsm-api': 'rtsm', vishnu: 'vishnu-api' });
  });

  it('resolves by the table, by the same name, by alias; reports an unmapped name instead of guessing', () => {
    const members = parse(
      v2({
        members: [
          member('connectv3-api', 'alpha'),
          member('iam-api', 'alpha'),
          member('example-sessions', 'beta', { also_known_as: ['sessions-api'] }),
          member('rtsm-v2', 'beta', { also_known_as: ['rtsm'] }),
          member('vishnu-api-next', 'beta'),
        ],
      }),
    ).members;
    expect(mapNames(['connect-api', 'iam-api', 'sessions-api', 'rtsm-api', 'vishnu'], members)).toEqual([
      { ss: 'connect-api', member: 'connectv3-api', via: 'table' },
      { ss: 'iam-api', member: 'iam-api', via: 'same' },
      { ss: 'sessions-api', member: 'example-sessions', via: 'alias' },
      // the table names `rtsm`, which is an alias of rtsm-v2
      { ss: 'rtsm-api', member: 'rtsm-v2', via: 'alias' },
      // `vishnu-api-next` is NOT guessed
      { ss: 'vishnu', member: null, via: null },
    ]);
  });
});

describe('compatibleSsKinds (the explicit kind map)', () => {
  const l = (kind: string, sign_in: string) => ({ from: 'a', to: 'b', kind, sign_in });
  it('maps manifest kinds and sign-in to ss kinds', () => {
    expect(compatibleSsKinds(l('call', 'service-token'))).toEqual(['s2s']);
    expect(compatibleSsKinds(l('call', 'none'))).toEqual(['url']);
    expect(compatibleSsKinds(l('call', 'user-cookie'))).toEqual(['url']);
    expect(compatibleSsKinds(l('call', 'service-identity-possible'))).toEqual(['s2s', 'url']);
    expect(compatibleSsKinds(l('invoke', 'unknown'))).toEqual(['s2s', 'url']);
    expect(compatibleSsKinds(l('token-mint', 'none'))).toEqual(['s2s', 'url']);
    expect(compatibleSsKinds(l('event', 'none'))).toEqual(['event']);
    expect(compatibleSsKinds(l('browser', 'user-cookie'), true)).toEqual(['browser']);
  });
});

describe('diffMesh — buckets', () => {
  it('match / ss-only / manifest-only / kind-mismatch for links, each item in exactly one bucket', () => {
    const m = parse(
      v2({
        members: MEMBERS,
        links: [
          link('sessions-api', 'iam-api', 'call', 'none'), // match (url)
          link('programs-api', 'iam-api', 'call', 'user-cookie'), // kind mismatch (ss says s2s)
          link('iam-api', 'programs-api', 'call', 'none'), // manifest-only, within the stack
        ],
      }),
    );
    const r = diffMesh(
      lists({
        links: [
          { caller: 'sessions-api', callee: 'iam-api', kind: 'url', origin: 'dependsOn' },
          { caller: 'programs-api', callee: 'iam-api', kind: 's2s', origin: 'dependsOn' },
          { caller: 'sessions-api', callee: 'programs-api', kind: 'url', origin: 'unordered' }, // ss-only
        ],
      }),
      m,
    );
    expect(r.links.map((x) => [x.caller, x.callee, x.bucket, x.scope])).toEqual([
      ['sessions-api', 'iam-api', 'match', 'stack'],
      ['programs-api', 'iam-api', 'kind-mismatch', 'stack'],
      ['sessions-api', 'programs-api', 'ss-only', 'stack'],
      ['iam-api', 'programs-api', 'manifest-only', 'stack'],
    ]);
    expect(r.links[1]!.manifest).toEqual([{ from: 'programs-api', to: 'iam-api', kind: 'call', signIn: 'user-cookie', list: 'links' }]);
    expect(r.links[2]!.ss).toEqual({ kind: 'url', origin: 'unordered' });
    expect(r.drift).toBe(true);
  });

  it('events are compared consumer → publisher (the manifest runs publisher → consumer); a different family is a kind mismatch', () => {
    const m = parse(
      v2({
        members: MEMBERS,
        links: [
          link('programs-api', 'sessions-api', 'event', 'none', { via: { event: 'example.thing.created' } }),
          link('iam-api', 'sessions-api', 'event', 'none', { via: { event: 'example.user.created' } }),
        ],
      }),
    );
    const r = diffMesh(
      lists({
        links: [
          { caller: 'sessions-api', callee: 'programs-api', kind: 'event', origin: 'dependsOn' },
          { caller: 'sessions-api', callee: 'iam-api', kind: 'url', origin: 'dependsOn' },
        ],
      }),
      m,
    );
    expect(r.links.map((x) => x.bucket)).toEqual(['match', 'kind-mismatch']);
    expect(r.links[0]!.manifest![0]!.event).toBe('example.thing.created');
  });

  it('browser links come from browser_links', () => {
    const m = parse(
      v2({
        members: [...MEMBERS, member('example-web', 'alpha', { kind: 'web' })],
        browser_links: [link('example-web', 'iam-api', 'browser', 'user-cookie')],
      }),
    );
    const r = diffMesh(
      lists({
        services: [...lists().services, { id: 'example-web', repo: 'alpha', isFrontend: true }],
        links: [{ caller: 'example-web', callee: 'iam-api', kind: 'browser', origin: 'dependsOn' }],
      }),
      m,
    );
    expect(r.links).toEqual([expect.objectContaining({ bucket: 'match', manifest: [expect.objectContaining({ list: 'browser_links' })] })]);
    expect(r.services.find((s) => s.ss === 'example-web')).toMatchObject({ bucket: 'match', ssKind: 'frontend', memberKind: 'web' });
  });

  it('services: a frontend/backend disagreement is a kind mismatch; an unmapped ss service is ss-only', () => {
    const m = parse(v2({ members: [member('iam-api', 'alpha', { kind: 'web' }), member('sessions-api', 'beta')] }));
    const r = diffMesh(lists(), m);
    expect(r.services.map((s) => [s.ss, s.bucket])).toEqual([
      ['iam-api', 'kind-mismatch'],
      ['sessions-api', 'match'],
      ['programs-api', 'ss-only'],
    ]);
    expect(r.names.find((n) => n.ss === 'programs-api')).toEqual({ ss: 'programs-api', member: null, via: null });
  });

  it('a pair with several manifest links of one family matches when any fits the ss kind', () => {
    const m = parse(v2({ members: MEMBERS, links: [link('programs-api', 'iam-api', 'token-mint', 'service-token'), link('programs-api', 'iam-api', 'verifies-keyset', 'none')] }));
    const r = diffMesh(lists({ links: [{ caller: 'programs-api', callee: 'iam-api', kind: 's2s', origin: 'dependsOn' }] }), m);
    expect(r.links).toHaveLength(1);
    expect(r.links[0]).toMatchObject({ bucket: 'match' });
    expect(r.links[0]!.manifest).toHaveLength(2);
  });

  it('no differences ⇒ no drift', () => {
    const m = parse(v2({ members: MEMBERS, links: [link('sessions-api', 'iam-api', 'call', 'none')] }));
    const r = diffMesh(lists({ links: [{ caller: 'sessions-api', callee: 'iam-api', kind: 'url', origin: 'dependsOn' }] }), m);
    expect(r.drift).toBe(false);
    expect(r.summary).toEqual({ match: 4, 'ss-only': 0, 'manifest-only': 0, 'kind-mismatch': 0, unknown: 0, outside: 0, 'known-local': 0 });
    expect(renderMeshDiff(r).at(-1)).toBe('no within-stack drift');
  });
});

describe('diffMesh — aliases and the name table in links and jobs', () => {
  it('a link end named by alias and an ss name mapped by the table both line up', () => {
    const m = parse(
      v2({
        members: [member('iam-api', 'alpha', { also_known_as: ['iam'] }), member('connectv3-api', 'beta')],
        links: [link('connectv3-api', 'iam', 'call', 'none')],
        jobs: [{ member: 'connectv3-api', id: 'example-nightly', kind: 'scheduled' }],
      }),
    );
    const r = diffMesh(
      lists({
        services: [
          { id: 'iam-api', repo: 'alpha', isFrontend: false },
          { id: 'connect-api', repo: 'beta', isFrontend: false },
        ],
        links: [{ caller: 'connect-api', callee: 'iam-api', kind: 'url', origin: 'dependsOn' }],
        jobs: [{ service: 'connect-api', id: 'example-nightly' }],
      }),
      m,
    );
    expect(r.links.map((x) => x.bucket)).toEqual(['match']);
    expect(r.jobs).toEqual([{ bucket: 'match', scope: 'stack', service: 'connect-api', id: 'example-nightly', member: 'connectv3-api', kind: 'scheduled' }]);
  });
});

describe('diffMesh — scope', () => {
  it('manifest-only items with an end ss does not run are `outside`, counted apart, and collapsed unless --all', () => {
    const m = parse(
      v2({
        members: [...MEMBERS, member('example-worker', 'beta', { kind: 'worker' })],
        links: [link('example-worker', 'iam-api', 'call', 'service-token'), link('iam-api', 'sessions-api', 'call', 'none')],
        jobs: [{ member: 'example-worker', id: 'example-job', kind: 'one-shot' }],
      }),
    );
    const r = diffMesh(lists(), m);
    expect(r.services.find((s) => s.member === 'example-worker')).toMatchObject({ bucket: 'manifest-only', scope: 'outside' });
    expect(r.links.map((x) => [x.caller, x.bucket, x.scope])).toEqual([
      ['example-worker', 'manifest-only', 'outside'],
      ['iam-api', 'manifest-only', 'stack'],
    ]);
    expect(r.jobs[0]).toMatchObject({ bucket: 'manifest-only', scope: 'outside' });
    // iam-api is the callee of a service-token call in the manifest, not an ss identity target: manifest-only in the stack
    expect(r.identityTargets).toEqual([{ bucket: 'manifest-only', scope: 'stack', callee: 'iam-api', member: 'iam-api' }]);
    expect(r.summary).toMatchObject({ 'manifest-only': 2, outside: 3 });
    const text = renderMeshDiff(r).join('\n');
    expect(text).toContain('outside the stack: 3 manifest-only item(s) not listed (--all to list)');
    expect(text).not.toContain('example-worker');
    const all = renderMeshDiff(r, { all: true }).join('\n');
    expect(all).toContain('manifest-only, outside the stack (informational):');
    expect(all).toContain('example-worker -> iam-api');
    expect(all).toContain('match:');
  });
});

describe('diffMesh — jobs', () => {
  it('match, ss-only and manifest-only (within the stack)', () => {
    const job = (memberId: string, id: string) => ({ member: memberId, id, kind: 'scheduled' });
    const m = parse(v2({ members: MEMBERS, jobs: [job('sessions-api', 'example-sweep'), job('programs-api', 'example-backfill')] }));
    const r = diffMesh(
      lists({
        jobs: [
          { service: 'sessions-api', id: 'example-sweep' },
          { service: 'sessions-api', id: 'example-audit' },
        ],
      }),
      m,
    );
    expect(r.jobs.map((j) => [j.service, j.id, j.bucket, j.scope])).toEqual([
      ['sessions-api', 'example-sweep', 'match', 'stack'],
      ['sessions-api', 'example-audit', 'ss-only', 'stack'],
      ['programs-api', 'example-backfill', 'manifest-only', 'stack'],
    ]);
  });
});

describe('diffMesh — identity targets', () => {
  it('ss IDENTITY_TARGETS keys vs the callees of service-token calls', () => {
    const m = parse(v2({ members: MEMBERS, links: [link('sessions-api', 'programs-api', 'call', 'service-token')] }));
    const r = diffMesh(lists({ identityTargets: ['programs-api', 'sessions-api'] }), m);
    expect(r.identityTargets.map((t) => [t.callee, t.bucket])).toEqual([
      ['programs-api', 'match'],
      ['sessions-api', 'ss-only'],
    ]);
  });
});

describe('diffMesh — coverage', () => {
  const partial = (): Raw =>
    v2({
      coverage: {
        state: 'partial',
        repos_absent: ['example-org/beta'],
        repos_out_of_step: ['example-org/gamma'],
        repos_read: [
          { repo: 'example-org/alpha', commit: SHA },
          { repo: 'example-org/gamma', commit: 'unpinned' },
        ],
      },
      members: [member('iam-api', 'alpha')],
    });

  it('partial: ss-only items whose side lives in an unread repository are unknown, never drift; the first line says so', () => {
    const r = diffMesh(
      lists({
        services: [...lists().services, { id: 'example-api', repo: 'gamma', isFrontend: false }, { id: 'example-other', repo: 'alpha', isFrontend: false }],
        links: [
          { caller: 'sessions-api', callee: 'iam-api', kind: 'url', origin: 'dependsOn' },
          { caller: 'example-other', callee: 'iam-api', kind: 'url', origin: 'dependsOn' },
        ],
        jobs: [{ service: 'programs-api', id: 'example-job' }],
        identityTargets: ['sessions-api'],
      }),
      parse(partial()),
    );
    expect(r.coverage).toEqual({ state: 'partial', absent: ['beta'], outOfStep: ['gamma'], read: ['alpha', 'gamma'] });
    expect(r.services.map((s) => [s.ss, s.bucket, s.repo])).toEqual([
      ['iam-api', 'match', undefined],
      ['sessions-api', 'unknown', 'beta'],
      ['programs-api', 'unknown', 'beta'],
      ['example-api', 'unknown', 'gamma'], // out of step counts as not read
      ['example-other', 'ss-only', undefined], // alpha WAS read: real drift
    ]);
    expect(r.links.map((x) => [x.caller, x.bucket, x.repo])).toEqual([
      ['sessions-api', 'unknown', 'beta'],
      ['example-other', 'ss-only', undefined],
    ]);
    expect(r.jobs[0]).toMatchObject({ bucket: 'unknown', repo: 'beta' });
    expect(r.identityTargets[0]).toMatchObject({ bucket: 'unknown', repo: 'beta' });
    expect(r.summary.unknown).toBe(6);
    const lines = renderMeshDiff(r);
    expect(lines[0]).toBe(
      'mesh manifest is PARTIAL: 1 repository absent, 1 out of step; absent: beta; out of step: gamma — ss-only items from those repositories are reported as unknown, not drift',
    );
    expect(lines.join('\n')).toContain('unknown (repository not read — not drift):');
  });

  it('unknown items alone are not drift', () => {
    const r = diffMesh(lists({ services: [{ id: 'sessions-api', repo: 'beta', isFrontend: false }] }), parse(partial()));
    expect(r.summary).toMatchObject({ unknown: 1, 'ss-only': 0 });
    expect(r.summary.outside).toBe(1); // iam-api member: ss does not list it here
    expect(r.drift).toBe(false);
  });

  it('complete: the first line says complete', () => {
    const r = diffMesh(lists(), parse(v2({ members: MEMBERS })));
    expect(coverageLine(r)).toBe('mesh manifest coverage: complete (2 repositories read)');
    expect(summaryLine(r)).toBe(
      'mesh diff: 3 match, 0 ss-only, 0 manifest-only in the stack, 0 kind mismatch, 0 unknown (repository not read); 0 manifest-only outside the stack',
    );
  });

  it('schema_version 1 (no coverage block): coverage unknown, said so; repositories read = those its inputs and members name', () => {
    const raw = v2({ members: [member('iam-api', 'alpha')], inputs: [{ repo: 'example-org/delta' }] });
    delete raw.coverage;
    raw.schema_version = 1;
    const r = diffMesh(lists(), parse(raw));
    expect(r.manifest.schemaVersion).toBe(1);
    expect(r.coverage).toEqual({ state: 'unknown', absent: [], outOfStep: [], read: ['alpha', 'delta'] });
    expect(r.services.map((s) => s.bucket)).toEqual(['match', 'unknown', 'unknown']);
    expect(coverageLine(r)).toBe('mesh manifest coverage is UNKNOWN (schema_version 1, no coverage block) — not read as complete; repositories it names: alpha, delta');
  });
});

describe('ssMeshDiffLists — read through the seams, changes nothing', () => {
  it('reads every service, every link-seam link (UNORDERED_LINKS tagged), every job and identity target', () => {
    const before = JSON.stringify(manifest);
    const l = ssMeshDiffLists({
      manifest,
      links: manifestLinkSource(manifest),
      unordered: UNORDERED_LINKS,
      jobs: manifestJobSource(manifest),
      identityTargets: Object.keys(IDENTITY_TARGETS),
      repoName: (r) => r.toLowerCase(),
    });
    expect(l.services.map((s) => s.id)).toEqual(Object.keys(manifest.services));
    expect(l.links).toHaveLength(manifestLinkSource(manifest).links.length);
    expect(l.links.filter((x) => x.origin === 'unordered')).toHaveLength(UNORDERED_LINKS.length);
    expect(l.jobs).toHaveLength((manifest.jobs ?? []).length);
    expect(l.identityTargets).toEqual(Object.keys(IDENTITY_TARGETS));
    expect(JSON.stringify(manifest)).toBe(before);
  });

  it('the report carries its own version', () => {
    expect(diffMesh(lists(), parse(v2())).version).toBe(MESH_DIFF_REPORT_VERSION);
  });
});

// ── review follow-ups (PR#612): each test failed before its fix or kills a surviving mutation ──

describe('diffMesh — identity targets follow the kind map', () => {
  it('a call the kind map counts as s2s (service-identity-possible, unknown) matches an identity target; the s2s link matches too', () => {
    for (const signIn of ['service-identity-possible', 'unknown']) {
      const m = parse(v2({ members: MEMBERS, links: [link('sessions-api', 'programs-api', 'call', signIn)] }));
      const r = diffMesh(lists({ links: [{ caller: 'sessions-api', callee: 'programs-api', kind: 's2s', origin: 'dependsOn' }], identityTargets: ['programs-api'] }), m);
      expect(r.links.map((x) => x.bucket)).toEqual(['match']);
      expect(r.identityTargets).toEqual([{ bucket: 'match', scope: 'stack', callee: 'programs-api', member: 'programs-api' }]);
      expect(r.drift).toBe(false);
    }
  });

  it('only a definite service-token call makes a manifest-only identity callee; a possible one does not', () => {
    const m = parse(v2({ members: MEMBERS, links: [link('sessions-api', 'programs-api', 'call', 'service-identity-possible'), link('sessions-api', 'iam-api', 'call', 'service-token')] }));
    const r = diffMesh(lists(), m);
    expect(r.identityTargets).toEqual([{ bucket: 'manifest-only', scope: 'stack', callee: 'iam-api', member: 'iam-api' }]);
  });

  it('an event link is never an identity call, whatever its sign_in (M20)', () => {
    const m = parse(v2({ members: MEMBERS, links: [link('programs-api', 'sessions-api', 'event', 'service-token')] }));
    const r = diffMesh(lists({ identityTargets: ['sessions-api'] }), m);
    expect(r.identityTargets).toEqual([{ bucket: 'ss-only', scope: 'stack', callee: 'sessions-api', member: 'sessions-api' }]);
  });
});

describe('diffMesh — link pairing does not depend on list order', () => {
  // ss: url and event sessions-api -> programs-api; the manifest has only the event (programs-api publishes)
  const m = (): MeshManifestView => parse(v2({ members: MEMBERS, links: [link('programs-api', 'sessions-api', 'event', 'none', { via: { event: 'example.thing.created' } })] }));
  const url = { caller: 'sessions-api', callee: 'programs-api', kind: 'url', origin: 'dependsOn' } as const;
  const event = { caller: 'sessions-api', callee: 'programs-api', kind: 'event', origin: 'unordered' } as const;

  it('the event matches its event whichever comes first; the url is ss-only', () => {
    for (const order of [
      [url, event],
      [event, url],
    ]) {
      const r = diffMesh(lists({ links: order }), m());
      const byKind = Object.fromEntries(r.links.map((x) => [x.ss!.kind, x.bucket]));
      expect(byKind).toEqual({ url: 'ss-only', event: 'match' });
      expect(r.links.map((x) => x.ss!.kind)).toEqual(order.map((x) => x.kind)); // report keeps ss order
    }
  });

  it('a link takes only its own family when one exists; the other family stays manifest-only (M11)', () => {
    const mm = parse(v2({ members: MEMBERS, links: [link('sessions-api', 'programs-api', 'call', 'none'), link('programs-api', 'sessions-api', 'event', 'none')] }));
    const r = diffMesh(lists({ links: [url] }), mm);
    expect(r.links.map((x) => [x.bucket, x.manifest?.map((e) => e.kind)])).toEqual([
      ['match', ['call']],
      ['manifest-only', ['event']],
    ]);
  });

  it('with no entry of its own family, a link takes another family as a kind mismatch', () => {
    const r = diffMesh(lists({ links: [url] }), m());
    expect(r.links.map((x) => x.bucket)).toEqual(['kind-mismatch']);
  });
});

describe('diffMesh — duplicate ss entries count once', () => {
  it('a link or job listed twice in ss is one item, not a second ss-only', () => {
    const m = parse(v2({ members: MEMBERS, links: [link('sessions-api', 'iam-api', 'call', 'none')], jobs: [{ member: 'sessions-api', id: 'example-sweep', kind: 'scheduled' }] }));
    const l = { caller: 'sessions-api', callee: 'iam-api', kind: 'url', origin: 'dependsOn' } as const;
    const r = diffMesh(lists({ links: [l, { ...l, origin: 'unordered' }], jobs: [{ service: 'sessions-api', id: 'example-sweep' }, { service: 'sessions-api', id: 'example-sweep' }], identityTargets: ['iam-api', 'iam-api'] }), m);
    expect(r.links.map((x) => x.bucket)).toEqual(['match']);
    expect(r.jobs.map((x) => x.bucket)).toEqual(['match']);
    expect(r.identityTargets).toHaveLength(1);
    expect(r.summary['ss-only']).toBe(1); // the one identity target, which no service-token call reaches
  });
});

describe('surviving mutations from the PR#612 review', () => {
  it('M6: a worker or lambda member is a backend, not a frontend', () => {
    const m = parse(v2({ members: [member('iam-api', 'alpha', { kind: 'worker' }), member('sessions-api', 'beta', { kind: 'lambda' }), member('programs-api', 'beta')] }));
    expect(diffMesh(lists(), m).services.map((s) => s.bucket)).toEqual(['match', 'match', 'match']);
  });

  it('M9: verifies-keyset fits s2s or url, whatever the sign_in', () => {
    expect(compatibleSsKinds({ from: 'a', to: 'b', kind: 'verifies-keyset', sign_in: 'none' })).toEqual(['s2s', 'url']);
    const m = parse(v2({ members: MEMBERS, links: [link('programs-api', 'iam-api', 'verifies-keyset', 'none')] }));
    expect(diffMesh(lists({ links: [{ caller: 'programs-api', callee: 'iam-api', kind: 's2s', origin: 'dependsOn' }] }), m).links[0]!.bucket).toBe('match');
  });

  it('M10: a coverage state other than complete / partial is unknown, never complete', () => {
    const raw = v2({ members: MEMBERS });
    (raw.coverage as Raw).state = 'something-new';
    const r = diffMesh(lists(), parse(raw));
    expect(r.coverage.state).toBe('unknown');
    expect(coverageLine(r)).toMatch(/^mesh manifest coverage is UNKNOWN/);
  });

  it('M18: a peer-not-read link carries toRead: false into the report and the text', () => {
    const m = parse(v2({ members: MEMBERS, links: [link('sessions-api', 'iam-api', 'call', 'none', { to_read: false })] }));
    const r = diffMesh(lists(), m);
    expect(r.links[0]!.manifest![0]).toMatchObject({ toRead: false });
    expect(renderMeshDiff(r).join('\n')).toContain('manifest call/none (peer not read)');
  });

  it('M19: an ss-only link is unknown when only its CALLEE lives in an unread repository', () => {
    const raw = v2({
      coverage: { state: 'partial', repos_absent: ['example-org/beta'], repos_out_of_step: [], repos_read: [{ repo: 'example-org/alpha', commit: SHA }] },
      members: [member('iam-api', 'alpha')],
    });
    const r = diffMesh(lists({ links: [{ caller: 'iam-api', callee: 'sessions-api', kind: 'url', origin: 'dependsOn' }] }), parse(raw));
    expect(r.links[0]).toMatchObject({ bucket: 'unknown', repo: 'beta' });
  });
});

// ── the gaps file (known-local) ─────────────────────────────────────────────

/** A synthetic gaps file: a `known_not_described` list of `{ id, why, referenced_by }` entries. */
function gapsBody(ids: string[], extra: Raw = {}): string {
  return JSON.stringify({ schema_version: 1, known_not_described: ids.map((id) => ({ id, why: 'runs only locally', referenced_by: [] })), ...extra });
}

function gapsOf(ids: string[]): MeshGapsInfo {
  return parseMeshGaps(gapsBody(ids), '/x/mesh-gaps.json');
}

/** ss lists with local-only extras the manifest does not describe: two services, a link between them, a job, an identity target. */
function localLists(): MeshDiffLists {
  return lists({
    services: [...lists().services, { id: 'example-mock-signer', repo: 'alpha', isFrontend: false }, { id: 'example-practice-api', repo: 'beta', isFrontend: false }],
    links: [
      { caller: 'sessions-api', callee: 'iam-api', kind: 'url', origin: 'dependsOn' },
      { caller: 'example-practice-api', callee: 'example-mock-signer', kind: 's2s', origin: 'dependsOn' },
      { caller: 'sessions-api', callee: 'example-practice-api', kind: 'url', origin: 'unordered' },
    ],
    jobs: [{ service: 'example-practice-api', id: 'nightly' }],
    identityTargets: ['example-mock-signer'],
  });
}

const LOCAL_MANIFEST = v2({ members: MEMBERS, links: [link('sessions-api', 'iam-api', 'call', 'none')] });

describe('parseMeshGaps', () => {
  it('reads the known_not_described ids (deduplicated, sorted); entries without a string id are dropped', () => {
    const body = JSON.stringify({ known_not_described: [{ id: 'b-x' }, { id: 'a-y', why: 'w', referenced_by: ['c'] }, { id: 'b-x' }, { why: 'no id' }, 'bare', { id: 7 }], other: [] });
    expect(parseMeshGaps(body, '/p')).toEqual({ state: 'read', path: '/p', known: ['a-y', 'b-x'] });
  });

  it('a file without known_not_described is read with no known items', () => {
    expect(parseMeshGaps(JSON.stringify({ schema_version: 1, skipped: [] }))).toEqual({ state: 'read', path: null, known: [] });
  });

  it('malformed: not JSON, not an object, or known_not_described not a list — never throws', () => {
    expect(parseMeshGaps('{nope')).toMatchObject({ state: 'malformed', known: [], message: expect.stringMatching(/^not JSON/) });
    expect(parseMeshGaps('[1]')).toMatchObject({ state: 'malformed', known: [], message: 'not a JSON object' });
    expect(parseMeshGaps(JSON.stringify({ known_not_described: { id: 'x' } }))).toMatchObject({ state: 'malformed', known: [], message: 'known_not_described is not an array' });
  });
});

describe('diffMesh — known-local (the gaps file)', () => {
  it('without a gaps file the local-only items are ss-only drift, and the report says the file was not found', () => {
    const r = diffMesh(localLists(), parse(LOCAL_MANIFEST));
    expect(r.summary).toMatchObject({ 'ss-only': 6, 'known-local': 0 });
    expect(r.drift).toBe(true);
    expect(r.gaps).toEqual({ state: 'absent', path: null, known: [] });
    expect(renderMeshDiff(r)).toContain('gaps file not found — local-only items the manifest knows of may show as ss-only drift');
  });

  it('every ss-only item the gaps file names (a link by either end) is known-local, and that is not drift', () => {
    const r = diffMesh(localLists(), parse(LOCAL_MANIFEST), { gaps: gapsOf(['example-mock-signer', 'example-practice-api']) });
    expect(r.services.filter((x) => x.bucket === 'known-local').map((x) => x.ss)).toEqual(['example-mock-signer', 'example-practice-api']);
    expect(r.links.map((x) => [x.caller, x.callee, x.bucket])).toEqual([
      ['sessions-api', 'iam-api', 'match'],
      ['example-practice-api', 'example-mock-signer', 'known-local'],
      ['sessions-api', 'example-practice-api', 'known-local'],
    ]);
    expect(r.jobs[0]).toMatchObject({ service: 'example-practice-api', bucket: 'known-local' });
    expect(r.identityTargets[0]).toMatchObject({ callee: 'example-mock-signer', bucket: 'known-local' });
    expect(r.summary).toMatchObject({ 'ss-only': 0, 'known-local': 6 });
    expect(r.drift).toBe(false);
    expect(r.gaps).toEqual({ state: 'read', path: '/x/mesh-gaps.json', known: ['example-mock-signer', 'example-practice-api'] });
  });

  it('mixed: items the gaps file does not name stay ss-only drift', () => {
    const r = diffMesh(localLists(), parse(LOCAL_MANIFEST), { gaps: gapsOf(['example-mock-signer']) });
    expect(r.services.filter((x) => x.bucket === 'ss-only').map((x) => x.ss)).toEqual(['example-practice-api']);
    // the link between the two is known-local (one end is named); the one to the practice service alone is not
    expect(r.links.map((x) => x.bucket)).toEqual(['match', 'known-local', 'ss-only']);
    expect(r.jobs[0]!.bucket).toBe('ss-only');
    expect(r.identityTargets[0]!.bucket).toBe('known-local');
    expect(r.summary).toMatchObject({ 'ss-only': 3, 'known-local': 3 });
    expect(r.drift).toBe(true);
  });

  it('matches by the name AFTER the ss-to-manifest name map, not the ss name', () => {
    const l = lists({ services: [...lists().services, { id: 'rtsm-api', repo: 'beta', isFrontend: false }] });
    const m = parse(v2({ members: MEMBERS }));
    expect(diffMesh(l, m, { gaps: gapsOf([SS_TO_MESH_NAMES['rtsm-api']!]) }).services.at(-1)).toMatchObject({ ss: 'rtsm-api', bucket: 'known-local' });
    expect(diffMesh(l, m, { gaps: gapsOf(['rtsm-api']) }).services.at(-1)).toMatchObject({ ss: 'rtsm-api', bucket: 'ss-only' });
    // a custom table is honoured the same way
    expect(diffMesh(l, m, { table: { 'rtsm-api': 'example-rt' }, gaps: gapsOf(['example-rt']) }).services.at(-1)).toMatchObject({ bucket: 'known-local' });
  });

  it('an item from a repository the manifest did not read stays unknown (coverage comes first)', () => {
    const raw = v2({
      coverage: { state: 'partial', repos_absent: ['example-org/beta'], repos_out_of_step: [], repos_read: [{ repo: 'example-org/alpha', commit: SHA }] },
      members: [member('iam-api', 'alpha')],
    });
    const r = diffMesh(localLists(), parse(raw), { gaps: gapsOf(['example-mock-signer', 'example-practice-api']) });
    expect(r.services.find((x) => x.ss === 'example-practice-api')).toMatchObject({ bucket: 'unknown', repo: 'beta' });
    expect(r.services.find((x) => x.ss === 'example-mock-signer')).toMatchObject({ bucket: 'known-local' });
  });

  it('a manifest-side item is never known-local (the bucket only relabels ss-only)', () => {
    const r = diffMesh(lists(), parse(v2({ members: [...MEMBERS, member('example-mock-signer', 'alpha')] })), { gaps: gapsOf(['example-mock-signer']) });
    expect(r.services.at(-1)).toMatchObject({ member: 'example-mock-signer', bucket: 'manifest-only', scope: 'outside' });
    expect(r.summary['known-local']).toBe(0);
  });

  it('schema_version 1, 2 and 3 manifests all take the gaps file', () => {
    for (const version of [1, 2, 3]) {
      const raw: Raw = { ...LOCAL_MANIFEST, schema_version: version, ...(version === 3 ? { something_new: { a: 1 } } : {}) };
      if (version === 1) {
        delete raw.coverage;
        raw.inputs = [{ repo: 'example-org/alpha' }, { repo: 'example-org/beta' }];
      }
      const r = diffMesh(localLists(), parse(raw), { gaps: gapsOf(['example-mock-signer', 'example-practice-api']) });
      expect(r.manifest.schemaVersion).toBe(version);
      expect(r.summary).toMatchObject({ 'ss-only': 0, 'known-local': 6 });
      expect(r.drift).toBe(false);
    }
  });

  it('the human report: a count line by default, the list under --all; the gaps line only when the file was not used', () => {
    const r = diffMesh(localLists(), parse(LOCAL_MANIFEST), { gaps: gapsOf(['example-mock-signer', 'example-practice-api']) });
    const lines = renderMeshDiff(r);
    expect(gapsLine(r)).toBeNull();
    expect(lines).toContain('known-local: 6 item(s) the gaps file names as known, not described — not drift (--all to list)');
    expect(lines.join('\n')).not.toContain('known-local (the gaps file');
    expect(lines.at(-1)).toBe('no within-stack drift');
    const all = renderMeshDiff(r, { all: true }).join('\n');
    expect(all).toContain('known-local (the gaps file names it as known, not described — not drift):\n  service   example-mock-signer (maps to no member)');
    expect(all).toContain('  link      example-practice-api -> example-mock-signer: ss s2s');
    expect(all).toContain('  job       example-practice-api/nightly');
    expect(all).toContain('  identity  example-mock-signer');
    expect(all).not.toContain('known-local: 6 item(s)');

    const bad: MeshGapsInfo = { state: 'malformed', path: '/x/mesh-gaps.json', known: [], message: 'not a JSON object' };
    expect(gapsLine({ ...r, gaps: bad })).toBe('gaps file /x/mesh-gaps.json is malformed (not a JSON object), read as absent — local-only items the manifest knows of may show as ss-only drift');
  });
});
