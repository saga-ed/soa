/**
 * The per-link service-identity check (soa#605) — the HTTP half of
 * `ss stack verify --service-identity`. Two GETs per link against the callee's
 * service-only probe: one carrying the caller's bare name, one with no header. No token is minted and nothing is read from anywhere but
 * the slot's own processes.
 */

import { networkInterfaces } from 'node:os';
import {
  IDENTITY_TARGETS,
  MALFORMED_CLIENT_ID,
  SERVICE_TOKEN_HEADER,
  VERIFY_CLIENT_ID,
  bareClientId,
  identityLinks,
  judgeBinder,
  judgeExposure,
  judgeLink,
  judgeTunnelBinder,
  manifestLinkSource,
} from '../core/service-identity.js';
import type { BinderCheck, ExposureCheck, HttpOutcome, IdentityLink, LinkCheck, TunnelBinderCheck } from '../core/service-identity.js';
import type { ServiceId } from '../core/manifest/index.js';

/** The HTTP seam: resolve to the response status (tests inject a fake). */
export type IdentityFetch = (url: string, headers: Record<string, string>) => Promise<number>;

const PROBE_TIMEOUT_MS = 5000;

export function makeRealIdentityFetch(): IdentityFetch {
  return async (url, headers) => (await fetch(url, { headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })).status;
}

/** GET a URL and resolve to its parsed JSON body, or null on ANY failure (tests inject a fake). */
export type JsonFetch = (url: string) => Promise<unknown>;

/** The real one: no header is sent; a non-2xx, a timeout or a non-JSON body is null. Never throws. */
export function makeRealJsonFetch(): JsonFetch {
  return async (url) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      return res.ok ? ((await res.json()) as unknown) : null;
    } catch {
      return null;
    }
  };
}

/**
 * Check every link; a callee with no mock verifier (or with no read-only
 * service-only call to ask with) is reported as `skip`, never probed. A
 * `premock` probe gets a third GET carrying a value no mock accepts, so a callee
 * whose checkout predates the mock is reported as such instead of as a pass.
 */
export async function checkLinks(
  fetchFn: IdentityFetch,
  links: readonly IdentityLink[],
  baseUrl: (id: ServiceId) => string,
): Promise<LinkCheck[]> {
  // 0 = unreachable (refused connection, timeout).
  const status = (url: string, headers: Record<string, string>): Promise<number> => fetchFn(url, headers).catch(() => 0);
  return Promise.all(
    links.map(async (link): Promise<LinkCheck> => {
      const target = IDENTITY_TARGETS[link.callee];
      if (target === undefined || 'skip' in target) {
        return { ...link, verdict: 'skip', detail: target?.skip ?? 'no IDENTITY_TARGETS entry for this callee' };
      }
      if ('unprobed' in target) return { ...link, verdict: 'skip', detail: `not probed: ${target.unprobed}` };
      const url = `${baseUrl(link.callee)}${target.probe.path}`;
      const [namedStatus, bareStatus, malformedStatus] = await Promise.all([
        status(url, { [SERVICE_TOKEN_HEADER]: bareClientId(link.caller) }),
        status(url, {}),
        target.probe.premock === undefined ? undefined : status(url, { [SERVICE_TOKEN_HEADER]: MALFORMED_CLIENT_ID }),
      ]);
      return judgeLink(link, target.probe, { namedStatus, bareStatus, malformedStatus });
    }),
  );
}

/**
 * Ask each binder that no stack service calls, directly, on the slot's own
 * loopback address: three GETs of its read-only probe (a plain client id, no
 * header, a malformed value). Ids without a probe are left out.
 */
export async function checkBinders(
  fetchFn: IdentityFetch,
  ids: readonly ServiceId[],
  baseUrl: (id: ServiceId) => string,
): Promise<BinderCheck[]> {
  const status = (url: string, headers: Record<string, string>): Promise<number> => fetchFn(url, headers).catch(() => 0);
  const checks = await Promise.all(
    ids.map(async (id): Promise<BinderCheck | null> => {
      const target = IDENTITY_TARGETS[id];
      if (target === undefined || !('probe' in target)) return null;
      const url = `${baseUrl(id)}${target.probe.path}`;
      const [namedStatus, bareStatus, malformedStatus] = await Promise.all([
        status(url, { [SERVICE_TOKEN_HEADER]: VERIFY_CLIENT_ID }),
        status(url, {}),
        status(url, { [SERVICE_TOKEN_HEADER]: MALFORMED_CLIENT_ID }),
      ]);
      return judgeBinder(id, target.probe, { namedStatus, bareStatus, malformedStatus });
    }),
  );
  return checks.filter((c): c is BinderCheck => c !== null);
}

// ── exposure: is a mock-binding service answering beyond loopback? ───────────

/**
 * THIS machine's own non-loopback addresses (a LAN address, a container bridge),
 * as URL hosts. IPv6 link-local addresses are left out (they need a zone id).
 * Nothing here is another machine: a connection to one of these never leaves
 * the host.
 */
export function ownNonLoopbackHosts(): string[] {
  const hosts: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal) continue;
      if (a.family === 'IPv4') hosts.push(a.address);
      else if (!a.address.toLowerCase().startsWith('fe80:')) hosts.push(`[${a.address}]`);
    }
  }
  return [...new Set(hosts)];
}

/** The seam: ask one mock-binding service, on this machine's own addresses, whether it is exposed. */
export type MockExposureProbe = (service: ServiceId, port: number) => Promise<ExposureCheck>;

const EXPOSURE_TIMEOUT_MS = 2000;

/**
 * Send the service's own service-only probe, carrying a caller's bare name, to
 * `http://<own address>:<port>` for every non-loopback address of this machine.
 * A loopback-bound service refuses the connection; one on every interface that
 * binds the mock answers — which is exactly what a network peer would get.
 *
 * The name sent is a caller the manifest declares for the service, else the
 * service's own name. For a `premock` probe, an address that took the name is
 * asked once more with a value no mock accepts (see `judgeExposure`). A binder
 * with no read-only service-only call is reported `unchecked`, never guessed at.
 */
export function makeMockExposureProbe(
  fetchFn: IdentityFetch = async (url, headers) =>
    (await fetch(url, { headers, signal: AbortSignal.timeout(EXPOSURE_TIMEOUT_MS) })).status,
  hosts: () => string[] = ownNonLoopbackHosts,
): MockExposureProbe {
  return async (service, port) => {
    const target = IDENTITY_TARGETS[service];
    if (target === undefined || 'skip' in target) return judgeExposure(service, []);
    if ('unprobed' in target) {
      return { service, verdict: 'unchecked', detail: `not asked — ${target.unprobed}; the service itself refuses to start with the mock unless it is given the loopback address` };
    }
    const probe = target.probe;
    const caller = identityLinks(manifestLinkSource()).find((l) => l.callee === service)?.caller ?? service;
    const ask = (address: string, token: string): Promise<number> =>
      fetchFn(`http://${address}:${port}${probe.path}`, { [SERVICE_TOKEN_HEADER]: token }).catch(() => 0);
    const observations = await Promise.all(
      hosts().map(async (address) => {
        const status = await ask(address, bareClientId(caller));
        // Only where the name was not refused, and only for a service whose older
        // checkouts trusted the header without a mock.
        const again = probe.premock !== undefined && status !== 0 && status !== 401 && status !== 403;
        return { address, status, ...(again ? { malformedStatus: await ask(address, MALFORMED_CLIENT_ID) } : {}) };
      }),
    );
    return judgeExposure(service, observations, probe);
  };
}

// ── attaching the tunnel: ask every mock binder on its slot-0 port ───────────

/** The HTTP seam for the tunnel check: never throws; classifies a failure (tests inject a fake). */
export type OutcomeFetch = (url: string, headers: Record<string, string>) => Promise<HttpOutcome>;

const TUNNEL_PROBE_TIMEOUT_MS = 2000;

/** Error codes that mean "nothing can be listening there", not "no answer". */
const NOTHING_THERE = new Set(['ECONNREFUSED', 'EADDRNOTAVAIL', 'ENETUNREACH', 'EAFNOSUPPORT', 'EHOSTUNREACH']);

export function makeRealOutcomeFetch(timeoutMs = TUNNEL_PROBE_TIMEOUT_MS): OutcomeFetch {
  return async (url, headers) => {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      await res.body?.cancel().catch(() => undefined);
      return { status: res.status };
    } catch (err) {
      const e = err as { name?: string; message?: string; cause?: { code?: string } };
      const code = e.cause?.code;
      if (code !== undefined && NOTHING_THERE.has(code)) return { absent: true };
      return { error: e.name === 'TimeoutError' ? `no answer within ${timeoutMs} ms` : (code ?? e.message ?? 'request failed') };
    }
  };
}

/** The loopback addresses a slot-0 port is asked on (a process may listen on either). */
export const LOOPBACK_ADDRESSES = ['127.0.0.1', '[::1]'] as const;

/** Everything the tunnel check needs about one binder besides HTTP. */
export interface TunnelBinderContext {
  pidAlive: boolean;
  recorded: 'mock' | 'off' | null;
  /** The service's health path (asked of a binder with no read-only probe, to see whether it listens). */
  healthPath: string;
}

export type TunnelBinderProbe = (service: ServiceId, port: number, ctx: TunnelBinderContext) => Promise<TunnelBinderCheck>;

/**
 * Ask one mock binder, on its slot-0 port at each loopback address, the mock's
 * own question (a bare service name); for a probe declared `premock`, an address
 * that took it is asked once more with a value no mock accepts. A binder with no
 * read-only probe is asked its health path, only to learn whether it listens.
 */
export function makeTunnelBinderProbe(fetchFn: OutcomeFetch = makeRealOutcomeFetch()): TunnelBinderProbe {
  return async (service, port, ctx) => {
    const target = IDENTITY_TARGETS[service];
    const named = await Promise.all(
      LOOPBACK_ADDRESSES.map(async (address) => {
        const base = `http://${address}:${port}`;
        if (target === undefined || 'skip' in target || 'unprobed' in target) {
          return { address, outcome: await fetchFn(`${base}/${ctx.healthPath.replace(/^\/+/, '')}`, {}) };
        }
        const probe = target.probe;
        const caller = identityLinks(manifestLinkSource()).find((l) => l.callee === service)?.caller ?? service;
        const outcome = await fetchFn(`${base}${probe.path}`, { [SERVICE_TOKEN_HEADER]: bareClientId(caller) });
        const again = probe.premock !== undefined && 'status' in outcome && outcome.status !== 401 && outcome.status !== 403;
        return { address, outcome, ...(again ? { malformed: await fetchFn(`${base}${probe.path}`, { [SERVICE_TOKEN_HEADER]: MALFORMED_CLIENT_ID }) } : {}) };
      }),
    );
    return judgeTunnelBinder(service, { named, pidAlive: ctx.pidAlive, recorded: ctx.recorded });
  };
}
