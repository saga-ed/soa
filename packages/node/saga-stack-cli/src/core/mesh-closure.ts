/**
 * `ss mesh closure` — the PURE closure over the service-mesh manifest.
 *
 * Name target systems; the manifest decides what else must run for them. This
 * module only COMPUTES and RENDERS that set and why each member is in it: it
 * starts nothing, stops nothing, and reads no running stack. Manifest in,
 * report out — no IO, no clock, no environment. The command
 * (`commands/mesh/closure.ts`) is a thin shell that reads the files and prints.
 *
 * Edge rules ("A needs B" means B must run for A):
 *   - `links[]` kind `call`             A calls B                  → A needs B
 *   - `links[]` kind `token-mint`       A gets a service token     → A needs B (the issuer)
 *   - `links[]` kind `verifies-keyset`  A fetches B's signing keys → A needs B (the issuer)
 *   - `links[]` kind `invoke`           A invokes B (a function)   → A needs B
 *   - `links[]` kind `event`            from = publisher, to = consumer — followed BACKWARDS:
 *                                       the consumer needs its publisher
 *   - `browser_links[]`                 A's browser calls B → A needs B, followed only out of a
 *                                       front end (member kind `web`) that is a target or was
 *                                       itself reached by a browser link (a page the browser
 *                                       navigates to); `--no-browser` turns them off entirely
 *   - kind `unknown`, or any kind not   NOT followed: listed as skipped with the kind string, so a
 *     listed above                      new kind is visible rather than silently dropped
 *   - a link whose `envs` lacks `dev`   NOT followed (the local stack is a dev stack): listed as
 *                                       skipped; `includeAllEnvs` follows it. A link with no `envs`
 *                                       field is present in every environment, so it is followed
 *   - a link marked `conditional`       (exists only when a setting is on) is skipped unless
 *                                       `includeConditional`, and is always listed as skipped
 *   - a peer that is not a member       (not described) is never added: it is listed, with
 *                                       whether the gaps file names it as known, not described
 *
 * Cuts:
 *   - `without`: those systems are never entered; everything reachable only through
 *     them falls out. Each dropped member is attributed to the system whose removal
 *     ALONE drops it (or to "several together").
 *   - `via`: after `without`, a member is kept iff it is a target, a via system, on a
 *     followed path from a target to a via system, or reachable from a via system.
 *     Everything else is dropped and listed.
 *   - `isolate`: the targets alone; every edge that would have been followed out of
 *     them is listed as needing a mock or a running peer. Exclusive with the others.
 */

import type { MeshGapsInfo, MeshLinkEntry, MeshManifestView, MeshMember } from './mesh-diff.js';
import { NO_GAPS, SS_TO_MESH_NAMES, diffCoverage, mapNames } from './mesh-diff.js';

/** The `--output-json` shape's version. Bump on any breaking change to `MeshClosureReport`. */
export const MESH_CLOSURE_REPORT_VERSION = 1;

// ── edges ────────────────────────────────────────────────────────────────────

/** One "needs" edge: `dependent` needs `peer` to run, because of one manifest link. */
export interface NeedEdge {
  dependent: string;
  peer: string;
  /** The manifest's link kind (`call`, `event`, `browser`, …). */
  linkKind: string;
  /** For an event: its name. */
  event?: string;
  signIn: string;
  conditional: boolean;
  /** The manifest's `envs` for the link, when it has the field (absent = every environment). */
  envs?: string[];
  /** Which list it came from. */
  list: 'links' | 'browser_links';
  /** One line, from the dependent's side: `consumes event X from it`, `calls it`, … */
  text: string;
}

/** PURE: how a link reads from the dependent's side. */
export function edgeText(linkKind: string, event?: string): string {
  switch (linkKind) {
    case 'call':
      return 'calls it';
    case 'token-mint':
      return 'gets a service token from it';
    case 'verifies-keyset':
      return 'fetches its signing keys';
    case 'invoke':
      return 'invokes it';
    case 'event':
      return `consumes event ${event ?? '(unnamed)'} from it`;
    case 'browser':
      return 'its browser calls it';
    case 'unknown':
      return 'names it in a setting (kind unknown)';
    default:
      return `links to it (${linkKind})`;
  }
}

/** PURE: every manifest link as a "needs" edge, oriented dependent → peer (events reversed). */
export function needEdges(m: MeshManifestView, canon: (id: string) => string = (x) => x): NeedEdge[] {
  const edge = (l: MeshLinkEntry, list: NeedEdge['list']): NeedEdge => {
    const browser = list === 'browser_links';
    const kind = browser ? 'browser' : l.kind;
    const [dependent, peer] = kind === 'event' ? [canon(l.to), canon(l.from)] : [canon(l.from), canon(l.to)];
    const event = l.via?.event;
    return { dependent, peer, linkKind: kind, ...(event ? { event } : {}), signIn: l.sign_in, conditional: l.conditional === true, ...(l.envs ? { envs: [...l.envs] } : {}), list, text: edgeText(kind, event) };
  };
  return [...m.links.map((l) => edge(l, 'links')), ...m.browserLinks.map((l) => edge(l, 'browser_links'))];
}

// ── names ────────────────────────────────────────────────────────────────────

export type TargetResolution = { ok: true; input: string; member: string; via: 'same' | 'table' | 'alias' } | { ok: false; input: string; known: string[] | null; suggestions: string[] };

/** PURE: Levenshtein distance (small strings only). */
function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

/** PURE: up to five close names from `pool` (substring hits first, then small edit distance). */
export function closeMatches(input: string, pool: readonly string[]): string[] {
  const q = input.toLowerCase();
  const scored = [...new Set(pool)]
    .map((p) => ({ p, sub: p.includes(q) || q.includes(p), d: distance(q, p) }))
    .filter((x) => x.sub || x.d <= Math.max(2, Math.floor(q.length / 3)))
    .sort((a, b) => Number(b.sub) - Number(a.sub) || a.d - b.d || a.p.localeCompare(b.p));
  return scored.slice(0, 5).map((x) => x.p);
}

/**
 * PURE: a system name in ss's vocabulary or the manifest's → a member id. In order:
 * a member id; ss's name table (`connect-api` → `connectv3-api`); a member's
 * `also_known_as`. An unresolved name carries close matches, and — when it is an
 * ss service, or the gaps file names it — that it is known but not described.
 */
export function resolveTarget(
  input: string,
  members: readonly MeshMember[],
  opts: { table?: Readonly<Record<string, string>>; ssServices?: readonly string[]; knownLocal?: readonly string[] } = {},
): TargetResolution {
  const table = opts.table ?? SS_TO_MESH_NAMES;
  const ids = new Set(members.map((m) => m.id));
  if (ids.has(input)) return { ok: true, input, member: input, via: 'same' };
  const t = table[input];
  if (t !== undefined && ids.has(t)) return { ok: true, input, member: t, via: 'table' };
  for (const name of t !== undefined ? [t, input] : [input]) {
    const hit = members.find((m) => m.also_known_as.includes(name));
    if (hit) return { ok: true, input, member: hit.id, via: 'alias' };
  }
  const known = [...(opts.ssServices?.includes(input) ? ['ss service'] : []), ...(opts.knownLocal?.includes(t ?? input) ? ['gaps: known, not described'] : [])];
  const pool = [...ids, ...members.flatMap((m) => m.also_known_as), ...(opts.ssServices ?? [])];
  return { ok: false, input, known: known.length ? known : null, suggestions: closeMatches(input, pool).filter((x) => x !== input) };
}

// ── the walk ─────────────────────────────────────────────────────────────────

export interface ClosureOptions {
  includeConditional?: boolean;
  /** Also follow links whose `envs` lacks `dev` (`--include-all-envs`). */
  includeAllEnvs?: boolean;
  /** `false` (`--no-browser`) never follows browser links. Default: the front-end rule. */
  browser?: boolean;
  via?: readonly string[];
  without?: readonly string[];
  isolate?: boolean;
}

/** Why an edge out of a member was not followed. */
/** The link kinds the walk follows; any other kind (`unknown` included) is skipped and listed. */
export const FOLLOWED_LINK_KINDS: readonly string[] = ['call', 'token-mint', 'verifies-keyset', 'invoke', 'event', 'browser'];

/** The environment the local stack stands for: a link whose `envs` lacks it is skipped. */
export const LOCAL_ENV = 'dev';

export type SkipReason = 'unknown-kind' | 'not-in-dev' | 'conditional' | 'browser-rule' | 'not-described' | 'isolate' | 'without' | 'via';

export interface SkippedEdge extends NeedEdge {
  reason: SkipReason;
  /** The gaps file names the peer as known, not described (`not-described` only). */
  knownLocal?: boolean;
  /** The peer is in the closure anyway, through another edge. */
  peerInClosure?: boolean;
}

interface Walk {
  members: Set<string>;
  /** The edge that first pulled each non-target member in (BFS: a shortest path). */
  why: Map<string, NeedEdge>;
  followed: NeedEdge[];
  skipped: SkippedEdge[];
}

/** PURE: one breadth-first walk from `targets`, never entering `blocked` (unless a target). */
function walk(targets: readonly string[], byDependent: Map<string, NeedEdge[]>, kindOf: Map<string, string>, opts: ClosureOptions, blocked: ReadonlySet<string>, allowed: ReadonlySet<string> | null): Walk {
  const members = new Set<string>();
  const why = new Map<string, NeedEdge>();
  const browserReach = new Set<string>();
  const followed: NeedEdge[] = [];
  const skipped: SkippedEdge[] = [];
  const queue: string[] = [];
  const visited = new Set<string>(); // (node, browserReach) states already expanded
  const push = (id: string): void => {
    const state = `${id}\u0000${browserReach.has(id) ? 1 : 0}`;
    if (visited.has(state)) return;
    visited.add(state);
    queue.push(id);
  };
  for (const t of targets) {
    members.add(t);
    if (kindOf.get(t) === 'web') browserReach.add(t);
    push(t);
  }
  const seenEdge = new Set<NeedEdge>();
  const browserSkipped: NeedEdge[] = [];
  while (queue.length > 0) {
    const n = queue.shift()!;
    for (const e of byDependent.get(n) ?? []) {
      if (seenEdge.has(e)) continue;
      if (e.list === 'browser_links' && !(opts.browser !== false && browserReach.has(n))) {
        browserSkipped.push(e);
        continue;
      }
      seenEdge.add(e);
      const skip = (reason: SkipReason): void => void skipped.push({ ...e, reason });
      if (!FOLLOWED_LINK_KINDS.includes(e.linkKind)) {
        skip('unknown-kind');
        continue;
      }
      if (e.envs && !e.envs.includes(LOCAL_ENV) && !opts.includeAllEnvs) {
        skip('not-in-dev');
        continue;
      }
      if (e.conditional && !opts.includeConditional) {
        skip('conditional');
        continue;
      }
      if (!kindOf.has(e.peer)) {
        skip('not-described');
        continue;
      }
      if (opts.isolate) {
        skip('isolate');
        continue;
      }
      if (blocked.has(e.peer) && !targets.includes(e.peer)) {
        skip('without');
        continue;
      }
      if (allowed !== null && !allowed.has(e.peer)) {
        skip('via');
        continue;
      }
      followed.push(e);
      if (!members.has(e.peer)) {
        members.add(e.peer);
        why.set(e.peer, e);
      }
      if (e.list === 'browser_links' && kindOf.get(e.peer) === 'web') browserReach.add(e.peer);
      push(e.peer);
    }
  }
  // A browser link skipped from a front end that a browser link reached only later was followed after all.
  for (const e of new Set(browserSkipped)) if (!seenEdge.has(e)) skipped.push({ ...e, reason: 'browser-rule' });
  return { members, why, followed, skipped };
}

// ── order ────────────────────────────────────────────────────────────────────

/**
 * PURE: start order over `members` (dependencies first) by the followed edges.
 * Strongly connected components are grouped (a cycle is reported, not fatal);
 * components start in waves, alphabetical within a wave.
 */
export function startOrder(members: readonly string[], edges: readonly NeedEdge[]): { order: string[]; wave: Map<string, number>; cycles: string[][] } {
  const ids = [...members].sort();
  const set = new Set(ids);
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const e of edges) if (set.has(e.dependent) && set.has(e.peer) && e.dependent !== e.peer) out.get(e.dependent)!.push(e.peer);
  // Tarjan (iterative-safe sizes here: the mesh is small).
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const on = new Set<string>();
  const comps: string[][] = [];
  const strong = (v: string): void => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    on.add(v);
    for (const w of [...new Set(out.get(v)!)].sort()) {
      if (!idx.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const c: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        on.delete(w);
        c.push(w);
      } while (w !== v);
      comps.push(c.sort());
    }
  };
  for (const v of ids) if (!idx.has(v)) strong(v);
  const compOf = new Map<string, number>();
  comps.forEach((c, i) => c.forEach((v) => compOf.set(v, i)));
  // wave(c) = 1 + max wave of the components it needs.
  const waveOfComp = new Map<number, number>();
  const compWave = (i: number): number => {
    const known = waveOfComp.get(i);
    if (known !== undefined) return known;
    let w = 0;
    for (const v of comps[i]!) for (const p of out.get(v)!) if (compOf.get(p) !== i) w = Math.max(w, compWave(compOf.get(p)!) + 1);
    waveOfComp.set(i, w);
    return w;
  };
  const wave = new Map<string, number>();
  for (const v of ids) wave.set(v, compWave(compOf.get(v)!));
  const order = [...ids].sort((a, b) => wave.get(a)! - wave.get(b)! || compOf.get(a)! - compOf.get(b)! || a.localeCompare(b));
  const cycles = comps.filter((c) => c.length > 1).sort((a, b) => a[0]!.localeCompare(b[0]!));
  return { order, wave, cycles };
}

// ── the report ───────────────────────────────────────────────────────────────

export interface ClosureMember {
  id: string;
  /** ss's name for it, when ss runs it under a different name, else the id; `null` = ss does not run it. */
  ss: string | null;
  kind: string;
  /** 1-based position in the start order. */
  order: number;
  /** Start wave (0 = needs nothing in the closure). */
  wave: number;
  role: 'target' | 'via' | 'needed';
  /** The edge that pulled it in (null for a target, and for a via system the walk reached only as a cut). */
  why: NeedEdge | null;
  /** Index into `cycles` when it is in one. */
  cycle?: number;
}

export interface ClosureComparison {
  /** The ss names the targets map to (targets ss does not run are listed in `notInSs`). */
  ssTargets: string[];
  notInSs: string[];
  /** ss's closure for `ssTargets` (what `stack up --only <ssTargets> --dry-run` prints), ss names. */
  ssClosure: string[];
  both: { member: string; ss: string }[];
  /** In the mesh closure, not ss's: `ssRuns` = ss has a service for it (its own closure does not pull it in). */
  meshOnly: { member: string; ssRuns: boolean }[];
  /** In ss's closure, not the mesh's: `member` = the member it maps to (null: none); `knownLocal` = the gaps file names it. */
  ssOnly: { ss: string; member: string | null; knownLocal: boolean }[];
  counts: { both: number; meshOnly: number; ssOnly: number };
  /** True when cuts shaped the mesh side (the comparison is then against the cut closure). */
  cut: boolean;
  /** Set when ss's closure could not be computed. */
  error?: string;
}

export interface MeshClosureReport {
  version: typeof MESH_CLOSURE_REPORT_VERSION;
  manifest: { path: string | null; schemaVersion: number; generatedAt: string | null; coverage: 'complete' | 'partial' | 'unknown'; absent: string[]; outOfStep: string[]; memberCount: number };
  targets: { input: string; member: string; via: 'same' | 'table' | 'alias' }[];
  options: { includeConditional: boolean; browser: boolean; via: string[]; without: string[]; isolate: boolean; includeAllEnvs: boolean };
  /** In start order. */
  members: ClosureMember[];
  /** Every edge followed between members. */
  edges: NeedEdge[];
  /** Edges out of members that were not followed, with why. */
  skipped: SkippedEdge[];
  cycles: string[][];
  cuts: {
    via: { systems: string[]; dropped: string[] } | null;
    without: { system: string; dropped: string[] }[];
    /** Dropped by the `without` systems only together. */
    withoutTogether: string[];
    isolate: boolean;
  };
  jobs: { member: string; id: string; kind: string }[];
  infrastructure: { id: string; kind: string; for: string[] }[];
  gaps: { state: MeshGapsInfo['state']; path: string | null };
  comparison: ClosureComparison | null;
}

export type ClosureResult = { ok: true; report: MeshClosureReport } | { ok: false; problem: 'unknown-target' | 'usage'; message: string; unresolved?: TargetResolution[] };

/** ss's side, for the comparison footer and the name map. */
export interface SsClosureSide {
  /** Every ss service id. */
  services: readonly string[];
  /** ss's own closure of these ss ids (the `stack up --only … --dry-run` set). May throw. */
  closure: (ssIds: string[]) => string[];
}

/** PURE: the whole closure report. */
export function meshClosure(
  m: MeshManifestView,
  inputs: readonly string[],
  opts: ClosureOptions & { path?: string | null; gaps?: MeshGapsInfo; ss?: SsClosureSide; table?: Readonly<Record<string, string>> } = {},
): ClosureResult {
  const table = opts.table ?? SS_TO_MESH_NAMES;
  const gaps = opts.gaps ?? NO_GAPS;
  const ssServices = opts.ss?.services ?? [];
  const resolve = (xs: readonly string[]): TargetResolution[] => xs.map((x) => resolveTarget(x, m.members, { table, ssServices, knownLocal: gaps.known }));
  const all = [...inputs, ...(opts.via ?? []), ...(opts.without ?? [])];
  const unresolved = resolve(all).filter((r) => !r.ok);
  if (unresolved.length > 0) {
    const lines = unresolved.map((r) => {
      const u = r as Extract<TargetResolution, { ok: false }>;
      return `unknown system '${u.input}'${u.known ? ` (${u.known.join('; ')}: no manifest member describes it)` : ''}${u.suggestions.length ? ` — close matches: ${u.suggestions.join(', ')}` : ' — no close match'}`;
    });
    return { ok: false, problem: 'unknown-target', message: lines.join('\n'), unresolved };
  }
  const member = (x: string): string => (resolveTarget(x, m.members, { table }) as Extract<TargetResolution, { ok: true }>).member;
  const targetsRes = resolve(inputs) as Extract<TargetResolution, { ok: true }>[];
  const targets = [...new Set(targetsRes.map((r) => r.member))];
  const via = [...new Set((opts.via ?? []).map(member))];
  const without = [...new Set((opts.without ?? []).map(member))];
  if (opts.isolate && (via.length > 0 || without.length > 0)) return { ok: false, problem: 'usage', message: '--isolate cannot be combined with --via or --without' };
  const clash = without.filter((w) => targets.includes(w) || via.includes(w));
  if (clash.length > 0) return { ok: false, problem: 'usage', message: `--without names a target or a --via system: ${clash.join(', ')}` };

  const aliasToId = new Map<string, string>();
  for (const mem of m.members) for (const a of mem.also_known_as) if (!aliasToId.has(a)) aliasToId.set(a, mem.id);
  const canon = (end: string): string => aliasToId.get(end) ?? end;
  const kindOf = new Map(m.members.map((x) => [x.id, x.kind]));
  const edges = needEdges(m, canon);
  const byDependent = new Map<string, NeedEdge[]>();
  for (const e of edges) {
    const arr = byDependent.get(e.dependent) ?? [];
    arr.push(e);
    byDependent.set(e.dependent, arr);
  }
  const wopts: ClosureOptions = { includeConditional: opts.includeConditional, includeAllEnvs: opts.includeAllEnvs, browser: opts.browser, isolate: opts.isolate };

  // without
  const none = new Set<string>();
  const full = walk(targets, byDependent, kindOf, wopts, none, null);
  let current = without.length > 0 ? walk(targets, byDependent, kindOf, wopts, new Set(without), null) : full;
  const withoutCuts = without.map((w) => {
    const single = walk(targets, byDependent, kindOf, wopts, new Set([w]), null);
    return { system: w, dropped: [...full.members].filter((x) => !single.members.has(x)).sort() };
  });
  const attributed = new Set(withoutCuts.flatMap((c) => c.dropped));
  const withoutTogether = [...full.members].filter((x) => !current.members.has(x) && !attributed.has(x)).sort();

  // via
  let viaCut: { systems: string[]; dropped: string[] } | null = null;
  if (via.length > 0) {
    const missing = via.filter((v) => !current.members.has(v));
    if (missing.length > 0) return { ok: false, problem: 'usage', message: `--via ${missing.join(', ')}: not in the closure of ${targets.join(', ')}${without.length ? ' (after --without)' : ''}, so nothing passes through it` };
    const fwd = new Map<string, string[]>();
    const back = new Map<string, string[]>();
    for (const e of current.followed) {
      fwd.set(e.dependent, [...(fwd.get(e.dependent) ?? []), e.peer]);
      back.set(e.peer, [...(back.get(e.peer) ?? []), e.dependent]);
    }
    const reach = (from: readonly string[], g: Map<string, string[]>): Set<string> => {
      const seen = new Set(from);
      const q = [...from];
      while (q.length) {
        for (const n of g.get(q.shift()!) ?? []) {
          if (seen.has(n)) continue;
          seen.add(n);
          q.push(n);
        }
      }
      return seen;
    };
    const fromTargets = reach(targets, fwd);
    const toVia = reach(via, back);
    const fromVia = reach(via, fwd);
    const allowed = new Set<string>([...targets, ...via, ...[...fromTargets].filter((x) => toVia.has(x)), ...fromVia]);
    const before = current.members;
    current = walk(targets, byDependent, kindOf, wopts, new Set(without), allowed);
    viaCut = { systems: via, dropped: [...before].filter((x) => !current.members.has(x)).sort() };
  }

  const { order, wave, cycles } = startOrder([...current.members], current.followed);
  const cycleOf = new Map<string, number>();
  cycles.forEach((c, i) => c.forEach((v) => cycleOf.set(v, i)));

  const ssNames = mapNames(ssServices, m.members, table);
  const memberToSs = new Map<string, string>();
  for (const n of ssNames) if (n.member !== null && !memberToSs.has(n.member)) memberToSs.set(n.member, n.ss);
  const members: ClosureMember[] = order.map((id, i) => ({
    id,
    ss: opts.ss ? (memberToSs.get(id) ?? null) : null,
    kind: kindOf.get(id) ?? '',
    order: i + 1,
    wave: wave.get(id)!,
    role: targets.includes(id) ? 'target' : via.includes(id) ? 'via' : 'needed',
    why: current.why.get(id) ?? null,
    ...(cycleOf.has(id) ? { cycle: cycleOf.get(id)! } : {}),
  }));

  const knownSet = new Set(gaps.known);
  const skipped = current.skipped.map((s) => ({
    ...s,
    ...(s.reason === 'not-described' ? { knownLocal: knownSet.has(s.peer) } : {}),
    ...(current.members.has(s.peer) ? { peerInClosure: true } : {}),
  }));
  const inSet = current.members;
  const jobs = m.jobs.filter((j) => inSet.has(canon(j.member))).map((j) => ({ member: canon(j.member), id: j.id, kind: j.kind }));
  const infrastructure = (m.datastores ?? [])
    .map((d) => ({ id: d.id, kind: d.kind, for: d.attached_by.map(canon).filter((x) => inSet.has(x)).sort() }))
    .filter((d) => d.for.length > 0);

  const cov = diffCoverage(m);
  const cut = via.length > 0 || without.length > 0 || opts.isolate === true;
  const report: MeshClosureReport = {
    version: MESH_CLOSURE_REPORT_VERSION,
    manifest: { path: opts.path ?? null, schemaVersion: m.schemaVersion, generatedAt: m.generatedAt, coverage: cov.state, absent: cov.absent, outOfStep: cov.outOfStep, memberCount: m.members.length },
    targets: targetsRes.map((r) => ({ input: r.input, member: r.member, via: r.via })),
    options: { includeConditional: opts.includeConditional === true, browser: opts.browser !== false, via, without, isolate: opts.isolate === true, includeAllEnvs: opts.includeAllEnvs === true },
    members,
    edges: current.followed,
    skipped,
    cycles,
    cuts: { via: viaCut, without: withoutCuts, withoutTogether, isolate: opts.isolate === true },
    jobs,
    infrastructure,
    gaps: { state: gaps.state, path: gaps.path },
    comparison: opts.ss ? compare([...current.members], targets, opts.ss, ssNames, memberToSs, knownSet, table, cut) : null,
  };
  return { ok: true, report };
}

function compare(
  meshMembers: string[],
  targets: string[],
  ss: SsClosureSide,
  names: ReturnType<typeof mapNames>,
  memberToSs: Map<string, string>,
  known: Set<string>,
  table: Readonly<Record<string, string>>,
  cut: boolean,
): ClosureComparison {
  const ssTargets = targets.filter((t) => memberToSs.has(t)).map((t) => memberToSs.get(t)!);
  const notInSs = targets.filter((t) => !memberToSs.has(t));
  let ssClosure: string[] = [];
  let error: string | undefined;
  if (ssTargets.length > 0) {
    try {
      ssClosure = ss.closure(ssTargets);
    } catch (e) {
      error = (e as Error).message;
    }
  }
  const ssToMember = new Map(names.map((n) => [n.ss, n.member]));
  const ssMembers = new Set(ssClosure.map((s) => ssToMember.get(s)).filter((x): x is string => x !== null && x !== undefined));
  const meshSet = new Set(meshMembers);
  const both = meshMembers.filter((x) => ssMembers.has(x)).map((x) => ({ member: x, ss: memberToSs.get(x)! }));
  const meshOnly = meshMembers.filter((x) => !ssMembers.has(x)).map((x) => ({ member: x, ssRuns: memberToSs.has(x) }));
  const ssOnly = ssClosure
    .filter((s) => {
      const mem = ssToMember.get(s);
      return mem === null || mem === undefined || !meshSet.has(mem);
    })
    .map((s) => {
      const mem = ssToMember.get(s) ?? null;
      return { ss: s, member: mem, knownLocal: known.has(mem ?? table[s] ?? s) };
    });
  return {
    ssTargets,
    notInSs,
    ssClosure,
    both,
    meshOnly,
    ssOnly,
    counts: { both: both.length, meshOnly: meshOnly.length, ssOnly: ssOnly.length },
    cut,
    ...(error !== undefined ? { error } : {}),
  };
}

// ── rendering ────────────────────────────────────────────────────────────────

/** The member, its ss name where that differs, and its kind unless a plain service. */
const name = (mem: ClosureMember): string =>
  `${mem.id}${mem.ss && mem.ss !== mem.id ? ` (ss: ${mem.ss})` : ''}${mem.kind && mem.kind !== 'service' && mem.role !== 'target' ? ` [${mem.kind}]` : ''}`;
const edgeLine = (e: NeedEdge): string => `${e.dependent} -> ${e.peer}: ${e.text}${e.conditional ? ' [conditional]' : ''}`;

/**
 * PURE: skipped edges grouped per (dependent, peer, link kind) for the default view —
 * ten conditional events between the same two members are one line, naming the count
 * (`--explain` and `--output-json` keep every edge).
 */
function groupedLines(skips: readonly SkippedEdge[], explain: boolean, suffix: (s: SkippedEdge) => string): string[] {
  if (explain) return skips.map((s) => `  ${edgeLine(s)}${suffix(s)}`);
  const groups = new Map<string, SkippedEdge[]>();
  for (const s of skips) {
    const k = `${s.dependent}\u0000${s.peer}\u0000${s.linkKind}`;
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  return [...groups.values()].map((g) => {
    const s = g[0]!;
    if (g.length === 1) return `  ${edgeLine(s)}${suffix(s)}`;
    const what = s.linkKind === 'event' ? `consumes ${g.length} events from it` : `${g.length} ${s.linkKind} links`;
    return `  ${s.dependent} -> ${s.peer}: ${what}${s.conditional ? ' [conditional]' : ''}${suffix(s)}`;
  });
}

/** PURE: the human report. `explain` also lists every edge followed. */
export function renderMeshClosure(r: MeshClosureReport, opts: { explain?: boolean } = {}): string[] {
  const lines: string[] = [];
  const mf = r.manifest;
  if (mf.coverage === 'partial') {
    lines.push(`mesh manifest is PARTIAL${mf.absent.length ? `; absent: ${mf.absent.join(', ')}` : ''}${mf.outOfStep.length ? `; out of step: ${mf.outOfStep.join(', ')}` : ''} — members and links from those repositories are missing from this closure`);
  } else if (mf.coverage === 'unknown') {
    lines.push(`mesh manifest coverage is UNKNOWN (schema_version ${mf.schemaVersion}, no coverage block) — not read as complete`);
  }
  const t = r.targets.map((x) => (x.input === x.member ? x.member : `${x.input} = ${x.member}`)).join(', ');
  const mode = r.cuts.isolate ? ' --isolate' : `${r.cuts.via ? ` --via ${r.cuts.via.systems.join(' ')}` : ''}${r.options.without.length ? ` --without ${r.options.without.join(' ')}` : ''}`;
  lines.push(`mesh closure for ${t}${mode}: ${r.members.length} of ${mf.memberCount} members${r.options.includeConditional ? ' (conditional links included)' : ''}${r.options.includeAllEnvs ? ' (links of every environment included)' : ''}${r.options.browser ? '' : ' (browser links off)'}`);
  lines.push('start order (dependencies first):');
  const width = Math.max(...r.members.map((x) => name(x).length), 8);
  for (const mem of r.members) {
    const why = mem.role === 'target' ? `target${mem.kind ? ` (${mem.kind})` : ''}` : mem.why ? `${mem.role === 'via' ? 'via system; ' : ''}${mem.why.dependent}: ${mem.why.text}${mem.why.conditional ? ' [conditional]' : ''}` : mem.role;
    const cyc = mem.cycle !== undefined ? ` [cycle ${mem.cycle + 1}]` : '';
    lines.push(`  ${String(mem.order).padStart(3)}  ${name(mem).padEnd(width)}  ${why}${cyc}`);
  }
  r.cycles.forEach((c, i) => lines.push(`cycle ${i + 1}: ${c.join(' <-> ')} (they need each other; started in the same wave, reported not fatal)`));

  const by = (reason: SkipReason): SkippedEdge[] => r.skipped.filter((s) => s.reason === reason);
  const cond = by('conditional');
  if (cond.length > 0) {
    lines.push(`skipped conditional links (exist only when a setting is on; --include-conditional to follow):`);
    lines.push(...groupedLines(cond, opts.explain === true, (s) => (s.peerInClosure ? ' (in the closure anyway)' : '')));
  } else if (r.options.includeConditional) {
    const n = r.edges.filter((e) => e.conditional).length;
    if (n > 0) lines.push(`conditional links followed: ${n} (marked [conditional] under --explain)`);
  }
  const env = by('not-in-dev');
  if (env.length > 0) {
    lines.push('skipped: not in dev (the link\'s envs lack dev; --include-all-envs to follow):');
    lines.push(...groupedLines(env, opts.explain === true, (s) => ` [envs: ${(s.envs ?? []).join(',') || 'none'}]${s.peerInClosure ? ' (in the closure anyway)' : ''}`));
  } else if (r.options.includeAllEnvs) {
    const n = r.edges.filter((e) => e.envs && !e.envs.includes(LOCAL_ENV)).length;
    if (n > 0) lines.push(`links not in dev followed: ${n} (--include-all-envs)`);
  }
  const unk = by('unknown-kind');
  if (unk.length > 0) {
    lines.push(`skipped: unknown link kind (not followed; only ${FOLLOWED_LINK_KINDS.join(', ')} are):`);
    lines.push(...groupedLines(unk, opts.explain === true, (s) => ` [kind: ${s.linkKind}]${s.peerInClosure ? ' (in the closure anyway)' : ''}`));
  }
  const nd = by('not-described');
  if (nd.length > 0) {
    lines.push('needed but not described by the manifest (not added; not started by this closure):');
    lines.push(...groupedLines(nd, opts.explain === true, (s) => (s.knownLocal ? ' (gaps: known, not described)' : '')));
  }
  const br = by('browser-rule');
  if (br.length > 0) lines.push(`browser links not followed: ${br.length} (only out of a front-end target, or a page its browser reaches${r.options.browser ? '' : '; --no-browser'})`);
  if (r.cuts.via) lines.push(`cut --via ${r.cuts.via.systems.join(' ')}: dropped ${r.cuts.via.dropped.length}${r.cuts.via.dropped.length ? `: ${r.cuts.via.dropped.join(', ')}` : ''}`);
  for (const w of r.cuts.without) lines.push(`cut --without ${w.system}: dropped ${w.dropped.length}${w.dropped.length ? `: ${w.dropped.join(', ')}` : ' (it was not in the closure, or every member it pulls in is reached another way)'}`);
  if (r.cuts.withoutTogether.length > 0) lines.push(`cut --without (only together): dropped ${r.cuts.withoutTogether.length}: ${r.cuts.withoutTogether.join(', ')}`);
  if (r.cuts.isolate) {
    const iso = by('isolate');
    lines.push(`isolate: ${iso.length} edge(s) out of the targets would need a mock or a running peer:`);
    lines.push(...groupedLines(iso, opts.explain === true, () => ''));
  }
  if (r.jobs.length > 0) lines.push(`jobs (listed, not started): ${r.jobs.map((j) => `${j.member}/${j.id} (${j.kind})`).join(', ')}`);
  if (r.infrastructure.length > 0) lines.push(`infrastructure: ${r.infrastructure.map((d) => `${d.id} (${d.kind}; ${d.for.length} member${d.for.length === 1 ? '' : 's'})`).join(', ')}`);
  if (opts.explain) {
    lines.push(`edges followed (${r.edges.length}):`);
    for (const e of r.edges) lines.push(`  ${edgeLine(e)}`);
    const cutEdges = r.skipped.filter((s) => s.reason === 'via' || s.reason === 'without');
    if (cutEdges.length > 0) {
      lines.push(`edges cut (${cutEdges.length}):`);
      for (const s of cutEdges) lines.push(`  ${edgeLine(s)} [--${s.reason}]`);
    }
  }
  if (r.gaps.state !== 'read') lines.push(`gaps file ${r.gaps.state}${r.gaps.path ? ` at ${r.gaps.path}` : ''} — peers the manifest knows of but does not describe are not marked`);
  const c = r.comparison;
  if (c) {
    if (c.error) {
      lines.push(`compared with ss's own closure: not computed (${c.error})`);
    } else {
      const cmd = c.ssTargets.length ? `stack up --only ${c.ssTargets.join(',')} --dry-run` : 'no target ss runs';
      lines.push(`compared with ss's own closure (${cmd})${c.cut ? ', against the cut mesh closure' : ''}: ${c.counts.both} in both, ${c.counts.meshOnly} mesh only, ${c.counts.ssOnly} ss only`);
      if (c.notInSs.length) lines.push(`  targets ss does not run: ${c.notInSs.join(', ')}`);
      if (c.meshOnly.length) lines.push(`  mesh only: ${c.meshOnly.map((x) => `${x.member}${x.ssRuns ? '' : ' (ss does not run it)'}`).join(', ')}`);
      if (c.ssOnly.length) lines.push(`  ss only: ${c.ssOnly.map((x) => `${x.ss}${x.member === null ? ` (${x.knownLocal ? 'gaps: known, not described' : 'no member'})` : x.member !== x.ss ? ` = ${x.member}` : ''}`).join(', ')}`);
    }
  }
  return lines;
}

/** PURE: the flat `--porcelain` view (one `key=value` per line; lists comma-joined, in start order). */
export function porcelainMeshClosure(r: MeshClosureReport): Record<string, string | number | boolean> {
  const n = (reason: SkipReason): number => r.skipped.filter((s) => s.reason === reason).length;
  const c = r.comparison;
  return {
    version: r.version,
    coverage: r.manifest.coverage,
    targets: r.targets.map((t) => t.member).join(','),
    members: r.members.length,
    order: r.members.map((x) => x.id).join(','),
    edges: r.edges.length,
    conditional_skipped: n('conditional'),
    not_described: n('not-described'),
    browser_skipped: n('browser-rule'),
    via_dropped: r.cuts.via?.dropped.length ?? 0,
    without_dropped: new Set([...r.cuts.without.flatMap((w) => w.dropped), ...r.cuts.withoutTogether]).size,
    isolate_needs: n('isolate'),
    cycles: r.cycles.length,
    jobs: r.jobs.length,
    infrastructure: r.infrastructure.map((d) => d.id).join(','),
    both: c?.counts.both ?? '',
    mesh_only: c?.counts.meshOnly ?? '',
    ss_only: c?.counts.ssOnly ?? '',
    not_in_dev_skipped: n('not-in-dev'),
    unknown_kind_skipped: n('unknown-kind'),
  };
}
