/**
 * Seed profiles + the canonical SeedStep registry (plan §4.1, saga-ed/soa#214).
 *
 * Sourced from up.sh's `seed_*` family:
 *   seed_iam / seed_sessions / seed_programs / seed_content / seed_playback /
 *   seed_qtf_demo, plus the dev-user re-seed (`node dist/seed-dev-user.js`).
 *
 * Connection data (DATABASE_URL, the POSTGRES_* set) is DERIVED from the
 * manifest's `DatabaseDef` (owner role/pw + db name) — NOT hardcoded — per the
 * review minor that collapsed the triplicated `MESH_DATABASES`. This module is
 * PURE (types + frozen data + a registry builder; zero IO).
 */

import { getDb, getService, manifest } from '../manifest/index.js';
import { PROGRAMS_PROJECTION_BACKFILLS } from '../manifest/jobs.js';
import { identityOffEnv } from '../service-identity.js';
import type { DatabaseDef, DbId, JobDef, Manifest, ServiceId } from '../manifest/index.js';
import type { SeedAddOn, SeedEnv, SeedProfile, SeedStep } from './types.js';

/** The canonical seed-step ids (superset of `SeedStepRef` — incl. `scheduling`/`coach-pg`). */
export type SeedStepId =
  | 'ap-founders'
  | 'iam-registry' //         soa#253: iam seed:registry (Permission/Policy catalog) — MUST precede iam-dev-user
  | 'iam-dev-user'
  | 'iam'
  | 'authz-projection-backfill' // soa#402: warm authz-api's iam projection (offline iam seed emits no events)
  | 'programs-scope-edges-backfill' //   warm authz-api's PROGRAMS projection (offline programs seed emits no events)
  | 'programs-school-mapping-snapshot'
  | 'sessions'
  | 'qtf-demo'
  | 'programs'
  | 'scheduling'
  | 'content'
  | 'coach-pg' //              coach's WHOLE seed — mongo is retired (single-store)
  | 'transcripts-provision' // M8 R5: playback bootstrap SQL + migrate (--with playback)
  | 'insights-provision'
  | 'chat-provision'
  | 'transcripts'
  | 'insights'
  | 'chat'
  | 'fga-bootstrap'; //        --with authz: OpenFGA store bootstrap + tuple seed

/**
 * The two online steps that warm authz-api's PROGRAMS projection, in run order.
 * In both profiles: programs-api is up in either, and a slot whose programs data
 * came from elsewhere (a hydrate, an earlier `full` seed) is just as cold.
 */
const PROGRAMS_PROJECTION_STEPS = ['programs-scope-edges-backfill', 'programs-school-mapping-snapshot'] as const;

/** Profile → the seed-step ids it contributes (plan §4.1). */
export const PROFILE_STEPS: Readonly<Record<SeedProfile, readonly SeedStepId[]>> = {
  // soa#253: `iam-registry` FIRST — the Permission/Policy catalog that iam-dev-user's
  // dev-admin grant depends on (registry-gated view_rosters_tab/view_sessions_tab).
  roster: [
    'iam-registry',
    'iam-dev-user',
    'iam',
    'authz-projection-backfill',
    'sessions',
    ...PROGRAMS_PROJECTION_STEPS,
  ],
  // coach is SINGLE-STORE now: mongo is retired (curriculum reads come from
  // Postgres content_release), so `coach-mongo` is gone and `coach-pg` — which
  // also seeds the group_track_map projection — is the whole coach seed.
  full: [
    'iam-registry',
    'iam-dev-user',
    'iam',
    'authz-projection-backfill',
    'sessions',
    'programs',
    ...PROGRAMS_PROJECTION_STEPS,
    'scheduling',
    'content',
    'coach-pg',
  ],
};

/** Add-on → the seed-step ids it contributes (plan §4.1). */
export const ADDON_STEPS: Readonly<Record<SeedAddOn, readonly SeedStepId[]>> = {
  wootmath: ['ap-founders'],
  // M8 R5: the playback DBs are meshProvisioned:false, so they need their
  // bootstrap SQL + migrate (`*-provision`) BEFORE the fixture seed (`pnpm seed`).
  // Now expressible via stdinFile, so native `--with playback` is un-gated.
  playback: [
    'transcripts-provision',
    'insights-provision',
    'chat-provision',
    'transcripts',
    'insights',
    'chat',
  ],
  qtf: ['qtf-demo'],
  // `--with authz`: OpenFGA store bootstrap (idempotent by-name reuse) + the
  // canonical-tuples seed. OFFLINE (direct HTTP to the openfga mesh unit,
  // requiresServiceUp:[]) and warn-only — a cold-start bootstrap failure must
  // never redden the whole `stack up` (FGA fails closed regardless; see
  // LaunchTokens.OPENFGA_STORE_ID).
  authz: ['fga-bootstrap'],
};

/**
 * Canonical seed run order (plan §4.1):
 *   iam-dev-user → iam → sessions → qtf → programs → scheduling → content →
 *   coach-pg → playback.
 * `composeSeedPlan` walks this order so the emitted plan is deterministic.
 */
export const SEED_RUN_ORDER: readonly SeedStepId[] = [
  // soa#253: iam-registry is OFFLINE (direct DB, requiresServiceUp:[]) and a hard
  // prerequisite of iam-dev-user's grant — it MUST lead the order. composeSeedPlan
  // walks this array and appends offline steps in-order, so its position here (not
  // requiresServiceUp) is what guarantees it precedes iam-dev-user in the plan.
  'iam-registry',
  'iam-dev-user',
  'iam',
  // soa#402: must follow 'iam' (it re-emits what that seed wrote) and precede
  // every online step whose reads traverse sessions-api's authz gate (qtf-demo).
  'authz-projection-backfill',
  'sessions',
  'qtf-demo',
  'programs',
  // After 'programs' (they re-emit what that seed wrote); online, so they run
  // once programs-api and authz-api are both up.
  'programs-scope-edges-backfill',
  'programs-school-mapping-snapshot',
  'scheduling',
  'content',
  'coach-pg',
  // playback provisioning (bootstrap + migrate) precedes the playback fixtures.
  'transcripts-provision',
  'insights-provision',
  'chat-provision',
  'transcripts',
  'insights',
  'chat',
  'fga-bootstrap',
  'ap-founders',
];

// ── connection derivation (from the manifest's DatabaseDef) ──────────────────

/** The mesh postgres address (single shared instance — up.sh PROGRAMS_DB_URL et al.). */
const MESH_PG_HOST = 'localhost';
/**
 * The mesh postgres PORT is emitted as a `${MESH_PG_PORT}` TOKEN, not a literal —
 * this module is PURE (no slot/offset context), so it cannot know the slot's offset
 * port. The facade's seed-env resolver (`stack-api.ts` `seedEnv`) expands the token
 * against the runtime, exactly like `${SAGA_MESH_*_CONTAINER}`: at slot 0 it resolves
 * to `5432` (byte-identical to before), at slot N>0 to `5432 + meshOffset` (:6432 at
 * slot 1). Baking a literal here dialed slot 0's postgres from every slot (the bug).
 */
const MESH_PG_PORT_TOKEN = '${MESH_PG_PORT}';

/**
 * M8 R5 — container-name tokens the runtime resolves per SLOT. The registry is
 * PURE (can't read `process.env`/the slot profile), so a docker-exec seed step
 * (coach curriculum / playback bootstrap) references its target container by
 * token; the facade's seed runner expands it against the RESOLVED slot containers
 * (`soa-s<N>-postgres-1` / `soa-s<N>-connect-mongo-1`), exactly like R2/R3 receive
 * the resolved `pgContainer`. At slot 0 they expand to `soa-postgres-1` /
 * `soa-connect-mongo-1`.
 */
const PG_CONTAINER_TOKEN = '${SAGA_MESH_POSTGRES_CONTAINER}';

/** The mesh superuser creds up.sh's playback `*_DB_URL` migrate as. */
function playbackDbUrl(db: DatabaseDef): string {
  return `postgresql://postgres_admin:password123@${MESH_PG_HOST}:${MESH_PG_PORT_TOKEN}/${db.name}`;
}

/**
 * M8 R5 — a playback DB provisioning step (up.sh `provision_playback_dbs`).
 * The `*-db` package's `seed/local-bootstrap.sql` creates the DB +
 * least-privilege app role + grants, piped to the mesh postgres via stdin
 * (`docker exec -i <pg> psql < local-bootstrap.sql`); the tail step then migrates
 * it as MASTER (`postgres_admin`) with `pnpm db:deploy` (a freshly-bootstrapped DB
 * is empty → replays the full migration history). Gated under `--with playback`.
 */
function playbackProvisionStep(m: Manifest, id: SeedStepId, service: ServiceId, dbId: DbId): SeedStep {
  const db = getDb(dbId, m);
  // The bootstrap SQL + the migrations both live in the owning `*-db` package
  // (packages/node/<app>-db) — the manifest already carries that dir.
  const dbDir = db.migrate?.dir ?? getService(service, m).subpath;
  return {
    id,
    service,
    databases: [dbId],
    cwd: dbDir,
    // psql reads the bootstrap SQL from stdin (\gexec + IF NOT EXISTS ⇒ idempotent).
    command: ['docker', 'exec', '-i', PG_CONTAINER_TOKEN, 'psql', '-U', 'postgres_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
    stdinFile: 'seed/local-bootstrap.sql',
    env: { kind: 'inline', vars: {} },
    requiresServiceUp: [],
    // Opt-in path — warn (not fatal) so a playback hiccup never reddens the stack;
    // the fixture seed step that follows fails visibly if the DB never came up.
    failureMode: 'warn',
    optionalSteps: [
      {
        id: `${id}-migrate`,
        service,
        databases: [dbId],
        cwd: dbDir,
        command: ['pnpm', 'db:deploy'],
        env: { kind: 'inline', vars: { DATABASE_URL: playbackDbUrl(db) } },
        requiresServiceUp: [],
        failureMode: 'warn',
      },
    ],
  };
}

/** `postgresql://<owner>:<pw>@localhost:${MESH_PG_PORT}/<dbname>` — derived from DatabaseDef; port token resolved per-slot in `seedEnv`. */
function pgUrl(db: DatabaseDef): string {
  return `postgresql://${db.ownerRole}:${db.ownerPw}@${MESH_PG_HOST}:${MESH_PG_PORT_TOKEN}/${db.name}`;
}

/** Single inline `DATABASE_URL` override (programs/sessions/content/qtf). */
function inlineDatabaseUrl(db: DatabaseDef): SeedEnv {
  return { kind: 'inline', vars: { DATABASE_URL: pgUrl(db) } };
}

/** The multi-var `POSTGRES_*` set the playback apps read (host/port/db/user/pw/instance). */
function postgresVarSet(db: DatabaseDef, instanceName: string): SeedEnv {
  return {
    kind: 'inline-multi',
    vars: {
      POSTGRES_HOST: MESH_PG_HOST,
      POSTGRES_PORT: MESH_PG_PORT_TOKEN,
      POSTGRES_DATABASE: db.name,
      POSTGRES_USERNAME: db.ownerRole,
      POSTGRES_PASSWORD: db.ownerPw,
      POSTGRES_INSTANCENAME: instanceName,
    },
  };
}

/**
 * The FIXED synthetic-dev PII crypto keys up.sh writes into `$ROSTERING/.env.local`
 * (apply_fixes template). The iam seeds REQUIRE these: both
 * `seed-dev-user.js` and iam's `db:seed` read `PII_CRYPTO_PIIDEKHEX` /
 * `PII_CRYPTO_PIIHMACKEYHEX` off `process.env` and THROW when absent. Deterministic
 * dev fixtures, NOT real secrets — safe as frozen core data (keeps this pure, no
 * dotenv IO). (`PII_CRYPTO_PIIDEKVERSION` is injected for completeness but is not
 * read by the seeds.)
 */
const IAM_PII_CRYPTO: Readonly<Record<string, string>> = {
  PII_CRYPTO_PIIDEKHEX: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  PII_CRYPTO_PIIHMACKEYHEX: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
  PII_CRYPTO_PIIDEKVERSION: '1',
};

/**
 * Env for the iam seeds (dev-user bootstrap + roster db:seed). Mirrors the vars
 * up.sh sources from `.env.local` for `cd iam-db && env $(...) node
 * dist/seed-dev-user.js` / `pnpm db:seed`: DATABASE_URL + PII_DATABASE_URL derived
 * from the manifest iam DBs, plus the fixed PII crypto keys. `inline-multi` ⇒ the
 * runtime spawns the child with exactly these layered over process.env — no dotenv.
 */
function iamSeedEnv(m: Manifest): SeedEnv {
  return {
    kind: 'inline-multi',
    vars: {
      DATABASE_URL: pgUrl(getDb('iam_local', m)),
      PII_DATABASE_URL: pgUrl(getDb('iam_pii_local', m)),
      ...IAM_PII_CRYPTO,
    },
  };
}

/** A playback seed step (transcripts/insights/chat) — all share the same shape. */
function playbackStep(m: Manifest, id: SeedStepId, service: ServiceId, dbId: DbId): SeedStep {
  const db = getDb(dbId, m);
  // POSTGRES_INSTANCENAME is service config, not connection data — read it off the
  // service's launch env (TranscriptsDB / InsightsDB / ChatDB) rather than hardcode.
  const instanceName = getService(service, m).launch.env.POSTGRES_INSTANCENAME ?? '';
  return {
    id,
    service,
    databases: [dbId],
    cwd: getService(service, m).subpath,
    command: ['pnpm', 'seed'],
    env: postgresVarSet(db, instanceName),
    requiresServiceUp: [], // pure db fixtures (db:seed-equivalent) — offline
    failureMode: 'fatal',
  };
}

/** One programs-projection backfill as an online seed step — the job's own command, files and switches. */
function programsProjectionStep(id: SeedStepId, job: JobDef, m: Manifest): SeedStep {
  return {
    id,
    service: 'authz-api',
    databases: ['authz_local'],
    cwd: getService(job.service, m).subpath,
    cwdService: job.service,
    command: [...job.command],
    env: {
      kind: 'service-launch',
      service: job.service,
      vars: { ...job.env, ...(job.serviceIdentity === 'off' ? identityOffEnv() : {}) },
    },
    requiresServiceUp: [...new Set<ServiceId>([job.service, 'authz-api', ...(job.alsoNeeds ?? [])])],
    requiresFiles: [...(job.requires ?? [])],
    failureMode: 'warn',
  };
}

/**
 * Build the canonical SeedStep registry, deriving all connection data from the
 * given manifest. Exported (vs. a frozen const) so tests can feed a hand-built
 * `Manifest` fixture; `SEED_STEPS` below is the default built from the real one.
 */
export function buildSeedRegistry(m: Manifest = manifest): Record<SeedStepId, SeedStep> {
  return {
    'ap-founders': {
      id: 'ap-founders',
      service: 'ap-api',
      databases: ['ap'],
      cwd: getService('ap-api', m).subpath,
      command: ['pnpm', 'db:seed'],
      env: {
        kind: 'inline-multi',
        vars: {
          DATABASE_URL: pgUrl(getDb('ap', m)),
          NODE_ENV: 'development',
          AP_AUTH_MODE: 'synthetic',
          AP_SYNTHETIC_PASSWORD: 'Founders-local-2026!',
        },
      },
      requiresServiceUp: [],
      failureMode: 'fatal',
    },
    // soa#253 — iam seed:registry (`node dist/seed-registry.js`), the iam
    // Permission/Policy catalog. Rostering added registry-gated nav-tab permissions
    // (view_rosters_tab/view_sessions_tab, session perms …a005-000000000053/054/055);
    // without this catalog seed-dev-user REFUSES the dev-admin grant and journey
    // /roster 500s. It MUST run before iam-dev-user (which reads the catalog to
    // provision the grant). OFFLINE (direct DB — requiresServiceUp:[]) and FATAL:
    // the registry is a hard prerequisite (unlike iam-dev-user, which is warn).
    // Native reset truncates the Permission/Policy catalog, so a one-off manual
    // seed:registry is wiped every reset — the profile must own it. seed-registry.js
    // UPSERTS (rostering side), so re-running it every reset is idempotent/safe.
    // Same env as iam/iam-dev-user (iamSeedEnv): provides DATABASE_URL for iam_local
    // (a slot-correct `${MESH_PG_PORT}` token) + PII vars; seed-registry.js needs only
    // DATABASE_URL, but the iamSeedEnv superset is safe and keeps the iam steps uniform.
    'iam-registry': {
      id: 'iam-registry',
      service: 'iam-api',
      databases: ['iam_local'],
      cwd: 'packages/node/iam-db',
      command: ['node', 'dist/seed-registry.js'],
      env: iamSeedEnv(m),
      requiresServiceUp: [],
      failureMode: 'fatal',
    },
    // dev-user bootstrap (auth user dev@example.org / DEV_USER_UUID f0000004-…beef).
    // Runs `node dist/seed-dev-user.js` from the iam-db package with the repo dotenv
    // loaded (PII keys), matching up.sh's reset re-seed + prep bootstrap.
    'iam-dev-user': {
      id: 'iam-dev-user',
      service: 'iam-api',
      databases: ['iam_local', 'iam_pii_local'],
      cwd: 'packages/node/iam-db',
      command: ['node', 'dist/seed-dev-user.js'],
      env: iamSeedEnv(m),
      requiresServiceUp: [],
      // Best-effort, matching up.sh: BOTH invocations tolerate failure — prep
      // bootstrap and reset re-seed run it as
      // `… node dist/seed-dev-user.js … || true`. It refuses to run until the iam
      // registry is seeded (needs `seed:registry` — which up.sh never runs), and
      // the canonical `dev@saga.org` user comes from `db:seed` (the `iam` step)
      // anyway. So a failure here must NOT abort the bring-up (the soak's
      // "registry is missing required session permissions" abort).
      failureMode: 'warn',
    },
    // iam roster — db:seed deterministic ids, direct DB. Needs the repo dotenv for
    // DATABASE_URL/PII_DATABASE_URL + PII_DEK/HMAC (else names write blank).
    iam: {
      id: 'iam',
      service: 'iam-api',
      databases: ['iam_local', 'iam_pii_local'],
      cwd: 'packages/node/iam-db',
      command: ['pnpm', 'db:seed'],
      env: iamSeedEnv(m),
      requiresServiceUp: [],
      failureMode: 'fatal',
    },
    // sessions-api Connect-demo direct-projection seed (+ projection_readiness row).
    sessions: {
      id: 'sessions',
      service: 'sessions-api',
      databases: ['sessions'],
      cwd: getService('sessions-api', m).subpath,
      command: ['pnpm', 'db:seed'],
      env: inlineDatabaseUrl(getDb('sessions', m)),
      requiresServiceUp: [],
      failureMode: 'fatal',
    },
    /**
     * soa#402 — warm authz-api's `iam.*` projection.
     *
     * WHY THIS EXISTS: the stack's iam seeding is OFFLINE (direct DB writes), so
     * it never publishes `iam.*` events. authz-api's projection consumer therefore
     * never hydrates, `projection_readiness` stays empty, and it fails closed with
     * `SERVICE_UNAVAILABLE` ("iam-projection is not yet warm") on every capabilities
     * call — which sessions-api maps to tRPC TIMEOUT → HTTP 408 on EVERY sessions
     * read. Onboarding authz-api into the manifest is necessary but NOT sufficient
     * without this step; verified on a live slot, where the identical
     * `sessions.dayList` went 408 → 200 once the projection warmed.
     *
     * Re-drives iam's normal event path (`writeOutbox` + the running OutboxRelay)
     * rather than a bulk-hydrate API — iam-api's own script, whose docstring names
     * authz-api's projection as its motivating consumer. Every `iam.*` consumer
     * upserts on the wire id, so re-running is idempotent, just noisy. The script's
     * "run off-peak" warning is about deployed environments with live traffic; a
     * local slot has no peak.
     *
     * ONLINE and needs BOTH services: iam-api runs the relay that ships the rows,
     * authz-api must be consuming to project them. `cwd` is iam-api's (the script
     * lives there) — same ROSTERING repo root as the owning service. DATABASE_URL
     * points at iam_local: the script only writes iam's outbox.
     */
    'authz-projection-backfill': {
      id: 'authz-projection-backfill',
      // Owned by authz-api: the step exists to hydrate ITS read model, so it drops
      // out with authz-api on a partial stack and is snapshot-skipped when authz-api
      // was restored (a restored projection is already warm).
      service: 'authz-api',
      databases: ['authz_local'],
      cwd: getService('iam-api', m).subpath,
      command: ['npx', 'tsx', 'src/scripts/backfill-outbox-reemit.ts'],
      // local slot: a full live re-emit is intended (rostering#1869 gate)
      env: {
        kind: 'inline',
        vars: { DATABASE_URL: pgUrl(getDb('iam_local', m)), IAM_REEMIT_ALLOW_FANOUT: '1' },
      },
      requiresServiceUp: ['iam-api', 'authz-api'],
      // fatal: without a warm projection every sessions read 408s, so a silent
      // failure here reproduces exactly the bug soa#402 is about.
      failureMode: 'fatal',
    },
    /**
     * Warm authz-api's PROGRAMS projection. The programs seed writes rows
     * straight to the database and emits nothing, so authz-api has projected no
     * program scope and answers program-scoped checks with a deny
     * ('authz_unavailable') until programs-api re-emits snapshots of what it
     * holds. These are programs-api's own two backfills (manifest/jobs.ts names
     * the files and switches), run with the env programs-api gets in THIS slot —
     * so they write to this slot's programs outbox and nowhere else.
     *
     * ONLINE: programs-api's relay publishes them and authz-api must already be
     * consuming (an earlier snapshot has nowhere to route). Owned by authz-api,
     * like the iam backfill above: they exist to hydrate ITS read model.
     * Idempotent (snapshot events). `warn`, not fatal: a checkout that predates a
     * switch must not fail a bring-up — `ss stack verify` reports the projection
     * cold, and each can be re-run with `ss stack run-job programs-api <id>`.
     */
    'programs-scope-edges-backfill': programsProjectionStep('programs-scope-edges-backfill', PROGRAMS_PROJECTION_BACKFILLS[0]!, m),
    'programs-school-mapping-snapshot': programsProjectionStep('programs-school-mapping-snapshot', PROGRAMS_PROJECTION_BACKFILLS[1]!, m),
    // QTF + observation-notes demo on an Ended session. Add-on, online: only
    // meaningful once the stack has produced an Ended demo session (plan §4.1).
    'qtf-demo': {
      id: 'qtf-demo',
      service: 'sessions-api',
      databases: ['sessions'],
      cwd: getService('sessions-api', m).subpath,
      command: ['pnpm', 'db:seed:qtf-demo'],
      env: inlineDatabaseUrl(getDb('sessions', m)),
      requiresServiceUp: ['sessions-api'],
      // up.sh runs this best-effort (`|| true`, warns when no Ended session yet).
      failureMode: 'warn',
    },
    // programs/periods/enrollment — db:seed deterministic offline derived ids.
    // DATABASE_URL forced to mesh :5432 (program-hub apps default :5433).
    programs: {
      id: 'programs',
      service: 'programs-api',
      databases: ['programs'],
      cwd: getService('programs-api', m).subpath,
      command: ['pnpm', 'db:seed'],
      env: inlineDatabaseUrl(getDb('programs', m)),
      requiresServiceUp: [],
      failureMode: 'fatal',
    },
    // scheduling deterministic demo schedules/slots (db:seed, direct). main's
    // seed_stack full runs seed_scheduling between programs and content (fatal —
    // no `|| true`); added on main after gh_214 branched. Without it a native
    // `--seed full` leaves scheduling unseeded → the Schedule step renders nothing.
    scheduling: {
      id: 'scheduling',
      service: 'scheduling-api',
      databases: ['scheduling'],
      cwd: getService('scheduling-api', m).subpath,
      command: ['pnpm', 'db:seed'],
      env: inlineDatabaseUrl(getDb('scheduling', m)),
      requiresServiceUp: [],
      failureMode: 'fatal',
    },
    // content catalog (db:seed) + self-guarding HTTP tail (demo-polls / legacy-poll).
    // The HTTP tail needs content-api up ⇒ the whole step is online; the catalog
    // db:seed is itself best-effort in up.sh (warns on failure).
    content: {
      id: 'content',
      service: 'content-api',
      databases: ['content'],
      cwd: getService('content-api', m).subpath,
      command: ['pnpm', 'db:seed'],
      env: inlineDatabaseUrl(getDb('content', m)),
      requiresServiceUp: ['content-api'],
      failureMode: 'warn',
      optionalSteps: [
        {
          // seed-demo-polls.mjs (HTTP authoring against content-api :3009). The script
          // is VENDORED under the CLI's `vendor/` dir (Phase-2 DECOUPLING) — the `vendor`
          // sentinel cwd tells the runtime adapter (`stack-api` seedCwd) to run it from
          // there (resolved via the VENDOR_DIR launch token), NOT `tools/synthetic-dev`.
          //
          // AUTH: content-api gates REST writes on a verified iam_session
          // (program-hub#570), so this step 401s unless `IAM_SESSION` is set. It is
          // deliberately NOT in `vars` below — there is no token for a minted JWT, and
          // exec spawns seed steps with `{...process.env, ...spec.env}`, so an exported
          // IAM_SESSION reaches both this script and the legacy-poll migrate below:
          //
          //   IAM_SESSION=$(awk '/iam_session/{print $7}' /tmp/sds-synthetic/cookies.txt) \
          //     ss stack seed full
          //
          // `failureMode: 'warn'` keeps a session-less `up` green — you lose the demo
          // polls, not the stack. Teaching the CLI to mint its own jar is a follow-up.
          id: 'demo-polls',
          service: 'content-api',
          databases: ['content'],
          cwd: 'vendor',
          command: ['node', 'seed-demo-polls.mjs'],
          env: { kind: 'inline', vars: { CONTENT_API: '${CONTENT_API_URL}' } },
          requiresServiceUp: ['content-api'],
          failureMode: 'warn',
        },
        {
          // legacy→content migration — only present on an unmerged program-hub branch.
          id: 'legacy-poll',
          service: 'content-api',
          databases: ['content'],
          cwd: getService('content-api', m).subpath,
          command: [
            'pnpm',
            'exec',
            'tsx',
            'tools/legacy-poll-migrate/migrate.ts',
            '--fixture',
            'bwo8my5mgprq9ran',
            '--target',
            '${CONTENT_API_URL}',
          ],
          env: inlineDatabaseUrl(getDb('content', m)),
          requiresServiceUp: ['content-api'],
          failureMode: 'warn',
        },
      ],
    },
    // coach's WHOLE seed (Postgres) — coach-db `db:seed` (local-snapshot):
    // content_instance + the THREE iam→coach projections (persona_definition,
    // persona_assignment, group_track_map) + the content_release the curriculum
    // read path serves from. DATABASE_URL forced to the mesh :5432 coach_api
    // (== $COACH_DB_URL; coach-db's own default is :5433).
    //
    // There is no mongo companion step any more: coach is single-store, so the
    // former `coach-mongo` curriculum mongoimport seeded a store nothing reads.
    'coach-pg': {
      id: 'coach-pg',
      service: 'coach-api',
      databases: ['coach_api'],
      cwd: 'packages/node/coach-db',
      command: ['pnpm', 'db:seed'],
      env: inlineDatabaseUrl(getDb('coach_api', m)),
      requiresServiceUp: [], // direct pg db:seed — offline
      failureMode: 'warn',
    },
    // M8 R5 — playback DB provisioning (bootstrap SQL + migrate),
    // gated under `--with playback`. Precede the fixture seed steps below.
    'transcripts-provision': playbackProvisionStep(m, 'transcripts-provision', 'transcripts-api', 'transcripts_local'),
    'insights-provision': playbackProvisionStep(m, 'insights-provision', 'insights-api', 'insights_local'),
    'chat-provision': playbackProvisionStep(m, 'chat-provision', 'chat-api', 'chat_local'),
    // playback fixtures (sds_93) — each app's `pnpm seed`, app-role POSTGRES_* inline.
    transcripts: playbackStep(m, 'transcripts', 'transcripts-api', 'transcripts_local'),
    insights: playbackStep(m, 'insights', 'insights-api', 'insights_local'),
    chat: playbackStep(m, 'chat', 'chat-api', 'chat_local'),
    // --with authz: bootstrap (or reuse, by name) the OpenFGA store, load the
    // model, and seed canonical-tuples.json. `service: 'iam-api'` (not
    // 'authz-sync') because iam-api is the one guaranteed to be in every
    // closure — the step would otherwise be dropped as service-inactive on a
    // `--only <svc>` selection that doesn't happen to include authz-sync too,
    // even though `--with authz` always brings iam-api along (every closure
    // does). `--out-file` writes the store id where base-command.ts's
    // `readOpenfgaStoreId` reads it on the NEXT `stack up --with authz` (this
    // run's launch env, already built by the time seed runs, still resolves
    // OPENFGA_STORE_ID to '' — see launch-plan.ts). `scripts/fga` is
    // rostering-root-relative, same convention as the iam-db steps' cwd.
    'fga-bootstrap': {
      id: 'fga-bootstrap',
      service: 'iam-api',
      databases: [],
      cwd: 'scripts/fga',
      command: [
        'node',
        'bootstrap.mjs',
        '--store-name',
        'saga-mesh-dev',
        '--reuse',
        // Pin the model to the CHECKED-OUT copy, matching what rostering's own
        // deploy workflow passes (`run-fga-bootstrap.yml` → `--model ./model.fga`
        // with WORKDIR /app/scripts/fga).
        //
        // Without this, bootstrap.mjs's `defaultModelPath()` prefers the
        // PUBLISHED @saga-ed/saga-authz-model package and only falls back to the
        // vendored file when that package is absent — so a local bootstrap
        // silently ignores every edit to rostering's scripts/fga/model.fga. That
        // is not hypothetical: the published 0.1.0-dev.3 is missing THREE
        // already-shipped relations (can_force_clever_sync,
        // can_configure_district, can_force_oneroster_ingest), so every local
        // `--with authz` store was being built unable to evaluate sis-api's
        // staff gates — and the bootstrap still reports success.
        //
        // `cwd` below is `scripts/fga`, so this relative path resolves the same
        // way `--tuples canonical-tuples.json` already does.
        '--model',
        'model.fga',
        '--tuples',
        'canonical-tuples.json',
        '--out-file',
        '../../.saga-mesh/openfga-store.json',
      ],
      env: { kind: 'inline', vars: { OPENFGA_API_URL: '${OPENFGA_API_URL}' } },
      requiresServiceUp: [],
      // Opt-in path — a bootstrap hiccup (e.g. openfga not yet ready) must
      // never redden the whole `stack up`; FGA fails closed regardless.
      failureMode: 'warn',
    },
  };
}

/** The default registry, built from the real frozen manifest. */
export const SEED_STEPS: Readonly<Record<SeedStepId, SeedStep>> = buildSeedRegistry();
