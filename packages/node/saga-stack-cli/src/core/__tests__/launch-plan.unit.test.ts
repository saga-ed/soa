/**
 * launch-plan unit tests (plan §6.3 / §7.2 "M4 — Native partial-stack").
 *
 * THE ENV WALL AUDIT, in code. Runs against the REAL frozen manifest +
 * `defaultLaunchContext` (the up.sh ~182-299 defaults, as pure data) and asserts
 * each service's resolved launch env equals — byte-for-byte — what up.sh's
 * `services_up` `launch_if <svc>` line (~1373-1553) passes that service. A
 * faithful diff here is the contract the native partial-stack launcher relies
 * on.
 *
 * PURE: no docker/pnpm/network — `defaultLaunchContext` takes fake repo roots.
 */

import { describe, expect, it } from 'vitest';
import { computeClosure } from '../closure.js';
import { defaultLaunchContext, launchPlan, resolveLaunchEnv } from '../launch-plan.js';
import type { LaunchContext } from '../launch-plan.js';
import { manifest } from '../manifest/index.js';
import type { RepoKey, ServiceId } from '../manifest/index.js';

const REPO_ROOTS: Record<RepoKey, string> = {
  SOA: '/w/soa',
  ROSTERING: '/w/rostering',
  PROGRAM_HUB: '/w/program-hub',
  SAGA_DASH: '/w/saga-dash',
  COACH: '/w/coach',
  SDS: '/w/student-data-system',
  QBOARD: '/w/qboard',
  RTSM: '/w/rtsm',
  FLEEK: '/w/fleek',
  JANUS: '/w/janus',
};

const ctx: LaunchContext = defaultLaunchContext({
  repoRoots: REPO_ROOTS,
  vendorDir: '/w/vendor',
});

// up.sh `export`s these globally in services_up (~1384-1385) so EVERY launched
// child inherits them. They are not on any `launch_if` line, so the per-service
// fidelity tests below assert the launch_if-line vars only — we strip the two
// globals here and cover them separately in the "global PINO logger env" block.
// SAGA_LOCAL_BIND_HOST rides with the mock switch on the services that bind the mock
// (soa#605); it has its own tests in service-identity.unit.test.ts.
const GLOBAL_KEYS = ['PINO_LOGGER_LEVEL', 'PINO_LOGGER_ISEXPRESSCONTEXT', 'SAGA_LOCAL', 'SAGA_LOCAL_SERVICE_IDENTITY', 'SAGA_LOCAL_BIND_HOST'] as const;
const rawEnv = (id: ServiceId) => resolveLaunchEnv(id, 'stack', ctx);
const env = (id: ServiceId) => {
  const e = { ...rawEnv(id) };
  for (const k of GLOBAL_KEYS) delete e[k];
  return e;
};

describe('attach-mode profiling leaves the launch env UNTOUCHED', () => {
  // `ss stack profile` attaches to a running process (SIGUSR1 + CDP) and must
  // inject nothing at launch: NODE_OPTIONS reaches the whole `pnpm dev → tsup →
  // node dist/main.js` tree, so a wrapper reserves the port and the service
  // cannot bind it. Rationale: docs/instrumentation.md.
  it('injects no NODE_OPTIONS on any service', () => {
    for (const id of Object.keys(manifest.services) as ServiceId[]) {
      expect(rawEnv(id).NODE_OPTIONS).toBeUndefined();
    }
  });
});

describe('global PINO logger env (up.sh services_up export ~1384-1385)', () => {
  // soa-logger/soa-config validate these at startup with NO defaults, so every
  // node service crashes on boot without them — required on EVERY launched child.
  it.each(['iam-api', 'programs-api', 'sessions-api', 'ads-adm-api', 'connect-api'] as const)(
    'is injected for %s',
    (id) => {
      const e = rawEnv(id);
      expect(e.PINO_LOGGER_LEVEL).toBe('info');
      expect(e.PINO_LOGGER_ISEXPRESSCONTEXT).toBe('true');
    },
  );

  it('an ambient override flows through defaultLaunchContext', () => {
    const overridden = defaultLaunchContext({
      repoRoots: REPO_ROOTS,
      vendorDir: '/w/vendor',
      pinoLevel: 'debug',
      pinoIsExpressContext: 'false',
    });
    const e = resolveLaunchEnv('iam-api', 'stack', overridden);
    expect(e.PINO_LOGGER_LEVEL).toBe('debug');
    expect(e.PINO_LOGGER_ISEXPRESSCONTEXT).toBe('false');
  });
});

describe('SAGA_LOCAL=1 local declaration (soa-env DESIGN §4)', () => {
  it.each(['stack', 'sandbox', 'tunnel'] as const)('is set on every service in the %s lane', (lane) => {
    const laneCtx = defaultLaunchContext({
      repoRoots: REPO_ROOTS,
      vendorDir: '/w/vendor',
      sandbox: { name: 'sb' },
      tunnel: { domain: 't.example' },
    });
    for (const id of Object.keys(manifest.services) as ServiceId[]) {
      expect(resolveLaunchEnv(id, lane, laneCtx).SAGA_LOCAL).toBe('1');
    }
  });
});

describe('withJanusMock: true — local mock signer overlay (soa#446)', () => {
  // Nothing previously asserted what withJanusMock:true actually produces — the
  // soa#446 bug lived one layer up (resolveOverlays never threading the flag
  // here at all), but this default-only coverage left the flip itself unpinned.
  const mockCtx: LaunchContext = defaultLaunchContext({
    repoRoots: REPO_ROOTS,
    vendorDir: '/w/vendor',
    withJanusMock: true,
  });
  const mockEnv = (id: ServiceId) => resolveLaunchEnv(id, 'stack', mockCtx);

  it('iam-api: points at the local signer + turns claims verification on', () => {
    const e = mockEnv('iam-api');
    expect(e.JANUS_JWKS_URL).toBe('http://localhost:3099/.well-known/jwks.json');
    expect(e.JANUS_CLAIMS_ENABLED).toBe('true');
  });

  it('programs-api / scheduling-api: JWKS URL flips, no claims-verification toggle (iam-api only)', () => {
    expect(mockEnv('programs-api').JANUS_JWKS_URL).toBe('http://localhost:3099/.well-known/jwks.json');
    expect(mockEnv('scheduling-api').JANUS_JWKS_URL).toBe('http://localhost:3099/.well-known/jwks.json');
    expect(mockEnv('programs-api').JANUS_CLAIMS_ENABLED).toBeUndefined();
  });
});

describe('resolveLaunchEnv — faithful to up.sh services_up (stack lane)', () => {
  it.each([
    'iam-api',
    'authz-api',
    'programs-api',
    'scheduling-api',
    'sessions-api',
    'content-api',
    'coach-api',
    'ads-adm-api',
  ])('%s carries the soa-env R4 capability keys', (service) => {
    expect(env(service)).toMatchObject({
      DB_CREDENTIAL_SOURCE: 'static',
      DB_TLS: 'off',
      FAIL_FAST: 'false',
      TELEMETRY_ENV: 'local',
      PERMISSIVE_AUTHZ: 'false',
    });
  });

  it('iam-api', () => {
    expect(env('iam-api')).toEqual({
      NODE_ENV: 'development',
      PII_CRYPTO_PIIDEKHEX: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      PII_CRYPTO_PIIHMACKEYHEX: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      PII_CRYPTO_PIIDEKVERSION: '1',
      EVENT_STATS_ENABLED: 'true', EVENT_STATS_ENVIRONMENT: 'synthetic',
      EVENT_STATS_DEPLOYMENT: 'slot-0', EVENT_STATS_BROKER: 'soa-s0',
      EVENT_STATS_VHOST: '/', EVENT_STATS_REVISION: 'working-tree', EVENT_STATS_INTERVAL_MS: '5000',

      PORT: '3010',
      DB_CREDENTIAL_SOURCE: 'static',
      DB_TLS: 'off',
      FAIL_FAST: 'false',
      TELEMETRY_ENV: 'local',
      PERMISSIVE_AUTHZ: 'false',
      AUTH_DEVUSERID: 'f0000004-0000-4000-8000-00000000beef',
      // coach-web (:8800) is in the allowlist because its browser calls
      // auth.whoami direct; omit it and every coach page 503s on CORS.
      CORS_ORIGIN: 'http://localhost:8900,http://localhost:6210,http://localhost:8800',
      // Stamped into the tokens coach-api validates (its AUTH_ISSUER) — one
      // token feeds both ends so the `iss` claim cannot drift.
      JWT_ISSUER: 'https://iam.wootdev.com',
      MAIL_FRONTEND_BASE_URL: 'http://localhost:3010/demo',
      // The /demo page's sis-api URL (code default: a literal :3100).
      SIS_API_URL: 'http://localhost:3100',
      REDIS_HOST: 'localhost',
      REDIS_PORT: '6379', // slot 0 base — offset-aware (:7379 at slot 1), see launch-plan.slot test
      // Slot-pinned DB URLs (gh_214 acceptance find): without these the SERVER inherits
      // $ROSTERING/.env's literal :5432 and dials slot 0's postgres at slot > 0 while
      // migrate/seed (slot-correct seedEnv) hit the slot mesh. At slot 0 these expand
      // to the same literals .env baked, so byte-identity with up.sh holds.
      DATABASE_URL: 'postgresql://iam:iam@localhost:5432/iam_local',
      PII_DATABASE_URL: 'postgresql://iam_pii:iam_pii@localhost:5432/iam_pii_local',
      // Slot-pinned broker URL (same find): iam's OutboxRelay otherwise inherits
      // $ROSTERING/.env.local's literal :5672 and publishes iam.* to slot 0's rabbit.
      RABBITMQ_URL: 'amqp://rabbitmq_admin:password123@localhost:5672',
      JANUS_REQUIRED: 'false', // main up.sh:1467 — without it iam 401s every local S2S/devLogin
      SECURITY_RATELIMITMAXREQUESTS: '1000000', // apply_fixes (up.sh:457) — no local rate-limit
      JWT_ACCESSTOKENTTLSECONDS: '28800', // apply_fixes (up.sh:465) — 8h TTL for long dev/e2e sessions
      // authz bundle (opt-in, --with authz): always present on iam-api's launch
      // env, but FGA_ENABLED only flips 'true' when the bundle is selected —
      // absent selection here, so fail-closed defaults.
      FGA_ENABLED: 'false',
      // 8180 (the HOST port from infra/.env.defaults), NOT 8080 (in-container).
      FGA_API_URL: 'http://localhost:8180',
      FGA_STORE_ID: '',
      // janus-mock bundle (opt-in, --with janus-mock / --with staff-admin): the
      // real (unreachable-from-localhost) gate default when not selected, and
      // verification stays off (CLAIMS_ENABLED 'false') — see launch-plan.ts.
      JANUS_JWKS_URL: 'https://gate.wootdev.com/.well-known/jwks.json',
      JANUS_CLAIMS_ENABLED: 'false',
    });
  });

  it('sis-api', () => {
    expect(env('sis-api')).toEqual({
      NODE_ENV: 'development',
      PORT: '3100',
      SIS_DATABASE_URL: 'postgresql://sis:sis@localhost:5432/sis_db',
      CORS_ORIGIN: 'http://localhost:8900',
      IAM_BASEURL: 'http://localhost:3010/trpc',
      IAM_TOKENURL: 'http://localhost:3010/v1/oauth/token',
    });
  });

  it('programs-api', () => {
    expect(env('programs-api')).toEqual({
      EVENT_STATS_ENABLED: 'true', EVENT_STATS_ENVIRONMENT: 'synthetic',
      EVENT_STATS_DEPLOYMENT: 'slot-0', EVENT_STATS_BROKER: 'soa-s0',
      EVENT_STATS_VHOST: '/', EVENT_STATS_REVISION: 'working-tree', EVENT_STATS_INTERVAL_MS: '5000',

      NODE_ENV: 'development',
      DB_CREDENTIAL_SOURCE: 'static',
      DB_TLS: 'off',
      FAIL_FAST: 'false',
      TELEMETRY_ENV: 'local',
      PERMISSIVE_AUTHZ: 'false',
      DATABASE_URL: 'postgresql://saga_user:password123@localhost:5432/programs',
      IAM_API_URL: 'http://localhost:3010',
      RABBITMQ_URL: 'amqp://rabbitmq_admin:password123@localhost:5672',
      JANUS_REQUIRED: 'false',
      // janus-mock bundle (opt-in): unset ⇒ the real gate default (see iam-api).
      JANUS_JWKS_URL: 'https://gate.wootdev.com/.well-known/jwks.json',
      // dash AND coach-web: coach-web's browser calls programs.list direct, and
      // that call preflights (x-organization-id), so an unlisted origin gets a
      // 204 with no ACAO → "Failed to fetch" (coach#329).
      CORS_ORIGIN: 'http://localhost:8900,http://localhost:8800',
      JANUS_LOGIN_HOST: 'localhost:3010/demo',
      JWT_ISSUER: 'https://iam.wootdev.com',
      // Peer URL with a literal :3200 code default — set to the slot's authz-api.
      AUTHZ_API_URL: 'http://localhost:3200',
    });
  });

  it('scheduling-api', () => {
    expect(env('scheduling-api')).toEqual({
      EVENT_STATS_ENABLED: 'true', EVENT_STATS_ENVIRONMENT: 'synthetic',
      EVENT_STATS_DEPLOYMENT: 'slot-0', EVENT_STATS_BROKER: 'soa-s0',
      EVENT_STATS_VHOST: '/', EVENT_STATS_REVISION: 'working-tree', EVENT_STATS_INTERVAL_MS: '5000',

      NODE_ENV: 'development',
      DB_CREDENTIAL_SOURCE: 'static',
      DB_TLS: 'off',
      FAIL_FAST: 'false',
      TELEMETRY_ENV: 'local',
      PERMISSIVE_AUTHZ: 'false',
      DATABASE_URL: 'postgresql://saga_user:password123@localhost:5432/scheduling',
      IAM_API_URL: 'http://localhost:3010',
      RABBITMQ_URL: 'amqp://rabbitmq_admin:password123@localhost:5672',
      JANUS_REQUIRED: 'false',
      // janus-mock bundle (opt-in): unset ⇒ the real gate default (see iam-api).
      JANUS_JWKS_URL: 'https://gate.wootdev.com/.well-known/jwks.json',
      CORS_ORIGIN: 'http://localhost:8900',
      JANUS_LOGIN_HOST: 'localhost:3010/demo',
      JWT_ISSUER: 'https://iam.wootdev.com',
      AUTHZ_API_URL: 'http://localhost:3200',
    });
  });

  it('sessions-api', () => {
    expect(env('sessions-api')).toEqual({
      NODE_ENV: 'development',
      DB_CREDENTIAL_SOURCE: 'static',
      DB_TLS: 'off',
      FAIL_FAST: 'false',
      TELEMETRY_ENV: 'local',
      PERMISSIVE_AUTHZ: 'false',
      DATABASE_URL: 'postgresql://saga_user:password123@localhost:5432/sessions',
      IAM_API_URL: 'http://localhost:3010',
      RABBITMQ_URL: 'amqp://rabbitmq_admin:password123@localhost:5672',
      CORS_ORIGIN: 'http://localhost:8900',
      JWT_ISSUER: 'https://iam.wootdev.com',
      // soa#402 — tokenized, never authz-api's literal :3200 default.
      AUTHZ_API_URL: 'http://localhost:3200',
      // Its two other peers (ad-hoc create delegation, pod-tutor fallback).
      SCHEDULING_API_URL: 'http://localhost:3008',
      PROGRAMS_API_URL: 'http://localhost:3006',
    });
  });

  it('content-api (:3009)', () => {
    expect(env('content-api')).toEqual({
      NODE_ENV: 'development',
      DB_CREDENTIAL_SOURCE: 'static',
      DB_TLS: 'off',
      FAIL_FAST: 'false',
      TELEMETRY_ENV: 'local',
      PERMISSIVE_AUTHZ: 'false',
      PORT: '3009',
      DATABASE_URL: 'postgresql://saga_user:password123@localhost:5432/content',
      IAM_API_URL: 'http://localhost:3010',
      RABBITMQ_URL: 'amqp://rabbitmq_admin:password123@localhost:5672',
      CORS_ORIGIN: 'http://localhost:8900',
      JWT_ISSUER: 'https://iam.wootdev.com',
    });
  });

  it('ads-adm-api (tokenized env resolves to exactly up.sh literals at base ports, + PROGRAMS_API_CLIENT_BASEURL)', () => {
    expect(env('ads-adm-api')).toEqual({
      ADS_ADM_SCHEDULE_PROVIDER: 'program-hub',
      DB_CREDENTIAL_SOURCE: 'static',
      DB_TLS: 'off',
      FAIL_FAST: 'false',
      TELEMETRY_ENV: 'local',
      PERMISSIVE_AUTHZ: 'false',
      // NOT an up.sh literal — session layer via sessions-api (sds e693d82);
      // the legacy program-hub provider's ars bridge never runs in the mesh,
      // so without this live SESSION rows lose their SLS linkage and render
      // ungrouped (saga-dash gh_560 manual pass).
      ADS_ADM_SESSION_DATA_PROVIDER: 'sessions-api',
      // Companion gate: the mock policy provider's per-program
      // sessionDataEnabled default is false — without this the collator
      // ignores the session layer regardless of the provider binding.
      ADS_ADM_MOCK_SESSION_DATA_ENABLED: 'true',
      SESSIONS_API_CLIENT_BASEURL: 'http://localhost:3007',
      // NOT an up.sh literal — a deliberate post-up.sh addition (sds#275). ads-adm
      // resolves program display names from programs-api because sessions-api
      // projects no display strings (its occurrence wire's programName is only the
      // programId echo). Tokenized so a slot > 0 ads-adm dials ITS slot's
      // programs-api rather than slot 0's.
      PROGRAMS_API_CLIENT_BASEURL: 'http://localhost:3006',
      // Also NOT an up.sh literal (same precedent): opens the per-request
      // rosterMode override gate for e2e probes (saga-dash#446/#570). Static
      // 'true' at every slot; ADM_ROSTER_MODE stays unset so the default mode
      // is still occurrence — only the override gate opens.
      ADM_ALLOW_ROSTER_MODE_OVERRIDE: 'true',
      IAM_API_CLIENT_BASEURL: 'http://localhost:3010/trpc',
      AUTHZ_API_CLIENT_BASEURL: 'http://localhost:3200',
      IAM_API_URL: 'http://localhost:3010',
      JWT_ISSUER: 'https://iam.wootdev.com',
      SERVICE_TOKEN_SERVICESLUG: 'ads-adm-api',
      ADS_ADM_DATABASE_URL: 'postgresql://ads_adm:ads_adm@localhost:5432/ads_adm_local',
      DATABASE_URL: 'postgresql://ads_adm:ads_adm@localhost:5432/ads_adm_local',
      // Student Surveys sector DB (sds#495) — up.sh:1663 literal, tokenized here.
      SURVEYS_DATABASE_URL: 'postgresql://surveys_api:surveys_api@localhost:5432/surveys_api_local',
      // dash AND connect-web (surveys.runtime.* is browser-direct from Connect, sds#495).
      CORS_ORIGIN: 'http://localhost:8900,http://localhost:6210',
      RABBITMQ_URL: 'amqp://rabbitmq_admin:password123@localhost:5672',
    });
  });

  it('ads-adm-api: owns surveys_api_local (the hosted Student Surveys sector, sds#495)', () => {
    expect(manifest.services['ads-adm-api'].databases).toContain('surveys_api_local');
    // The migrate injects the var surveys-db's prisma.config.ts reads FIRST
    // (SURVEYS_DATABASE_URL — never DATABASE_URL, which its .env-baked value would
    // not out-rank), tolerates the package being absent from the checkout, and goes
    // through the three-way branch (`db:deploy`) so a history-less DB is replayed.
    const spec = manifest.databases['surveys_api_local'].migrate;
    expect(spec).toMatchObject({
      dir: 'packages/node/surveys-db',
      cmd: 'db:deploy',
      migrateEnvVar: 'SURVEYS_DATABASE_URL',
      optionalPackage: true,
    });
    expect(manifest.databases['surveys_api_local'].resetMode).toBe('truncate');
    expect(manifest.databases['surveys_api_local'].ownerRole).toBe('surveys_api');
  });

  it('ads-adm-api: the override gate is adoption-guarded (a stale gate-less process is refused, not adopted)', () => {
    expect(manifest.services['ads-adm-api'].adoptEnv).toContain('ADM_ALLOW_ROSTER_MODE_OVERRIDE');
  });

  it('connect-api: the sessions dial is adoption-guarded (a stale slot-0-dialing process is refused, not adopted)', () => {
    expect(manifest.services['connect-api'].adoptEnv).toContain('SESSIONS_API_URL');
  });

  it('ads-adm-api: the session-data provider is adoption-guarded (a stale legacy-provider process is refused, not adopted)', () => {
    expect(manifest.services['ads-adm-api'].adoptEnv).toContain('ADS_ADM_SESSION_DATA_PROVIDER');
    expect(manifest.services['ads-adm-api'].adoptEnv).toContain('ADS_ADM_MOCK_SESSION_DATA_ENABLED');
  });

  it('saga-dash', () => {
    expect(env('saga-dash')).toEqual({
      VITE_ADS_ADM_REAL: 'true',
      VITE_SESSION_MEASURED: 'true',
      VITE_ENABLE_OVERRIDES: 'true',
    });
  });

  it('connect-api (incl. RABBITMQ_URL — main up.sh:1614)', () => {
    const resolved = env('connect-api');
    expect(resolved).toEqual({
      NODE_ENV: 'development',
      PORT: '6106',
      MONGO_URI: 'mongodb://localhost:27037/connectv3',
      RABBITMQ_URL: 'amqp://rabbitmq_admin:password123@localhost:5672',
      AUTH_ENABLED: 'true',
      JANUS_REQUIRED: 'false',
      IAM_API_URL: 'http://localhost:3010',
      JWT_ISSUER: 'https://iam.wootdev.com',
      // #222 port: dash joins the CORS allowlist; rtsm wired for private-convos.
      ALLOWED_ORIGINS: 'http://localhost:6210,http://localhost:8900',
      SESSIONS_API_BASE_URL: 'http://localhost:3007',
      // soa#348: the WINNING config alias (qboard .env bakes the slot-0
      // literal; real env must out-rank dotenv at every slot).
      SESSIONS_API_URL: 'http://localhost:3007',
      SAGA_API_TARGET: 'https://wootmath.com',
      CONTENT_API_URL: 'http://localhost:3009',
      PUBLIC_API_URL: 'http://localhost:6106',
      LIVEKIT_URL: 'ws://localhost:7880',
      LIVEKIT_API_KEY: 'devkey',
      LIVEKIT_API_SECRET: 'devsecret',
      RECORDING_SERVICE_TOKEN: 'local-dev-token',
      RECORDER_URL_TEMPLATE: 'http://127.0.0.1:7890',
      RTSM_API_URL: 'http://localhost:6110',
      FLEEK_TOPOLOGY_JSON:
        '{"cityMap":{"_default":"ws://localhost:7880"},"nodes":{"local":{"url":"ws://localhost:7880"}}}',
    });
  });

  it('connect-web', () => {
    expect(env('connect-web')).toEqual({
      VITE_CONNECTV3_API_URL: 'http://localhost:6106',
      VITE_IAM_API_URL: 'http://localhost:3010',
      // Student Surveys sector origin (ads-adm-api, sds#495) — up.sh:1798 literal
      // `http://localhost:5005`. Its ABSENCE is the bug: without it the Connect
      // survey feature is silently off (the native up launched connect-web
      // without it while up.sh set it).
      VITE_SURVEYS_API_URL: 'http://localhost:5005',
      VITE_SAGA_API_TARGET: 'https://wootmath.com',
      VITE_RTSM_BOOTSTRAP_URL: 'http://localhost:6110',
      VITE_DASHBOARD_URL: 'http://localhost:8900',
      VITE_JANUS_LOGIN_HOST: 'http://localhost:3010/demo',
      VITE_PLAYBACK_ASSET_BASE_OVERRIDE: 'http://localhost:8444',
    });
  });

  it('connect-web: VITE_SURVEYS_API_URL is adoption-guarded (a stale survey-less dev server is refused, not adopted)', () => {
    expect(manifest.services['connect-web'].adoptEnv).toContain('VITE_SURVEYS_API_URL');
    // …and ads-adm-api is a browser dep, so the origin it dials is up first.
    expect(manifest.services['connect-web'].dependsOn).toContain('ads-adm-api');
    expect(manifest.services['connect-web'].depKinds['ads-adm-api']).toBe('browser');
  });

  it('rtsm-api (FLEET_CONFIG_PATH resolved to the VENDORED rtsm-fleet-local.json)', () => {
    expect(env('rtsm-api')).toEqual({
      EXPRESS_SERVER_PORT: '6110',
      FLEET_CONFIG_PATH: '/w/vendor/rtsm-fleet-local.json',
      FLEET_NODE_NAME: 'local',
    });
  });

  it('transcripts-api (playback, app-role POSTGRES_* — literal, matching up.sh)', () => {
    expect(env('transcripts-api')).toEqual({
      NODE_ENV: 'development',
      POSTGRES_HOST: 'localhost',
      POSTGRES_PORT: '5432',
      POSTGRES_DATABASE: 'transcripts_local',
      POSTGRES_USERNAME: 'transcripts_app',
      POSTGRES_PASSWORD: 'transcripts_app_local_pw',
      POSTGRES_INSTANCENAME: 'TranscriptsDB',
      EXPRESS_SERVER_PORT: '6302',
      RABBITMQ_URL: 'amqp://rabbitmq_admin:password123@localhost:5672',
      AUTH_AUTHENABLED: 'false',
      JANUS_REQUIRED: 'false',
    });
  });

  // SINGLE-store: mongo is retired (curriculum reads come from Postgres
  // content_release), so NO MONGO_HOST/MONGO_PORT/MONGO_DATABASE/CONTENT_DATABASE.
  it('coach-api (single-store: coach_api pg; iss=iam.wootdev.com — what local iam mints)', () => {
    expect(env('coach-api')).toEqual({
      NODE_ENV: 'development',
      DB_CREDENTIAL_SOURCE: 'static',
      DB_TLS: 'off',
      FAIL_FAST: 'false',
      TELEMETRY_ENV: 'local',
      PERMISSIVE_AUTHZ: 'false',
      EXPRESS_SERVER_PORT: '6105',
      DATABASE_URL: 'postgresql://coach_api_app:dev-password-coach-api-app@localhost:5432/coach_api',
      AUTH_AUTHENABLED: 'true',
      IAM_API_TARGET: 'http://localhost:3010',
      AUTH_JWKSURL: 'http://localhost:3010/.well-known/jwks.json',
      AUTH_ISSUER: 'https://iam.wootdev.com',
      RABBITMQ_ENABLED: 'true',
      RABBITMQ_URL: 'amqp://rabbitmq_admin:password123@localhost:5672',
      EXPRESS_SERVER_CORSALLOWEDDOMAINS: 'localhost',
      SAGA_API_TARGET: 'https://staging.wootmath.com',
    });
  });

  it('coach-web (client-only SPA: browser calls coach-api, iam AND programs direct)', () => {
    expect(env('coach-web')).toEqual({
      PUBLIC_COACH_API_URL: 'http://localhost:6105',
      // Without this it falls back to its .env default (https://iam.wootdev.com)
      // and the local SPA talks to DEPLOYED iam.
      PUBLIC_IAM_API_URL: 'http://localhost:3010',
      // Same, for programs-api: the .env default is
      // https://programs-api.wootdev.com, which is what the Reports program
      // selector was dialling cross-origin (coach#329). Composed from
      // ${PROGRAMS_PORT} — there is no ${PROGRAMS_URL} token.
      PUBLIC_PROGRAMS_API_URL: 'http://localhost:3006',
    });
  });

  it('throws on an unset token (drift guard)', () => {
    const broken: LaunchContext = {
      ...ctx,
      tokens: { ...ctx.tokens, IAM_URL: undefined as unknown as string },
    };
    expect(() => resolveLaunchEnv('programs-api', 'stack', broken)).toThrow(/IAM_URL/);
  });
});

describe('launchPlan — ordered native specs for a closure', () => {
  const closure = computeClosure(manifest, ['sessions-api']);
  const plan = launchPlan(manifest, closure.services, 'stack', ctx);

  it('orders the closure by launchOrder (deps first)', () => {
    expect(plan.map((s) => s.id)).toEqual([
      'iam-api',
      'authz-api', // soa#402
      'programs-api',
      'scheduling-api',
      'sessions-api',
    ]);
  });

  it('resolves cwd from repoRoots + subpath', () => {
    const programs = plan.find((s) => s.id === 'programs-api')!;
    expect(programs.cwd).toBe('/w/program-hub/apps/node/programs-api');
    expect(programs.command).toBe('pnpm dev');
  });

  it('builds the stack-lane health URL from the resolved port + healthPath', () => {
    const iam = plan.find((s) => s.id === 'iam-api')!;
    expect(iam.healthUrl).toBe('http://localhost:3010/health');
    expect(iam.healthPath).toBe('/health');
  });

  it('honours a check_ports port remap in the health URL', () => {
    const remapped = defaultLaunchContext({
      repoRoots: REPO_ROOTS,
      vendorDir: '/w/vendor',
      portOverrides: { 'sessions-api': 13007 },
    });
    const p = launchPlan(manifest, ['sessions-api'], 'stack', remapped);
    expect(p.find((s) => s.id === 'sessions-api')!.healthUrl).toBe('http://localhost:13007/health');
  });
});
