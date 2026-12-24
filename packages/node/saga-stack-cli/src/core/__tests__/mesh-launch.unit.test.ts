/**
 * `planMeshLaunch` / `renderMeshLaunch` (core/mesh-launch.ts) and `exactClosure`
 * (core/closure.ts): what `stack up --for` starts for each mesh closure member.
 * Synthetic manifests with generic `example-*` ids; ss's side is a small fake.
 */

import { describe, expect, it } from 'vitest';
import { forSeedAddOns } from '../../commands/stack/up.js';
import { computeClosure, exactClosure } from '../closure.js';
import { manifest as ssManifest } from '../manifest/index.js';
import type { Manifest, ServiceId } from '../manifest/index.js';
import { meshClosure } from '../mesh-closure.js';
import type { MeshClosureReport } from '../mesh-closure.js';
import type { MeshManifestView } from '../mesh-diff.js';
import { MESH_STAND_INS, planMeshLaunch, renderMeshLaunch } from '../mesh-launch.js';
import type { StandInDef } from '../mesh-launch.js';

const svc = (mesh: string[]) => ({ mesh, databases: [] });
/** ss's side: a few services (cast — the planner reads only `mesh` and the unit list). */
const SS = {
  services: {
    'example-api': svc(['postgres']),
    'example-web': svc([]),
    'example-signer': svc([]),
    'example-replay': svc(['postgres']),
    'connect-api': svc(['rabbitmq']),
  },
  mesh: { postgres: {}, redis: {}, rabbitmq: {} },
  databases: {},
} as unknown as Manifest;

const m = (id: string, kind = 'service') => ({ id, also_known_as: [], kind });
const VIEW: MeshManifestView = {
  schemaVersion: 2,
  generatedAt: '2026-01-02T03:04:05Z',
  coverage: null,
  inputs: [],
  members: [m('example-web', 'web'), m('example-api'), m('example-gate', 'lambda'), m('example-media', 'external-platform'), m('example-capture'), m('example-replay'), m('example-ledger'), m('connect-api')],
  links: [
    { from: 'example-api', to: 'example-gate', kind: 'verifies-keyset', sign_in: 'none' },
    { from: 'example-api', to: 'example-media', kind: 'call', sign_in: 'none' },
    { from: 'example-api', to: 'example-capture', kind: 'call', sign_in: 'none' },
    { from: 'example-api', to: 'example-replay', kind: 'call', sign_in: 'none' },
    { from: 'example-api', to: 'example-ledger', kind: 'call', sign_in: 'none' },
    { from: 'example-api', to: 'connect-api', kind: 'call', sign_in: 'none', conditional: true },
  ],
  browserLinks: [{ from: 'example-web', to: 'example-api', kind: 'browser', sign_in: 'user-cookie' }],
  jobs: [],
  datastores: [
    { id: 'postgres', kind: 'datastore', attached_by: ['example-api'] },
    { id: 'redis', kind: 'datastore', attached_by: ['example-api'] },
    { id: 'example-store', kind: 'datastore', attached_by: ['example-api'] },
  ],
};

const STAND_INS: StandInDef[] = [
  { member: 'example-gate', how: 'service', service: 'example-signer' as ServiceId, what: 'example-signer (mock)' },
  { member: 'example-media', how: 'connect-av', what: 'local media (connect AV)' },
  { member: 'example-capture', how: 'record', what: 'recording sidecars' },
];

function report(opts: { includeConditional?: boolean } = {}): MeshClosureReport {
  const r = meshClosure(VIEW, ['example-web'], { ...opts, ss: { services: Object.keys(SS.services), closure: () => [] } });
  if (!r.ok) throw new Error(r.message);
  return r.report;
}

const plan = (slot = 0, opts: { includeConditional?: boolean; slotExcluded?: ServiceId[] } = {}) =>
  planMeshLaunch(report(opts), { manifest: SS, slot, order: (ids) => [...ids].sort(), standIns: STAND_INS, slotExcluded: opts.slotExcluded });

describe('planMeshLaunch — member → what ss starts', () => {
  it('maps to an ss service, a stand-in, or nothing (with why), in the closure start order', () => {
    const p = plan(0);
    const by = Object.fromEntries(p.members.map((x) => [x.member, x.start]));
    expect(by['example-web']).toEqual({ how: 'service', service: 'example-web' });
    expect(by['example-api']).toEqual({ how: 'service', service: 'example-api' });
    expect(by['example-replay']).toEqual({ how: 'service', service: 'example-replay' });
    expect(by['example-gate']).toEqual({ how: 'stand-in', via: 'service', service: 'example-signer', what: 'example-signer (mock)' });
    expect(by['example-capture']).toEqual({ how: 'stand-in', via: 'record', what: 'recording sidecars' });
    expect(by['example-ledger']).toEqual({ how: 'none', why: 'ss runs no service and no stand-in for it' });
    expect(p.missing.map((x) => `${x.member}/${x.kind}`)).toEqual(expect.arrayContaining(['example-ledger/service']));
    expect(p.services).toEqual(['example-api', 'example-replay', 'example-signer', 'example-web']);
    expect(p.reasons.get('example-signer' as ServiceId)).toEqual(['stand-in for example-gate']);
    expect(p.reasons.get('example-web' as ServiceId)).toEqual(['target']);
    expect(p.record).toBe(true);
  });

  it('Connect AV stands in only at slot 0 and only when connect-api or connect-web launches', () => {
    const without = plan(0).members.find((x) => x.member === 'example-media')!;
    expect(without.start).toEqual({ how: 'none', why: 'Connect AV starts only when connect-api or connect-web launches' });
    const withConnect = plan(0, { includeConditional: true });
    expect(withConnect.members.find((x) => x.member === 'example-media')!.start).toEqual({ how: 'stand-in', via: 'connect-av', what: 'local media (connect AV)' });
    expect(withConnect.connectAv).toBe(true);
    const slot2 = plan(2, { includeConditional: true, slotExcluded: [] });
    expect(slot2.members.find((x) => x.member === 'example-media')!.start).toEqual({
      how: 'none',
      why: "Connect AV starts only at slot 0 (a slot 2 stack uses slot 0's, when it runs)",
    });
  });

  it('a service this slot excludes maps to nothing (also when it is a stand-in)', () => {
    const p = plan(3, { slotExcluded: ['example-replay', 'example-signer'] as ServiceId[] });
    const by = Object.fromEntries(p.members.map((x) => [x.member, x.start]));
    expect(by['example-replay']).toEqual({ how: 'none', why: 'ss runs example-replay only at slot 0 (literal ports); this is slot 3' });
    expect(by['example-gate']).toEqual({ how: 'none', why: 'ss runs example-signer only at slot 0 (literal ports); this is slot 3' });
    expect(p.services).not.toContain('example-replay');
  });

  it('infrastructure: started when a launched service lists the unit, not-needed when none does, or no container', () => {
    expect(plan(0).infrastructure).toEqual([
      { id: 'postgres', kind: 'datastore', for: ['example-api'], unit: 'postgres', state: 'started' },
      { id: 'redis', kind: 'datastore', for: ['example-api'], unit: 'redis', state: 'not-needed' },
      { id: 'example-store', kind: 'datastore', for: ['example-api'], unit: null, state: 'no-container' },
    ]);
    expect(plan(0).meshUnits).toEqual(['postgres']);
  });

  it('the default stand-ins all name something ss starts today (a service, Connect AV or --record)', () => {
    for (const s of MESH_STAND_INS) {
      if (s.how === 'service') expect(Object.keys(ssManifest.services)).toContain(s.service);
      else expect(['connect-av', 'record']).toContain(s.how);
    }
  });
});

describe('renderMeshLaunch', () => {
  it('refuses without --allow-missing, starts the rest with it; dry-run says "would"', () => {
    const p = plan(0);
    expect(renderMeshLaunch(p, { allowMissing: false, dryRun: true }).at(-1)).toMatch(/^would REFUSE: \d member\(s\) have nothing to start: .*example-ledger \[service\].*\(pass --allow-missing to start the rest\)$/);
    expect(renderMeshLaunch(p, { allowMissing: false, dryRun: false }).at(-1)).toMatch(/^REFUSED: /);
    expect(renderMeshLaunch(p, { allowMissing: true, dryRun: false }).at(-1)).toMatch(/^--allow-missing: starting the rest; NOT started: .*example-ledger \[service\]/);
    expect(renderMeshLaunch(p, { allowMissing: true, dryRun: true })).toContain('  example-ledger [service]: NOTHING TO START — ss runs no service and no stand-in for it');
  });
});

describe('exactClosure — no re-expansion', () => {
  it('keeps exactly the given services (ss order, their databases and mesh), where computeClosure adds dependencies', () => {
    const exact = exactClosure(ssManifest, ['sessions-api']);
    expect(exact.services).toEqual(['sessions-api']);
    expect(exact.databases).toEqual(['sessions']);
    expect(exact.reasons.get('sessions-api')).toEqual(['requested']);
    expect(computeClosure(ssManifest, ['sessions-api']).services.length).toBeGreaterThan(1);
    // Optional services are not gated out: the caller already decided.
    expect(exactClosure(ssManifest, ['janus-mock-signer']).services).toEqual(['janus-mock-signer']);
    expect(() => exactClosure(ssManifest, ['example-nope' as ServiceId])).toThrow(/unknown service id/);
  });

  it('forSeedAddOns: the seed add-ons of the bundles the launched services belong to', () => {
    expect(forSeedAddOns(['transcripts-api', 'iam-api'])).toEqual(['playback']);
    expect(forSeedAddOns(['iam-api'])).toEqual([]);
  });
});
