/**
 * Service identity in a synthetic-dev slot (soa#605) — PURE.
 *
 * Deployed, a Saga service calls another with a token minted by iam-api, sent
 * as `x-service-token` and verified by the callee. A slot does NOT run that
 * path. Instead `ss` sets ONE switch on every process it launches:
 *
 *   SAGA_LOCAL_SERVICE_IDENTITY=mock
 *
 * and each API that would otherwise refuse the call binds a MOCK verifier: it
 * takes the `x-service-token` value as the caller's client id, verbatim, with
 * no token, no iam-api round trip and no credentials of any kind. The services
 * gate the mock themselves (legal only in a local process; refused beside
 * `SVCCRED_ENABLED=true`), so the switch is inert anywhere else. Callers do not
 * change: they already send their bare service name locally.
 *
 * `ss` never sets the switch on a stack reachable from outside, because a
 * mock-verifying process must not sit behind a public name. "Reachable" is the
 * tunnel's real state, not one command's flag (runtime/tunnel-state.ts):
 *  - a launch under `--tunnel`, OR any slot-0 launch made while the tunnel
 *    process is running (`up`, `restart`, `e2e run`, `develop`), forces the
 *    switch empty, which the services read as "unset";
 *  - attaching the tunnel (`stack tunnel up`, `up --tunnel`) is refused while a
 *    mock-capable service launched with the switch may still be running.
 *
 * What the mock does NOT exercise: token minting, issuer and audience checks,
 * expiry, scopes. Those are only covered in a deployed environment — which never
 * sets the switch. See docs/service-identity.md.
 */

import { manifest as defaultManifest } from './manifest/index.js';
import type { DepKind, Manifest, ServiceId } from './manifest/index.js';

// ── the switch ───────────────────────────────────────────────────────────────

/** The env key every mock-capable service reads (from its raw process env). */
export const SERVICE_IDENTITY_ENV_KEY = 'SAGA_LOCAL_SERVICE_IDENTITY';
/** The only value that requests the mock. */
export const SERVICE_IDENTITY_MOCK = 'mock';

export type ServiceIdentityMode = 'mock' | 'off';

/** `off` exactly when the stack is tunnelled (a public name fronts the processes). */
export function serviceIdentityMode(tunnelled: boolean): ServiceIdentityMode {
  return tunnelled ? 'off' : 'mock';
}

/**
 * The switch as launch env. Under a tunnel the key is set EMPTY rather than
 * left out: the launcher layers a service's env over the parent shell's, so an
 * absent key would let a `SAGA_LOCAL_SERVICE_IDENTITY=mock` exported in the
 * developer's shell leak into a publicly reachable process. Empty means "unset"
 * to every service that reads the switch.
 */
export function serviceIdentityEnv(tunnelled: boolean): Record<string, string> {
  return { [SERVICE_IDENTITY_ENV_KEY]: tunnelled ? '' : SERVICE_IDENTITY_MOCK };
}

const REFUSED = 'service-only calls into programs-api and authz-api will be refused.';

/** The one line `up --tunnel` prints. */
export const TUNNEL_NOTICE =
  `service identity: the mock verifier is OFF under --tunnel (${SERVICE_IDENTITY_ENV_KEY} is not set on a publicly ` +
  `reachable stack) — ${REFUSED}`;

/** The one line a launch prints when it was not asked for a tunnel but one is attached. */
export const TUNNEL_ATTACHED_NOTICE =
  `service identity: the mock verifier is OFF because the tunnel is attached (its frpc process is running, so ` +
  `${SERVICE_IDENTITY_ENV_KEY} is not set) — ${REFUSED} To get it back: \`ss stack tunnel down\`, then relaunch.`;

/**
 * Does a recorded adopt contract (the launcher's `<id>.env-contract` body: a
 * JSON object of the guarded launch-env keys) say the service was launched with
 * the mock switch? Absent or unreadable ⇒ no: nothing this CLI launched.
 */
export function contractRecordsMock(body: string | null): boolean {
  if (body === null) return false;
  try {
    const recorded = JSON.parse(body) as Record<string, unknown> | null;
    return recorded?.[SERVICE_IDENTITY_ENV_KEY] === SERVICE_IDENTITY_MOCK;
  } catch {
    return false;
  }
}

/** Why attaching the tunnel is refused, and what to do instead. */
export function tunnelRefusal(services: readonly string[]): string {
  return (
    `refusing to attach the tunnel: ${services.join(', ')} ${services.length === 1 ? 'was' : 'were'} launched with ` +
    `${SERVICE_IDENTITY_ENV_KEY}=${SERVICE_IDENTITY_MOCK} (the local mock service verifier) and may still be running — ` +
    'a mock-verifying process must not sit behind a public name. Run `ss stack down`, then `ss stack up --tunnel` ' +
    '(it relaunches every service with the mock off, then starts the tunnel).'
  );
}

// ── the topology input ───────────────────────────────────────────────────────
//
// SINGLE-SOURCE SEAM. Everything below derives from a `LinkSource`: a plain list
// of links. Today that list is read from the ss manifest by ONE thin adapter
// (`manifestLinkSource`); a composed mesh manifest that lives outside ss can
// feed the same interface through a different adapter without touching any
// derivation. Nothing past the adapter reads `ServiceDef.dependsOn`/`depKinds`.

/** One declared call between two services. */
export interface MeshLink {
  caller: ServiceId;
  callee: ServiceId;
  /** How the caller depends on the callee, in the source's own vocabulary. */
  kind: DepKind;
  /** True when the call carries the CALLER'S OWN service identity (an `x-service-token`). */
  serviceIdentity: boolean;
}

/** What the derivations need to know about the mesh. */
export interface LinkSource {
  links: readonly MeshLink[];
}

/**
 * Calls that are REAL but deliberately not manifest `dependsOn` edges, because a
 * `dependsOn` edge also pulls the callee into the caller's launch closure.
 *
 * transcripts-api resolves session → org with its own service identity
 * (`sessions.service.orgsByIds`), but `--with playback` is specified to launch
 * the playback services and NOT the stack, so the call cannot become a launch
 * dependency. It is listed here instead and changes no closure.
 *
 * This list is topology knowledge that exists ONLY in ss — the first thing a
 * single source of truth for the mesh should absorb.
 */
export const UNORDERED_LINKS: readonly MeshLink[] = [
  { caller: 'transcripts-api', callee: 'sessions-api', kind: 's2s', serviceIdentity: true },
];

const sourceCache = new WeakMap<Manifest, LinkSource>();

/**
 * The manifest adapter: every `dependsOn` edge as a `MeshLink`, in declaration
 * order. An edge carries a service identity exactly when its `depKinds` entry is
 * `'s2s'` — the manifest's one way of saying "sends a service token".
 */
export function manifestLinkSource(m: Manifest = defaultManifest): LinkSource {
  const cached = sourceCache.get(m);
  if (cached !== undefined) return cached;
  const links: MeshLink[] = [];
  for (const def of Object.values(m.services)) {
    for (const callee of def.dependsOn) {
      const kind = def.depKinds[callee] ?? 'url';
      links.push({ caller: def.id, callee, kind, serviceIdentity: kind === 's2s' });
    }
  }
  for (const link of UNORDERED_LINKS) {
    if (m.services[link.caller] !== undefined && m.services[link.callee] !== undefined) links.push(link);
  }
  const source: LinkSource = { links };
  sourceCache.set(m, source);
  return source;
}

/** One service-identity call — the unit `verify --service-identity` checks. */
export interface IdentityLink {
  caller: ServiceId;
  callee: ServiceId;
}

/**
 * Every link that carries a service identity. With `within`, only the links
 * whose BOTH ends are in that set (a partial `--only` closure).
 */
export function identityLinks(source: LinkSource = manifestLinkSource(), within?: readonly ServiceId[]): IdentityLink[] {
  const scope = within === undefined ? undefined : new Set(within);
  return source.links
    .filter((l) => l.serviceIdentity)
    .filter((l) => scope === undefined || (scope.has(l.caller) && scope.has(l.callee)))
    .map((l) => ({ caller: l.caller, callee: l.callee }));
}

// ── callees: who has a mock, and how to prove it ─────────────────────────────

/** A cheap, read-only, service-only tRPC query used as the per-link proof. */
export interface IdentityProbe {
  /** Path + query string, appended to the callee's base URL. */
  path: string;
  /** Human name of the procedure, for the report. */
  procedure: string;
}

/**
 * How one callee treats a caller's bare name locally: it binds the mock
 * verifier under the switch (`probe` proves it), or it has no mock (`skip` says
 * why its links are not probed).
 */
export type IdentityTarget = { probe: IdentityProbe } | { skip: string };

function trpcGet(procedure: string, input: unknown): string {
  return `/trpc/${procedure}?input=${encodeURIComponent(JSON.stringify(input))}`;
}

/** An id no seed uses, so every probe reads nothing. */
const PROBE_UUID = '00000000-0000-4000-8000-0000000005e0';

/**
 * Every service that is the callee of a service-identity link. A unit test
 * fails when such a link exists whose callee is missing here, so declaring an
 * `'s2s'` edge without deciding how it is served locally fails the build.
 *
 * Each probe is a service-only read chosen to touch no data (an unknown id):
 *  - programs-api  `programs.listByOrganization`.
 *  - authz-api     `authz.valuesAt`.
 */
export const IDENTITY_TARGETS: Partial<Record<ServiceId, IdentityTarget>> = {
  'programs-api': {
    probe: {
      procedure: 'programs.listByOrganization',
      path: trpcGet('programs.listByOrganization', { organizationId: PROBE_UUID }),
    },
  },
  'authz-api': {
    probe: {
      procedure: 'authz.valuesAt',
      path: trpcGet('authz.valuesAt', { scope: { kind: 'program', id: PROBE_UUID } }),
    },
  },
  'sessions-api': {
    skip: 'no mock verifier yet: sessions-api trusts a bare service name whenever its own verifier is off',
  },
  'iam-api': {
    skip: 'no mock verifier yet: local iam-api does not read the service header at all',
  },
};

/** A wiring gap: a service-identity link whose callee `IDENTITY_TARGETS` does not cover. */
export interface IdentityGap {
  service: ServiceId;
  problem: string;
}

/** Empty for a well-formed source; the coverage test asserts that. */
export function identityGaps(source: LinkSource = manifestLinkSource()): IdentityGap[] {
  const callees = [...new Set(identityLinks(source).map((l) => l.callee))];
  return callees
    .filter((callee) => IDENTITY_TARGETS[callee] === undefined)
    .map((callee) => ({ service: callee, problem: 'target of a service-identity link with no IDENTITY_TARGETS entry' }));
}

/**
 * The value a caller sends as `x-service-token` locally: its bare service name
 * (ads-adm-api sends `ads-adm-api`). The mock uses it verbatim as the client id.
 */
export function bareClientId(caller: ServiceId): string {
  return caller;
}

// ── verify: one real service-only call per link ──────────────────────────────

export type LinkVerdict = 'pass' | 'fail' | 'skip';

export interface LinkCheck {
  caller: ServiceId;
  callee: ServiceId;
  verdict: LinkVerdict;
  /** What happened, in words. Never a header value. */
  detail: string;
}

const refused = (status: number): boolean => status === 401 || status === 403;

/**
 * Judge one link from the two observations the runtime made (PURE):
 * `namedStatus` — the callee's answer to the probe carrying the caller's bare
 * name; `bareStatus` — its answer to the SAME probe with no header, the negative
 * control (a callee that answers a headerless service-only call is not gating
 * it at all). Status 0 means unreachable.
 */
export function judgeLink(
  link: IdentityLink,
  procedure: string,
  obs: { namedStatus: number; bareStatus: number },
): LinkCheck {
  const base = { caller: link.caller, callee: link.callee };
  const fail = (detail: string): LinkCheck => ({ ...base, verdict: 'fail', detail: `${procedure}: ${detail}` });
  if (obs.namedStatus === 0) return fail('callee unreachable');
  if (refused(obs.namedStatus)) {
    return fail(
      `the caller's bare name was REFUSED (HTTP ${obs.namedStatus}) — the callee did not bind the mock verifier ` +
        `(started without ${SERVICE_IDENTITY_ENV_KEY}=${SERVICE_IDENTITY_MOCK}, or built from a branch without it)`,
    );
  }
  if (obs.namedStatus >= 500) return fail(`HTTP ${obs.namedStatus}`);
  if (!refused(obs.bareStatus)) {
    return fail(
      `bare name accepted (HTTP ${obs.namedStatus}) but a call with NO header was not refused ` +
        `(${obs.bareStatus === 0 ? 'unreachable' : `HTTP ${obs.bareStatus}`})`,
    );
  }
  const note = obs.namedStatus < 300 ? '' : ' (identified; probe input rejected)';
  return { ...base, verdict: 'pass', detail: `${procedure}: HTTP ${obs.namedStatus}${note}; no header refused` };
}
