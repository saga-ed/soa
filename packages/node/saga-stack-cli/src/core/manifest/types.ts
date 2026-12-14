/**
 * Service-manifest types — the single source of truth for the stack topology.
 *
 * This module is PURE: it declares only types and carries zero IO. The manifest
 * data (databases.ts / mesh.ts / services.ts) is assembled and frozen in
 * index.ts. `ServiceId` / `DbId` / `MeshId` are closed string-literal unions so
 * a typo in a `dependsOn` / `databases` / `mesh` edge is a COMPILE error — the
 * dependency-closure engine's correctness rests on well-formed edges.
 *
 * Schema matches plan §2.2 exactly (saga-ed/soa#214). Do not redeclare these
 * unions anywhere else — `core/seed/`, `closure.ts`, etc. import from here.
 */

/** The 10 core services + rtsm + the coach pair + the 3 optional (`--with-playback`) playback APIs. */
export type ServiceId =
  | 'iam-api'
  | 'sis-api'
  | 'authz-api' //      rostering authz capabilities service (:3200) — hard dep of sessions-api (soa#402)
  | 'programs-api'
  | 'scheduling-api'
  | 'sessions-api'
  | 'content-api'
  | 'ads-adm-api'
  | 'vishnu' // optional synthetic mesh viewer
  | 'saga-dash'
  | 'connect-api'
  | 'connect-web'
  | 'rtsm-api'
  | 'coach-api' //       coach-api (:6105) — Coach professional-development GraphQL/tRPC
  | 'coach-web' //       coach-web (:8800) — SvelteKit SPA (reaches iam THROUGH coach-api)
  | 'transcripts-api' // optional: true (--with-playback)
  | 'insights-api' //    optional: true (--with-playback)
  | 'chat-api' //        optional: true (--with-playback)
  | 'authz-sync' //      optional: true (--with authz) — RabbitMQ-only OpenFGA tuple projector
  | 'staff-admin-bff' //     optional: true (--with staff-admin) — the console's own Express BFF
  | 'staff-admin-console' // optional: true (--with staff-admin) — staff-only SvelteKit SPA (:8910)
  | 'ap-api'
  | 'ap-dash'
  | 'ap-student'
  | 'janus-mock-signer'; // optional: true (--with janus-mock / --with staff-admin) — local EdDSA JWKS signer for janus_session claims

/** Mesh infrastructure selected from the active service closure. */
export type MeshId = 'postgres' | 'redis' | 'rabbitmq' | 'connect-mongo' | 'openfga';

/** Sibling-repo env-var keys (mirror up.sh:173-181). `repoRoot = $<key> ?? $DEV/<default>`. */
export type RepoKey =
  | 'SOA'
  | 'ROSTERING'
  | 'PROGRAM_HUB'
  | 'SAGA_DASH'
  | 'COACH'
  | 'SDS'
  | 'QBOARD'
  | 'RTSM'
  | 'FLEEK'
  | 'JANUS'
  | 'WOOTMATH'
  | 'VISHNU';

/** The three URL lanes a service can be addressed on. */
export type Lane = 'stack' | 'sandbox' | 'tunnel';

/** How one service depends on another — constrains launch order and/or health gating. */
export type DepKind = 'url' | 's2s' | 'event' | 'browser';

/** Database engine. */
export type Engine = 'postgres' | 'mongo';

/**
 * The 14 databases. The literal equals the real DB `name` (so `DbId` doubles as
 * the postgres/mongo database name). `connectv3` is mongo; the rest are postgres.
 */
export type DbId =
  | 'vishnu'
  | 'iam_local'
  | 'iam_pii_local'
  | 'programs'
  | 'scheduling'
  | 'sessions'
  | 'content'
  | 'coach_api'
  | 'sis_db'
  | 'ads_adm_local'
  | 'surveys_api_local' // Student Surveys sector hosted in ads-adm-api (student-data-system#495)
  | 'ledger_local'
  | 'transcripts_local'
  | 'insights_local'
  | 'chat_local'
  | 'connectv3'
  | 'openfga'
  | 'authz_sync_local'
  | 'authz_local'
  | 'ap';

/** Canonical SeedStep ids (see §4). Referenced by `ServiceDef.seed`. */
export type SeedStepRef =
  | 'iam-dev-user'
  | 'iam'
  | 'authz-projection-backfill'
  | 'sessions'
  | 'qtf-demo'
  | 'programs'
  | 'content'
  | 'transcripts'
  | 'insights'
  | 'chat'
  | 'ap-founders'
  | 'fga-bootstrap';

/** How a DB's schema is applied. `dir` is repo-relative to the OWNING service's repo. */
export interface MigrateSpec {
  /** Repo-relative dir that OWNS the schema (e.g. `packages/node/iam-db`). */
  dir: string;
  cmd: 'db:deploy' | 'db:migrate' | 'prisma migrate deploy' | 'prisma db push';
  /** Force the mesh :5432 DATABASE_URL (program-hub apps default to their own :5433). */
  databaseUrlOverride?: boolean;
  /**
   * BLOCKER-A fix: env var this package's `prisma.config.ts` REQUIRES (and THROWS
   * when unset) for a migrate — `DATABASE_URL` (iam-db), `PII_DATABASE_URL`
   * (iam-pii-db), `SIS_DATABASE_URL` (sis-db). up.sh supplies these by writing
   * `$ROSTERING/.env.local` before prep; the native pass has no `.env.local`
   * writer, so R3 injects `<migrateEnvVar> = pgUrl(def)` (slot-offset-correct) into
   * the child env instead of mutating a file. Absent ⇒ the package reads its own
   * config (e.g. sessions-api via `databaseUrlOverride`) and no var is injected.
   */
  migrateEnvVar?: string;
  /**
   * The owning package may be ABSENT from the repo checkout — a sector whose PR
   * is not overlaid yet (surveys-db, student-data-system#495), or one extracted
   * to its own repo later. R3 then SKIPS the migrate with a note instead of
   * failing on a missing cwd — up.sh's `[[ -d $dir ]]` guard around the
   * surveys-db `db_step`. The DB itself is still provisioned (R2), so snapshot /
   * reset / verify see one consistent DB set; verify tolerates the resulting
   * provisioned-but-empty DB. Absent ⇒ a missing package dir fails loudly (a
   * broken checkout must never be masked as a skip).
   */
  optionalPackage?: boolean;
}

export interface DatabaseDef {
  /** The real DB name; equals this entry's `DbId` key. */
  name: string;
  engine: Engine;
  /** null ⇒ no schema (mongo auto-create / stateless). */
  migrate: MigrateSpec | null;
  /** restore-as identity (snapshot invariant #2). */
  ownerRole: string;
  ownerPw: string;
  /** Included in `stack reset`. */
  resettable: boolean;
  /**
   * 'truncate' preserves `_prisma_migrations`; 'migrate-reset' = drop + remigrate
   * (ledger_local — decision 2026-06-29).
   */
  resetMode: 'truncate' | 'migrate-reset';
  /**
   * `public` tables a `resetMode:'truncate'` reset must SPARE, on top of
   * `_prisma_migrations`.
   *
   * For SEEDED REFERENCE DATA that arrives through a data migration rather than
   * a seed script. The generic truncate empties those tables, and because a
   * reset deliberately preserves `_prisma_migrations` so it never re-migrates,
   * `prisma migrate deploy` afterwards still considers the seeding migration
   * applied and never puts the rows back — leaving the DB permanently missing
   * its reference data, with no error raised anywhere. Listing the tables here
   * holds a reset to what it means: clearing SYNTHETIC data.
   *
   * Absent ⇒ every `public` table except `_prisma_migrations` is truncated.
   */
  resetPreserveTables?: string[];
  /** Created by profile-empty.sql at mesh-up. */
  meshProvisioned: boolean;
}

/** Per-lane URL templates for a service (tokens resolved at launch by `lane()`). */
export interface LaneTemplates {
  stack: string;
  sandbox: string;
  tunnel: string;
}

export interface ServiceDef {
  id: ServiceId;
  repo: RepoKey;
  subpath: string;
  port: number;
  /** Env var the launch line sets the port through, or null when the app reads its own .env. */
  portEnvVar?: 'PORT' | 'EXPRESS_SERVER_PORT' | null;
  /** '/health' | '/' | '/connectv3/v1/health'. */
  healthPath: string;
  databases: DbId[];
  dependsOn: ServiceId[];
  depKinds: Partial<Record<ServiceId, DepKind>>;
  mesh: MeshId[];
  /** Launch command + env. Tokens (e.g. `${IAM_URL}`) are resolved at launch by lane(); M0 does not execute them. */
  launch: { cmd: string; env: Record<string, string> };
  /** Canonical SeedStep ids this service contributes (see §2.2 + §4). */
  seed: SeedStepRef[];
  lane: LaneTemplates;
  /** PUBLIC host slug for the tunnel lane (review major) — NOT the ServiceId. */
  tunnelSlug: string;
  isFrontend: boolean;
  optional: boolean;
  /** Config-file prep run immediately before this service boots (review minor — §3). */
  prelaunchHook?: 'sync-dash-local-defaults';
  /**
   * Launch-env keys whose STAMPED value must match for an already-up process to be
   * safely ADOPTED (the `alreadyUp` short-circuit). The drift-guarantee this CLI
   * asserts on these vars (services.ts:63 — "the two ends can never drift") holds
   * ONLY for processes THIS build launched; a service already 200-ing when `up`
   * runs may have been launched by an OLDER CLI that stamped a different (or no)
   * value. For such keys the launcher fingerprints the stamp at spawn and refuses
   * to adopt on mismatch/absence rather than serve a drifted process. iam-api sets
   * JWT_ISSUER (a stale iam minting iss=iam.saga.org while coach-api validated
   * iam.wootdev.com 401'd every GraphQL call for hours — soa#305).
   */
  adoptEnv?: readonly string[];
  /**
   * How this service's LISTEN ADDRESS is chosen (soa#605). Absent ⇒ the service
   * listens on every interface and has no setting to change that (a bare
   * `listen(port)`): it cannot be told to bind to loopback without a code change.
   * See `ServiceBind` and docs/service-identity.md ("Listen address").
   */
  bind?: ServiceBind;
  /**
   * The env key this service reads as the comma list of CLIENT IDS allowed on its
   * service-only surface (soa#605). With the mock verifier a caller is identified
   * by its bare name, but the service's own allow-list still decides who gets in,
   * and an empty list denies everyone. `ss` sets the key to the callers of the
   * service-identity links the manifest declares INTO this service
   * (core/service-identity.ts `allowlistedCallers`); with no such link the key is
   * left unset. A `launch.env` entry of the same name wins.
   */
  callerAllowlistEnv?: string;
}

/**
 * How a service's listen address is chosen (soa#605).
 *  - `env`      — the service reads `key` as its listen host. `ss` sets it to
 *                 loopback whenever the launch carries the mock service
 *                 verifier switch (core/service-identity.ts).
 *  - `loopback` — already loopback on every launch, mock or not; `by` says what
 *                 pins it (the launch line, the launch env, the repo's own dev
 *                 script, or the dev server's default).
 */
export type ServiceBind = { kind: 'env'; key: string } | { kind: 'loopback'; by: string };

export interface MeshDef {
  id: MeshId;
  /** docker-compose container name (overridable via env in the runtime adapter). */
  container: string;
  port: number;
  /** Management/secondary port where one exists (e.g. rabbitmq mgmt 15672). */
  mgmtPort?: number;
  /** Shell command that returns 0 when the unit is ready. */
  readinessCmd: string;
  /**
   * Run `readinessCmd` via `sh -c` (default true). Set false for a unit whose
   * image has no `sh` (e.g. openfga's distroless image) — the command is then
   * split on whitespace and exec'd directly, so it must carry no shell
   * metacharacters (quoting, pipes, `&&`) to use this.
   */
  shell?: boolean;
  /** Max seconds to wait for readiness. */
  timeoutSec: number;
}

/**
 * An argument a job accepts after `--` on `ss stack run-job`. Anything not
 * listed is refused before the job starts.
 */
export interface JobArgDef {
  /** The flag as typed, e.g. `--orphan-since`. */
  flag: string;
  /** Present ⇒ the flag takes one value matching `pattern` (a whole-string regex source). */
  value?: { pattern: string; hint: string };
  description: string;
}

/**
 * A JOB: work a service does NOT as its long-running process but as a
 * short-lived task — deployed, a scheduled task started from the service's image
 * with a different command. `ss stack run-job` runs one once, in the foreground,
 * from the service's checkout, in the env the service's own process gets in that
 * slot (docs/jobs.md). Pure data; the logic lives in `core/jobs.ts`.
 */
export interface JobDef {
  /** Unique within its service, e.g. `attendance-sweep-plan`. */
  id: string;
  /** The service whose checkout, launch env and dependencies the job runs with. */
  service: ServiceId;
  description: string;
  /**
   * argv, run from the service's checkout dir (`<repo root>/<subpath>`) with no
   * shell. Mirrors the deployed task's command, relative to the service dir.
   */
  command: readonly string[];
  /** Arguments the caller may append after `--`. Absent ⇒ none. */
  args?: readonly JobArgDef[];
  /**
   * Env set ON TOP of the service's resolved launch env (`${TOKEN}` templates are
   * expanded like `ServiceDef.launch.env`). Keep it to what the job cannot run
   * without; everything else is the service's own env.
   */
  env?: Readonly<Record<string, string>>;
  /**
   * Names of optional switches the job reads. `ss` never sets them: a caller
   * exports one in their shell (the job inherits the shell env, as a service
   * does). Listed so `jobs` and `--dry-run` can show them.
   */
  switches?: readonly string[];
  /** Files (relative to the service dir) that must exist — typically the built entrypoint. */
  requires?: readonly string[];
  /**
   * Services that must ALSO answer before the job starts, beyond its own service
   * and what that depends on — e.g. the consumer of what the job emits. Their
   * dependencies are included.
   */
  alsoNeeds?: readonly ServiceId[];
  /**
   * `off` ⇒ the job runs WITHOUT the mock service identity: the switch and the
   * bind key are both set EMPTY in its env, whatever the slot gives the service.
   * For a job whose own guard needs a variable that a service's mock gate reads
   * as "deployed" (the gate then refuses to load the process). The only value is
   * `off`: a job can drop the mock, never ask for it.
   */
  serviceIdentity?: 'off';
  /** How the deployed task is scheduled, in words (shown by `ss stack jobs`). */
  schedule?: string;
}

export interface Manifest {
  services: Readonly<Record<ServiceId, ServiceDef>>;
  databases: Readonly<Record<DbId, DatabaseDef>>;
  mesh: Readonly<Record<MeshId, MeshDef>>;
  /** Jobs (docs/jobs.md). Optional so a hand-built manifest need not carry any. */
  jobs?: readonly JobDef[];
}
