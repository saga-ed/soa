/**
 * `stack up --for` — from a mesh closure to what ss can start (PURE).
 *
 * `ss mesh closure` (core/mesh-closure.ts) decides WHICH members a target needs.
 * This module decides, for each member, WHAT ss would start for it, and nothing
 * else: it reads the closure report and ss's own lists, and returns the launch
 * set, the members nothing starts, and the infrastructure picture. No IO.
 *
 * A member maps to, in order:
 *   1. an ss SERVICE — the member ss runs under its own name, the
 *      `SS_TO_MESH_NAMES` table or an alias (the closure report's `ss` field),
 *      unless this slot excludes that service;
 *   2. a STAND-IN ss already runs in its place (`MESH_STAND_INS`): a mock service
 *      or a side stack ss's `up` already starts. Each entry names where ss starts
 *      it today; none is new;
 *   3. NOTHING — listed by name and kind with why. `stack up --for` refuses to
 *      start while any member maps to nothing, unless `--allow-missing`.
 *
 * The launch set is exactly the services of (1) and (2): never re-expanded by the
 * hand-written `dependsOn` closure (`computeClosure` is not called).
 */

import { slotExcludedServices } from './derive-instance.js';
import type { Manifest, MeshId, ServiceId } from './manifest/index.js';
import type { ClosureMember, MeshClosureReport } from './mesh-closure.js';

/** How ss starts a stand-in. */
export type StandInHow =
  /** An ss service runs in the member's place. */
  | 'service'
  /** `up`'s Connect AV step (livekit + coturn from the qboard compose): slot 0, when connect-api or connect-web launches. */
  | 'connect-av'
  /** `up --record crdt`: the fleek recording sidecars (recorder, recordings-api, MinIO). */
  | 'record';

/** One stand-in ss already runs for a member it does not run under that member's name. */
export interface StandInDef {
  /** The manifest member id. */
  member: string;
  how: StandInHow;
  /** For `service`: the ss service that runs in its place. */
  service?: ServiceId;
  /** One line: what runs, and where ss starts it today. */
  what: string;
}

/**
 * The stand-ins ss already runs. Every entry points at something `up` starts
 * today; adding one means ss learned to start something new, not a mapping guess.
 *  - janus-gate: the gaps file lists `janus-mock-signer` as the local stand-in for
 *    the janus gate; ss points the services' JANUS_JWKS_URL at it when it runs.
 *  - livekit / turn: `up` starts livekit and coturn (Connect AV, best-effort).
 *  - recorder: `up --record` starts the fleek recorder (with its sidecars).
 */
export const MESH_STAND_INS: readonly StandInDef[] = Object.freeze([
  { member: 'janus-gate', how: 'service', service: 'janus-mock-signer', what: 'janus-mock-signer (local mock signer; the services verify against its keys)' },
  { member: 'livekit', how: 'connect-av', what: 'livekit from the qboard compose (Connect AV; best-effort)' },
  { member: 'turn', how: 'connect-av', what: 'coturn from the qboard compose (Connect AV; best-effort)' },
  { member: 'recorder', how: 'record', what: 'the fleek recording sidecars (as --record crdt; skipped with a warning when fleek is not checked out)' },
]);

/**
 * The manifest's datastore / broker ids → the ss mesh unit (container) that
 * serves it locally. A datastore missing here has no container in ss.
 */
export const MESH_DATASTORE_UNITS: Readonly<Record<string, MeshId>> = Object.freeze({
  postgres: 'postgres',
  redis: 'redis',
  rabbitmq: 'rabbitmq',
  mongo: 'connect-mongo',
  openfga: 'openfga',
});

/** What ss starts for one member. */
export type MemberStart =
  | { how: 'service'; service: ServiceId }
  | { how: 'stand-in'; via: StandInHow; service?: ServiceId; what: string }
  | { how: 'none'; why: string };

export interface MemberLaunch {
  member: string;
  kind: string;
  role: ClosureMember['role'];
  start: MemberStart;
}

export interface InfraLaunch {
  id: string;
  kind: string;
  /** The members that attach to it. */
  for: string[];
  /** The ss mesh unit for it, or null: ss has no container for this kind. */
  unit: MeshId | null;
  /**
   * `started`: a launched service needs the unit in ss's lists, so up starts it;
   * `not-needed`: ss has the container but no launched service lists it, so it is not started;
   * `no-container`: ss has none.
   */
  state: 'started' | 'not-needed' | 'no-container';
}

export interface MeshLaunchPlan {
  /** One per closure member, in the closure's start order. */
  members: MemberLaunch[];
  /** The ss services to launch, in ss launch order (no re-expansion). */
  services: ServiceId[];
  /** Why each service is in the launch set (the member it starts). */
  reasons: Map<ServiceId, string[]>;
  /** Members nothing starts. */
  missing: { member: string; kind: string; why: string }[];
  /** Side stacks `up` starts for stand-ins. */
  connectAv: boolean;
  record: boolean;
  infrastructure: InfraLaunch[];
  /** The ss mesh units the launch set needs (what `up` starts). */
  meshUnits: MeshId[];
}

/** PURE: map a closure report to what ss starts at `slot`. `order` puts the services in ss launch order. */
export function planMeshLaunch(
  report: MeshClosureReport,
  ctx: {
    manifest: Manifest;
    slot: number;
    order: (ids: ServiceId[]) => ServiceId[];
    /** Default `MESH_STAND_INS`. */
    standIns?: readonly StandInDef[];
    /** The services this slot does not run. Default: `slotExcludedServices(slot)`. */
    slotExcluded?: readonly ServiceId[];
  },
): MeshLaunchPlan {
  const standIns = ctx.standIns ?? MESH_STAND_INS;
  const excluded = new Set<ServiceId>(ctx.slotExcluded ?? slotExcludedServices(ctx.slot));
  const isService = (id: string | null): id is ServiceId => id !== null && Object.hasOwn(ctx.manifest.services, id);
  const slotNote = (svc: string): string => `ss runs ${svc} only at slot 0 (literal ports); this is slot ${ctx.slot}`;

  // Pass 1: ss services, and stand-ins that are services.
  const first = report.members.map((mem): MemberLaunch => {
    const base = { member: mem.id, kind: mem.kind, role: mem.role };
    if (isService(mem.ss)) {
      return { ...base, start: excluded.has(mem.ss) ? { how: 'none', why: slotNote(mem.ss) } : { how: 'service', service: mem.ss } };
    }
    const s = standIns.find((x) => x.member === mem.id);
    if (!s) return { ...base, start: { how: 'none', why: 'ss runs no service and no stand-in for it' } };
    if (s.how === 'service') {
      if (!isService(s.service ?? null)) return { ...base, start: { how: 'none', why: `its stand-in ${s.service ?? '(unnamed)'} is not an ss service` } };
      return { ...base, start: excluded.has(s.service!) ? { how: 'none', why: slotNote(s.service!) } : { how: 'stand-in', via: 'service', service: s.service!, what: s.what } };
    }
    return { ...base, start: { how: 'stand-in', via: s.how, what: s.what } };
  });

  const serviceIds = new Set<ServiceId>();
  for (const m of first) if (m.start.how === 'service' || (m.start.how === 'stand-in' && m.start.service)) serviceIds.add((m.start as { service: ServiceId }).service);

  // Pass 2: side stacks whose start depends on the service set.
  const connectInSet = serviceIds.has('connect-api') || serviceIds.has('connect-web');
  const members = first.map((m): MemberLaunch => {
    if (m.start.how !== 'stand-in' || m.start.via !== 'connect-av') return m;
    if (ctx.slot !== 0) return { ...m, start: { how: 'none', why: `Connect AV starts only at slot 0 (a slot ${ctx.slot} stack uses slot 0's, when it runs)` } };
    if (!connectInSet) return { ...m, start: { how: 'none', why: 'Connect AV starts only when connect-api or connect-web launches' } };
    return m;
  });

  const reasons = new Map<ServiceId, string[]>();
  for (const m of members) {
    const svc = m.start.how === 'service' ? m.start.service : m.start.how === 'stand-in' ? m.start.service : undefined;
    if (svc === undefined) continue;
    const why = m.start.how === 'service' ? (m.role === 'target' ? 'target' : `mesh member ${m.member} (${m.role})`) : `stand-in for ${m.member}`;
    reasons.set(svc, [...(reasons.get(svc) ?? []), why]);
  }
  const services = ctx.order([...reasons.keys()]);
  const meshNeeded = new Set<MeshId>();
  for (const id of services) for (const u of ctx.manifest.services[id]!.mesh) meshNeeded.add(u);
  const meshUnits = (Object.keys(ctx.manifest.mesh) as MeshId[]).filter((u) => meshNeeded.has(u));

  const infrastructure = report.infrastructure.map((d): InfraLaunch => {
    const unit = Object.hasOwn(MESH_DATASTORE_UNITS, d.id) ? MESH_DATASTORE_UNITS[d.id]! : null;
    return { id: d.id, kind: d.kind, for: [...d.for], unit, state: unit === null ? 'no-container' : meshNeeded.has(unit) ? 'started' : 'not-needed' };
  });

  return {
    members,
    services,
    reasons,
    missing: members.filter((m) => m.start.how === 'none').map((m) => ({ member: m.member, kind: m.kind, why: (m.start as { why: string }).why })),
    connectAv: members.some((m) => m.start.how === 'stand-in' && m.start.via === 'connect-av'),
    record: members.some((m) => m.start.how === 'stand-in' && m.start.via === 'record'),
    infrastructure,
    meshUnits,
  };
}

/** PURE: the launch-plan lines `stack up --for` prints after the closure. */
export function renderMeshLaunch(plan: MeshLaunchPlan, opts: { allowMissing: boolean; dryRun: boolean }): string[] {
  const lines: string[] = [];
  const svcs = plan.members.filter((m) => m.start.how === 'service');
  const stands = plan.members.filter((m) => m.start.how === 'stand-in');
  lines.push(`launch plan (--for): ${plan.members.length} member(s): ${svcs.length} ss service(s), ${stands.length} stand-in(s), ${plan.missing.length} with nothing to start`);
  for (const m of svcs) {
    const s = m.start as { service: string };
    lines.push(`  ${m.member}${s.service !== m.member ? ` -> ss ${s.service}` : ''}  [ss service]`);
  }
  for (const m of stands) lines.push(`  ${m.member} -> ${(m.start as { what: string }).what}  [stand-in]`);
  for (const m of plan.missing) lines.push(`  ${m.member} [${m.kind || 'unknown kind'}]: NOTHING TO START — ${m.why}`);
  lines.push(`ss services to launch (exactly these; ss's own closure does not add to them): ${plan.services.join(' -> ') || '(none)'}`);
  if (plan.infrastructure.length > 0) {
    const say = (i: InfraLaunch): string =>
      i.state === 'started' ? `${i.id} -> ${i.unit}` : i.state === 'not-needed' ? `${i.id} -> ${i.unit} (not started: no launched service lists it)` : `${i.id} (no container in ss)`;
    lines.push(`infrastructure: ${plan.infrastructure.map(say).join(', ')}`);
  }
  const none = plan.infrastructure.filter((i) => i.state === 'no-container').map((i) => `${i.id} (${i.kind})`);
  if (none.length > 0) lines.push(`  datastores ss has no container for: ${none.join(', ')}`);
  lines.push(`mesh units ss starts for the launch set: ${plan.meshUnits.join(', ') || '(none)'}`);
  if (plan.missing.length > 0) {
    const names = plan.missing.map((m) => `${m.member} [${m.kind || 'unknown kind'}]`).join(', ');
    lines.push(
      opts.allowMissing
        ? `--allow-missing: ${opts.dryRun ? 'would start' : 'starting'} the rest; NOT started: ${names}`
        : `${opts.dryRun ? 'would REFUSE' : 'REFUSED'}: ${plan.missing.length} member(s) have nothing to start: ${names} (pass --allow-missing to start the rest)`,
    );
  }
  return lines;
}

/** PURE: the plan as `--output-json` carries it. */
export function meshLaunchJson(plan: MeshLaunchPlan): Record<string, unknown> {
  return {
    members: plan.members,
    services: plan.services,
    reasons: Object.fromEntries(plan.reasons),
    missing: plan.missing,
    connectAv: plan.connectAv,
    record: plan.record,
    infrastructure: plan.infrastructure,
    meshUnits: plan.meshUnits,
  };
}
