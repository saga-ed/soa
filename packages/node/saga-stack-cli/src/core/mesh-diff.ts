/**
 * `ss mesh diff` — the PURE comparison (soa#605, step 1).
 *
 * ss's hand-written topology (the services, their `dependsOn`/`depKinds` edges
 * plus `UNORDERED_LINKS` through the link seam, the jobs through the job seam,
 * and the identity targets) against the service-mesh manifest that
 * `ss mesh build` wrote (`mesh.json`). Lists in, manifest in, report out: no IO,
 * no clock, no environment. The command (`commands/mesh/diff.ts`) is a thin
 * shell that reads the file and prints the report.
 *
 * It CHANGES NOTHING: the report only says where the two disagree, so a later
 * step can move one list at a time onto the manifest with evidence.
 *
 * Every compared item lands in exactly one bucket:
 *   - `match`          both sides have it (and, for links and services, agree on the kind);
 *   - `ss-only`        ss has it, the manifest does not, and the manifest's side
 *                      lives in a repository the manifest read;
 *   - `manifest-only`  the manifest has it, ss does not — split by `scope`:
 *                      `stack` (both ends are services ss runs: real drift) or
 *                      `outside` (an end ss does not run: informational);
 *   - `kind-mismatch`  same two ends, a different kind (links), or a different
 *                      frontend/backend kind (services);
 *   - `unknown`        ss has it, the manifest does not, and the manifest's side
 *                      would live in a repository the manifest did NOT read —
 *                      never counted as drift;
 *   - `known-local`    ss has it, the manifest does not, and the manifest's gaps
 *                      file (`mesh-gaps.json`, `known_not_described`) names it
 *                      (or, for a link, either end) as known and deliberately
 *                      not described — never counted as drift.
 */

import type { JobSource } from './jobs.js';
import type { Manifest, RepoKey } from './manifest/index.js';
import type { LinkSource, MeshLink } from './service-identity.js';

/** The report's own shape version (`--output-json`). Bump on any breaking change to `MeshDiffReport`. */
export const MESH_DIFF_REPORT_VERSION = 1;

/** The manifest schema versions this reader understands. 1 has no `coverage`; 2 adds it; later ones only add fields. */
export const MESH_SCHEMA_MIN = 1;
export const MESH_SCHEMA_COVERAGE = 2;

/**
 * ss service name → manifest member id, where the two differ. Every other ss
 * service is looked up under its own name, then under a member's `also_known_as`.
 * A name that resolves to no member is REPORTED (`names[].member === null`),
 * never guessed.
 */
export const SS_TO_MESH_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'connect-api': 'connectv3-api',
  'connect-web': 'connectv3-web',
  'rtsm-api': 'rtsm',
  vishnu: 'vishnu-api',
});

// ── inputs ───────────────────────────────────────────────────────────────────

/** ss's link vocabulary (`DepKind`). */
export type SsLinkKind = 'url' | 's2s' | 'event' | 'browser';

export interface SsServiceInput {
  id: string;
  /** The repository name the service lives in (e.g. `student-data-system`), compared with the manifest's `owner/<name>`. */
  repo: string;
  isFrontend: boolean;
}

export interface SsLinkInput {
  /** The service that depends on `callee` (for an event: the CONSUMER). */
  caller: string;
  /** For an event: the PUBLISHER. */
  callee: string;
  kind: SsLinkKind;
  /** Which hand-written list the link came from. */
  origin: 'dependsOn' | 'unordered';
}

export interface SsJobInput {
  service: string;
  id: string;
}

export interface MeshDiffLists {
  services: readonly SsServiceInput[];
  links: readonly SsLinkInput[];
  jobs: readonly SsJobInput[];
  /** The callees ss has decided how to serve a service identity for (`IDENTITY_TARGETS` keys). */
  identityTargets: readonly string[];
}

/**
 * PURE: ss's hand-written lists, read through the existing seams — the link
 * seam (`LinkSource`: every `dependsOn` edge plus `UNORDERED_LINKS`), the job
 * seam (`JobSource`) and the `IDENTITY_TARGETS` keys. The service set is the
 * manifest's `services` (there is no seam for it). `repoName` turns a `RepoKey`
 * into its repository name. Reads only; changes no list.
 */
export function ssMeshDiffLists(opts: {
  manifest: Manifest;
  links: LinkSource;
  unordered: readonly MeshLink[];
  jobs: JobSource;
  identityTargets: readonly string[];
  repoName: (repo: RepoKey) => string;
}): MeshDiffLists {
  return {
    services: Object.values(opts.manifest.services).map((d) => ({ id: d.id, repo: opts.repoName(d.repo), isFrontend: d.isFrontend })),
    links: opts.links.links.map((l) => ({ caller: l.caller, callee: l.callee, kind: l.kind, origin: opts.unordered.includes(l) ? 'unordered' : 'dependsOn' })),
    jobs: opts.jobs.list().map((j) => ({ service: j.service, id: j.id })),
    identityTargets: [...opts.identityTargets],
  };
}

// ── the manifest, as far as the diff reads it ────────────────────────────────

export interface MeshMember {
  id: string;
  also_known_as: string[];
  kind: string;
  repo?: string;
}

export interface MeshLinkEntry {
  from: string;
  to: string;
  kind: string;
  sign_in: string;
  via?: { event?: string };
  to_read?: boolean;
  /** The link exists only when a setting is on (read by `ss mesh closure`; the diff ignores it). */
  conditional?: true;
  /** The environments the link exists in, when the manifest says (read by `ss mesh closure`; the diff ignores it). */
  envs?: string[];
}

export interface MeshJobEntry {
  member: string;
  id: string;
  kind: string;
}

/** A datastore or broker and the members attached to it (read by `ss mesh closure`; the diff ignores it). */
export interface MeshDatastoreEntry {
  id: string;
  kind: string;
  attached_by: string[];
}

export interface MeshCoverageBlock {
  state: string;
  repos_absent: string[];
  repos_out_of_step: string[];
  repos_read: { repo: string; commit: string }[];
}

/** The parts of `mesh.json` the diff reads. Unknown keys are ignored (later schema versions only add). */
export interface MeshManifestView {
  schemaVersion: number;
  generatedAt: string | null;
  coverage: MeshCoverageBlock | null;
  inputs: string[];
  members: MeshMember[];
  links: MeshLinkEntry[];
  browserLinks: MeshLinkEntry[];
  jobs: MeshJobEntry[];
  /** The manifest's `datastores` (additive; absent from hand-built views). */
  datastores?: MeshDatastoreEntry[];
}

export type MeshParseResult =
  | { ok: true; manifest: MeshManifestView }
  | { ok: false; problem: 'unreadable' | 'schema'; message: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const objs = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * PURE: parse a `mesh.json` body. `unreadable` = not JSON / not an object;
 * `schema` = no integer `schema_version` ≥ 1, or a required array is not an array.
 * Entries missing their key fields are dropped (the tool validates its output
 * strictly, so this only guards a hand-edited file).
 */
export function parseMeshManifest(body: string): MeshParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (e) {
    return { ok: false, problem: 'unreadable', message: `not JSON (${(e as Error).message})` };
  }
  if (!isObj(raw)) return { ok: false, problem: 'unreadable', message: 'not a JSON object' };
  const v = raw.schema_version;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < MESH_SCHEMA_MIN) {
    return { ok: false, problem: 'schema', message: `schema_version is ${JSON.stringify(v ?? null)}; this ss reads ${MESH_SCHEMA_MIN} or later` };
  }
  for (const key of ['members', 'links', 'browser_links', 'jobs', 'datastores'] as const) {
    if (raw[key] !== undefined && !Array.isArray(raw[key])) {
      return { ok: false, problem: 'schema', message: `${key} is not an array` };
    }
  }
  if (!Array.isArray(raw.members)) return { ok: false, problem: 'schema', message: 'members is missing' };

  const link = (o: Record<string, unknown>): MeshLinkEntry | null => {
    const from = str(o.from);
    const to = str(o.to);
    const kind = str(o.kind);
    if (!from || !to || !kind) return null;
    const via = isObj(o.via) ? { event: str(o.via.event) } : undefined;
    return { from, to, kind, sign_in: str(o.sign_in) ?? 'unknown', via, ...(o.to_read === false ? { to_read: false } : {}), ...(o.conditional === true ? { conditional: true as const } : {}), ...(Array.isArray(o.envs) ? { envs: strs(o.envs) } : {}) };
  };
  const cov = raw.coverage;
  const coverage: MeshCoverageBlock | null =
    isObj(cov) && typeof cov.state === 'string'
      ? {
          state: cov.state,
          repos_absent: strs(cov.repos_absent),
          repos_out_of_step: strs(cov.repos_out_of_step),
          repos_read: objs(cov.repos_read)
            .map((r) => ({ repo: str(r.repo) ?? '', commit: str(r.commit) ?? '' }))
            .filter((r) => r.repo !== ''),
        }
      : null;

  return {
    ok: true,
    manifest: {
      schemaVersion: v,
      generatedAt: str(raw.generated_at) ?? null,
      coverage,
      inputs: objs(raw.inputs)
        .map((i) => str(i.repo))
        .filter((r): r is string => r !== undefined),
      members: objs(raw.members)
        .map((m) => ({ id: str(m.id) ?? '', also_known_as: strs(m.also_known_as), kind: str(m.kind) ?? '', repo: str(m.repo) }))
        .filter((m) => m.id !== ''),
      links: objs(raw.links)
        .map(link)
        .filter((l): l is MeshLinkEntry => l !== null),
      browserLinks: objs(raw.browser_links)
        .map(link)
        .filter((l): l is MeshLinkEntry => l !== null),
      jobs: objs(raw.jobs)
        .map((j) => ({ member: str(j.member) ?? '', id: str(j.id) ?? '', kind: str(j.kind) ?? '' }))
        .filter((j) => j.member !== '' && j.id !== ''),
      datastores: objs(raw.datastores)
        .map((d) => ({ id: str(d.id) ?? '', kind: str(d.kind) ?? '', attached_by: strs(d.attached_by) }))
        .filter((d) => d.id !== ''),
    },
  };
}

// ── the gaps file ────────────────────────────────────────────────────────────

/**
 * What the diff knows of the gaps file the mesh tool writes beside `mesh.json`
 * (`mesh-gaps.json`). Only its `known_not_described` list is read: entries with
 * a string `id` (other fields, such as a reason or who references it, are ignored).
 *  - `read`       the file was read; `known` holds those ids (possibly none);
 *  - `absent`     no file at `path` (or none was given) — read as no known items;
 *  - `unreadable` the file exists but could not be read — read as absent;
 *  - `malformed`  not JSON, not an object, or `known_not_described` is not a list — read as absent.
 */
export interface MeshGapsInfo {
  state: 'read' | 'absent' | 'unreadable' | 'malformed';
  path: string | null;
  known: string[];
  /** Why the file could not be used (`unreadable` / `malformed` only). */
  message?: string;
}

/** The gaps when none was looked for. */
export const NO_GAPS: MeshGapsInfo = Object.freeze({ state: 'absent', path: null, known: [] }) as MeshGapsInfo;

/**
 * PURE: parse a gaps file body. A missing `known_not_described` key is an empty
 * list (the file may carry only other findings); entries without a string `id`
 * are dropped. Never throws.
 */
export function parseMeshGaps(body: string, path: string | null = null): MeshGapsInfo {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (e) {
    return { state: 'malformed', path, known: [], message: `not JSON (${(e as Error).message})` };
  }
  if (!isObj(raw)) return { state: 'malformed', path, known: [], message: 'not a JSON object' };
  const list = raw.known_not_described;
  if (list !== undefined && !Array.isArray(list)) return { state: 'malformed', path, known: [], message: 'known_not_described is not an array' };
  const known = objs(list)
    .map((o) => str(o.id))
    .filter((id): id is string => id !== undefined && id !== '');
  return { state: 'read', path, known: [...new Set(known)].sort() };
}

// ── names ────────────────────────────────────────────────────────────────────

export interface NameMapping {
  ss: string;
  /** The member it resolves to; `null` = none (reported, not guessed). */
  member: string | null;
  /** How: `same` name, the `table` above, or a member's `alias` (`also_known_as`). */
  via: 'same' | 'table' | 'alias' | null;
}

/** PURE: resolve every ss service to a manifest member. */
export function mapNames(ssIds: readonly string[], members: readonly MeshMember[], table: Readonly<Record<string, string>> = SS_TO_MESH_NAMES): NameMapping[] {
  const ids = new Set(members.map((m) => m.id));
  const byAlias = new Map<string, string>();
  for (const m of members) for (const a of m.also_known_as) if (!byAlias.has(a)) byAlias.set(a, m.id);
  return ssIds.map((ss) => {
    const target = table[ss];
    if (target !== undefined && ids.has(target)) return { ss, member: target, via: 'table' };
    if (ids.has(ss)) return { ss, member: ss, via: 'same' };
    for (const name of target !== undefined ? [target, ss] : [ss]) {
      const hit = byAlias.get(name);
      if (hit !== undefined) return { ss, member: hit, via: 'alias' };
    }
    return { ss, member: null, via: null };
  });
}

// ── kinds ────────────────────────────────────────────────────────────────────

/** Which list a link belongs to: service calls, events, or browser references. */
type LinkFamily = 'service' | 'event' | 'browser';

const familyOfSs = (k: SsLinkKind): LinkFamily => (k === 'event' ? 'event' : k === 'browser' ? 'browser' : 'service');

/**
 * The explicit kind map: which ss kinds a manifest link is consistent with.
 *  - `links[]` with kind `event`                         → `event` (the manifest runs publisher → consumer; ss runs consumer → publisher)
 *  - `browser_links[]`                                   → `browser`
 *  - any other `links[]` entry, by `sign_in`:
 *      `service-token`                                   → `s2s`
 *      `service-identity-possible` or `unknown`          → `s2s` or `url` (the manifest cannot tell)
 *      anything else (`none`, `user-cookie`)             → `url`
 *    except kind `token-mint` / `verifies-keyset` (a call to the identity
 *    service to get or check a token), which fits `s2s` or `url`.
 */
export function compatibleSsKinds(l: MeshLinkEntry, browser = false): SsLinkKind[] {
  if (browser) return ['browser'];
  if (l.kind === 'event') return ['event'];
  if (l.kind === 'token-mint' || l.kind === 'verifies-keyset') return ['s2s', 'url'];
  if (l.sign_in === 'service-token') return ['s2s'];
  if (l.sign_in === 'service-identity-possible' || l.sign_in === 'unknown') return ['s2s', 'url'];
  return ['url'];
}

// ── coverage ─────────────────────────────────────────────────────────────────

/** The repository name in an `owner/name` string (the owner is ignored). */
export const repoName = (r: string): string => (r.includes('/') ? r.slice(r.lastIndexOf('/') + 1) : r).toLowerCase();

export interface DiffCoverage {
  /** `unknown` = no coverage block (schema_version 1, or a file without one): never read as complete. */
  state: 'complete' | 'partial' | 'unknown';
  absent: string[];
  outOfStep: string[];
  /** Repositories the manifest read, by name. Under `unknown`: the repositories its inputs and members name. */
  read: string[];
}

/** PURE: what the manifest says it read. */
export function diffCoverage(m: MeshManifestView): DiffCoverage {
  if (m.coverage === null) {
    const read = new Set<string>([...m.inputs.map(repoName), ...m.members.flatMap((x) => (x.repo ? [repoName(x.repo)] : []))]);
    return { state: 'unknown', absent: [], outOfStep: [], read: [...read].sort() };
  }
  const c = m.coverage;
  return {
    state: c.state === 'complete' || c.state === 'partial' ? c.state : 'unknown',
    absent: c.repos_absent.map(repoName),
    outOfStep: c.repos_out_of_step.map(repoName),
    read: c.repos_read.map((r) => repoName(r.repo)),
  };
}

/** A repository was read iff it is in `read` and neither absent nor out of step. */
function wasRead(cov: DiffCoverage, repo: string): boolean {
  const r = repoName(repo);
  return cov.read.includes(r) && !cov.absent.includes(r) && !cov.outOfStep.includes(r);
}

// ── the report ───────────────────────────────────────────────────────────────

export type DiffBucket = 'match' | 'ss-only' | 'manifest-only' | 'kind-mismatch' | 'unknown' | 'known-local';
export const DIFF_BUCKETS: readonly DiffBucket[] = ['match', 'ss-only', 'manifest-only', 'kind-mismatch', 'unknown', 'known-local'];

/** `stack` = every end is a service ss runs; `outside` = at least one is not (only manifest-only items can be). */
export type DiffScope = 'stack' | 'outside';

export interface ManifestLinkRef {
  from: string;
  to: string;
  kind: string;
  signIn: string;
  list: 'links' | 'browser_links';
  event?: string;
  /** The peer was not read (the present side proves the link). */
  toRead?: false;
}

export interface ServiceItem {
  bucket: DiffBucket;
  scope: DiffScope;
  /** The ss service (absent for a manifest-only member). */
  ss?: string;
  member?: string;
  ssKind?: 'frontend' | 'backend';
  memberKind?: string;
  /** For `unknown`: the repository the manifest did not read. */
  repo?: string;
}

export interface LinkItem {
  bucket: DiffBucket;
  scope: DiffScope;
  /** In ss orientation: `caller` depends on `callee` (for an event, consumer → publisher). ss names where mapped, else member ids. */
  caller: string;
  callee: string;
  ss?: { kind: SsLinkKind; origin: SsLinkInput['origin'] };
  manifest?: ManifestLinkRef[];
  repo?: string;
}

export interface JobItem {
  bucket: DiffBucket;
  scope: DiffScope;
  /** ss service name where mapped, else the member id. */
  service: string;
  id: string;
  member?: string;
  kind?: string;
  repo?: string;
}

export interface IdentityItem {
  bucket: DiffBucket;
  scope: DiffScope;
  /** A callee of a service-identity call. */
  callee: string;
  member?: string;
  repo?: string;
}

export type BucketCounts = Record<'match' | 'ss-only' | 'manifest-only' | 'kind-mismatch' | 'unknown' | 'outside' | 'known-local', number>;

export interface MeshDiffReport {
  version: typeof MESH_DIFF_REPORT_VERSION;
  manifest: { path: string | null; schemaVersion: number; generatedAt: string | null };
  coverage: DiffCoverage;
  names: NameMapping[];
  /** Counts across services, links, jobs and identity targets. `manifest-only` counts the stack scope; `outside` the rest. */
  summary: BucketCounts;
  /** True iff any `ss-only`, `kind-mismatch` or stack-scope `manifest-only` item exists (`unknown` and `known-local` are not drift). */
  drift: boolean;
  /** The gaps file the `known-local` bucket came from (additive; report version unchanged). */
  gaps: MeshGapsInfo;
  services: ServiceItem[];
  links: LinkItem[];
  jobs: JobItem[];
  identityTargets: IdentityItem[];
}

interface Scoped {
  bucket: DiffBucket;
  scope: DiffScope;
}

/** The first of each run of entries with the same key (a duplicate in an ss list is one item, not a second ss-only). */
function uniqueBy<T>(xs: readonly T[], key: (x: T) => string): T[] {
  const seen = new Set<string>();
  return xs.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** PURE: the whole comparison. */
export function diffMesh(
  input: MeshDiffLists,
  m: MeshManifestView,
  opts: { path?: string | null; table?: Readonly<Record<string, string>>; gaps?: MeshGapsInfo } = {},
): MeshDiffReport {
  const lists: MeshDiffLists = {
    services: uniqueBy(input.services, (s) => s.id),
    links: uniqueBy(input.links, (l) => `${l.caller}\u0000${l.callee}\u0000${l.kind}`),
    jobs: uniqueBy(input.jobs, (j) => `${j.service}\u0000${j.id}`),
    identityTargets: uniqueBy(input.identityTargets, (t) => t),
  };
  const cov = diffCoverage(m);
  const names = mapNames(
    lists.services.map((s) => s.id),
    m.members,
    opts.table,
  );
  const toMember = new Map<string, string>();
  const toSs = new Map<string, string>();
  for (const n of names) {
    if (n.member !== null) {
      toMember.set(n.ss, n.member);
      if (!toSs.has(n.member)) toSs.set(n.member, n.ss);
    }
  }
  // Aliases also resolve a manifest END that names a member by another name.
  const aliasToId = new Map<string, string>();
  for (const mem of m.members) for (const a of mem.also_known_as) if (!aliasToId.has(a)) aliasToId.set(a, mem.id);
  const canon = (end: string): string => aliasToId.get(end) ?? end;
  const ssName = (memberOrEnd: string): string => toSs.get(canon(memberOrEnd)) ?? memberOrEnd;
  const isSsMember = (end: string): boolean => toSs.has(canon(end));
  const repoOf = new Map(lists.services.map((s) => [s.id, s.repo]));
  const unreadRepo = (...ssIds: string[]): string | undefined => {
    for (const id of ssIds) {
      const r = repoOf.get(id);
      if (r !== undefined && !wasRead(cov, r)) return repoName(r);
    }
    return undefined;
  };
  // The gaps file's known-not-described ids, matched by the ss name AFTER the name map
  // (the member it resolved to, else the table's name, else its own name).
  const gaps = opts.gaps ?? NO_GAPS;
  const knownIds = new Set(gaps.known);
  const table = opts.table ?? SS_TO_MESH_NAMES;
  const isKnownLocal = (...ssIds: string[]): boolean => ssIds.some((id) => knownIds.has(toMember.get(id) ?? table[id] ?? id));
  /** An ss item the manifest lacks: unknown (repository not read), known-local (the gaps file names it), else ss-only. */
  const missing = (repo: string | undefined, ...ssIds: string[]): DiffBucket => (repo ? 'unknown' : isKnownLocal(...ssIds) ? 'known-local' : 'ss-only');

  // services ↔ members
  const services: ServiceItem[] = [];
  const memberById = new Map(m.members.map((x) => [x.id, x]));
  for (const s of lists.services) {
    const ssKind = s.isFrontend ? 'frontend' : 'backend';
    const id = toMember.get(s.id);
    if (id === undefined) {
      const repo = unreadRepo(s.id);
      services.push({ bucket: missing(repo, s.id), scope: 'stack', ss: s.id, ssKind, ...(repo ? { repo } : {}) });
      continue;
    }
    const mem = memberById.get(id)!;
    const memberFrontend = mem.kind === 'web';
    services.push({ bucket: memberFrontend === s.isFrontend ? 'match' : 'kind-mismatch', scope: 'stack', ss: s.id, member: id, ssKind, memberKind: mem.kind });
  }
  for (const mem of m.members) {
    if (!toSs.has(mem.id)) services.push({ bucket: 'manifest-only', scope: 'outside', member: mem.id, memberKind: mem.kind });
  }

  // links, grouped by the pair in ss orientation
  type Entry = { ref: ManifestLinkRef; family: LinkFamily; kinds: SsLinkKind[]; used: boolean };
  const pairs = new Map<string, Entry[]>();
  const key = (caller: string, callee: string): string => `${caller}\u0000${callee}`;
  const add = (l: MeshLinkEntry, list: ManifestLinkRef['list']): void => {
    const browser = list === 'browser_links';
    const family: LinkFamily = browser ? 'browser' : l.kind === 'event' ? 'event' : 'service';
    const [caller, callee] = family === 'event' ? [ssName(l.to), ssName(l.from)] : [ssName(l.from), ssName(l.to)];
    const ref: ManifestLinkRef = {
      from: l.from,
      to: l.to,
      kind: l.kind,
      signIn: l.sign_in,
      list,
      ...(l.via?.event ? { event: l.via.event } : {}),
      ...(l.to_read === false ? { toRead: false as const } : {}),
    };
    const k = key(caller, callee);
    const arr = pairs.get(k) ?? [];
    arr.push({ ref, family, kinds: compatibleSsKinds(l, browser), used: false });
    pairs.set(k, arr);
  };
  for (const l of m.links) add(l, 'links');
  for (const l of m.browserLinks) add(l, 'browser_links');

  // Two passes, so the result does not depend on the order of ss's list: first every ss
  // link takes the entries of its own family on its pair (match, or kind mismatch when none
  // fits its kind); only then does a link left with nothing take another family's entries
  // (kind mismatch). An ss link that finds nothing is ss-only (or unknown).
  const linkItems: (LinkItem | undefined)[] = lists.links.map(() => undefined);
  const consume = (l: SsLinkInput, pool: Entry[], bucket: DiffBucket): LinkItem => {
    for (const e of pool) e.used = true;
    return { bucket, scope: 'stack', caller: l.caller, callee: l.callee, ss: { kind: l.kind, origin: l.origin }, manifest: pool.map((e) => e.ref) };
  };
  const freeOn = (l: SsLinkInput): Entry[] => (pairs.get(key(l.caller, l.callee)) ?? []).filter((e) => !e.used);
  lists.links.forEach((l, i) => {
    const fam = freeOn(l).filter((e) => e.family === familyOfSs(l.kind));
    if (fam.length > 0) linkItems[i] = consume(l, fam, fam.some((e) => e.kinds.includes(l.kind)) ? 'match' : 'kind-mismatch');
  });
  lists.links.forEach((l, i) => {
    if (linkItems[i] !== undefined) return;
    const free = freeOn(l);
    if (free.length > 0) {
      linkItems[i] = consume(l, free, 'kind-mismatch');
      return;
    }
    const repo = unreadRepo(l.caller, l.callee);
    linkItems[i] = { bucket: missing(repo, l.caller, l.callee), scope: 'stack', caller: l.caller, callee: l.callee, ss: { kind: l.kind, origin: l.origin }, ...(repo ? { repo } : {}) };
  });
  const links: LinkItem[] = linkItems.filter((x): x is LinkItem => x !== undefined);
  for (const [k, entries] of pairs) {
    const left = entries.filter((e) => !e.used);
    if (left.length === 0) continue;
    const [caller, callee] = k.split('\u0000') as [string, string];
    const first = left[0]!.ref;
    const ends = left[0]!.family === 'event' ? [first.to, first.from] : [first.from, first.to];
    const scope: DiffScope = ends.every(isSsMember) ? 'stack' : 'outside';
    links.push({ bucket: 'manifest-only', scope, caller, callee, manifest: left.map((e) => e.ref) });
  }

  // jobs
  const jobs: JobItem[] = [];
  const usedJobs = new Set<MeshJobEntry>();
  for (const j of lists.jobs) {
    const member = toMember.get(j.service);
    const hit = member === undefined ? undefined : m.jobs.find((x) => !usedJobs.has(x) && canon(x.member) === member && x.id === j.id);
    if (hit) {
      usedJobs.add(hit);
      jobs.push({ bucket: 'match', scope: 'stack', service: j.service, id: j.id, member: hit.member, kind: hit.kind });
      continue;
    }
    const repo = unreadRepo(j.service);
    jobs.push({ bucket: missing(repo, j.service), scope: 'stack', service: j.service, id: j.id, ...(member ? { member } : {}), ...(repo ? { repo } : {}) });
  }
  for (const x of m.jobs) {
    if (usedJobs.has(x)) continue;
    jobs.push({ bucket: 'manifest-only', scope: isSsMember(x.member) ? 'stack' : 'outside', service: ssName(x.member), id: x.id, member: x.member, kind: x.kind });
  }

  // identity targets: ss's IDENTITY_TARGETS keys vs the callees of the manifest calls the
  // kind map counts as s2s. A target matches any call that MAY be s2s (the same rule the
  // links use); only a call that IS s2s (`service-token`) makes a manifest-only callee.
  const identityTargets: IdentityItem[] = [];
  const possibleCallees = new Set<string>();
  const manifestCallees = new Set<string>();
  for (const l of m.links) {
    const kinds = compatibleSsKinds(l);
    if (!kinds.includes('s2s')) continue;
    possibleCallees.add(canon(l.to));
    if (kinds.length === 1) manifestCallees.add(canon(l.to));
  }
  const s2sCallers = (callee: string): string[] => lists.links.filter((l) => l.callee === callee && l.kind === 's2s').map((l) => l.caller);
  for (const t of lists.identityTargets) {
    const member = toMember.get(t);
    if (member !== undefined && possibleCallees.has(member)) {
      manifestCallees.delete(member);
      identityTargets.push({ bucket: 'match', scope: 'stack', callee: t, member });
      continue;
    }
    const repo = unreadRepo(t, ...s2sCallers(t));
    identityTargets.push({ bucket: missing(repo, t), scope: 'stack', callee: t, ...(member ? { member } : {}), ...(repo ? { repo } : {}) });
  }
  for (const c of [...manifestCallees].sort()) {
    identityTargets.push({ bucket: 'manifest-only', scope: isSsMember(c) ? 'stack' : 'outside', callee: ssName(c), member: c });
  }

  const all: Scoped[] = [...services, ...links, ...jobs, ...identityTargets];
  const summary: BucketCounts = { match: 0, 'ss-only': 0, 'manifest-only': 0, 'kind-mismatch': 0, unknown: 0, outside: 0, 'known-local': 0 };
  for (const i of all) summary[i.scope === 'outside' ? 'outside' : i.bucket] += 1;

  return {
    version: MESH_DIFF_REPORT_VERSION,
    manifest: { path: opts.path ?? null, schemaVersion: m.schemaVersion, generatedAt: m.generatedAt },
    coverage: cov,
    names,
    summary,
    drift: summary['ss-only'] + summary['kind-mismatch'] + summary['manifest-only'] > 0,
    gaps: { ...gaps, known: [...gaps.known] },
    services,
    links,
    jobs,
    identityTargets,
  };
}

// ── the human report ─────────────────────────────────────────────────────────

/** PURE: the first line — the manifest's coverage, said before anything else. */
export function coverageLine(r: MeshDiffReport): string {
  const c = r.coverage;
  if (c.state === 'partial') {
    return (
      `mesh manifest is PARTIAL: ${c.absent.length} repositor${c.absent.length === 1 ? 'y' : 'ies'} absent, ${c.outOfStep.length} out of step` +
      `${c.absent.length ? `; absent: ${c.absent.join(', ')}` : ''}${c.outOfStep.length ? `; out of step: ${c.outOfStep.join(', ')}` : ''}` +
      ' — ss-only items from those repositories are reported as unknown, not drift'
    );
  }
  if (c.state === 'unknown') {
    return `mesh manifest coverage is UNKNOWN (schema_version ${r.manifest.schemaVersion}, no coverage block) — not read as complete; repositories it names: ${c.read.join(', ') || '(none)'}`;
  }
  return `mesh manifest coverage: complete (${c.read.length} repositor${c.read.length === 1 ? 'y' : 'ies'} read)`;
}

/** PURE: the summary line, one count per bucket. */
export function summaryLine(r: MeshDiffReport): string {
  const s = r.summary;
  return `mesh diff: ${s.match} match, ${s['ss-only']} ss-only, ${s['manifest-only']} manifest-only in the stack, ${s['kind-mismatch']} kind mismatch, ${s.unknown} unknown (repository not read); ${s.outside} manifest-only outside the stack`;
}

const BUCKET_TITLE: Record<DiffBucket, string> = {
  match: 'match',
  'ss-only': 'ss-only (in ss, not in the manifest)',
  'manifest-only': 'manifest-only, within the stack',
  'kind-mismatch': 'kind mismatch (same ends, different kind)',
  unknown: 'unknown (repository not read — not drift)',
  'known-local': 'known-local (the gaps file names it as known, not described — not drift)',
};

function refText(e: ManifestLinkRef): string {
  const what = e.list === 'browser_links' ? 'browser' : e.kind === 'event' ? `event${e.event ? ` ${e.event}` : ''}` : `${e.kind}/${e.signIn}`;
  return `${what}${e.toRead === false ? ' (peer not read)' : ''}`;
}

function itemLine(kindLabel: 'service' | 'link' | 'job' | 'identity', i: ServiceItem | LinkItem | JobItem | IdentityItem): string {
  const repo = i.repo ? ` [${i.repo} not read]` : '';
  switch (kindLabel) {
    case 'service': {
      const s = i as ServiceItem;
      const name = s.ss ?? s.member!;
      const mapped = s.ss && s.member && s.member !== s.ss ? ` = ${s.member}` : '';
      const kinds =
        s.bucket === 'kind-mismatch' ? `: ss ${s.ssKind}, manifest ${s.memberKind}` : s.bucket === 'ss-only' || s.bucket === 'known-local' ? ' (maps to no member)' : s.memberKind ? ` (${s.memberKind})` : '';
      return `  service   ${name}${mapped}${kinds}${repo}`;
    }
    case 'link': {
      const l = i as LinkItem;
      const ss = l.ss ? `ss ${l.ss.kind}${l.ss.origin === 'unordered' ? ' (unordered)' : ''}` : '';
      const mf = l.manifest ? `manifest ${l.manifest.map(refText).join(', ')}` : '';
      return `  link      ${l.caller} -> ${l.callee}: ${[ss, mf].filter(Boolean).join('; ')}${repo}`;
    }
    case 'job': {
      const j = i as JobItem;
      return `  job       ${j.service}/${j.id}${j.kind ? ` (${j.kind})` : ''}${repo}`;
    }
    case 'identity': {
      const t = i as IdentityItem;
      return `  identity  ${t.callee}${repo}`;
    }
  }
}

/**
 * PURE: one line about the gaps file when it was not used (absent, unreadable,
 * malformed), else `null`: without it, local-only items may show as ss-only drift.
 */
export function gapsLine(r: MeshDiffReport): string | null {
  const g = r.gaps;
  const why = 'local-only items the manifest knows of may show as ss-only drift';
  if (g.state === 'read') return null;
  if (g.state === 'absent') return `gaps file not found${g.path ? ` at ${g.path}` : ''} — ${why}`;
  return `gaps file ${g.path ?? ''} is ${g.state} (${g.message ?? 'no detail'}), read as absent — ${why}`;
}

/**
 * PURE: the human report. Coverage line, summary line, unmapped names, the gaps
 * file line (only when it was not used), the known-local count, then the
 * within-stack differences grouped by bucket. `all` also lists matches, the
 * known-local items and the outside-the-stack items (otherwise collapsed to counts).
 */
export function renderMeshDiff(r: MeshDiffReport, opts: { all?: boolean } = {}): string[] {
  const lines = [coverageLine(r), summaryLine(r)];
  const unmapped = r.names.filter((n) => n.member === null).map((n) => n.ss);
  if (unmapped.length > 0) lines.push(`unmapped ss names (no member, not guessed): ${unmapped.join(', ')}`);
  const tagged: (readonly [Parameters<typeof itemLine>[0], ServiceItem | LinkItem | JobItem | IdentityItem])[] = [
    ...r.services.map((i) => ['service', i] as const),
    ...r.links.map((i) => ['link', i] as const),
    ...r.jobs.map((i) => ['job', i] as const),
    ...r.identityTargets.map((i) => ['identity', i] as const),
  ];
  const g = gapsLine(r);
  if (g !== null) lines.push(g);
  const known = tagged.filter(([, i]) => i.bucket === 'known-local').length;
  if (known > 0 && !opts.all) lines.push(`known-local: ${known} item(s) the gaps file names as known, not described — not drift (--all to list)`);
  const order: DiffBucket[] = opts.all ? ['ss-only', 'kind-mismatch', 'manifest-only', 'unknown', 'known-local', 'match'] : ['ss-only', 'kind-mismatch', 'manifest-only', 'unknown'];
  for (const b of order) {
    const hits = tagged.filter(([, i]) => i.bucket === b && i.scope === 'stack');
    if (hits.length === 0) continue;
    lines.push(`${BUCKET_TITLE[b]}:`);
    for (const [k, i] of hits) lines.push(itemLine(k, i));
  }
  const outside = tagged.filter(([, i]) => i.scope === 'outside');
  if (outside.length > 0) {
    if (opts.all) {
      lines.push('manifest-only, outside the stack (informational):');
      for (const [k, i] of outside) lines.push(itemLine(k, i));
    } else {
      lines.push(`outside the stack: ${outside.length} manifest-only item(s) not listed (--all to list)`);
    }
  }
  if (!r.drift) lines.push('no within-stack drift');
  return lines;
}
