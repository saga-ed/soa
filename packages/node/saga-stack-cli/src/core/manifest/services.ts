/**
 * The 17 ServiceDefs — verified against up.sh (ports `182-299`, the `services_up`
 * launch wall `1373-1584`) and verify.sh (health endpoints `52-76`).
 *
 * All review corrections + user decisions applied:
 *  - saga-dash.dependsOn includes sis-api (roster CSV page) AND content-api (picker).
 *  - sessions-api deps iam-api (url) + programs-api/scheduling-api (event).
 *  - connect-api deps content-api (so any connect closure pulls content + its DB).
 *  - connect-web deps connect-api + rtsm-api + iam-api + ads-adm-api (browser;
 *    ads-adm-api hosts the Student Surveys sector Connect calls from the browser).
 *  - tunnelSlug carries the PUBLIC host slug (tunnel.sh exposes abbreviated names).
 *  - iam-api gates redis (mesh[] + REDIS_HOST/REDIS_PORT launch.env) — it is the
 *    only redis consumer in the manifest; every other service leaves redis OFF.
 *    (Supersedes the v1 "redis OFF per service" decision 3, 2026-06-29, which
 *    left iam-api dialing a hardcoded :6379 and split-braining across slots.)
 *  - saga-dash carries prelaunchHook: 'sync-dash-local-defaults'.
 *
 * launch.env values are FAITHFUL, COMPLETE templates (M4): each service's env
 * map reproduces EVERY var its up.sh `services_up` launch_if line sets (and only
 * those — no invented vars), with `${TOKEN}` placeholders (e.g. `${IAM_URL}`,
 * `${MESH_MQ}`, `${PROGRAMS_DB_URL}`) for the up.sh scalar variables. The pure
 * `resolveLaunchEnv()` in `core/launch-plan.ts` expands those tokens against a
 * `LaunchContext` the runtime supplies; the resolved strings are what the native
 * partial-stack launcher hands each child. Audit target: diff each resolved env
 * against the matching up.sh launch_if line.
 */

import type { LaneTemplates, ServiceDef, ServiceId } from './types.js';

/**
 * Build the three lane URL templates from a port + tunnel slug.
 *  - stack:   local mesh address.
 *  - sandbox: dev-fleet host, preview-header routed (up.sh sandbox_env).
 *  - tunnel:  public vms rendezvous host (tunnel.sh — rendered from the slug, never the id).
 */
function lanes(port: number, slug: string): LaneTemplates {
  return {
    stack: `http://localhost:${port}`,
    sandbox: `https://${slug}.${'${SANDBOX_NAME}'}.${'${SANDBOX_BASE}'}`,
    tunnel: `https://${slug}.${'${TUNNEL_DOMAIN}'}`,
  };
}

export const SERVICES: Readonly<Record<ServiceId, ServiceDef>> = {
  'iam-api': {
    id: 'iam-api',
    repo: 'ROSTERING',
    subpath: 'apps/node/iam-api',
    port: 3010,
    portEnvVar: 'PORT',
    healthPath: '/health',
    databases: ['iam_local', 'iam_pii_local'],
    dependsOn: [],
    depKinds: {},
    // iam-api genuinely needs redis (lockout / rate-limit / JWT+refresh stores).
    // In mesh[] so a partial `--only iam-api` closure brings redis up; the
    // launch.env below points it at the slot's redis (base 6379 at slot 0).
    mesh: ['postgres', 'redis', 'rabbitmq'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        EVENT_STATS_ENABLED: 'true',
        EVENT_STATS_ENVIRONMENT: 'synthetic',
        EVENT_STATS_DEPLOYMENT: '${EVENT_STATS_DEPLOYMENT}',
        EVENT_STATS_BROKER: '${EVENT_STATS_BROKER}',
        EVENT_STATS_VHOST: '/',
        EVENT_STATS_REVISION: 'working-tree',
        EVENT_STATS_INTERVAL_MS: '5000',
        PORT: '${IAM_PORT}',
        // soa-env R4 (local) capability keys; the service refuses to boot without them.
        DB_CREDENTIAL_SOURCE: 'static',
        DB_TLS: 'off',
        FAIL_FAST: 'false',
        TELEMETRY_ENV: 'local',
        PERMISSIVE_AUTHZ: 'false',
        AUTH_DEVUSERID: '${DEV_USER_UUID}',
        // Stamp the SAME issuer coach-api validates (its AUTH_ISSUER). Injected
        // rather than left to iam-api/.env so the two ends can never drift.
        JWT_ISSUER: '${IAM_ISSUER}',
        // coach-web is here because its browser calls iam's auth.whoami direct
        // (coach-web session.ts) — omit it and every coach page 503s on CORS.
        CORS_ORIGIN: '${DASH_URL},${CONNECT_WEB_URL},${COACH_WEB_URL}',
        MAIL_FRONTEND_BASE_URL: 'http://localhost:${IAM_PORT}/demo',
        // The /demo page hands the browser sis-api's URL from SIS_API_URL ?? a
        // LITERAL http://localhost:3100 (demo-page.ts) — slot 0's sis-api elsewhere.
        SIS_API_URL: 'http://localhost:${SIS_PORT}',
        // iam-api assembles its redis URL from REDIS_HOST+REDIS_PORT (localhost ⇒
        // non-TLS redis://). Slot-offset-aware: :6379 at slot 0, :7379 at slot 1.
        // Without these it falls back to a hardcoded localhost:6379 and dials
        // slot 0's redis (ECONNREFUSED alone, or split-brain onto slot 0).
        REDIS_HOST: 'localhost',
        REDIS_PORT: '${REDIS_PORT}',
        // iam-api's dotenv chain falls back to $ROSTERING/.env, which bakes
        // LITERAL :5432 DATABASE_URL/PII_DATABASE_URL — so at slot > 0 the
        // SERVER dialed slot 0's postgres while its migrate/seed steps (slot-
        // correct seedEnv) hit the slot mesh: a split-brain that deterministic
        // seed UUIDs masked (devLogin "worked" against slot 0's iam_local).
        // dotenv never overrides real env, so injecting here wins at every slot
        // and expands to the exact legacy literals at slot 0 (byte-identity).
        DATABASE_URL: '${IAM_DB_URL}',
        PII_DATABASE_URL: '${IAM_PII_DB_URL}',
        // Same deterministic synthetic-only keys used by the IAM seed profile.
        PII_CRYPTO_PIIDEKHEX: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        PII_CRYPTO_PIIHMACKEYHEX: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
        PII_CRYPTO_PIIDEKVERSION: '1',
        // Same class, third instance: iam-api's OutboxRelay reads RABBITMQ_URL
        // with a $ROSTERING/.env.local fallback baking LITERAL :5672 — so at
        // slot > 0 iam.* events published to slot 0's broker while the slot's
        // consumers (sessions-api iam-projection et al.) listen on the slot
        // mesh. MESH_MQ expands to the same rabbitmq_admin URL at the slot's
        // offset port (:5672 at slot 0 — byte-identity with .env.local holds).
        RABBITMQ_URL: '${MESH_MQ}',
        // On a fresh clone iam-api/.env doesn't exist, so JANUS_REQUIRED fail-safes
        // to `required` → iam 401s every local S2S call + devLogin ({"realms":["janus"]}).
        // main's up.sh sets it (services_up ~1467, added after gh_214 branched); the CLI
        // must too — same class as the VITE_SESSION_MEASURED miss.
        JANUS_REQUIRED: 'false',
        // apply_fixes parity (up.sh ~457-467): lift the login rate-limit and the
        // access-token TTL far above prod caps so a long local dev / e2e session is
        // never rate-limited (prod caps requests) or forced to re-auth every 15m (prod
        // JWT TTL is 900s). Native injects these on the LAUNCH env rather than mutating
        // iam-api/.env (the dotfile writes are superseded — plan §2.4).
        SECURITY_RATELIMITMAXREQUESTS: '1000000',
        JWT_ACCESSTOKENTTLSECONDS: '28800',
        // OpenFGA authz — opt-in via `--with authz` (core/bundles.ts's `authz`
        // bundle). FGA_ENABLED resolves to 'false' when the bundle isn't selected
        // (launch-plan.ts), so this is a no-op on every default `stack up`. When
        // selected, FGA_STORE_ID resolves from the fga-bootstrap seed step's
        // out-file on run 2+ (see base-command.ts) — '' on a cold-start first run,
        // which FgaClientService's constructor guard treats as disabled (fail
        // closed, not a crash).
        FGA_ENABLED: '${FGA_ENABLED}',
        FGA_API_URL: '${OPENFGA_API_URL}',
        FGA_STORE_ID: '${OPENFGA_STORE_ID}',
        // Local mock janus/gate (opt-in — --with janus-mock / --with staff-admin).
        // Points DevPerimeterConfig's JWKS fetch at the mock signer; unset ⇒ the
        // real (unreachable-from-localhost) gate.wootdev.com default.
        JANUS_JWKS_URL: '${JANUS_JWKS_URL}',
        // Unset defaults to DevPerimeterConfig.enabled, which this stack pins OFF
        // via JANUS_REQUIRED above — so without this token nothing calls
        // jose.jwtVerify on a presented janus_session even with the signer
        // running. Flips VERIFICATION only (currentJanusClaims()), not perimeter
        // ENFORCEMENT — deliberately split (ROSTERING's src/config/janus-claims.ts).
        JANUS_CLAIMS_ENABLED: '${JANUS_CLAIMS_ENABLED}',
      },
    },
    // 'fga-bootstrap' (ADDON_STEPS.authz, core/seed/profiles.ts) is NOT listed here —
    // this field only ever lists a service's PROFILE_STEPS-driven ids (mirrors how
    // transcripts-api's own `seed: ['transcripts']` omits its add-on
    // 'transcripts-provision' step too); add-on steps are selected via
    // ADDON_STEPS, not this field.
    seed: ['iam-dev-user', 'iam'],
    lane: lanes(3010, 'iam'),
    tunnelSlug: 'iam',
    isFrontend: false,
    optional: false,
    // iam MINTS the iss every JWT consumer validates (its JWT_ISSUER, stamped from
    // ${IAM_ISSUER}). An already-up iam launched by an older CLI without this stamp
    // falls back to iam-api's saga.org default and mints a token coach-api rejects
    // (invalid-issuer → 401) — so a drifted/adopted iam is worse than none. Guard
    // adoption on it (soa#305).
    //
    // soa#336: JWT_ISSUER alone can't tell a tunnel leftover from a plain run —
    // ${IAM_ISSUER} is lane-independent, so both modes stamp the SAME fingerprint
    // and a tunnel-env'd iam gets silently adopted by a plain `up`/`develop`.
    // What tunnelOverlay() actually rewrites on iam-api is the browser-plane trio
    // below, so fingerprint those too:
    //  - CORS_ORIGIN / MAIL_FRONTEND_BASE_URL: in the plain launch env AND
    //    value-flipped under --tunnel ⇒ the fingerprints differ in both directions.
    //  - AUTH_SESSIONCOOKIEDOMAIN: tunnel-ONLY (no plain-env entry). The
    //    fingerprint OMITS absent keys, so a plain stamp lacks it while a tunnel
    //    stamp carries it — present-vs-omitted still mismatches BOTH ways, which
    //    is exactly the refusal we want (the saga-dash DASH_CONFIG_LOCAL_JSON
    //    guard relies on the same asymmetry).
    // Same one-time "stop and re-run" cost as saga-dash for processes stamped by
    // a pre-#336 CLI (their recorded contract is the JWT_ISSUER-only shape).
    adoptEnv: ['JWT_ISSUER', 'CORS_ORIGIN', 'MAIL_FRONTEND_BASE_URL', 'AUTH_SESSIONCOOKIEDOMAIN'],
  },
  'sis-api': {
    id: 'sis-api',
    repo: 'ROSTERING',
    subpath: 'apps/node/sis-api',
    port: 3100,
    portEnvVar: 'PORT',
    healthPath: '/health',
    databases: ['sis_db'],
    dependsOn: ['iam-api'],
    depKinds: { 'iam-api': 's2s' },
    mesh: ['postgres'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        PORT: '${SIS_PORT}',
        SIS_DATABASE_URL: '${SIS_DB_URL}',
        CORS_ORIGIN: '${DASH_URL}',
        IAM_BASEURL: '${IAM_URL}/trpc',
        IAM_TOKENURL: '${IAM_URL}/v1/oauth/token',
      },
    },
    seed: [],
    lane: lanes(3100, 'sis'),
    tunnelSlug: 'sis',
    isFrontend: false,
    optional: false,
    // soa#605: sis-api binds the mock service verifier under the switch, and
    // refuses to boot with it unless it is given the loopback listen address —
    // see authz-api's `adoptEnv` / `bind` notes. A checkout without the mock
    // reads neither key (docs/service-identity.md, "Compatibility").
    adoptEnv: ['SAGA_LOCAL_SERVICE_IDENTITY', 'SAGA_LOCAL_BIND_HOST'],
    bind: { kind: 'env', key: 'SAGA_LOCAL_BIND_HOST' },
  },
  /**
   * rostering authz-api — the tRPC capabilities/values service (soa#402).
   *
   * NOT `authz-sync`: that is the OpenFGA tuple projector behind `--with authz`
   * (core/bundles.ts), a different subsystem that only shares the prefix. This
   * one is a HARD dependency of sessions-api — since program-hub#454 (2026-07-28)
   * sessions-api's read pipeline calls it on every request with no bypass flag,
   * so an absent authz-api means SERVICE_UNAVAILABLE → tRPC TIMEOUT → HTTP 408
   * on every sessions read, on a stack whose health checks all report green.
   * Hence `optional: false`.
   *
   * ENV DERIVATION (from authz-api's config/schemas.ts + inversify.config.ts —
   * nothing invented; the audit diffs resolved env against what the app reads):
   *  - `AUTHZ_DATABASE_URL` / `RABBITMQ_URL` are read STRAIGHT off process.env,
   *    deliberately bypassing DotenvConfigManager's `AUTHZ_` prefixing, because
   *    they are fleet-wide names shared with authz-db's prisma.config.ts and
   *    every other event consumer.
   *  - The `IAM_AUTH_*` block is DotenvConfigManager-prefixed
   *    (`configType.toUpperCase() + '_' + FIELDNAME`, no inner underscores).
   *    Every one of these has a default, and EVERY default is wrong here:
   *      · the JWKS defaults point at `localhost:3000`, but this stack runs
   *        iam-api on ${IAM_PORT} (3010 at slot 0) — wrong even at slot 0, and
   *        cross-slot at slot > 0.
   *      · `userTokenIssuer` defaults to `https://iam.saga.org` while local
   *        iam-api stamps `${IAM_ISSUER}` (https://iam.wootdev.com). That exact
   *        mismatch is what made coach-api 401 every locally-minted session —
   *        see the IAM_ISSUER note in core/launch-plan.ts.
   *    sessions-api reaches authz-api by relaying the caller's `iam_session`
   *    cookie (authz-api's `cookieOrServiceProcedure`), so the USER token leg is
   *    the one on the critical path; the SERVICE leg is pinned alongside it so
   *    the two can't drift.
   *  - `audience` is left at its default: iam-api and authz-api already agree on
   *    `saga-platform`.
   */
  'authz-api': {
    id: 'authz-api',
    repo: 'ROSTERING',
    subpath: 'apps/node/authz-api',
    port: 3200,
    portEnvVar: 'PORT',
    healthPath: '/health',
    databases: ['authz_local'],
    // iam-api is BOTH a synchronous edge (authz-api fetches its JWKS to verify the
    // relayed cookie) and an event source (the iam.* projection over rabbitmq
    // fills authz_local's projection tables). Declared `url`: `s2s` means "this
    // service SENDS its service identity to that one" (core/service-identity.ts),
    // and authz-api's only iam-api call forwards the staff cookie.
    dependsOn: ['iam-api'],
    depKinds: { 'iam-api': 'url' },
    mesh: ['postgres', 'rabbitmq'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        PORT: '${AUTHZ_PORT}',
        AUTHZ_DATABASE_URL: '${AUTHZ_DB_URL}',
        // soa-env R4 (local) capability keys; the service refuses to boot without them.
        DB_CREDENTIAL_SOURCE: 'static',
        DB_TLS: 'off',
        FAIL_FAST: 'false',
        TELEMETRY_ENV: 'local',
        PERMISSIVE_AUTHZ: 'false',
        RABBITMQ_URL: '${MESH_MQ}',
        IAM_AUTH_JWKSURL: '${IAM_URL}/.well-known/services/jwks.json',
        IAM_AUTH_USERJWKSURL: '${IAM_URL}/.well-known/jwks.json',
        IAM_AUTH_SERVICETOKENISSUER: '${IAM_ISSUER}',
        IAM_AUTH_USERTOKENISSUER: '${IAM_ISSUER}',
        // The dash's browser calls `authz.affordances` DIRECT on every page load
        // (soa#432 pointed each slot at its OWN authz-api), so authz-api must
        // allow the slot's dash origin like every other browser-facing service
        // here. Without this key authz-api's allowlist is just its hardcoded
        // devOrigins — `http://localhost:8900` (SLOT 0's dash) + the iam demo
        // page — so every slot > 0 is CORS-blocked by construction and the dash
        // silently degrades to permission-derived affordances. Invisible until
        // soa#432, because before it the dash never dialled local authz at all.
        // Dash-only ON PURPOSE: connect-web's authz client is gated on
        // VITE_AUTHZ_API_URL, which this manifest never sets (and no deploy
        // vehicle does either — qboard infra/connectv3-web/dependencies.yaml
        // calls it "code-complete, dormant"), and coach-web has no authz client
        // at all. Neither origin belongs here until one actually dials it.
        CORS_ORIGIN: '${DASH_URL}',
      },
    },
    seed: ['authz-projection-backfill'],
    lane: lanes(3200, 'authz'),
    tunnelSlug: 'authz',
    isFrontend: false,
    optional: false,
    // Adoption guard (soa#305 pattern, the ads-adm-api precedent below): an
    // authz-api launched before CORS_ORIGIN existed carries no allowlist entry,
    // and the launcher would happily adopt that still-200-ing process — so the
    // fix above would land in the manifest and change nothing on any slot that
    // already had authz-api up, presenting as "the CORS fix didn't work".
    // Fingerprinting the key refuses the stale process instead. One-time
    // "stop and re-run" cost, same as iam-api/saga-dash/ads-adm-api paid.
    // SAGA_LOCAL_SERVICE_IDENTITY (soa#605): an authz-api started without the
    // switch still refuses every service-only call, and one started with it must
    // not be adopted into a tunnelled stack — fingerprinted for both reasons.
    // SAGA_LOCAL_BIND_HOST (soa#605): a process started with the mock switch but
    // without the loopback bind listens on every interface — never adopted.
    adoptEnv: ['CORS_ORIGIN', 'SAGA_LOCAL_SERVICE_IDENTITY', 'SAGA_LOCAL_BIND_HOST'],
    // soa#605 listen address: authz-api binds the mock service verifier, so it MUST
    // listen on loopback whenever the switch is on. `ss` sets SAGA_LOCAL_BIND_HOST;
    // the service has to honour it (main's `app.listen(port)` does not — see
    // docs/service-identity.md, "Listen address").
    bind: { kind: 'env', key: 'SAGA_LOCAL_BIND_HOST' },
  },
  'programs-api': {
    id: 'programs-api',
    repo: 'PROGRAM_HUB',
    subpath: 'apps/node/programs-api',
    port: 3006,
    portEnvVar: 'PORT',
    healthPath: '/health',
    databases: ['programs'],
    // `s2s`: programs-api calls iam-api's `service.*` surface with its own
    // service identity. Its authz-api `authz.check` call is not modelled: it is
    // inert unless AUTHZ_CHECK_MODES turns it on.
    dependsOn: ['iam-api'],
    depKinds: { 'iam-api': 's2s' },
    mesh: ['postgres', 'rabbitmq'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        EVENT_STATS_ENABLED: 'true',
        EVENT_STATS_ENVIRONMENT: 'synthetic',
        EVENT_STATS_DEPLOYMENT: '${EVENT_STATS_DEPLOYMENT}',
        EVENT_STATS_BROKER: '${EVENT_STATS_BROKER}',
        EVENT_STATS_VHOST: '/',
        EVENT_STATS_REVISION: 'working-tree',
        EVENT_STATS_INTERVAL_MS: '5000',
        NODE_ENV: 'development',
        // soa-env R4 (local) capability keys; the service refuses to boot without them.
        DB_CREDENTIAL_SOURCE: 'static',
        DB_TLS: 'off',
        FAIL_FAST: 'false',
        TELEMETRY_ENV: 'local',
        PERMISSIVE_AUTHZ: 'false',
        DATABASE_URL: '${PROGRAMS_DB_URL}',
        IAM_API_URL: '${IAM_URL}',
        RABBITMQ_URL: '${MESH_MQ}',
        JANUS_REQUIRED: 'false',
        // Local mock janus/gate (opt-in — --with janus-mock / --with staff-admin);
        // verification only, no enforcement flip (JANUS_REQUIRED stays 'false').
        JANUS_JWKS_URL: '${JANUS_JWKS_URL}',
        // coach-web is here for the SAME reason it is in iam-api's CORS_ORIGIN:
        // its browser calls `programs.list` DIRECT (coach-web
        // `src/lib/api/programs.ts`), and that call carries an
        // `x-organization-id` header, so it PREFLIGHTS. programs-api's allow-list
        // is `CORS_ORIGIN` + devOrigins + the https-only `*.wootdev.com` regex
        // (api-util `buildSagaOriginAllowlist`) — nothing in it matched
        // `http://localhost:8800`, so the OPTIONS came back 204 with NO
        // `Access-Control-Allow-Origin` and the browser reported the same opaque
        // "Failed to fetch" a wrong host produces (coach#329). Measured live on
        // slot 0 before this line existed; fixing coach-web's URL alone left the
        // symptom byte-identical.
        CORS_ORIGIN: '${DASH_URL},${COACH_WEB_URL}',
        JANUS_LOGIN_HOST: 'localhost:${IAM_PORT}/demo',
        // Validate the SAME issuer iam-api stamps (its JWT_ISSUER). Without this
        // the rostering-client verifier falls back to the prod issuer and 401s
        // every locally-minted session on authenticated procedures.
        JWT_ISSUER: '${IAM_ISSUER}',
        // The org-scope district check and authz.check client read
        // AUTHZ_API_URL ?? a LITERAL http://localhost:3200 — slot 0's authz-api
        // at any other slot. authz-api is not a declared dependency (the checks
        // are mode-gated), so at a slot without it this fails closed on its own
        // port instead of reading another slot's grants.
        AUTHZ_API_URL: 'http://localhost:${AUTHZ_PORT}',
      },
    },
    seed: ['programs'],
    lane: lanes(3006, 'programs'),
    tunnelSlug: 'programs',
    isFrontend: false,
    optional: false,
    // programs-api serves a BROWSER plane now (coach-web's Reports program
    // filter), so its CORS allow-list is boot-critical to a frontend the same
    // way iam-api's is — and it is exactly what `tunnelOverlay()` rewrites.
    // Without a fingerprint an already-running programs-api carrying the OLD
    // single-origin allow-list is adopted by the next `up` (healthy ⇒
    // alreadyUp), the preflight keeps failing, and the fix looks like it
    // shipped while nothing changed. JANUS_LOGIN_HOST is the overlay's other
    // rewrite; guarding both is what lets programs-api join the
    // `adoptEnv ⊇ tunnelOverlay() rewrite set` invariant test.
    // Same one-time "stop the process and re-run" cost iam-api/saga-dash
    // already pay for processes stamped by an older CLI.
    // SAGA_LOCAL_SERVICE_IDENTITY (soa#605): see authz-api's adoptEnv note.
    adoptEnv: ['CORS_ORIGIN', 'JANUS_LOGIN_HOST', 'SAGA_LOCAL_SERVICE_IDENTITY', 'SAGA_LOCAL_BIND_HOST'],
    // soa#605 listen address: see authz-api's `bind` note.
    bind: { kind: 'env', key: 'SAGA_LOCAL_BIND_HOST' },
  },
  'scheduling-api': {
    id: 'scheduling-api',
    repo: 'PROGRAM_HUB',
    subpath: 'apps/node/scheduling-api',
    port: 3008,
    portEnvVar: 'PORT',
    healthPath: '/health',
    databases: ['scheduling'],
    dependsOn: ['iam-api'],
    depKinds: { 'iam-api': 'url' },
    mesh: ['postgres', 'rabbitmq'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        EVENT_STATS_ENABLED: 'true',
        EVENT_STATS_ENVIRONMENT: 'synthetic',
        EVENT_STATS_DEPLOYMENT: '${EVENT_STATS_DEPLOYMENT}',
        EVENT_STATS_BROKER: '${EVENT_STATS_BROKER}',
        EVENT_STATS_VHOST: '/',
        EVENT_STATS_REVISION: 'working-tree',
        EVENT_STATS_INTERVAL_MS: '5000',
        NODE_ENV: 'development',
        // soa-env R4 (local) capability keys; the service refuses to boot without them.
        DB_CREDENTIAL_SOURCE: 'static',
        DB_TLS: 'off',
        FAIL_FAST: 'false',
        TELEMETRY_ENV: 'local',
        PERMISSIVE_AUTHZ: 'false',
        DATABASE_URL: '${SCHEDULING_DB_URL}',
        IAM_API_URL: '${IAM_URL}',
        RABBITMQ_URL: '${MESH_MQ}',
        JANUS_REQUIRED: 'false',
        // Local mock janus/gate (opt-in — --with janus-mock / --with staff-admin);
        // verification only, no enforcement flip (JANUS_REQUIRED stays 'false').
        JANUS_JWKS_URL: '${JANUS_JWKS_URL}',
        CORS_ORIGIN: '${DASH_URL}',
        JANUS_LOGIN_HOST: 'localhost:${IAM_PORT}/demo',
        // Same iss iam-api stamps — see programs-api's JWT_ISSUER note.
        JWT_ISSUER: '${IAM_ISSUER}',
        // Same literal :3200 default as programs-api's — see its AUTHZ_API_URL note.
        AUTHZ_API_URL: 'http://localhost:${AUTHZ_PORT}',
      },
    },
    seed: [],
    lane: lanes(3008, 'scheduling'),
    tunnelSlug: 'scheduling',
    isFrontend: false,
    optional: false,
  },
  'sessions-api': {
    id: 'sessions-api',
    repo: 'PROGRAM_HUB',
    subpath: 'apps/node/sessions-api',
    port: 3007,
    portEnvVar: 'PORT',
    healthPath: '/health',
    databases: ['sessions'],
    dependsOn: ['iam-api', 'programs-api', 'scheduling-api', 'authz-api'],
    // iam-api is a required url dep; programs/scheduling are event (projections converge async).
    // authz-api is a HARD url dep (soa#402): SessionsAuthzGate calls it on every
    // read with no bypass. Because the closure is transitive, this one edge pulls
    // authz-api into EVERY flow that contains sessions-api — no per-flow edits.
    depKinds: {
      'iam-api': 'url',
      'programs-api': 'event',
      'scheduling-api': 'event',
      'authz-api': 'url',
    },
    mesh: ['postgres', 'rabbitmq'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        // soa-env R4 (local) capability keys; the service refuses to boot without them.
        DB_CREDENTIAL_SOURCE: 'static',
        DB_TLS: 'off',
        FAIL_FAST: 'false',
        TELEMETRY_ENV: 'local',
        PERMISSIVE_AUTHZ: 'false',
        DATABASE_URL: '${SESSIONS_DB_URL}',
        IAM_API_URL: '${IAM_URL}',
        RABBITMQ_URL: '${MESH_MQ}',
        CORS_ORIGIN: '${DASH_URL}',
        // Same iss iam-api stamps — see programs-api's JWT_ISSUER note.
        JWT_ISSUER: '${IAM_ISSUER}',
        // soa#402. authz-api's client default is a LITERAL http://localhost:3200,
        // so at slot > 0 an unset var would dial SLOT 0's authz-api — the
        // cross-slot braid this manifest exists to prevent.
        AUTHZ_API_URL: 'http://localhost:${AUTHZ_PORT}',
        // sessions-api's two other peers, both with LITERAL slot-0 code
        // defaults (inversify.config.ts): SCHEDULING_API_URL ?? :3008 backs the
        // ad-hoc create / time-override delegation (a WRITE in scheduling-api),
        // PROGRAMS_API_URL ?? :3006 the pod-tutor fallback. Unset at slot > 0,
        // an ad-hoc create at slot N called slot 0's scheduling-api and would
        // have written into slot 0's database (docs/slots.md "Peer URLs").
        SCHEDULING_API_URL: 'http://localhost:${SCHEDULING_PORT}',
        PROGRAMS_API_URL: 'http://localhost:${PROGRAMS_PORT}',
      },
    },
    // qtf-demo runs `db:seed:qtf-demo` against the sessions DB (up.sh seed_qtf_demo); add-on, online.
    seed: ['sessions', 'qtf-demo'],
    lane: lanes(3007, 'sessions'),
    tunnelSlug: 'sessions',
    isFrontend: false,
    optional: false,
    // soa#605: a mock binder — see sis-api's note.
    adoptEnv: ['SAGA_LOCAL_SERVICE_IDENTITY', 'SAGA_LOCAL_BIND_HOST'],
    bind: { kind: 'env', key: 'SAGA_LOCAL_BIND_HOST' },
  },
  'content-api': {
    id: 'content-api',
    repo: 'PROGRAM_HUB',
    subpath: 'apps/node/content-api',
    port: 3009, // app default :3010 collides with iam — run on :3009
    portEnvVar: 'PORT',
    healthPath: '/health',
    databases: ['content'],
    dependsOn: ['iam-api'],
    depKinds: { 'iam-api': 'url' },
    mesh: ['postgres', 'rabbitmq'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        // soa-env R4 (local) capability keys; the service refuses to boot without them.
        DB_CREDENTIAL_SOURCE: 'static',
        DB_TLS: 'off',
        FAIL_FAST: 'false',
        TELEMETRY_ENV: 'local',
        PERMISSIVE_AUTHZ: 'false',
        PORT: '${CONTENT_PORT}',
        DATABASE_URL: '${CONTENT_DB_URL}',
        IAM_API_URL: '${IAM_URL}',
        RABBITMQ_URL: '${MESH_MQ}',
        CORS_ORIGIN: '${DASH_URL}',
        // Same iss iam-api stamps — see programs-api's JWT_ISSUER note.
        JWT_ISSUER: '${IAM_ISSUER}',
      },
    },
    seed: ['content'],
    lane: lanes(3009, 'content'),
    tunnelSlug: 'content',
    isFrontend: false,
    optional: false,
  },
  'ads-adm-api': {
    id: 'ads-adm-api',
    repo: 'SDS',
    subpath: 'apps/node/ads-adm-api',
    port: 5005,
    // ads-adm-api reads its listen port via DotenvConfigManager +
    // ExpressServerEnvSchema → EXPRESS_SERVER_* (verified in its
    // inversify.config.ts / config/schemas.ts; the repo .env bakes
    // EXPRESS_SERVER_PORT=5005 but dotenv never overrides real env, so the
    // M13 listen-port injection wins at slot > 0 and is absent at slot 0).
    portEnvVar: 'EXPRESS_SERVER_PORT',
    healthPath: '/health',
    // surveys_api_local: the Student Surveys sector's OWN database (sds#495),
    // hosted in this process but never sharing ads_adm's schema.
    databases: ['ads_adm_local', 'ledger_local', 'surveys_api_local'],
    // Every edge is `s2s`: each of these calls carries ads-adm-api's service identity.
    dependsOn: ['iam-api', 'sessions-api', 'programs-api', 'authz-api'],
    depKinds: { 'iam-api': 's2s', 'sessions-api': 's2s', 'programs-api': 's2s', 'authz-api': 's2s' },
    mesh: ['postgres', 'rabbitmq'],
    launch: {
      cmd: 'pnpm dev',
      // Fully tokenized (ads-adm slottability): every cross-service/mesh URL
      // resolves through the launch context, so a slot > 0 ads-adm-api dials
      // ITS slot's sessions/iam/postgres/dash — never slot 0's. At slot 0
      // the tokens expand to exactly the old literals (byte-identity holds).
      env: {
        ADS_ADM_SCHEDULE_PROVIDER: 'program-hub',
        // soa-env R4 (local) capability keys; `run-job` runs `dist/bin` without `pnpm dev`.
        DB_CREDENTIAL_SOURCE: 'static',
        DB_TLS: 'off',
        FAIL_FAST: 'false',
        TELEMETRY_ENV: 'local',
        PERMISSIVE_AUTHZ: 'false',
        // Session layer resolves via program-hub's sessions-api (sds e693d82).
        // Without this the DI default falls back to the legacy program-hub
        // provider whose saga_api `ars` bridge is retired and never runs in
        // the synthetic mesh — the collator then never stamps the SLS linkage
        // (externalSourceType/Id) and every live SESSION row renders under
        // "Unscheduled" with no per-session grouping (saga-dash gh_560 manual
        // pass, 2026-07-17). Was previously a hand-exported demo var that
        // silently died on relaunch; baking it here makes grouping survive
        // cold-start. Prod is masked by design (never ss-launched).
        ADS_ADM_SESSION_DATA_PROVIDER: 'sessions-api',
        // Second half of the same gate (sds e693d82): the mock policy
        // provider defaults sessionDataEnabled=false per program, which makes
        // the collator IGNORE the session layer (ignoreSessionData) and clear
        // the SLS stamp even when the provider above is bound. Both vars are
        // required for grouped SESSION rows; both died together on relaunch.
        ADS_ADM_MOCK_SESSION_DATA_ENABLED: 'true',
        SESSIONS_API_CLIENT_BASEURL: 'http://localhost:${SESSIONS_PORT}',
        PROGRAMS_API_CLIENT_BASEURL: 'http://localhost:${PROGRAMS_PORT}',
        IAM_API_CLIENT_BASEURL: '${IAM_URL}/trpc',
        // authz-api ORIGIN (the client appends /trpc). Its code default is a
        // LITERAL http://localhost:3200, so an unset var at slot > 0 dials slot
        // 0's authz-api.
        AUTHZ_API_CLIENT_BASEURL: 'http://localhost:${AUTHZ_PORT}',
        IAM_API_URL: '${IAM_URL}',
        // Same iss iam-api stamps — see programs-api's JWT_ISSUER note. Was the
        // prod literal, which 401'd once iam began minting ${IAM_ISSUER} (58d58e4).
        JWT_ISSUER: '${IAM_ISSUER}',
        SERVICE_TOKEN_SERVICESLUG: 'ads-adm-api',
        // NOT an up.sh literal — a deliberate post-up.sh addition, like
        // PROGRAMS_API_CLIENT_BASEURL above (soa#320 precedent). Opens ads-adm's
        // per-request rosterMode override gate so e2e probes (saga-dash#446 /
        // saga-dash#570 period-path) can hard-assert period-roster derivation in
        // CI. The DEFAULT mode is untouched (ADM_ROSTER_MODE deliberately not
        // set — occurrence stays the default); prod is masked by design since
        // prod is never ss-launched and its deployment omits this flag.
        ADM_ALLOW_ROSTER_MODE_OVERRIDE: 'true',
        ADS_ADM_DATABASE_URL: '${ADS_ADM_DB_URL}',
        DATABASE_URL: '${ADS_ADM_DB_URL}',
        // Student Surveys sector (sds#495): its OWN database, read by the hosted
        // sector's Prisma client. up.sh literal `postgresql://surveys_api:
        // surveys_api@localhost:5432/surveys_api_local`; tokenized like
        // ADS_ADM_DB_URL so a slot > 0 process dials ITS slot's mesh pg.
        SURVEYS_DATABASE_URL: '${SURVEYS_DB_URL}',
        // dash AND connect-web: Connect's browser dials ads-adm-api directly for
        // the Student Surveys sector (surveys.runtime.*, student-data-system#495,
        // qboard#900) with credentials, so an unlisted origin is a CORS failure.
        CORS_ORIGIN: '${DASH_URL},${CONNECT_WEB_URL}',
        RABBITMQ_URL: '${MESH_MQ}',
      },
    },
    seed: [],
    lane: lanes(5005, 'ads-adm'),
    tunnelSlug: 'ads-adm',
    isFrontend: false,
    optional: false,
    // Adoption guard (soa#305 pattern): a process launched before this flag
    // existed carries no gate, and the launcher would happily adopt it — the
    // #446/#570 period-path probe then hard-fails with a confusing cause
    // ("ignoring client-supplied rosterMode"). Fingerprinting the key refuses
    // the stale process instead. One-time "stop and re-run" cost for
    // pre-existing processes, same as iam-api/saga-dash paid.
    // ADS_ADM_SESSION_DATA_PROVIDER joins the fingerprint so a pre-existing
    // process launched without it (legacy provider ⇒ no SESSION grouping) is
    // refused rather than silently adopted — same trap, same cure.
    adoptEnv: [
      'ADM_ALLOW_ROSTER_MODE_OVERRIDE',
      'ADS_ADM_SESSION_DATA_PROVIDER',
      'ADS_ADM_MOCK_SESSION_DATA_ENABLED',
      // soa#605: a process launched before this key existed dials slot 0's authz-api.
      'AUTHZ_API_CLIENT_BASEURL',
      // soa#605: a mock binder — see sis-api's note.
      'SAGA_LOCAL_SERVICE_IDENTITY',
      'SAGA_LOCAL_BIND_HOST',
    ],
    bind: { kind: 'env', key: 'SAGA_LOCAL_BIND_HOST' },
  },
  vishnu: {
    id: 'vishnu',
    repo: 'VISHNU',
    subpath: 'apps/web/vishnu',
    port: 8930,
    portEnvVar: null,
    healthPath: '/api/health',
    databases: ['vishnu'],
    dependsOn: [],
    depKinds: {},
    mesh: ['postgres', 'rabbitmq'],
    launch: {
      cmd: 'pnpm dev --strictPort',
      env: {
        VISHNU_MODE: 'synthetic',
        VISHNU_DATABASE_URL: '${VISHNU_DB_URL}',
        RABBITMQ_URL: '${MESH_MQ}',
        EVENT_STATS_ENVIRONMENT: 'synthetic',
        EVENT_STATS_DEPLOYMENT: 'slot-${VISHNU_SLOT}',
        EVENT_STATS_BROKER: 'soa-s${VISHNU_SLOT}',
        EVENT_STATS_VHOST: '/',
        VISHNU_SLOT: '${VISHNU_SLOT}',
        VISHNU_STATE_DIR: '${VISHNU_STATE_DIR}',
        VISHNU_SOA_ROOT: '${VISHNU_SOA_ROOT}',
      },
    },
    seed: [],
    lane: lanes(8930, 'vishnu'),
    tunnelSlug: 'vishnu',
    isFrontend: true,
    optional: true,
    adoptEnv: ['VISHNU_MODE', 'VISHNU_SLOT', 'VISHNU_SOA_ROOT', 'VISHNU_STATE_DIR'],
    bind: { kind: 'loopback', by: 'the repo dev script (vite dev --host 127.0.0.1)' },
  },
  'saga-dash': {
    id: 'saga-dash',
    repo: 'SAGA_DASH',
    subpath: 'apps/web/dash',
    port: 8900,
    portEnvVar: null,
    healthPath: '/',
    databases: [],
    // Review majors: sis-api (roster CSV page calls sis from the browser) + content-api (picker).
    dependsOn: [
      'iam-api',
      'sis-api',
      'programs-api',
      'scheduling-api',
      'sessions-api',
      'content-api',
      'ads-adm-api',
    ],
    depKinds: {
      'iam-api': 'browser',
      'sis-api': 'browser',
      'programs-api': 'browser',
      'scheduling-api': 'browser',
      'sessions-api': 'browser',
      'content-api': 'browser',
      'ads-adm-api': 'browser',
    },
    mesh: [],
    launch: {
      cmd: 'pnpm dev',
      env: {
        VITE_ADS_ADM_REAL: 'true',
        // #280 SESSION measured-time overlay (SessionAttendanceFeed): landed on
        // main's up.sh (services_up:1577); the journey stage-8 spec asserts the
        // session-student-row / session-attendance-summary UI it gates. (Removed
        // in M4 as a presumed rogue edit before #280 merged — re-added once the
        // baseline confirmed main requires it.)
        VITE_SESSION_MEASURED: 'true',
        // soa#271 LAYER 3: the ?mode=session dev override (overrides/resolver.ts gates
        // on this) so an admin can force the SESSION attendance surface to assert the
        // measured-time overlay renders real TELEMETRY dosage (journey stage-8, #280).
        VITE_ENABLE_OVERRIDES: 'true',
      },
    },
    seed: [],
    lane: lanes(8900, 'dash'),
    tunnelSlug: 'dash',
    isFrontend: true,
    optional: false,
    prelaunchHook: 'sync-dash-local-defaults',
    // soa#328: the dash's routing JSON rides its OWN launch env now
    // (DASH_CONFIG_LOCAL_JSON — dash-defaults.ts's DASH_CONFIG_ENV_VAR, stamped
    // by stack-api's launch loop in tunnel / slot > 0 modes), and a new-enough
    // dash dev server serves that env verbatim for /config.local.json —
    // SHADOWING the static file. Without this guard an already-up dash from a
    // different mode gets adopted with its frozen routing (e.g. `up --tunnel`
    // then plain `up`: the file hook removes config.local.json, but the adopted
    // dash keeps serving the dead tunnel hosts from its stale env — the
    // file-only self-heal the dash used to have is gone). Fingerprint the key so
    // a mode-drifted dash is REFUSED loudly and relaunched with the current
    // mode's env (soa#305 pattern, like iam-api's JWT_ISSUER; same one-time
    // "stop and re-run" cost for a dash launched by an older CLI with no stamp).
    adoptEnv: ['DASH_CONFIG_LOCAL_JSON'],
    bind: { kind: 'loopback', by: 'vite default (server.host unset: localhost)' },
  },
  'connect-api': {
    id: 'connect-api',
    repo: 'QBOARD',
    subpath: 'apps/node/connectv3-api',
    port: 6106,
    portEnvVar: 'PORT',
    healthPath: '/connectv3/v1/health',
    databases: ['connectv3'],
    // §2.3 fix: connect-api → content-api (url), so any connect closure pulls content + its DB.
    dependsOn: ['iam-api', 'sessions-api', 'content-api'],
    depKinds: { 'iam-api': 'url', 'sessions-api': 'url', 'content-api': 'url' },
    mesh: ['connect-mongo', 'rabbitmq'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        PORT: '${CONNECT_API_PORT}',
        MONGO_URI: '${CONNECT_MONGO_URI}',
        // main up.sh:1614 added RABBITMQ_URL to connect-api after gh_214 branched;
        // without it connect-api's publish/consume/outbox get an unset broker URL.
        RABBITMQ_URL: '${MESH_MQ}',
        AUTH_ENABLED: 'true',
        JANUS_REQUIRED: 'false',
        IAM_API_URL: '${IAM_URL}',
        // Same iss iam-api stamps — see programs-api's JWT_ISSUER note. Was the
        // prod literal, which 401'd once iam began minting ${IAM_ISSUER} (58d58e4).
        JWT_ISSUER: '${IAM_ISSUER}',
        // #222 port: dash calls connect-api cross-origin (journey attendance /
        // connect embeds) — without DASH_URL in the allowlist those are CORS-blocked.
        ALLOWED_ORIGINS: '${CONNECT_WEB_URL},${DASH_URL}',
        // soa#271: tokenize the sessions dial so connect-api reaches the SLOT's
        // sessions-api (byte-identical :3007 at slot 0, :5007 at slot 2). This is
        // the one cross-slot literal that made connect-api un-slottable; the
        // remaining literals (livekit/FLEEK ws:7880) are AV and stay slot-0-pinned.
        SESSIONS_API_BASE_URL: 'http://localhost:${SESSIONS_PORT}',
        // soa#348: SESSIONS_API_URL is the WINNING alias in connectv3-api's
        // config (SESSIONS_API_URL || SESSIONS_API_BASE_URL), and the qboard
        // repo .env bakes it to the slot-0 literal :3007. dotenv never
        // overrides real env — so set the winner here too, or every slot>0
        // connect-api silently dials slot-0 sessions-api, whose iam keys
        // reject the other slot's JWTs ("Authentication required to view a
        // session" on every telemetry ping; no dosage accrues off slot 0).
        SESSIONS_API_URL: 'http://localhost:${SESSIONS_PORT}',
        SAGA_API_TARGET: '${SAGA_API_TARGET}',
        CONTENT_API_URL: '${CONTENT_API_URL}',
        PUBLIC_API_URL: '${CONNECT_API_URL}',
        LIVEKIT_URL: 'ws://localhost:7880',
        LIVEKIT_API_KEY: 'devkey',
        LIVEKIT_API_SECRET: 'devsecret',
        // #222 port: point the private-convos supervisor at the local rtsm so
        // server-side dark-corner enforcement runs (otherwise connect-api logs
        // "private-convos registry disabled" and private conversations aren't
        // enforced). Tokenized (up.sh hardcoded :6110) so slots stay correct.
        RTSM_API_URL: '${RTSM_URL}',
        RECORDING_SERVICE_TOKEN: '${RECORDING_TOKEN}',
        RECORDER_URL_TEMPLATE: 'http://127.0.0.1:${RECORDER_CONTROL_PORT}',
        FLEEK_TOPOLOGY_JSON:
          '{"cityMap":{"_default":"ws://localhost:7880"},"nodes":{"local":{"url":"ws://localhost:7880"}}}',
      },
    },
    seed: [],
    lane: lanes(6106, 'connect-api'),
    tunnelSlug: 'connect-api',
    isFrontend: false,
    optional: false,
    // soa#348 adoption guard (soa#305 pattern): a connect-api launched before
    // SESSIONS_API_URL was stamped dials slot-0 sessions via the .env alias —
    // refuse to adopt it so slot>0 telemetry can't silently mis-dial.
    adoptEnv: ['SESSIONS_API_URL'],
  },
  'connect-web': {
    id: 'connect-web',
    repo: 'QBOARD',
    subpath: 'apps/web/connectv3',
    port: 6210,
    portEnvVar: null,
    healthPath: '/',
    databases: [],
    // ads-adm-api: the Student Surveys sector (sds#495) — Connect's survey
    // surface calls it DIRECT from the browser via VITE_SURVEYS_API_URL. A
    // `browser` edge like saga-dash's: it orders connect-web after ads-adm-api
    // (and pulls it into a `--only connect-web` closure), but a repo-absent
    // ads-adm-api never skips connect-web, and flow closures ignore it.
    dependsOn: ['connect-api', 'rtsm-api', 'iam-api', 'ads-adm-api'],
    depKinds: {
      'connect-api': 'browser',
      'rtsm-api': 'browser',
      'iam-api': 'browser',
      'ads-adm-api': 'browser',
    },
    mesh: [],
    launch: {
      cmd: 'pnpm dev',
      env: {
        VITE_CONNECTV3_API_URL: '${CONNECT_API_URL}',
        VITE_IAM_API_URL: '${IAM_URL}',
        // Student Surveys sector origin (ads-adm-api, sds#495). UNSET ⇒ the Connect
        // survey feature is silently OFF — exactly the gap this fixes: up.sh
        // launched connect-web with it while the native `stack up` did not
        // (/tmp/sds-synthetic/connect-web.env-contract had no such key). up.sh
        // literal `http://localhost:5005`; tokenized on the ads-adm port so a
        // slot > 0 connect-web dials its slot's ads-adm-api. Tunnel mode flips it
        // to `https://ads-adm.<domain>` (tunnelOverlay).
        VITE_SURVEYS_API_URL: 'http://localhost:${ADS_ADM_PORT}',
        VITE_SAGA_API_TARGET: '${SAGA_API_TARGET}',
        VITE_RTSM_BOOTSTRAP_URL: '${RTSM_URL}',
        VITE_DASHBOARD_URL: '${DASH_URL}',
        VITE_JANUS_LOGIN_HOST: '${IAM_URL}/demo',
        VITE_PLAYBACK_ASSET_BASE_OVERRIDE: 'http://localhost:${RECORDINGS_API_PORT}',
      },
    },
    seed: [],
    lane: lanes(6210, 'connect'),
    tunnelSlug: 'connect',
    isFrontend: true,
    optional: false,
    // soa#336 (the saga-dash soa#328 idiom): connect-web's VITE_* deps are
    // BROWSER-plane, resolved by the vite dev server from its launch env at
    // start — an adopted dev server keeps serving whatever hosts it started
    // with, and nothing written to disk afterward can win (launch env >
    // dotfiles). In the tunnel-then-plain incident that meant a leftover
    // `--tunnel` frontend rode into a plain run still dialing the dead
    // https://*.vms.wootdev.com hosts. Fingerprint the tunnel-rewritten dep
    // URLs (all five are in the plain launch env above AND value-flipped by
    // tunnelOverlay(), so tunnel-vs-plain mismatches in both directions) so a
    // mode-drifted connect-web is REFUSED loudly and relaunched with the
    // current mode's env — refuse-or-relaunch, never adopt.
    // VITE_SURVEYS_API_URL joins the fingerprint (it is tunnel-rewritten too, and
    // its ABSENCE is the exact bug fixed above): a connect-web adopted from a
    // build that never stamped it keeps serving with the survey feature off, so
    // that process is refused and relaunched rather than adopted.
    adoptEnv: [
      'VITE_CONNECTV3_API_URL',
      'VITE_IAM_API_URL',
      'VITE_RTSM_BOOTSTRAP_URL',
      'VITE_JANUS_LOGIN_HOST',
      'VITE_DASHBOARD_URL',
      'VITE_SURVEYS_API_URL',
    ],
    bind: { kind: 'loopback', by: 'vite default (server.host unset: localhost)' },
  },
  'rtsm-api': {
    id: 'rtsm-api',
    repo: 'RTSM',
    subpath: 'apps/node/rtsm-api',
    port: 6110,
    portEnvVar: 'EXPRESS_SERVER_PORT',
    healthPath: '/health',
    databases: [],
    dependsOn: [],
    depKinds: {},
    mesh: [],
    launch: {
      cmd: 'pnpm dev',
      env: {
        EXPRESS_SERVER_PORT: '${RTSM_PORT}',
        // FLEET_CONFIG_PATH → the fleet file whose `nodes.local.endpoint` is the
        // BROWSER-visible rtsm host. `${RTSM_FLEET_PATH}` resolves to the CLI's VENDORED
        // single-node fleet (`vendor/rtsm-fleet-local.json`, endpoint :6110) at slot 0 —
        // byte-identical to the old `${VENDOR_DIR}/...` — and to a GENERATED per-slot
        // file (endpoint `localhost:<6110+offset>`) at slot > 0 (soa#271), so a slot's
        // browser CRDT/realtime socket reaches the SLOT's own rtsm, not slot 0's (the
        // realtime plane is stateful and does NOT share). The `--tunnel` case overrides
        // this with the generated rtsm-fleet-tunnel.json.
        FLEET_CONFIG_PATH: '${RTSM_FLEET_PATH}',
        FLEET_NODE_NAME: 'local',
      },
    },
    seed: [],
    lane: lanes(6110, 'rtsm'),
    tunnelSlug: 'rtsm',
    isFrontend: false,
    optional: false,
  },
  'coach-api': {
    id: 'coach-api',
    repo: 'COACH',
    subpath: 'apps/node/coach-api',
    port: 6105,
    portEnvVar: 'EXPRESS_SERVER_PORT',
    // coach-api mounts /health at the app ROOT (not under its /coach/v1 basepath).
    healthPath: '/health',
    databases: ['coach_api'],
    // `s2s`: coach-api calls iam-api's `service.*` procedures with its own
    // service identity.
    dependsOn: ['iam-api'],
    depKinds: { 'iam-api': 's2s' },
    // SINGLE-STORE: coach_api pg only (via `databases`). Mongo is RETIRED — coach's
    // curriculum read path is Postgres now (PostgresContentReadStore over
    // content_release), coach-api carries no mongo dependency and reads no MONGO_*
    // env, so the mesh mongo is NOT gated on and those vars are not injected.
    // Rabbitmq IS gated on: coach-api consumes iam.persona_assignment.{added,
    // removed} + iam.persona_definition.upserted off the shared iam.events
    // exchange and projects them into persona_assignment / persona_definition —
    // the table coachReport's roster joins against. With the consumer off (the
    // pre-2026-08-06 default) `consumed_events` stayed empty on every slot and
    // that projection was only ever written by concierge's direct-SQL mirror, so
    // the event path that production depends on was NEVER exercised locally.
    // coach#413 is that same path being cold in prod. Mongo stays retired.
    mesh: ['rabbitmq'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        // soa-env R4 (local) capability keys; the service refuses to boot without them.
        DB_CREDENTIAL_SOURCE: 'static',
        DB_TLS: 'off',
        FAIL_FAST: 'false',
        TELEMETRY_ENV: 'local',
        PERMISSIVE_AUTHZ: 'false',
        EXPRESS_SERVER_PORT: '${COACH_API_PORT}',
        DATABASE_URL: '${COACH_DB_URL}',
        AUTH_AUTHENABLED: 'true',
        IAM_API_TARGET: '${IAM_URL}',
        AUTH_JWKSURL: '${IAM_URL}/.well-known/jwks.json',
        AUTH_ISSUER: '${IAM_ISSUER}',
        RABBITMQ_ENABLED: 'true',
        RABBITMQ_URL: '${MESH_MQ}',
        EXPRESS_SERVER_CORSALLOWEDDOMAINS: '${COACH_WEB_HOST}',
        SAGA_API_TARGET: '${SAGA_API_TARGET_COACH}',
      },
    },
    seed: [],
    lane: lanes(6105, 'coach'),
    tunnelSlug: 'coach',
    isFrontend: false,
    optional: false,
  },
  'coach-web': {
    id: 'coach-web',
    repo: 'COACH',
    subpath: 'apps/web/coach-web',
    port: 8800,
    portEnvVar: null,
    // SvelteKit SPA — probed on the root path like saga-dash / connect-web.
    healthPath: '/',
    databases: [],
    // Client-only SPA (ssr = false): the BROWSER calls coach-api for data,
    // iam's auth.whoami direct for identity, and programs-api direct for the
    // Reports program filter (coach#313) — so it needs all three URLs, and each
    // must allow its origin (see those services' CORS_ORIGIN).
    //
    // programs-api is a real dep even though it only powers ONE control: with
    // it absent, `stack up --with coach` / `--only coach-web` hand the browser a
    // localhost:3006 nothing is listening on, so the Reports Program selector
    // errors by construction. The cost is that the `coach` bundle now pulls the
    // `programs` db + rabbitmq + the programs seed; that is the honest price of
    // the page working. `browser` kind, so e2e FLOW closures (which list their
    // own requiredSystems and run with followBrowserEdges:false) are unchanged.
    dependsOn: ['coach-api', 'iam-api', 'programs-api'],
    depKinds: { 'coach-api': 'browser', 'iam-api': 'browser', 'programs-api': 'browser' },
    mesh: [],
    launch: {
      cmd: 'pnpm dev',
      env: {
        PUBLIC_COACH_API_URL: '${COACH_API_URL}',
        // Without this, coach-web falls back to its .env default
        // (https://iam.wootdev.com) and the local SPA talks to deployed iam.
        PUBLIC_IAM_API_URL: '${IAM_URL}',
        // Same class, third instance: without this, coach-web falls back to its
        // .env default (https://programs-api.wootdev.com) and the local SPA's
        // Reports Program selector fires a cross-origin call at DEPLOYED
        // programs-api — net::ERR_FAILED, "programs.list request failed: Failed
        // to fetch", empty selector (coach#329).
        // No ${PROGRAMS_URL} token exists (only the port), so this composes the
        // origin from ${PROGRAMS_PORT} — the staff-admin-api / ads-adm-api idiom
        // below, which slot-offsets correctly where a literal would not.
        PUBLIC_PROGRAMS_API_URL: 'http://localhost:${PROGRAMS_PORT}',
      },
    },
    seed: [],
    lane: lanes(8800, 'coach-web'),
    tunnelSlug: 'coach-web',
    isFrontend: true,
    optional: false,
    // soa#336 (the saga-dash soa#328 idiom): coach-web's PUBLIC_* vars are
    // SvelteKit `$env/static/public` — INLINED into the bundle at vite-dev
    // start with launch env > .env.local > .env precedence (coach-web-env.ts,
    // soa#298). An adopted vite therefore serves the hosts baked in at ITS
    // start forever; no post-hoc .env.local write can win. That is exactly the
    // 2026-07-16 slot-0 incident: a plain `develop coach` adopted a leftover
    // `--tunnel` coach-web and the browser whoami dialed the dead tunnel iam →
    // the misleading soa#300 "503 — Unable to reach the sign-in service".
    // Fingerprint the five browser-plane keys tunnelOverlay() rewrites:
    //  - PUBLIC_COACH_API_URL / PUBLIC_IAM_API_URL / PUBLIC_PROGRAMS_API_URL:
    //    in the plain launch env above AND value-flipped under --tunnel ⇒ the
    //    fingerprints differ in both directions.
    //  - PUBLIC_LOGIN_URL / PUBLIC_DASHBOARD_URL: tunnel-ONLY (no plain-env
    //    entry — plain runs let them fall through to coach-web's dotfiles).
    //    The fingerprint OMITS absent keys, so plain stamps lack them while
    //    tunnel stamps carry them — present-vs-omitted still mismatches BOTH
    //    ways, the same asymmetry saga-dash's guard relies on.
    // PUBLIC_PROGRAMS_API_URL (coach#329) is the case that proves why the list
    // must grow with the launch env rather than track modes: adding the var
    // WITHOUT adding it here is a plain→plain drift the other four are provably
    // incapable of seeing — their values are unchanged, so a coach-web vite
    // started before the fix stamps a byte-identical contract, gets adopted, and
    // keeps serving the `.env` default https://programs-api.wootdev.com out of a
    // bundle no on-disk write can reach. Green stack, unchanged bug.
    // A mode- or contract-drifted coach-web is REFUSED loudly — the launcher
    // neither adopts nor kills it; the operator stops the process (`ss stack
    // down` for an ss-launched one; a hand-run `pnpm dev` has no pidfile here
    // and must be killed by hand) and re-runs, and THAT run relaunches with the
    // current env. Every existing slot pays that once when this lands.
    adoptEnv: [
      'PUBLIC_COACH_API_URL',
      'PUBLIC_IAM_API_URL',
      'PUBLIC_LOGIN_URL',
      'PUBLIC_DASHBOARD_URL',
      // Appended, not inserted: the first four positions of an existing stamp
      // stay put, so the refusal message's expected-vs-recorded diff reads as
      // "one key added" rather than a wholesale reshuffle.
      'PUBLIC_PROGRAMS_API_URL',
    ],
    bind: { kind: 'loopback', by: 'vite default (server.host unset: localhost)' },
  },
  'transcripts-api': {
    id: 'transcripts-api',
    repo: 'SDS',
    subpath: 'apps/node/transcripts-api',
    port: 6302,
    portEnvVar: 'EXPRESS_SERVER_PORT',
    healthPath: '/health',
    databases: ['transcripts_local'],
    dependsOn: [],
    depKinds: {},
    mesh: ['postgres'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        POSTGRES_HOST: 'localhost',
        POSTGRES_PORT: '5432',
        POSTGRES_DATABASE: 'transcripts_local',
        POSTGRES_USERNAME: 'transcripts_app',
        POSTGRES_PASSWORD: 'transcripts_app_local_pw',
        POSTGRES_INSTANCENAME: 'TranscriptsDB',
        EXPRESS_SERVER_PORT: '6302',
        RABBITMQ_URL: '${MESH_MQ}',
        AUTH_AUTHENABLED: 'false',
        JANUS_REQUIRED: 'false',
      },
    },
    seed: ['transcripts'],
    lane: lanes(6302, 'transcripts'),
    tunnelSlug: 'transcripts',
    isFrontend: false,
    optional: true,
    // soa#605: a mock binder — see sis-api's note. `callerAllowlistEnv` is its own
    // caller allow-list, filled from the service-identity links declared into it
    // (none today: left unset). Fingerprinted so another list is not adopted.
    adoptEnv: ['SAGA_LOCAL_SERVICE_IDENTITY', 'SAGA_LOCAL_BIND_HOST', 'INGEST_CLIENT_IDS'],
    bind: { kind: 'env', key: 'SAGA_LOCAL_BIND_HOST' },
    callerAllowlistEnv: 'INGEST_CLIENT_IDS',
  },
  'insights-api': {
    id: 'insights-api',
    repo: 'SDS',
    subpath: 'apps/node/insights-api',
    port: 6301,
    portEnvVar: 'EXPRESS_SERVER_PORT',
    healthPath: '/health',
    databases: ['insights_local'],
    dependsOn: [],
    depKinds: {},
    mesh: ['postgres'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        POSTGRES_HOST: 'localhost',
        POSTGRES_PORT: '5432',
        POSTGRES_DATABASE: 'insights_local',
        POSTGRES_USERNAME: 'insights_app',
        POSTGRES_PASSWORD: 'insights_app_local_pw',
        POSTGRES_INSTANCENAME: 'InsightsDB',
        EXPRESS_SERVER_PORT: '6301',
        RABBITMQ_URL: '${MESH_MQ}',
        AUTH_AUTHENABLED: 'false',
        JANUS_REQUIRED: 'false',
      },
    },
    seed: ['insights'],
    lane: lanes(6301, 'insights'),
    tunnelSlug: 'insights',
    isFrontend: false,
    optional: true,
    // soa#605: a mock binder — see sis-api's note. `callerAllowlistEnv` is its own
    // caller allow-list, filled from the service-identity links declared into it
    // (none today: left unset). Fingerprinted so another list is not adopted.
    adoptEnv: ['SAGA_LOCAL_SERVICE_IDENTITY', 'SAGA_LOCAL_BIND_HOST', 'INGEST_CLIENT_IDS'],
    bind: { kind: 'env', key: 'SAGA_LOCAL_BIND_HOST' },
    callerAllowlistEnv: 'INGEST_CLIENT_IDS',
  },
  'chat-api': {
    id: 'chat-api',
    repo: 'SDS',
    subpath: 'apps/node/chat-api',
    port: 6303,
    portEnvVar: 'EXPRESS_SERVER_PORT',
    healthPath: '/health',
    databases: ['chat_local'],
    dependsOn: [],
    depKinds: {},
    mesh: ['postgres'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        POSTGRES_HOST: 'localhost',
        POSTGRES_PORT: '5432',
        POSTGRES_DATABASE: 'chat_local',
        POSTGRES_USERNAME: 'chat_app',
        POSTGRES_PASSWORD: 'chat_app_local_pw',
        POSTGRES_INSTANCENAME: 'ChatDB',
        EXPRESS_SERVER_PORT: '6303',
        RABBITMQ_URL: '${MESH_MQ}',
        AUTH_AUTHENABLED: 'false',
        JANUS_REQUIRED: 'false',
      },
    },
    seed: ['chat'],
    lane: lanes(6303, 'chat'),
    tunnelSlug: 'chat',
    isFrontend: false,
    optional: true,
    // soa#605: a mock binder — see sis-api's note. `callerAllowlistEnv` is its own
    // caller allow-list, filled from the service-identity links declared into it
    // (none today: left unset). Fingerprinted so another list is not adopted.
    adoptEnv: ['SAGA_LOCAL_SERVICE_IDENTITY', 'SAGA_LOCAL_BIND_HOST', 'INGEST_CLIENT_IDS'],
    bind: { kind: 'env', key: 'SAGA_LOCAL_BIND_HOST' },
    callerAllowlistEnv: 'INGEST_CLIENT_IDS',
  },
  'authz-sync': {
    id: 'authz-sync',
    repo: 'ROSTERING',
    subpath: 'apps/node/authz-sync',
    // NOT 3110 — that collides mod 1000 with rtsm-api's 6110 (6110 = 3110 + 3000),
    // which the M7 slot-offset scheme (offset = slot*1000) turns into a real port
    // collision at slot 3 (and every 3 slots after). 3111 is clear of every other
    // manifest port's `% 1000` value across slots 0..8 (derive-instance's
    // no-collision property test enumerates this).
    port: 3111,
    portEnvVar: 'PORT',
    healthPath: '/health',
    // `openfga` here (not just authz_sync_local) is deliberate: it's the ONLY
    // service that owns it, so `isPlaybackDb`/`isAuthzDb` (core/snapshot/plan.ts)
    // and the `!def.meshProvisioned` reset gate (runtime/reset.ts) correctly treat
    // the store as authz-opt-in too — it has no app schema of its own to migrate
    // (owned by the openfga_migrate compose sidecar), so it rides along on
    // authz-sync's ownership rather than needing its own ServiceDef.
    databases: ['authz_sync_local', 'openfga'],
    // Consumer-only (RabbitMQ iam.* events), not a url dependency — same shape as
    // sessions-api's async projection deps. iam-api itself has no hard dependency
    // ON authz-sync (nothing calls it); this edge only orders launch (mesh/DB
    // prep before the consumer starts) and would otherwise be unreachable from
    // iam-api's own dependsOn (authz-sync has none).
    dependsOn: [],
    depKinds: {},
    // openfga comes up ONLY when this optional service is in the closure (--with
    // authz) — mesh is a union over the closure's services (closure.ts), so
    // iam-api's own (unconditional) mesh membership need not list it: mesh units
    // start before any service launches regardless of which service pulled them in.
    mesh: ['postgres', 'rabbitmq', 'openfga'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        PORT: '${AUTHZ_SYNC_PORT}',
        RABBITMQ_URL: '${MESH_MQ}',
        DATABASE_URL: '${AUTHZ_SYNC_DB_URL}',
        OPENFGA_API_URL: '${OPENFGA_API_URL}',
        OPENFGA_STORE_ID: '${OPENFGA_STORE_ID}',
      },
    },
    seed: [],
    lane: lanes(3111, 'authz-sync'),
    tunnelSlug: 'authz-sync',
    isFrontend: false,
    optional: true,
  },
  // ── staff-admin console (saga-dash's SECOND app) ────────────────────────
  // A staff-only SPA + its OWN Express/Lambda BFF. Modeled as TWO entries, the
  // coach-web/coach-api precedent — `ServiceDef` is one id → one launch.cmd →
  // one port, so a single entry cannot start both processes. `--with
  // staff-admin` brings the pair up together (bundles.ts).
  //
  // Both are `optional: true`: this is an operator console, not part of the
  // default closure, so a bare `ss stack up` is byte-identical to before.
  'staff-admin-bff': {
    id: 'staff-admin-bff',
    repo: 'SAGA_DASH',
    subpath: 'apps/web/staff-admin-console/backend',
    // 3011, NOT the app's own default of 3000 — same reason content-api runs on
    // 3009 instead of its default. :3000 is the most contested port on a dev box
    // (every default Next/Express/Rails app), and `deriveInstance` builds
    // `portOverrides` over EVERY manifest service including optional ones, so
    // `stack down`'s orphan reap (`reapScanServices`) would group-kill whatever
    // sits on :3000 for EVERY user — including people who never pass
    // `--with staff-admin`. Registering an unrelated dev server's port into a
    // SIGKILL band is not a cost this opt-in bundle gets to impose.
    port: 3011,
    // `pnpm dev` = `JANUS_REQUIRED=false tsx watch src/local.ts`, so the janus
    // (JumpCloud) perimeter bypass rides along for free — a local operator has
    // no janus_session to present. src/local.ts reads `PORT`.
    portEnvVar: 'PORT',
    healthPath: '/health/ready',
    databases: [],
    dependsOn: ['iam-api', 'programs-api', 'sis-api', 'content-api'],
    // All plain URL reads — the BFF proxies the operator's forwarded cookie to
    // each. No S2S: access rides on the `iam_session` `ss stack login` mints.
    // content-api is what the console's `connect-content` pages read and bulk-
    // ingest through (backend/src/content-client.ts); it was undeclared until
    // this fix, which left `--with staff-admin` composing a closure with no
    // content-api in it.
    depKinds: {
      'iam-api': 'url',
      'programs-api': 'url',
      'sis-api': 'url',
      'content-api': 'url',
    },
    mesh: [],
    launch: {
      cmd: 'pnpm dev',
      env: {
        // 🪤 BARE ORIGINS — NOT `${IAM_URL}/trpc`. The BFF's tRPC clients append
        // `/trpc` themselves (iam-client.ts, programs-client.ts, sis-client.ts),
        // so ads-adm-api's `${IAM_URL}/trpc` form would double the segment and
        // 404 in a way that reads like a broken feature.
        //
        // Also note the BFF's built-in IAM_API_URL default is localhost:3000 —
        // its OWN port — so leaving this unset makes it proxy to itself.
        IAM_API_URL: '${IAM_URL}',
        // No PROGRAMS_URL / SIS_URL tokens exist (only the ports), so these
        // compose the origin from the port tokens and slot correctly.
        PROGRAMS_API_URL: 'http://localhost:${PROGRAMS_PORT}',
        SIS_API_URL: 'http://localhost:${SIS_PORT}',
        // 🪤 The BFF's baked CONTENT_API_URL default is localhost:3010 — which
        // in THIS stack is iam-api, not content-api (:3009). Left unset, the
        // console's connect-content pages query iam-api and get plausible 200s
        // off the wrong service, which reads as "content is empty" rather than
        // as a misconfiguration. Always inject it.
        CONTENT_API_URL: 'http://localhost:${CONTENT_PORT}',
        // 🪤 PORT must be explicit, NOT left to launch-plan's offset injection.
        // That injection is guarded on `ctx.ports[service] !== def.port`, so at
        // slot 0 (resolved 3011 === manifest 3011) it does not fire — and
        // local.ts then falls back to its OWN baked default of 3000. The health
        // poll watches :3011, the BFF listens on :3000, and the launch fails as
        // "never became healthy". Every other portEnvVar service bakes the same
        // default as its manifest port, so this one is the lone exception. An
        // explicit launch.env entry wins over the injection, and the token keeps
        // slots 1..9 correct.
        PORT: '${STAFF_ADMIN_BFF_PORT}',
        // Impersonation hands off to the local dash. Slot-correct via the token
        // rather than the BFF's own localhost:8900 default.
        IMPERSONATION_MOCK_DASH_ORIGIN: '${DASH_URL}',
        // Every other upstream in backend/src/config.ts defaults to a LITERAL
        // slot-0 port (authz :3200, coach :6105, sessions :3007, connectv3-api
        // :6106, transcripts :6302, chat :6303, connect web :6210). Unset at
        // slot > 0, the console called slot 0's services.
        // Each points at this slot's port whether or not that service runs here:
        // a service that is not up fails on its own port, never on slot 0's.
        AUTHZ_API_URL: 'http://localhost:${AUTHZ_PORT}',
        COACH_API_URL: '${COACH_API_URL}',
        SESSIONS_API_URL: 'http://localhost:${SESSIONS_PORT}',
        CONNECTV3_API_URL: '${CONNECT_API_URL}',
        TRANSCRIPTS_API_URL: 'http://localhost:${TRANSCRIPTS_PORT}',
        CHAT_API_URL: 'http://localhost:${CHAT_PORT}',
        CONNECT_URL: '${CONNECT_WEB_URL}',
      },
    },
    seed: [],
    lane: lanes(3011, 'staff-admin-api'),
    tunnelSlug: 'staff-admin-api',
    isFrontend: false,
    optional: true,
    // soa#305 adoption guard. The DOCUMENTED local path for this app is
    // `pnpm dev:mock`, which pins IAM_API_URL at the e2e mock (127.0.0.1:4610).
    // Without this fingerprint the launcher adopts such a process and the
    // console then serves MOCK FIXTURE data while claiming to be on the ss
    // stack — 200s all the way down, which is exactly how it misleads. Refuse
    // it loudly instead (one-time "stop and re-run" for a pre-existing process).
    adoptEnv: ['IAM_API_URL'],
  },
  'staff-admin-console': {
    id: 'staff-admin-console',
    repo: 'SAGA_DASH',
    subpath: 'apps/web/staff-admin-console',
    port: 8910,
    // `null` because vite does NOT read $PORT — the dev script is
    // `vite dev --port 8910` and vite.config.ts hardcodes `server.port: 8910`
    // (verified: with PORT=8913 set it still took the config's 8910, then
    // auto-incremented to 8911 when that was busy). It still SLOTS: like every
    // `isFrontend` service, stack-api appends `--port <base+offset>` to the
    // launch argv at slot > 0 and vite/cac honours the LAST `--port`. Same seam
    // saga-dash (:8900, portEnvVar: null, isFrontend: true) rides — so do NOT
    // add this to SLOT_EXCLUDED_SERVICES.
    portEnvVar: null,
    healthPath: '/',
    databases: [],
    dependsOn: ['staff-admin-bff'],
    // 'url', NOT 'browser' — deliberately unlike saga-dash's deps. A `browser`
    // edge is skipped under `followBrowserEdges:false` (flow/e2e closures), which
    // would resolve a closure containing the SPA and NOT its BFF: every page then
    // fails at the /api proxy with connection errors that read as a broken test
    // rather than a missing service. And the distinction a `browser` edge encodes
    // — "the SPA MAY call this backend from SOME page" — does not apply here: the
    // console has exactly ONE upstream and cannot render a single page without
    // it, so it is a hard dependency in every closure.
    depKinds: { 'staff-admin-bff': 'url' },
    mesh: [],
    launch: {
      cmd: 'pnpm dev',
      env: {
        // vite.config.ts's proxy target is `process.env.BFF_URL ??
        // 'http://localhost:3000'`, so the proxy target slots too: at slot > 0
        // the SPA reaches ITS slot's BFF rather than silently proxying to
        // slot 0's (which would mix two stacks' data behind one console).
        BFF_URL: 'http://localhost:${STAFF_ADMIN_BFF_PORT}',
      },
    },
    seed: [],
    lane: lanes(8910, 'staff-admin'),
    tunnelSlug: 'staff-admin',
    isFrontend: true,
    optional: true,
    // Same soa#305 guard as the BFF, for the same reason on the other side of the
    // proxy. `healthPath: '/'` means a bare `pnpm dev` vite left running in the
    // app dir answers 200, and an unguarded launcher ADOPTS it — never applying
    // BFF_URL, so the console's /api proxy falls back to vite.config.ts's
    // `http://localhost:3000` default and the browser reads whatever happens to
    // be on 3000 instead of this stack's BFF. Fingerprinting the key refuses that
    // process instead (one-time "stop and re-run"), which is precisely the
    // mixed-stack condition BFF_URL exists to prevent.
    adoptEnv: ['BFF_URL'],
    bind: { kind: 'loopback', by: 'vite default (server.host unset: localhost)' },
  },
  // ── janus mock signer (local janus_session issuer) ──────────────────────
  // Ephemeral EdDSA JWKS signer for local dev: mints REAL, verifiable
  // janus_session JWTs (`POST /mint`) so DevPerimeterConfig's verifier
  // (iam-api/programs-api/scheduling-api) can validate one without a live
  // janus/gate deployment. `optional: true` (--with janus-mock / --with
  // staff-admin — the console is the actual consumer today).
  'janus-mock-signer': {
    id: 'janus-mock-signer',
    repo: 'JANUS',
    subpath: 'apps/api/gate',
    port: 3099,
    portEnvVar: 'PORT',
    healthPath: '/health',
    databases: [],
    dependsOn: [],
    depKinds: {},
    mesh: [],
    launch: {
      cmd: 'pnpm dev:mock-signer',
      env: {
        PORT: '${JANUS_MOCK_SIGNER_PORT}',
      },
    },
    seed: [],
    lane: lanes(3099, 'janus-mock'),
    tunnelSlug: 'janus-mock',
    isFrontend: false,
    optional: true,
  },
  // Independent adaptive practice uses synthetic identity and no Saga API dependencies.
  'ap-api': {
    id: 'ap-api',
    repo: 'WOOTMATH',
    subpath: 'apps/node/ap-api',
    port: 4310,
    portEnvVar: null,
    healthPath: '/health',
    databases: ['ap'],
    dependsOn: [],
    depKinds: {},
    mesh: ['postgres', 'rabbitmq'],
    launch: {
      cmd: 'pnpm dev',
      env: {
        NODE_ENV: 'development',
        AP_AUTH_MODE: 'synthetic',
        AP_HOST: '127.0.0.1',
        AP_PORT: '${AP_API_PORT}',
        DATABASE_URL: '${AP_DB_URL}',
        RABBITMQ_URL: '${MESH_MQ}',
        AP_ORIGINS: '${AP_STUDENT_URL},${AP_DASH_URL}',
        AP_STUDENT_URL: '${AP_STUDENT_URL}',
        AP_TEACHER_URL: '${AP_DASH_URL}',
      },
    },
    seed: ['ap-founders'],
    lane: lanes(4310, 'ap'),
    tunnelSlug: 'ap',
    isFrontend: false,
    optional: true,
    adoptEnv: ['AP_AUTH_MODE', 'DATABASE_URL', 'RABBITMQ_URL', 'AP_ORIGINS'],
    bind: { kind: 'loopback', by: 'launch env AP_HOST=127.0.0.1' },
  },
  'ap-dash': {
    id: 'ap-dash',
    repo: 'WOOTMATH',
    subpath: 'apps/web/ap-dash',
    port: 5180,
    portEnvVar: null,
    healthPath: '/',
    databases: [],
    dependsOn: ['ap-api'],
    depKinds: { 'ap-api': 'url' },
    mesh: [],
    launch: {
      cmd: 'pnpm exec vite --host 127.0.0.1 --port ${AP_DASH_PORT} --strictPort',
      env: { AP_API_TARGET: '${AP_API_URL}' },
    },
    seed: [],
    lane: lanes(5180, 'ap-dash'),
    tunnelSlug: 'ap-dash',
    isFrontend: true,
    optional: true,
    adoptEnv: ['AP_API_TARGET'],
    bind: { kind: 'loopback', by: 'launch line (vite --host 127.0.0.1)' },
  },
  'ap-student': {
    id: 'ap-student',
    repo: 'WOOTMATH',
    subpath: 'web',
    port: 5174,
    portEnvVar: null,
    healthPath: '/',
    databases: [],
    dependsOn: ['ap-api'],
    depKinds: { 'ap-api': 'url' },
    mesh: [],
    launch: {
      cmd: 'pnpm exec vite --host 127.0.0.1 --port ${AP_STUDENT_PORT} --strictPort',
      env: { AP_API_TARGET: '${AP_API_URL}', VITE_AP_API_ENABLED: 'true' },
    },
    seed: [],
    lane: lanes(5174, 'ap-student'),
    tunnelSlug: 'ap-student',
    isFrontend: true,
    optional: true,
    adoptEnv: ['AP_API_TARGET', 'VITE_AP_API_ENABLED'],
    bind: { kind: 'loopback', by: 'launch line (vite --host 127.0.0.1)' },
  },
};
