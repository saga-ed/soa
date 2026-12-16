/**
 * The pure `ss mesh closure` walk (core/mesh-closure.ts) over SYNTHETIC
 * manifests written here by hand (made-up `example-*` members; the only real
 * names are the ones ss's name table already holds).
 *
 * Covers: forward calls; events followed backwards; a consumer pulling in a
 * publisher two hops away; conditional links skipped vs included; the browser
 * rule; --via (including a member on the path to the via system); --without with
 * a member reachable two ways (kept) vs one way (dropped); --isolate; cycles;
 * unknown targets and close matches; the name map both ways; schema versions 1
 * to 3; not-described peers and the gaps file; jobs and infrastructure; the
 * porcelain view; and the comparison footer against ss's own closure.
 */

import { describe, expect, it } from 'vitest';
import { closeMatches, edgeText, meshClosure, porcelainMeshClosure, renderMeshClosure, resolveTarget, startOrder } from '../mesh-closure.js';
import type { MeshClosureReport, NeedEdge, SsClosureSide } from '../mesh-closure.js';
import { parseMeshGaps, parseMeshManifest } from '../mesh-diff.js';
import type { MeshManifestView } from '../mesh-diff.js';

type Raw = Record<string, unknown>;

const SHA = 'c'.repeat(40);

const member = (id: string, kind = 'service', extra: Raw = {}): Raw => ({ id, also_known_as: [], kind, repo: 'example-org/alpha', ...extra });
const call = (from: string, to: string, extra: Raw = {}): Raw => ({ from, to, kind: 'call', sign_in: 'none', conditional: false, ...extra });
const event = (publisher: string, consumer: string, name: string, extra: Raw = {}): Raw => ({ from: publisher, to: consumer, kind: 'event', sign_in: 'none', via: { event: name }, conditional: false, ...extra });
const browser = (from: string, to: string, extra: Raw = {}): Raw => ({ from, to, kind: 'browser', sign_in: 'user-cookie', conditional: false, ...extra });

function raw(over: Raw = {}, version = 2): Raw {
  return {
    schema_version: version,
    generated_at: '2026-01-02T03:04:05Z',
    ...(version >= 2 ? { coverage: { state: 'complete', repos_absent: [], repos_out_of_step: [], repos_read: [{ repo: 'example-org/alpha', commit: SHA }] } } : {}),
    inputs: [{ repo: 'example-org/alpha', sha: SHA }],
    members: [],
    links: [],
    browser_links: [],
    jobs: [],
    datastores: [],
    ...over,
  };
}

function view(over: Raw = {}, version = 2): MeshManifestView {
  const r = parseMeshManifest(JSON.stringify(raw(over, version)));
  if (!r.ok) throw new Error(r.message);
  return r.manifest;
}

function ok(m: MeshManifestView, targets: string[], opts: Parameters<typeof meshClosure>[2] = {}): MeshClosureReport {
  const r = meshClosure(m, targets, opts);
  if (!r.ok) throw new Error(r.message);
  return r.report;
}

const ids = (r: MeshClosureReport): string[] => r.members.map((x) => x.id).sort();
const why = (r: MeshClosureReport, id: string): string | undefined => {
  const w = r.members.find((x) => x.id === id)?.why;
  return w ? `${w.dependent}: ${w.text}` : undefined;
};

describe('edge rules', () => {
  it('follows service links forward: the caller needs the callee', () => {
    const m = view({ members: [member('example-api'), member('example-auth')], links: [call('example-api', 'example-auth')] });
    const r = ok(m, ['example-api']);
    expect(ids(r)).toEqual(['example-api', 'example-auth']);
    expect(why(r, 'example-auth')).toBe('example-api: calls it');
    expect(r.members.map((x) => x.id)).toEqual(['example-auth', 'example-api']); // dependencies first
    expect(ids(ok(m, ['example-auth']))).toEqual(['example-auth']); // never backwards
  });

  it('reads every known service-link kind forward, each with its own reason', () => {
    expect(['call', 'token-mint', 'verifies-keyset', 'invoke', 'unknown', 'something-new'].map((k) => edgeText(k))).toEqual([
      'calls it',
      'gets a service token from it',
      'fetches its signing keys',
      'invokes it',
      'names it in a setting (kind unknown)',
      'links to it (something-new)',
    ]);
    const m = view({
      members: [member('example-api'), member('example-auth'), member('example-fn', 'lambda'), member('example-keys')],
      links: [
        { ...call('example-api', 'example-auth'), kind: 'token-mint', sign_in: 'unknown' },
        { ...call('example-api', 'example-fn'), kind: 'invoke' },
        { ...call('example-api', 'example-keys'), kind: 'verifies-keyset' },
      ],
    });
    expect(ids(ok(m, ['example-api']))).toEqual(['example-api', 'example-auth', 'example-fn', 'example-keys']);
  });

  it('does NOT follow kind `unknown` or a kind ss does not know: lists each, with its kind', () => {
    const m = view({
      members: [member('example-api'), member('example-odd'), member('example-new'), member('example-auth')],
      links: [call('example-api', 'example-auth'), { ...call('example-api', 'example-odd'), kind: 'unknown' }, { ...call('example-api', 'example-new'), kind: 'something-new' }, { ...call('example-api', 'example-auth'), kind: 'unknown' }],
    });
    const r = ok(m, ['example-api']);
    expect(ids(r)).toEqual(['example-api', 'example-auth']);
    expect(r.skipped.map((s) => [s.peer, s.linkKind, s.reason, s.peerInClosure ?? false])).toEqual([
      ['example-odd', 'unknown', 'unknown-kind', false],
      ['example-new', 'something-new', 'unknown-kind', false],
      ['example-auth', 'unknown', 'unknown-kind', true],
    ]);
    const text = renderMeshClosure(r);
    expect(text).toContain('skipped: unknown link kind (not followed; only call, token-mint, verifies-keyset, invoke, event, browser are):');
    expect(text).toContain('  example-api -> example-odd: names it in a setting (kind unknown) [kind: unknown]');
    expect(text).toContain('  example-api -> example-new: links to it (something-new) [kind: something-new]');
    expect(text).toContain('  example-api -> example-auth: names it in a setting (kind unknown) [kind: unknown] (in the closure anyway)');
    expect(porcelainMeshClosure(r).unknown_kind_skipped).toBe(3);
  });

  it('skips a link whose envs lack dev and lists it; follows one with no envs field; --include-all-envs follows it', () => {
    const m = view({
      members: [member('example-api'), member('example-prod-only'), member('example-everywhere'), member('example-both'), member('example-dev-only')],
      links: [
        call('example-api', 'example-prod-only', { envs: ['prod'] }),
        call('example-api', 'example-everywhere'), // no envs field: present in every environment
        call('example-api', 'example-both', { envs: ['dev', 'prod'] }),
        call('example-api', 'example-dev-only', { envs: ['dev'] }),
      ],
    });
    const r = ok(m, ['example-api']);
    expect(ids(r)).toEqual(['example-api', 'example-both', 'example-dev-only', 'example-everywhere']);
    expect(r.skipped.map((s) => [s.peer, s.reason, s.envs])).toEqual([['example-prod-only', 'not-in-dev', ['prod']]]);
    expect(r.edges.find((e) => e.peer === 'example-everywhere')?.envs).toBeUndefined();
    const text = renderMeshClosure(r);
    expect(text).toContain("skipped: not in dev (the link's envs lack dev; --include-all-envs to follow):");
    expect(text).toContain('  example-api -> example-prod-only: calls it [envs: prod]');
    expect(porcelainMeshClosure(r).not_in_dev_skipped).toBe(1);
    const all = ok(m, ['example-api'], { includeAllEnvs: true });
    expect(ids(all)).toContain('example-prod-only');
    expect(all.skipped).toEqual([]);
    expect(all.options.includeAllEnvs).toBe(true);
    expect(renderMeshClosure(all)).toContain('links not in dev followed: 1 (--include-all-envs)');
    expect(renderMeshClosure(all)[0]).toContain('(links of every environment included)');
  });

  it('groups prod-only events per pair; --explain lists each', () => {
    const m = view({
      members: [member('example-api'), member('example-events')],
      links: [event('example-events', 'example-api', 'example.a.v1', { envs: ['prod'] }), event('example-events', 'example-api', 'example.b.v1', { envs: ['prod'] })],
    });
    const r = ok(m, ['example-api']);
    expect(renderMeshClosure(r)).toContain('  example-api -> example-events: consumes 2 events from it [envs: prod]');
    const ex = renderMeshClosure(r, { explain: true });
    expect(ex).toContain('  example-api -> example-events: consumes event example.a.v1 from it [envs: prod]');
    expect(ex).toContain('  example-api -> example-events: consumes event example.b.v1 from it [envs: prod]');
  });

  it('follows event links BACKWARDS: the consumer needs its publisher, not the other way round', () => {
    const m = view({ members: [member('example-api'), member('example-events')], links: [event('example-events', 'example-api', 'example.thing.created')] });
    const r = ok(m, ['example-api']);
    expect(ids(r)).toEqual(['example-api', 'example-events']);
    expect(why(r, 'example-events')).toBe('example-api: consumes event example.thing.created from it');
    expect(ids(ok(m, ['example-events']))).toEqual(['example-events']);
  });

  it('pulls in a publisher two hops away (a consumer of a consumer)', () => {
    const m = view({
      members: [member('example-api'), member('example-events'), member('example-hub')],
      links: [event('example-events', 'example-api', 'example.a.v1'), event('example-hub', 'example-events', 'example.b.v1')],
    });
    const r = ok(m, ['example-api']);
    expect(ids(r)).toEqual(['example-api', 'example-events', 'example-hub']);
    expect(why(r, 'example-hub')).toBe('example-events: consumes event example.b.v1 from it');
    expect(r.members.map((x) => x.id)).toEqual(['example-hub', 'example-events', 'example-api']);
  });

  it('skips a conditional link by default and lists it; --include-conditional follows it', () => {
    const m = view({
      members: [member('example-api'), member('example-reports'), member('example-auth')],
      links: [call('example-api', 'example-reports', { conditional: true }), call('example-api', 'example-auth'), call('example-api', 'example-auth', { kind: 'token-mint', conditional: true })],
    });
    const off = ok(m, ['example-api']);
    expect(ids(off)).toEqual(['example-api', 'example-auth']);
    expect(off.skipped.filter((s) => s.reason === 'conditional').map((s) => [s.peer, s.peerInClosure ?? false])).toEqual([
      ['example-reports', false],
      ['example-auth', true],
    ]);
    const text = renderMeshClosure(off).join('\n');
    expect(text).toContain('skipped conditional links (exist only when a setting is on; --include-conditional to follow):');
    expect(text).toContain('  example-api -> example-reports: calls it [conditional]');
    expect(text).toContain('  example-api -> example-auth: gets a service token from it [conditional] (in the closure anyway)');
    const on = ok(m, ['example-api'], { includeConditional: true });
    expect(ids(on)).toEqual(['example-api', 'example-auth', 'example-reports']);
    expect(on.skipped).toEqual([]);
    expect(renderMeshClosure(on)[0]).toContain('(conditional links included)');
  });

  it('groups many conditional events between the same two members into one line (all kept in JSON and --explain)', () => {
    const m = view({
      members: [member('example-api'), member('example-events')],
      links: [event('example-events', 'example-api', 'example.a.v1', { conditional: true }), event('example-events', 'example-api', 'example.b.v1', { conditional: true })],
    });
    const r = ok(m, ['example-api']);
    expect(r.skipped).toHaveLength(2);
    expect(renderMeshClosure(r)).toContain('  example-api -> example-events: consumes 2 events from it [conditional]');
    expect(renderMeshClosure(r, { explain: true })).toContain('  example-api -> example-events: consumes event example.b.v1 from it [conditional]');
  });

  it('browser rule: followed out of a front-end target and pages its browser reaches; not out of a front end a service pulled in; --no-browser turns it off', () => {
    const m = view({
      members: [member('example-web', 'web'), member('example-login', 'web'), member('example-api'), member('example-auth')],
      links: [call('example-api', 'example-login')],
      browser_links: [browser('example-web', 'example-api'), browser('example-web', 'example-login'), browser('example-login', 'example-auth')],
    });
    const web = ok(m, ['example-web']);
    expect(ids(web)).toEqual(['example-api', 'example-auth', 'example-login', 'example-web']);
    expect(why(web, 'example-auth')).toBe('example-login: its browser calls it');
    // a backend target: the front end it names is in the closure, but its browser links are not followed
    const api = ok(m, ['example-api']);
    expect(ids(api)).toEqual(['example-api', 'example-login']);
    expect(api.skipped.map((s) => [s.dependent, s.peer, s.reason])).toEqual([['example-login', 'example-auth', 'browser-rule']]);
    expect(renderMeshClosure(api).join('\n')).toContain('browser links not followed: 1');
    expect(ids(ok(m, ['example-web'], { browser: false }))).toEqual(['example-web']);
  });

  it('lists a peer no member describes (never added), marking the ones the gaps file knows', () => {
    const m = view({ members: [member('example-api')], links: [call('example-api', 'example-local-only'), call('example-api', 'example-mystery')] });
    const gaps = parseMeshGaps(JSON.stringify({ known_not_described: [{ id: 'example-local-only', why: 'runs only locally' }] }), 'g.json');
    const r = ok(m, ['example-api'], { gaps });
    expect(ids(r)).toEqual(['example-api']);
    expect(r.skipped.map((s) => [s.peer, s.reason, s.knownLocal])).toEqual([
      ['example-local-only', 'not-described', true],
      ['example-mystery', 'not-described', false],
    ]);
    const text = renderMeshClosure(r);
    expect(text).toContain('  example-api -> example-local-only: calls it (gaps: known, not described)');
    expect(text).toContain('  example-api -> example-mystery: calls it');
  });
});

describe('cuts', () => {
  // A branching front end: whose browser reaches several backends; one of them (example-api)
  // carries the path we care about, and the front end also reaches it through a backend-for-frontend.
  const branching = view({
    members: [member('example-web', 'web'), member('example-bff'), member('example-api'), member('example-auth'), member('example-events'), member('example-reports'), member('example-store-api')],
    links: [call('example-bff', 'example-api'), call('example-api', 'example-auth'), event('example-events', 'example-api', 'example.ping.v1'), call('example-reports', 'example-auth')],
    browser_links: [browser('example-web', 'example-bff'), browser('example-web', 'example-reports'), browser('example-web', 'example-store-api'), browser('example-web', 'example-auth')],
  });

  it('--via keeps targets, the via system, members on a path to it and everything it needs; drops and lists the rest', () => {
    const full = ok(branching, ['example-web']);
    expect(ids(full)).toHaveLength(7);
    const r = ok(branching, ['example-web'], { via: ['example-api'] });
    expect(ids(r)).toEqual(['example-api', 'example-auth', 'example-bff', 'example-events', 'example-web']);
    expect(r.cuts.via).toEqual({ systems: ['example-api'], dropped: ['example-reports', 'example-store-api'] });
    expect(r.members.find((x) => x.id === 'example-api')?.role).toBe('via');
    // example-auth is kept (example-api needs it) even though the front end also reaches it directly
    expect(renderMeshClosure(r).join('\n')).toContain('cut --via example-api: dropped 2: example-reports, example-store-api');
  });

  it('--via a system outside the closure is a usage problem', () => {
    const r = meshClosure(branching, ['example-api'], { via: ['example-reports'] });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.problem).toBe('usage');
    expect(!r.ok && r.message).toContain('not in the closure of example-api');
  });

  it('--without drops a member reachable only through the cut system, keeps one reachable two ways, and attributes each', () => {
    const m = view({
      members: [member('example-api'), member('example-mid'), member('example-only-via-mid'), member('example-two-ways')],
      links: [call('example-api', 'example-mid'), call('example-mid', 'example-only-via-mid'), call('example-mid', 'example-two-ways'), call('example-api', 'example-two-ways')],
    });
    const r = ok(m, ['example-api'], { without: ['example-mid'] });
    expect(ids(r)).toEqual(['example-api', 'example-two-ways']);
    expect(r.cuts.without).toEqual([{ system: 'example-mid', dropped: ['example-mid', 'example-only-via-mid'] }]);
    expect(r.cuts.withoutTogether).toEqual([]);
    expect(renderMeshClosure(r).join('\n')).toContain('cut --without example-mid: dropped 2: example-mid, example-only-via-mid');
    expect(porcelainMeshClosure(r).without_dropped).toBe(2);
  });

  it('--without: a member dropped only by two cuts together is listed as such', () => {
    const m = view({ members: [member('example-api'), member('example-a'), member('example-b'), member('example-leaf')], links: [call('example-api', 'example-a'), call('example-api', 'example-b'), call('example-a', 'example-leaf'), call('example-b', 'example-leaf')] });
    const r = ok(m, ['example-api'], { without: ['example-a', 'example-b'] });
    expect(ids(r)).toEqual(['example-api']);
    expect(r.cuts.without).toEqual([
      { system: 'example-a', dropped: ['example-a'] },
      { system: 'example-b', dropped: ['example-b'] },
    ]);
    expect(r.cuts.withoutTogether).toEqual(['example-leaf']);
  });

  it('--without naming a target, or --isolate with a cut, is a usage problem', () => {
    expect(meshClosure(branching, ['example-web'], { without: ['example-web'] })).toMatchObject({ ok: false, problem: 'usage' });
    expect(meshClosure(branching, ['example-web'], { isolate: true, via: ['example-api'] })).toMatchObject({ ok: false, problem: 'usage' });
  });

  it('--isolate: the targets alone, every edge out of them listed as needing a mock or a running peer', () => {
    const r = ok(branching, ['example-api'], { isolate: true });
    expect(ids(r)).toEqual(['example-api']);
    expect(r.skipped.map((s) => [s.peer, s.reason])).toEqual([
      ['example-auth', 'isolate'],
      ['example-events', 'isolate'],
    ]);
    const text = renderMeshClosure(r);
    expect(text).toContain('isolate: 2 edge(s) out of the targets would need a mock or a running peer:');
    expect(text).toContain('  example-api -> example-events: consumes event example.ping.v1 from it');
    expect(porcelainMeshClosure(r).isolate_needs).toBe(2);
  });
});

describe('order and cycles', () => {
  it('orders dependencies first in waves, alphabetical within a wave', () => {
    const e = (dependent: string, peer: string): NeedEdge => ({ dependent, peer, linkKind: 'call', signIn: 'none', conditional: false, list: 'links', text: 'calls it' });
    const o = startOrder(['d', 'c', 'b', 'a'], [e('d', 'b'), e('d', 'c'), e('b', 'a'), e('c', 'a')]);
    expect(o.order).toEqual(['a', 'b', 'c', 'd']);
    expect([...o.wave.entries()].sort()).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 1],
      ['d', 2],
    ]);
    expect(o.cycles).toEqual([]);
  });

  it('reports a cycle without failing, and starts its members together', () => {
    const m = view({
      members: [member('example-api'), member('example-a'), member('example-b'), member('example-base')],
      links: [call('example-api', 'example-a'), call('example-a', 'example-b'), event('example-a', 'example-b', 'example.x.v1'), call('example-b', 'example-base')],
    });
    const r = ok(m, ['example-api']);
    expect(r.cycles).toEqual([['example-a', 'example-b']]);
    expect(r.members.map((x) => x.id)).toEqual(['example-base', 'example-a', 'example-b', 'example-api']);
    expect(r.members.filter((x) => x.cycle === 0).map((x) => x.id)).toEqual(['example-a', 'example-b']);
    expect(renderMeshClosure(r).join('\n')).toContain('cycle 1: example-a <-> example-b (they need each other; started in the same wave, reported not fatal)');
  });
});

describe('names', () => {
  const m = view({
    members: [member('connectv3-api'), member('example-api', 'service', { also_known_as: ['example-legacy'] }), member('example-web', 'web')],
    links: [call('example-api', 'connectv3-api')],
  });

  it('resolves a member id, ss name table entries and aliases', () => {
    expect(resolveTarget('example-api', m.members)).toMatchObject({ ok: true, member: 'example-api', via: 'same' });
    expect(resolveTarget('connect-api', m.members)).toMatchObject({ ok: true, member: 'connectv3-api', via: 'table' });
    expect(resolveTarget('example-legacy', m.members)).toMatchObject({ ok: true, member: 'example-api', via: 'alias' });
    const r = ok(m, ['connect-api']);
    expect(r.targets).toEqual([{ input: 'connect-api', member: 'connectv3-api', via: 'table' }]);
    expect(renderMeshClosure(r)[0]).toBe('mesh closure for connect-api = connectv3-api: 1 of 3 members');
  });

  it('an unknown target is an error naming close matches (and whether ss or the gaps file knows it)', () => {
    const r = meshClosure(m, ['example-ap'], { ss: { services: ['example-local'], closure: () => [] } });
    expect(r).toMatchObject({ ok: false, problem: 'unknown-target' });
    expect(!r.ok && r.message).toBe("unknown system 'example-ap' — close matches: example-api, example-web");
    const local = meshClosure(m, ['example-local'], { ss: { services: ['example-local'], closure: () => [] }, gaps: parseMeshGaps(JSON.stringify({ known_not_described: [{ id: 'example-local' }] })) });
    expect(!local.ok && local.message).toBe("unknown system 'example-local' (ss service; gaps: known, not described: no manifest member describes it) — close matches: example-legacy");
    expect(meshClosure(m, ['zzzz'])).toMatchObject({ ok: false, message: "unknown system 'zzzz' — no close match" });
    expect(closeMatches('web', ['example-web', 'example-api', 'other'])).toEqual(['example-web']);
  });

  it('shows ss names where they differ from the member id', () => {
    const ss: SsClosureSide = { services: ['example-api', 'connect-api'], closure: (x) => x };
    const r = ok(m, ['example-api'], { ss });
    expect(r.members.map((x) => [x.id, x.ss])).toEqual([
      ['connectv3-api', 'connect-api'],
      ['example-api', 'example-api'],
    ]);
    expect(renderMeshClosure(r).join('\n')).toContain('connectv3-api (ss: connect-api)');
  });
});

describe('schema versions, jobs and infrastructure', () => {
  const body = (v: number): Raw => ({
    members: [member('example-api'), member('example-events')],
    links: [event('example-events', 'example-api', 'example.a.v1')],
    jobs: [{ member: 'example-api', id: 'example-sweep', kind: 'scheduled' }],
    datastores: [
      { id: 'example-db', kind: 'datastore', attached_by: ['example-api'] },
      { id: 'example-broker', kind: 'broker', attached_by: ['example-api', 'example-events'] },
      { id: 'example-unused', kind: 'datastore', attached_by: ['example-other'] },
    ],
    ...(v === 3 ? { a_field_from_later: { anything: true } } : {}),
  });

  it.each([1, 2, 3])('schema_version %i gives the same closure', (v) => {
    const r = ok(view(body(v), v), ['example-api']);
    expect(ids(r)).toEqual(['example-api', 'example-events']);
    expect(r.manifest.schemaVersion).toBe(v);
    expect(r.manifest.coverage).toBe(v === 1 ? 'unknown' : 'complete');
    expect(r.jobs).toEqual([{ member: 'example-api', id: 'example-sweep', kind: 'scheduled' }]);
    expect(r.infrastructure).toEqual([
      { id: 'example-db', kind: 'datastore', for: ['example-api'] },
      { id: 'example-broker', kind: 'broker', for: ['example-api', 'example-events'] },
    ]);
    const text = renderMeshClosure(r).join('\n');
    expect(text).toContain('jobs (listed, not started): example-api/example-sweep (scheduled)');
    expect(text).toContain('infrastructure: example-db (datastore; 1 member), example-broker (broker; 2 members)');
    if (v === 1) expect(text).toContain('mesh manifest coverage is UNKNOWN (schema_version 1, no coverage block)');
  });

  it('a partial manifest says so first', () => {
    const m = view({ ...body(2), coverage: { state: 'partial', repos_absent: ['example-org/beta'], repos_out_of_step: [], repos_read: [{ repo: 'example-org/alpha', commit: SHA }] } });
    expect(renderMeshClosure(ok(m, ['example-api']))[0]).toBe('mesh manifest is PARTIAL; absent: beta — members and links from those repositories are missing from this closure');
  });
});

describe('the comparison with ss own closure', () => {
  const m = view({
    members: [member('example-web', 'web'), member('example-api'), member('example-auth'), member('example-events'), member('example-fn', 'lambda')],
    links: [call('example-api', 'example-auth'), event('example-events', 'example-api', 'example.a.v1'), { ...call('example-api', 'example-fn'), kind: 'invoke' }],
    browser_links: [browser('example-web', 'example-api')],
  });
  // ss runs web, api, auth, events and a local-only helper; its own lists miss the event link.
  const ss: SsClosureSide = {
    services: ['example-web', 'example-api', 'example-auth', 'example-events', 'example-local'],
    closure: () => ['example-auth', 'example-local', 'example-api', 'example-web'],
  };
  const gaps = parseMeshGaps(JSON.stringify({ known_not_described: [{ id: 'example-local' }] }));

  it('splits members into both / mesh only / ss only, marking what ss does not run and what the gaps file knows', () => {
    const r = ok(m, ['example-web'], { ss, gaps });
    expect(r.comparison).toMatchObject({
      ssTargets: ['example-web'],
      notInSs: [],
      counts: { both: 3, meshOnly: 2, ssOnly: 1 },
      meshOnly: [
        { member: 'example-events', ssRuns: true },
        { member: 'example-fn', ssRuns: false },
      ],
      ssOnly: [{ ss: 'example-local', member: null, knownLocal: true }],
      cut: false,
    });
    const text = renderMeshClosure(r);
    expect(text).toContain("compared with ss's own closure (stack up --only example-web --dry-run): 3 in both, 2 mesh only, 1 ss only");
    expect(text).toContain('  mesh only: example-events, example-fn (ss does not run it)');
    expect(text).toContain('  ss only: example-local (gaps: known, not described)');
    expect(porcelainMeshClosure(r)).toMatchObject({ both: 3, mesh_only: 2, ss_only: 1 });
  });

  it('names targets ss does not run, and says when cuts shaped the mesh side', () => {
    const r = ok(m, ['example-fn', 'example-api'], { ss, isolate: true });
    expect(r.comparison).toMatchObject({ ssTargets: ['example-api'], notInSs: ['example-fn'], cut: true });
    expect(renderMeshClosure(r).join('\n')).toContain('  targets ss does not run: example-fn');
  });

  it('reports, never throws, when ss cannot compute its closure', () => {
    const r = ok(m, ['example-api'], { ss: { ...ss, closure: () => { throw new Error('unknown service id: example-api'); } } });
    expect(r.comparison?.error).toBe('unknown service id: example-api');
    expect(renderMeshClosure(r).join('\n')).toContain("compared with ss's own closure: not computed (unknown service id: example-api)");
  });

  it('the porcelain view is flat key=value data with a version', () => {
    const p = porcelainMeshClosure(ok(m, ['example-web'], { ss, gaps }));
    expect(Object.keys(p)).toEqual([
      'version',
      'coverage',
      'targets',
      'members',
      'order',
      'edges',
      'conditional_skipped',
      'not_described',
      'browser_skipped',
      'via_dropped',
      'without_dropped',
      'isolate_needs',
      'cycles',
      'jobs',
      'infrastructure',
      'both',
      'mesh_only',
      'ss_only',
      'not_in_dev_skipped',
      'unknown_kind_skipped',
    ]);
    expect(p).toMatchObject({ version: 1, targets: 'example-web', members: 5, order: 'example-auth,example-events,example-fn,example-api,example-web' });
    for (const v of Object.values(p)) expect(['string', 'number', 'boolean']).toContain(typeof v);
  });
});
