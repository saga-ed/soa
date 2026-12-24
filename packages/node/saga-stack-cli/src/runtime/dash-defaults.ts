/**
 * The `sync-dash-local-defaults` prelaunch hook (plan §7.2 "M4"; manifest
 * `ServiceDef.prelaunchHook`). A FAITHFUL port of up.sh's
 * `sync_dash_local_defaults` (~1331-1355) — `services_up`'s FIRST action, run
 * before saga-dash (re)launches because the dash reads `static/config.local.json`
 * at page load, so the file must match the run mode first.
 *
 * Behaviour, mode for mode with up.sh:
 *   - No `static/` dir (saga-dash not checked out at the resolved path) ⇒ no-op.
 *   - NOT tunnel mode (the native partial-stack default) ⇒ REMOVE
 *     `config.local.json` if present, so the dash falls back to its localhost
 *     defaults. Idempotent: absent file ⇒ clean no-op.
 *   - Tunnel mode ⇒ WRITE `config.local.json` mapping each dash service key to
 *     `https://<label>.<TUNNEL_DOMAIN>` (the exact key→label map from up.sh's
 *     inline node script), 2-space-indented JSON + trailing newline.
 *
 * The fs (dir-exists / file-exists / write / remove) is behind the injectable
 * `DashFs` so the hook is unit-tested with NO real filesystem; production wires
 * `makeRealDashFs()`. This is runtime (fs IO), not core.
 *
 * soa#328: the SAME JSON (via the pure `buildDashLocalDefaultsJson`) is also
 * injected into saga-dash's launch env as `DASH_CONFIG_LOCAL_JSON` (see
 * stack-api's launch loop), so each dash instance can serve its own routing
 * without the shared static file. The file write/remove here is kept EXACTLY
 * as before — transitional back-compat for older saga-dash checkouts.
 *
 * INVARIANT (plan hard constraint): fs IO lives only in `src/runtime/**`;
 * `src/core/**` never imports this and stays pure.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ServiceId } from '../core/manifest/index.js';

/**
 * The dash service-key → tunnel host-label map (verbatim from up.sh's inline
 * node script). Note `program-hub` and `enrollment-api` BOTH map to `programs`,
 * preserved exactly. `ads-adm` is included because the tunnel forwards it
 * (`ads-adm:5005` in tools/synthetic-dev/tunnel.sh) and the dash's Overview page
 * dials it for real (`adm.getOverviewSummary`) — without this entry the dash
 * falls back to `config.json`'s `ads-adm: localhost:5005`, a mixed-content block
 * from the HTTPS tunnel page. `transcripts-api`/`ledger-api`/`authz-api` are
 * intentionally absent: the tunnel does not forward them (its `SERVICES` table
 * has no authz entry — the manifest's `tunnelSlug: 'authz'` only shapes the lane
 * URL, it forwards nothing), so a label here would point at a dead host.
 */
export const DASH_TUNNEL_LABELS: Readonly<Record<string, string>> = {
  iam: 'iam',
  'program-hub': 'programs',
  'enrollment-api': 'programs',
  'scheduling-api': 'scheduling',
  'sessions-api': 'sessions',
  'sis-api': 'sis',
  'content-api': 'content',
  connect: 'connect',
  'ads-adm': 'ads-adm',
};

/**
 * The dash service-key → manifest `ServiceId` whose localhost port backs it (M7
 * stack-lane slot config). A SUPERSET of `DASH_TUNNEL_LABELS`'s keys —
 * `transcripts-api` and `authz-api` are local-only, having no tunnel host to name;
 * `program-hub` and `enrollment-api` both resolve to programs-api. `connect` is the
 * Connect WEB app (join/observe links; the dash's own config.json gives it :6210)
 * and `connectv3-api` its REST API. Used to WRITE a slot's `config.local.json` pointing each dash service
 * at its offset localhost port (else the dash's built-in defaults hit slot 0's base
 * ports, or — for a key absent here entirely — the switchboard's DEPLOYED host).
 */
export const DASH_LOCAL_SERVICES: Readonly<Record<string, ServiceId>> = {
  iam: 'iam-api',
  'program-hub': 'programs-api',
  'enrollment-api': 'programs-api',
  'scheduling-api': 'scheduling-api',
  'sessions-api': 'sessions-api',
  'sis-api': 'sis-api',
  'content-api': 'content-api',
  // `connect` is the Connect FRONTEND (the dash builds join links from it; its
  // config.json default is connect-web's :6210). It used to map to connect-api,
  // which sent a slot's join links to the API port. `connectv3-api` is the REST
  // API the Current Sessions panel polls; with no entry a slot > 0 dash kept
  // config.json's :6106 — slot 0's connect-api.
  connect: 'connect-web',
  'connectv3-api': 'connect-api',
  // Same hole, three more keys the dash reads whose config.json defaults are
  // slot 0's ports: `surveys` (ads-adm-api :5005), `coach-api` (:6105) and
  // `chat-api` (:6303). chat-api, like transcripts-api, is excluded at slot > 0,
  // so its offset port has nothing listening and the call fails on this slot.
  surveys: 'ads-adm-api',
  'coach-api': 'coach-api',
  'chat-api': 'chat-api',
  // The browser dials these two for REAL (the dash's attendance/transcripts tRPC
  // clients), so a slot's config.local.json MUST offset them too — else a slot > 0
  // dash keeps the base config.json ports (ads-adm 5005 / transcripts 6302 = SLOT
  // 0's services) and a stage-7 attendance WRITE silently corrupts slot 0's
  // ads-adm projection. ads-adm-api is SLOTTABLE now (tokenized env +
  // EXPRESS_SERVER_PORT injection), so the offset port (6005 at slot 1) is the
  // slot's OWN ads-adm-api; transcripts-api remains excluded at slot > 0, where
  // its offset port has nothing listening ⇒ that call fails LOUD (connection
  // refused) instead of writing cross-slot — the corruption gate.
  'ads-adm': 'ads-adm-api',
  'transcripts-api': 'transcripts-api',
  // Missed when soa#402 added authz-api: the dash resolves its authz endpoint via
  // `topologyStore.getEndpoint('authz-api')` and dials `authz.affordances` on every
  // page load. With NO entry here that key never gets a local answer at all — it
  // falls through to the switchboard's DEPLOYED host (https://authz-api.wootdev.com),
  // which the browser CORS-blocks, so every slot quietly evaluates affordances
  // through the iam getMyPermissions fallback while its own authz-api sits healthy on
  // the offset port. Unlike the two above there is no cross-slot hazard to weigh:
  // authz-api is slottable (tokenized `PORT: ${AUTHZ_PORT}`, absent from
  // SLOT_EXCLUDED_SERVICES), so the offset port (8200 at slot 5) is the slot's OWN
  // authz-api, and the affordances call is a read either way.
  'authz-api': 'authz-api',
};

/** Inputs to the dash-defaults prelaunch hook. */
export interface DashDefaultsContext {
  /** Resolved saga-dash repo root (`resolveRepoRoot('SAGA_DASH', ctx)`). */
  sagaDashRoot: string;
  /** True iff running in `--tunnel` mode. Default false (the native partial-stack default). */
  tunnel?: boolean;
  /** `<moniker>.<VMS_BASE>` — required when `tunnel` is true. */
  tunnelDomain?: string;
  /**
   * Stack instance slot (M7). > 0 ⇒ stack-lane WRITE mode: emit a
   * `config.local.json` pointing each dash service at its OFFSET localhost port
   * (`stackPorts`), instead of removing the file (which would fall back to the
   * dash's base-port defaults = slot 0's iam). Default 0 (or absent) ⇒ the
   * pre-M7 remove/no-op behaviour, byte-identical.
   */
  slot?: number;
  /**
   * Resolved per-service localhost ports for the slot's stack-lane dash config
   * (a slot's `InstanceProfile.portOverrides` / the launch context's `ports`).
   * Required for the slot > 0 stack-lane write.
   */
  stackPorts?: Partial<Record<ServiceId, number>>;
}

/** What the hook did, for `emit()` / logging. */
export interface DashSyncResult {
  action: 'removed' | 'wrote' | 'wrote-stack-slot' | 'noop-no-static' | 'noop-absent';
  /** The config.local.json path acted on (when applicable). */
  path?: string;
}

/** Injectable fs surface for the hook (defaulted to real `node:fs`). */
export interface DashFs {
  existsDir(path: string): boolean;
  existsFile(path: string): boolean;
  remove(path: string): void;
  write(path: string, contents: string): void;
}

/** Relative path of the dash static config dir under the saga-dash repo root. */
const STATIC_REL = join('apps', 'web', 'dash', 'static');

/** Absolute path to the dash `config.local.json` under a saga-dash root. */
export function dashLocalConfigPath(sagaDashRoot: string): string {
  return join(sagaDashRoot, STATIC_REL, 'config.local.json');
}

/** Build the tunnel-mode `config.local.json` contents (2-space JSON + trailing newline). */
export function tunnelConfigContents(tunnelDomain: string): string {
  const localDefaults: Record<string, { type: 'url'; url: string }> = {};
  for (const [key, label] of Object.entries(DASH_TUNNEL_LABELS)) {
    localDefaults[key] = { type: 'url', url: `https://${label}.${tunnelDomain}` };
  }
  return `${JSON.stringify({ localDefaults }, null, 2)}\n`;
}

/**
 * Build the stack-lane SLOT `config.local.json` contents: each dash service key →
 * `http://localhost:<offset port>` (2-space JSON + trailing newline, same shape as
 * the tunnel writer). A dash key whose backing service has no resolved port is
 * omitted rather than emitting `localhost:undefined`.
 */
export function stackSlotConfigContents(stackPorts: Partial<Record<ServiceId, number>>): string {
  const localDefaults: Record<string, { type: 'url'; url: string }> = {};
  for (const [key, svc] of Object.entries(DASH_LOCAL_SERVICES)) {
    const port = stackPorts[svc];
    if (port === undefined) continue;
    localDefaults[key] = { type: 'url', url: `http://localhost:${port}` };
  }
  return `${JSON.stringify({ localDefaults }, null, 2)}\n`;
}

/** The env var name of the per-instance dash routing contract (soa#328). */
export const DASH_CONFIG_ENV_VAR = 'DASH_CONFIG_LOCAL_JSON';

/**
 * PURE builder for a dash instance's `config.local.json` JSON (soa#328) — the
 * EXACT string the file writers below emit for the same mode, or `null` when
 * the mode writes no config:
 *   - tunnel mode (with a domain)            ⇒ the `https://<label>.<domain>` map;
 *   - tunnel mode WITHOUT a domain           ⇒ `null` (never `https://x.undefined`);
 *   - non-tunnel slot > 0 (with `stackPorts`)⇒ the offset-localhost map;
 *   - non-tunnel slot 0                      ⇒ `null` (dash's built-in defaults).
 *
 * Used by BOTH the file-write hook (`syncDashLocalDefaults`, transitional
 * back-compat for older saga-dash checkouts) AND stack-api's launch-env
 * injection (`DASH_CONFIG_ENV_VAR` = `DASH_CONFIG_LOCAL_JSON`, read by a new
 * saga-dash dev-server middleware serving GET /config.local.json), so the two
 * channels can never drift.
 */
export function buildDashLocalDefaultsJson(
  ctx: Omit<DashDefaultsContext, 'sagaDashRoot'>,
): string | null {
  if (ctx.tunnel) {
    return ctx.tunnelDomain ? tunnelConfigContents(ctx.tunnelDomain) : null;
  }
  if ((ctx.slot ?? 0) > 0 && ctx.stackPorts) return stackSlotConfigContents(ctx.stackPorts);
  return null;
}

/**
 * Run the prelaunch hook. Pure-decision over the injectable `DashFs`, so it's
 * fully testable; returns what it did. In tunnel mode without a `tunnelDomain`
 * the write is skipped (treated as `noop-absent`) rather than emitting a broken
 * `https://<label>.undefined` config.
 */
export function syncDashLocalDefaults(
  ctx: DashDefaultsContext,
  fs: DashFs = makeRealDashFs(),
): DashSyncResult {
  const staticDir = join(ctx.sagaDashRoot, STATIC_REL);
  if (!fs.existsDir(staticDir)) return { action: 'noop-no-static' };

  const cfgPath = dashLocalConfigPath(ctx.sagaDashRoot);
  const contents = buildDashLocalDefaultsJson(ctx);

  // A mode with config WRITES it (tunnel map, or M7 slot > 0's offset-localhost
  // map so the slot's dash dials its own ports rather than slot 0's base ports).
  if (contents !== null) {
    fs.write(cfgPath, contents);
    return { action: ctx.tunnel ? 'wrote' : 'wrote-stack-slot', path: cfgPath };
  }

  // Non-tunnel slot 0: localhost defaults — remove any stale config (byte-identical
  // to the pre-builder behaviour). Tunnel-without-domain skips the remove too.
  if (!ctx.tunnel && fs.existsFile(cfgPath)) {
    fs.remove(cfgPath);
    return { action: 'removed', path: cfgPath };
  }
  return { action: 'noop-absent', path: cfgPath };
}

/** The production fs surface for the hook. */
export function makeRealDashFs(): DashFs {
  return {
    existsDir: (path: string) => existsSync(path),
    existsFile: (path: string) => existsSync(path),
    remove: (path: string) => rmSync(path, { force: true }),
    write: (path: string, contents: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    },
  };
}
