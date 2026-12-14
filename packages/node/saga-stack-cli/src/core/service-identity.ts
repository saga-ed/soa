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
 * LISTEN ADDRESS. A process that binds the mock takes
 * the caller's word for who it is, so it must not be reachable by anyone but
 * the developer's own processes: whenever a launch carries the switch, every
 * service that binds the mock (programs-api, authz-api) is ALSO told to listen
 * on loopback (`SAGA_LOCAL_BIND_HOST=127.0.0.1`). The rule is enforced three
 * ways: a mock binder with no bind setting is refused at plan time
 * (`identityLaunchEnv`), the bind key is part of the adopt contract, and after
 * launch `ss` asks the service the mock's own question on this machine's
 * non-loopback addresses and stops it if it answers (`judgeExposure`).
 *
 * What the mock does NOT exercise: token minting, issuer and audience checks,
 * expiry, scopes. Those are only covered in a deployed environment — which never
 * sets the switch. See docs/service-identity.md.
 */

import { manifest as defaultManifest } from './manifest/index.js';
import type { DepKind, Manifest, ServiceBind, ServiceId } from './manifest/index.js';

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

// ── the listen address ───────────────────────────────────────────────────────

/** The env key a mock-binding service reads as its listen host. Set by `ss` only. */
export const BIND_HOST_ENV_KEY = 'SAGA_LOCAL_BIND_HOST';
/** The only listen address a mock-verifying process may have. */
export const LOOPBACK_HOST = '127.0.0.1';

/** How one service's listen address comes out for a launch — what `up` reports. */
export interface ServiceBindReport {
  /** `127.0.0.1` / `localhost`, or `all interfaces` when nothing narrows it. */
  address: string;
  /** What decides it, in words (a `KEY=value` pair when `ss` sets one). */
  via: string;
  /** True when the address is loopback. */
  loopback: boolean;
}

/** Does this service bind the mock verifier under the switch? (It has a probe in `IDENTITY_TARGETS`.) */
export function bindsMock(id: ServiceId): boolean {
  const target = IDENTITY_TARGETS[id];
  return target !== undefined && 'probe' in target;
}

/** Why a mock-binding service with no bind setting is refused. */
export function noBindSettingRefusal(id: string): string {
  return (
    `refusing to launch ${id} with ${SERVICE_IDENTITY_ENV_KEY}=${SERVICE_IDENTITY_MOCK}: it binds the mock service ` +
    'verifier but its manifest entry has no `bind` setting, so it cannot be told to listen on loopback only. ' +
    `Teach the service a listen-host setting and declare it (ServiceDef.bind), or launch it without the mock.`
  );
}

/**
 * The service-identity part of ONE service's launch env: the switch, plus the
 * loopback bind for a service that binds the mock. The single place both keys
 * are produced, so the mock is never set on a mock-binding service without the
 * loopback bind:
 *  - tunnelled ⇒ the switch forced empty, NO bind key (today's listen address:
 *    the mock is off, and the tunnel client dials the service on this machine);
 *  - otherwise ⇒ the switch, and for a mock binder its bind key = loopback.
 *    A mock binder with no `env` bind setting is REFUSED (throws) unless it is
 *    declared loopback on every launch.
 */
export function identityLaunchEnv(
  id: ServiceId,
  bind: ServiceBind | undefined,
  tunnelled: boolean,
): Record<string, string> {
  const env = serviceIdentityEnv(tunnelled);
  if (tunnelled || !bindsMock(id)) return env;
  if (bind === undefined) throw new Error(noBindSettingRefusal(id));
  return bind.kind === 'env' ? { ...env, [bind.key]: LOOPBACK_HOST } : env;
}

/**
 * Is this resolved launch env safe for this service (PURE)? Null when it is; the
 * problem in words when the env carries the mock switch for a mock-binding
 * service WITHOUT its loopback bind. Run over the FINAL env (after per-service
 * and lane overrides), so no later layer can undo the rule unnoticed.
 */
export function mockBindProblem(
  id: ServiceId,
  bind: ServiceBind | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (env[SERVICE_IDENTITY_ENV_KEY] !== SERVICE_IDENTITY_MOCK || !bindsMock(id)) return null;
  if (bind === undefined) return noBindSettingRefusal(id);
  if (bind.kind === 'loopback') return null;
  const got = env[bind.key];
  if (got === LOOPBACK_HOST) return null;
  return (
    `${id} carries ${SERVICE_IDENTITY_ENV_KEY}=${SERVICE_IDENTITY_MOCK} without ${bind.key}=${LOOPBACK_HOST} ` +
    `(${got === undefined ? 'unset' : `"${got}"`}): a mock-verifying process must listen on loopback only.`
  );
}

/** The listen address a launch gives one service, for `--dry-run` and JSON output (PURE). */
export function bindReport(
  id: ServiceId,
  bind: ServiceBind | undefined,
  env: Readonly<Record<string, string | undefined>>,
): ServiceBindReport {
  if (bind?.kind === 'loopback') return { address: 'loopback', via: bind.by, loopback: true };
  if (bind?.kind === 'env') {
    const value = env[bind.key];
    if (value !== undefined && value !== '') {
      return { address: value, via: `${bind.key}=${value}`, loopback: value === LOOPBACK_HOST };
    }
    return { address: 'all interfaces', via: `${bind.key} not set (the mock verifier is off)`, loopback: false };
  }
  return { address: 'all interfaces', via: 'no bind setting (a code change in the service is needed)', loopback: false };
}

/**
 * The bind report for a set of services from the manifest alone — the same
 * `identityLaunchEnv` the launch plan uses, so `--dry-run` shows what a launch
 * would set without resolving a launch context.
 */
export function plannedBinds(
  ids: readonly ServiceId[],
  tunnelled: boolean,
  m: Manifest = defaultManifest,
): Partial<Record<ServiceId, ServiceBindReport>> {
  const out: Partial<Record<ServiceId, ServiceBindReport>> = {};
  for (const id of ids) {
    const bind = m.services[id].bind;
    out[id] = bindReport(id, bind, identityLaunchEnv(id, bind, tunnelled));
  }
  return out;
}

/** One line for the text summary: who is on loopback because of the mock, and who is not on loopback at all. */
export function bindLine(binds: Partial<Record<ServiceId, ServiceBindReport>>): string {
  const entries = Object.entries(binds) as Array<[ServiceId, ServiceBindReport]>;
  const set = entries.filter(([id, b]) => bindsMock(id) && b.loopback).map(([id]) => id);
  const open = entries.filter(([, b]) => !b.loopback).map(([id]) => id);
  const parts = [
    ...(set.length > 0 ? [`${set.join(', ')} on ${LOOPBACK_HOST} (${BIND_HOST_ENV_KEY}; they bind the mock verifier)`] : []),
    ...(open.length > 0 ? [`all interfaces: ${open.join(', ')}`] : []),
  ];
  return `service bind: ${parts.length > 0 ? parts.join('; ') : 'every launched service is on loopback'}`;
}

// ── verify: the static bind assertion ────────────────────────────────────────

export interface BindCheck {
  service: ServiceId;
  verdict: 'pass' | 'fail';
  detail: string;
}

/**
 * The STATIC half of `verify --service-identity` for the listen address (PURE,
 * no network): for every service in `ids` that binds the mock,
 *  1. the launch plan — the env `identityLaunchEnv` hands it for the slot's
 *     current tunnel state — must not carry the mock without the loopback bind;
 *  2. the contract the launcher RECORDED when it last started the service
 *     (`recorded(id)`: the `<id>.env-contract` body, null when absent) must not
 *     either — a process started by a CLI from before the bind rule fails here.
 */
export function staticBindChecks(
  ids: readonly ServiceId[],
  tunnelled: boolean,
  recorded: (id: ServiceId) => string | null,
  m: Manifest = defaultManifest,
): BindCheck[] {
  return ids.filter(bindsMock).map((service): BindCheck => {
    const bind = m.services[service].bind;
    let planned: Record<string, string>;
    try {
      planned = identityLaunchEnv(service, bind, tunnelled);
    } catch (err) {
      return { service, verdict: 'fail', detail: `launch plan: ${(err as Error).message}` };
    }
    const planProblem = mockBindProblem(service, bind, planned);
    if (planProblem !== null) return { service, verdict: 'fail', detail: `launch plan: ${planProblem}` };

    let running: Record<string, string | undefined> | null = null;
    try {
      const parsed: unknown = JSON.parse(recorded(service) ?? 'null');
      if (parsed !== null && typeof parsed === 'object') running = parsed as Record<string, string | undefined>;
    } catch {
      running = null;
    }
    const runProblem = running === null ? null : mockBindProblem(service, bind, running);
    if (runProblem !== null) {
      return {
        service,
        verdict: 'fail',
        detail: `recorded launch: ${runProblem} Stop it (\`ss stack down\`) and \`ss stack up\` again.`,
      };
    }
    const plan =
      planned[SERVICE_IDENTITY_ENV_KEY] === SERVICE_IDENTITY_MOCK
        ? `launch plan sets the mock with ${bindReport(service, bind, planned).via}`
        : 'launch plan has the mock off (tunnel), listen address unchanged';
    return { service, verdict: 'pass', detail: `${plan}; ${running === null ? 'no recorded launch' : 'recorded launch agrees'}` };
  });
}

// ── exposure: the mock must not answer on a non-loopback address ─────────────

export type ExposureVerdict =
  /** No non-loopback address of this machine reached the service. */
  | 'loopback-only'
  /** Reachable beyond loopback, but the bare name was refused there: no mock is bound. */
  | 'no-mock'
  /** Reachable beyond loopback AND the bare name was not refused: a network peer can act as any service. */
  | 'exposed'
  /** This machine has no non-loopback address to ask on. */
  | 'unchecked';

export interface ExposureCheck {
  service: ServiceId;
  verdict: ExposureVerdict;
  /** What happened, in words. Never a header value. */
  detail: string;
}

/**
 * Judge one mock-binding service from what its service-only probe answered on
 * each of THIS machine's non-loopback addresses (PURE). Status 0 = unreachable.
 * Fail-closed: any answer that is not a refusal counts as exposed.
 */
export function judgeExposure(
  service: ServiceId,
  observations: ReadonlyArray<{ address: string; status: number }>,
): ExposureCheck {
  if (observations.length === 0) {
    return { service, verdict: 'unchecked', detail: 'this machine has no non-loopback address to check on' };
  }
  const open = observations.filter((o) => o.status !== 0 && !refused(o.status));
  if (open.length > 0) {
    return {
      service,
      verdict: 'exposed',
      detail:
        `answers a service-only call carrying a bare service name on ${open.map((o) => o.address).join(', ')} ` +
        `(HTTP ${open[0]!.status}) — it binds the mock verifier but is NOT listening on loopback only`,
    };
  }
  if (observations.some((o) => o.status !== 0)) {
    return {
      service,
      verdict: 'no-mock',
      detail: 'reachable beyond loopback, but a bare service name is refused there (no mock verifier is bound)',
    };
  }
  return { service, verdict: 'loopback-only', detail: `not reachable on ${observations.map((o) => o.address).join(', ')}` };
}

/** Why a launch is refused when a mock-binding service turned out to be exposed. */
export function exposureRefusal(check: ExposureCheck, bind: ServiceBind | undefined, stopped: boolean): string {
  const key = bind?.kind === 'env' ? bind.key : BIND_HOST_ENV_KEY;
  return (
    `${check.service} ${check.detail}. It was launched with ${key}=${LOOPBACK_HOST} and did not honour it, so anyone ` +
    `on this network could send a service name and reach its service-only operations. ` +
    `${stopped ? 'It has been stopped.' : 'ss could NOT stop it (no pid recorded for it in this slot) — stop it now.'} ` +
    `Its checkout needs the change that makes it listen on ${key} (docs/service-identity.md, "Listen address"); ` +
    'until it has that change, launch it from a checkout that does not bind the mock verifier.'
  );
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
