/**
 * The per-link service-identity check (soa#605) — the HTTP half of
 * `ss stack verify --service-identity`. Two GETs per link against the callee's
 * service-only probe: one carrying the caller's bare name as `x-service-token`,
 * one with no header. No token is minted and nothing is read from anywhere but
 * the slot's own processes.
 */

import { networkInterfaces } from 'node:os';
import {
  IDENTITY_TARGETS,
  bareClientId,
  identityLinks,
  judgeExposure,
  judgeLink,
  manifestLinkSource,
} from '../core/service-identity.js';
import type { ExposureCheck, IdentityLink, LinkCheck } from '../core/service-identity.js';
import type { ServiceId } from '../core/manifest/index.js';

/** The HTTP seam: resolve to the response status (tests inject a fake). */
export type IdentityFetch = (url: string, headers: Record<string, string>) => Promise<number>;

const PROBE_TIMEOUT_MS = 5000;

export function makeRealIdentityFetch(): IdentityFetch {
  return async (url, headers) => (await fetch(url, { headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })).status;
}

/** Check every link; a callee with no mock verifier is reported as `skip`, never probed. */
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
      const url = `${baseUrl(link.callee)}${target.probe.path}`;
      const [namedStatus, bareStatus] = await Promise.all([
        status(url, { 'x-service-token': bareClientId(link.caller) }),
        status(url, {}),
      ]);
      return judgeLink(link, target.probe.procedure, { namedStatus, bareStatus });
    }),
  );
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
 */
export function makeMockExposureProbe(
  fetchFn: IdentityFetch = async (url, headers) =>
    (await fetch(url, { headers, signal: AbortSignal.timeout(EXPOSURE_TIMEOUT_MS) })).status,
  hosts: () => string[] = ownNonLoopbackHosts,
): MockExposureProbe {
  return async (service, port) => {
    const target = IDENTITY_TARGETS[service];
    if (target === undefined || 'skip' in target) return judgeExposure(service, []);
    const caller = identityLinks(manifestLinkSource()).find((l) => l.callee === service)?.caller ?? service;
    const headers = { 'x-service-token': bareClientId(caller) };
    const observations = await Promise.all(
      hosts().map(async (address) => ({
        address,
        status: await fetchFn(`http://${address}:${port}${target.probe.path}`, headers).catch(() => 0),
      })),
    );
    return judgeExposure(service, observations);
  };
}
