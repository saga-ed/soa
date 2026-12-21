/**
 * Canonical seed contract (plan §4.1, saga-ed/soa#214).
 *
 * There is exactly ONE `SeedStep` and ONE `SeedPlan` for the whole CLI. The
 * flow layer's `SeedSelection` *composes into* this contract (`composeSeedPlan`)
 * rather than defining a parallel shape.
 *
 * This module is PURE: types only, zero IO. `ServiceId`/`DbId` are imported from
 * the manifest (the single source of truth) — never redeclared here. Connection
 * data (`DATABASE_URL`, owner role/pw, `POSTGRES_*`) is DERIVED from the
 * manifest's `DatabaseDef` in `profiles.ts`, not hardcoded in this contract.
 */

import type { DbId, ServiceId } from '../manifest/index.js';
import type { SeedScenarioName, SystemSeedDataset } from './datasets.js';

/**
 * Per-system seed override (plan §4.1 / §5, M5). Seeds ONE system's steps at a
 * (possibly heavier) profile, unioned on top of the base `profile`. Lets a
 * single flow seed e.g. `sessions-api` + `programs-api` at `full` while the rest
 * stay at `roster`, without dragging the whole stack to `full`. Additive only —
 * use `only`/`exclude` to NARROW which systems/steps run.
 */
export interface SystemSeedOverride {
  system: ServiceId;
  profile: SeedProfile;
}

/** Base seed profiles (plan §4.1). `roster` is minimal; `full` adds programs+content. */
export type SeedProfile = 'roster' | 'full';

/** Orthogonal add-ons layered on top of a profile (plan §4.1). */
export type SeedAddOn = 'playback' | 'qtf' | 'authz' | 'wootmath';

/**
 * How a seed step's environment is supplied.
 *  - `dotenv`       — load the owning repo's dotenv file (e.g. `.env.local`), the
 *                     pattern iam's `db:seed` uses to pick up PII_DEK/HMAC keys.
 *  - `inline`       — a single explicit override (typically `DATABASE_URL`),
 *                     forcing the mesh :5432 connection (programs/sessions/content).
 *  - `inline-multi` — the multi-var `POSTGRES_*` set the playback apps read
 *                     (host/port/database/username/password/instance).
 *
 *  - `service-launch` — the env `service`'s own process gets in THIS slot (the
 *                     same resolution a launch uses: the slot's database, broker
 *                     and peer URLs), with `vars` on top. For a step that runs one
 *                     of the service's own entrypoints against the slot.
 *
 * `inline` and `inline-multi` are structurally identical (a var bag) but kept as
 * distinct kinds so the runtime adapter and `--dry-run` output can render the
 * two up.sh seeding idioms faithfully.
 */
export type SeedEnv =
  | { kind: 'dotenv'; dotenvPath: string }
  | { kind: 'inline'; vars: Record<string, string> }
  | { kind: 'inline-multi'; vars: Record<string, string> }
  | { kind: 'service-launch'; service: ServiceId; vars: Record<string, string> };

/**
 * One canonical seed step. Mirrors a single `seed_*` function in up.sh
 * (`~1610-1714`). `databases` gates the snapshot-skip; `requiresServiceUp`
 * partitions offline vs online (post-launch) execution.
 */
export interface SeedStep {
  /** e.g. 'iam' | 'programs' | 'sessions' | 'qtf-demo'. Registry keys are `SeedStepRef`; nested optional substeps use free-form ids. */
  id: string;
  /** Owning service — gates partial-stack drop + snapshot-skip. */
  service: ServiceId;
  /** DBs this step writes; gates the snapshot-skip (see `composeSeedPlan`). */
  databases: DbId[];
  /** Repo-relative working dir (joined to the owning repo root at launch). */
  cwd: string;
  /**
   * The service whose REPO `cwd` is relative to, when that is not the owner's —
   * a step owned by one service (its read model is what gets hydrated) that runs
   * another service's entrypoint from that service's checkout.
   */
  cwdService?: ServiceId;
  /** Command argv (e.g. `['pnpm', 'db:seed']`). */
  command: string[];
  /**
   * M8 R5 — optional stdin redirection (the `< file` up.sh idiom `command:string[]`
   * can't express). A path resolved relative to the step's resolved cwd (or absolute)
   * that the seed runner pipes to the child's stdin. Models the coach curriculum
   * `mongoimport … < content_coach.json` (up.sh:1789-1794) and the playback
   * `psql < local-bootstrap.sql` (up.sh:941-942). `${TOKEN}`s in the path are
   * expanded like `command`/`env`. Absent ⇒ the child inherits the parent stdin.
   */
  stdinFile?: string;
  /** How the step's env is supplied (connection data derived from the manifest). */
  env: SeedEnv;
  /** Non-empty ⇒ the step is `online` (deferred until these services are up). */
  requiresServiceUp: ServiceId[];
  /**
   * Files (relative to the step's resolved cwd) the step cannot run without —
   * typically a built entrypoint. When one is absent the step is SKIPPED with a
   * message (`script-absent`), never failed: a slot may run the service from a
   * checkout that predates the script.
   */
  requiresFiles?: string[];
  /** Self-guarding tail steps (content's demo-polls / legacy-poll), always `failureMode:'warn'`. */
  optionalSteps?: SeedStep[];
  /** `fatal` aborts the seed run; `warn` logs and continues. */
  failureMode: 'fatal' | 'warn';
}

/** Why a selected step was dropped from the plan. */
export interface SkipNote {
  /** The dropped step's id. */
  id: string;
  service: ServiceId;
  /**
   *  - `service-inactive` — the service is not in the active (closure) stack.
   *  - `service-restored` — the service was fully restored from a snapshot
   *                         (all its DBs), so scratch `db:seed` would clash.
   *  - `script-absent`    — a file the step needs is not in the checkout (found
   *                         when the step was about to run, not at plan time).
   */
  reason: 'service-inactive' | 'service-restored' | 'script-absent';
  /** Human-readable detail for `--dry-run` / `emit()`. */
  detail: string;
}

/** The composed seed plan: offline (pre-launch) + online (post-launch) batches + skips. */
export interface SeedPlan {
  offline: SeedStep[];
  online: SeedStep[];
  skipped: SkipNote[];
}

/**
 * Per-flow / per-command seed request. Composes into a `SeedPlan` via
 * `composeSeedPlan`. `flows.json` authors supply this (validated by the zod
 * `seedSelectionSchema` in `core/flow/types.ts`).
 */
export interface SeedSelection {
  /** Base profile applied to EVERY active system unless overridden per-system. */
  profile: SeedProfile;
  /** Whether the runner should `reset` before seeding (runner concern; carried for the flow contract). */
  reset?: boolean;
  /** Orthogonal add-ons (`--add playback,qtf`). */
  addOns?: SeedAddOn[];
  /**
   * Per-system profile overrides (plan §4.1 / §5, M5): seed THESE systems at a
   * heavier profile, unioned on top of the base `profile`. Absent ⇒ the single
   * global `profile` governs every system (the M4 shape — unchanged for M4
   * callers). This is the "which systems seed at which profile" knob a flow's
   * `seed` block authors; `only`/`exclude` still narrow the result.
   */
  perSystem?: SystemSeedOverride[];
  /** Restrict to steps whose service is in this set (`stack seed --only <svc,…>`). */
  only?: ServiceId[];
  /** Drop these step ids (`stack seed --exclude <id,…>`). */
  exclude?: string[];
  /**
   * Named cross-system SCENARIO (#221 multi-seed): expands to a coherent
   * per-system dataset map (see `SEED_SCENARIOS`) so a coupled dataset (the
   * scheduling/programs/sessions triad) cannot be half-selected. Merges with
   * `datasets`; a conflicting entry for the same system is a compose error.
   */
  scenario?: SeedScenarioName;
  /**
   * Per-system named datasets (#221 multi-seed): the IDENTITY axis, orthogonal
   * to `profile`/`perSystem` (quantity). Never changes WHICH steps are selected —
   * each selected step whose service is named here is emitted as a compose-time
   * clone with `SEED_DATASET=<name>` in its env, and the owning repo's single
   * `db:seed` branches on it (the `SEED_DEMO_ONLY` house pattern).
   */
  datasets?: SystemSeedDataset[];
}
