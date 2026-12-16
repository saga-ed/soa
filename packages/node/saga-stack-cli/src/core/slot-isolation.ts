/**
 * Slot isolation of peer URLs (PURE) — does a service's environment at slot N
 * point at a port that belongs to ANOTHER slot?
 *
 * Every slot runs its services and mesh on `base + slot * SLOT_PORT_STRIDE`. A
 * service that reads a peer's URL from a setting with a localhost default (for
 * example sessions-api's `SCHEDULING_API_URL ?? 'http://localhost:3008'`) dials
 * SLOT 0's peer whenever that setting is unset — and a write through that call
 * lands in slot 0's database. The manifest closes each such setting with a
 * slot-port token; this module is the backstop that catches the next one:
 *
 *  - `stack up` / `restart` at slot > 0 refuse to launch when any launched
 *    service's environment (what ss sets, plus what it inherits from the shell
 *    that ran ss) carries a localhost URL on another slot's port
 *    (`launchCrossSlotFindings` + `crossSlotRefusal`).
 *  - `stack status` / `verify` report the same for a RUNNING slot, from each
 *    listener's process environment (`crossSlotFindings`).
 *
 * "Another slot's port" is exact: a port is cross-slot for slot N when it is a
 * service or mesh port of some slot s ≠ N (0..MAX_SLOT) and NOT one of slot N's
 * own ports. External hosts, non-loopback hosts, and loopback ports ss does not
 * own (the shared livekit, a recorder) never match.
 *
 * INVARIANT: lives in `core/` and stays PURE — no `/proc`, no `process.env`.
 */

import { allMesh, manifest as defaultManifest } from './manifest/index.js';
import type { Manifest, ServiceDef } from './manifest/index.js';
import { SLOT_PORT_STRIDE } from './derive-instance.js';

/** The highest slot ss hands out (`set create --slot 1..9`, `wipe --slot 0..9`). */
export const MAX_SLOT = 9;

/** Who listens on a port at a given slot. */
export interface PortOwner {
  slot: number;
  /** A manifest service id or mesh unit id. */
  id: string;
  kind: 'service' | 'mesh';
}

/** One setting that points at another slot. */
export interface CrossSlotFinding {
  /** The service whose environment carries the setting. */
  service: string;
  key: string;
  /** The value, with any `user:password@` credentials masked. */
  value: string;
  port: number;
  /** The slot and service (or mesh unit) that port belongs to. */
  owner: PortOwner;
  /**
   * Where it came from: `ss` (the launch env ss sets), `shell` (inherited from the
   * shell that ran ss — ss does not set that key), or `running` (read from a running
   * process's environment, where the two cannot be told apart).
   */
  source: FindingSource;
}

export type FindingSource = 'ss' | 'shell' | 'running';

/**
 * The port a PEER should use to reach each service at `slot`: the launch
 * context's resolved port, except for a service excluded at this slot
 * (`SLOT_EXCLUDED_SERVICES` — it keeps its base port in `portOverrides` because
 * that is where it would listen), which gets the slot's OWN offset port. Nothing
 * listens there, so a call to it fails on this slot instead of reaching slot 0's.
 */
export function peerPorts<K extends string>(
  ports: Readonly<Partial<Record<K, number>>>,
  slot: number,
  excluded: readonly string[],
  m: Manifest = defaultManifest,
): Partial<Record<K, number>> {
  const out: Partial<Record<K, number>> = { ...ports };
  if (slot === 0) return out;
  for (const id of excluded) {
    const def = (m.services as Record<string, { port: number } | undefined>)[id];
    if (def && id in out) (out as Record<string, number>)[id] = def.port + slot * SLOT_PORT_STRIDE;
  }
  return out;
}

/** Every service and mesh port of `slot`, keyed by port. */
export function slotPortOwners(slot: number, m: Manifest = defaultManifest): Map<number, PortOwner> {
  const offset = slot * SLOT_PORT_STRIDE;
  const out = new Map<number, PortOwner>();
  for (const def of Object.values(m.services)) out.set(def.port + offset, { slot, id: def.id, kind: 'service' });
  for (const unit of allMesh(m)) out.set(unit.port + offset, { slot, id: unit.id, kind: 'mesh' });
  return out;
}

/**
 * The owner of `port` when it is ANOTHER slot's port as seen from `slot`, else
 * `null` (slot's own port, or a port no slot owns). Slot 0 is preferred when
 * several other slots could claim it, since a slot-0 literal default is the
 * common case.
 */
export function crossSlotOwner(port: number, slot: number, m: Manifest = defaultManifest): PortOwner | null {
  if (slotPortOwners(slot, m).has(port)) return null;
  for (let s = 0; s <= MAX_SLOT; s += 1) {
    if (s === slot) continue;
    const owner = slotPortOwners(s, m).get(port);
    if (owner) return owner;
  }
  return null;
}

/**
 * A loopback host followed by a port, anywhere in a value: a URL
 * (`http://localhost:3008`, `postgresql://u:p@localhost:5432/db`), a bare
 * `localhost:3010/demo`, a comma list (CORS origins) or JSON (the dash routing
 * blob). The host must not be the tail of a longer name (`mylocalhost`).
 */
const LOOPBACK_PORT_RE = /(?<![A-Za-z0-9.-])(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(?!\d)/g;

/** A key whose value is a bare port number (`POSTGRES_PORT`, `EXPRESS_SERVER_PORT`, `PORT`). */
const PORT_KEY_RE = /(?:^|_)PORT$/;

/** Mask `scheme://user:password@` credentials so a finding can be printed. */
export function maskCredentials(value: string): string {
  return value.replace(/(\/\/[^:/@\s"]+:)[^@/\s"]+@/g, '$1***@');
}

/** The ports a value points at on loopback (deduplicated, in order). */
export function loopbackPorts(value: string): number[] {
  const out: number[] = [];
  for (const match of value.matchAll(LOOPBACK_PORT_RE)) {
    const port = Number(match[1]);
    if (port > 0 && port <= 65535 && !out.includes(port)) out.push(port);
  }
  return out;
}

/**
 * Every setting in `env` that points at another slot's port, for `service`
 * running at `slot`. Loopback URLs are checked in every value. A bare port
 * number is checked only under a `*_PORT` key, and only for keys `barePortKeys`
 * admits (`'all'`, `'none'`, or a set): a `*_PORT` that ss did not set is too
 * often unrelated to the stack (an editor's or agent's own port) to judge.
 */
export function crossSlotFindings(
  slot: number,
  service: string,
  env: Readonly<Record<string, string | undefined>>,
  source: FindingSource,
  barePortKeys: 'all' | 'none' | ReadonlySet<string>,
  m: Manifest = defaultManifest,
): CrossSlotFinding[] {
  const out: CrossSlotFinding[] = [];
  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (value === undefined || value === '') continue;
    const ports = loopbackPorts(value);
    const bareAllowed = barePortKeys === 'all' || (barePortKeys !== 'none' && barePortKeys.has(key));
    if (bareAllowed && PORT_KEY_RE.test(key) && /^\d{1,5}$/.test(value.trim())) {
      const port = Number(value.trim());
      if (!ports.includes(port)) ports.push(port);
    }
    for (const port of ports) {
      const owner = crossSlotOwner(port, slot, m);
      if (owner) out.push({ service, key, value: maskCredentials(value), port, owner, source });
    }
  }
  return out;
}

/**
 * The findings for one service about to be launched: what ss sets (`launchEnv`)
 * plus what the child would inherit from `ambientEnv` (the launcher spawns with
 * `{ ...process.env, ...launchEnv }`, so a key ss does not set is inherited).
 */
export function launchCrossSlotFindings(
  slot: number,
  service: string,
  launchEnv: Readonly<Record<string, string>>,
  ambientEnv: Readonly<Record<string, string | undefined>>,
  m: Manifest = defaultManifest,
): CrossSlotFinding[] {
  const inheritedOnly: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(ambientEnv)) if (!(k in launchEnv)) inheritedOnly[k] = v;
  return [
    ...crossSlotFindings(slot, service, launchEnv, 'ss', 'all', m),
    ...crossSlotFindings(slot, service, inheritedOnly, 'shell', 'none', m),
  ];
}

/**
 * The findings for a RUNNING service, from its process environment. Bare
 * `*_PORT` numbers are judged only for keys the manifest sets for that service
 * (its launch env and listen-port key); everything else is judged by URL only.
 */
export function runningCrossSlotFindings(
  slot: number,
  service: string,
  processEnv: Readonly<Record<string, string | undefined>>,
  m: Manifest = defaultManifest,
): CrossSlotFinding[] {
  const def = (m.services as Record<string, ServiceDef | undefined>)[service];
  const keys = new Set<string>(def ? Object.keys(def.launch.env) : []);
  if (def?.portEnvVar) keys.add(def.portEnvVar);
  return crossSlotFindings(slot, service, processEnv, 'running', keys, m);
}

/** `slot 0's scheduling-api` / `slot 0's postgres`. */
export function describeOwner(owner: PortOwner): string {
  return `slot ${owner.slot}'s ${owner.id}`;
}

/** A long or multi-line value (a JSON blob) cut to the part around the port. */
function shorten(value: string, port: number): string {
  const flat = value.replace(/\s+/g, ' ');
  if (flat.length <= 120) return flat;
  const at = flat.indexOf(`:${port}`);
  const start = Math.max(0, at - 60);
  return `${start > 0 ? '…' : ''}${flat.slice(start, start + 100)}…`;
}

/** One finding as a single line (shared by the refusal, `status` and `verify`). */
export function findingLine(f: CrossSlotFinding): string {
  return (
    `${f.service} ${f.key}=${shorten(f.value, f.port)} → port ${f.port} is ${describeOwner(f.owner)}` +
    (f.source === 'shell' ? ' (inherited from the shell that ran ss)' : '')
  );
}

/** The launch refusal: names each service and setting, and says what to do. */
export function crossSlotRefusal(slot: number, findings: readonly CrossSlotFinding[]): string {
  const lines = [
    `refusing to launch at slot ${slot}: ${findings.length} setting(s) point at another slot's port, ` +
      `so these services would read or write another slot's data:`,
    ...findings.map((f) => `  ✗ ${findingLine(f)}`),
  ];
  if (findings.some((f) => f.source === 'shell')) {
    lines.push(
      '  An inherited setting comes from your shell: unset it (`unset <KEY>`) and re-run.',
    );
  }
  if (findings.some((f) => f.source === 'ss')) {
    lines.push(
      `  A setting ss sets is a manifest bug: its launch env must use slot ${slot}'s port token ` +
        '(saga-stack-cli src/core/manifest/services.ts; see docs/slots.md "Peer URLs").',
    );
  }
  return lines.join('\n');
}
