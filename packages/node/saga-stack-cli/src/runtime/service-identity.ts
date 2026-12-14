/**
 * The per-link service-identity check (soa#605) — the HTTP half of
 * `ss stack verify --service-identity`. Two GETs per link against the callee's
 * service-only probe: one carrying the caller's bare name as `x-service-token`,
 * one with no header. No token is minted and nothing is read from anywhere but
 * the slot's own processes.
 */

import { IDENTITY_TARGETS, bareClientId, judgeLink } from '../core/service-identity.js';
import type { IdentityLink, LinkCheck } from '../core/service-identity.js';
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
