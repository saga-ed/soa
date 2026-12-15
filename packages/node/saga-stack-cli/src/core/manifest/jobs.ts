/**
 * The job manifest (soa#605) — PURE data, today's one source of jobs.
 *
 * A job is work a service does as a short-lived task instead of in its
 * long-running process. Deployed, each of these is a scheduled task started from
 * the service's own image with a different command; here it is the same
 * entrypoint run from the service's checkout (docs/jobs.md).
 *
 * Add a job ONLY when its entrypoint, arguments and switches are certain from
 * the owning repo's default branch — name the files you read in the comment.
 * `core/jobs.ts` consumes a `JobSource`, so a composed mesh manifest can supply
 * the list later without touching the callers.
 */

import type { JobDef } from './types.js';

/**
 * ads-adm-api's attendance sweep. Read from student-data-system main:
 *  - `apps/node/ads-adm-api/src/bin/attendance-sweep.ts` — the entrypoint. Exit
 *    0 = done or skipped, 1 = failed, 2 = bad usage. It returns before touching
 *    anything unless `ADS_ADM_ATTENDANCE_SWEEP_ENABLED` is `true`.
 *  - `apps/node/ads-adm-api/src/bin/attendance-sweep-args.ts` — `--mode
 *    plan|sweep|audit`; `--orphan-since YYYY-MM-DD` with `--mode sweep` only.
 *  - `infra/ads-adm-api/attendance-sweep-schedule-template.yaml` — the deployed
 *    task: `node apps/node/ads-adm-api/dist/bin/attendance-sweep.js --mode <mode>`
 *    from the image root, one schedule per mode.
 *  - `apps/node/ads-adm-api/tsup.config.ts` — every `src/**` file is a build
 *    entry, so the service's own `pnpm dev` / `pnpm build` produces
 *    `dist/bin/attendance-sweep.js`.
 *
 * It reads sessions-api's lifecycle surface with the slot's sessions read
 * secret (`SESSIONS_READ_SECRET`, core/sessions-read-secret.ts), which the
 * service's launch env already carries; nothing here names it.
 */
const SWEEP_ENTRY = 'dist/bin/attendance-sweep.js';

/** Off unless exported in the caller's shell — each is a rollout switch of the sweep. */
const SWEEP_SWITCHES = [
  'ADS_ADM_SWEEP_OUTCOMES_ENABLED',
  'ADS_ADM_SWEEP_SETTLED_FIGURES_ENABLED',
  'ADS_ADM_SWEEP_ROW_WRITES_ENABLED',
  'ADS_ADM_SWEEP_ROW_WRITES_FROM',
  'ADS_ADM_SWEEP_REPLAN_GUARD_ENABLED',
  'ADS_ADM_PAGE_READ_NO_WRITE_ENABLED',
] as const;

function sweep(id: string, mode: 'plan' | 'sweep' | 'audit', description: string, schedule: string): JobDef {
  return {
    id,
    service: 'ads-adm-api',
    description,
    command: ['node', SWEEP_ENTRY, '--mode', mode],
    // The job is dark without it: the entrypoint logs "skipped" and exits 0.
    env: { ADS_ADM_ATTENDANCE_SWEEP_ENABLED: 'true' },
    switches: SWEEP_SWITCHES,
    requires: [SWEEP_ENTRY],
    schedule,
  };
}

/**
 * programs-api's two snapshot backfills — what warms authz-api's PROGRAMS
 * projection. Read from program-hub main:
 *  - `apps/node/programs-api/src/prisma/backfill-scope-edges-cli.ts` — re-emits a
 *    scope-edge snapshot per live program / period / pod through the service's
 *    outbox. Report-only unless `BACKFILL_APPLY=true`. Snapshot events only (no
 *    created/updated re-emit), so a repeat run is safe.
 *  - `apps/node/programs-api/src/prisma/backfill-school-mapping-snapshot-cli.ts` —
 *    emits the program-to-school bindings as one snapshot plus its completion
 *    marker. Report-only unless `BACKFILL_APPLY=true`; an apply also needs
 *    `--consumer-ready` (the consumer must already be bound) and an explicitly
 *    non-production `EXEC_ENV`; `--allow-empty` lets a slot with no bindings
 *    complete (the snapshot then says, truthfully, that there are none).
 *  - `apps/node/programs-api/package.json` — `backfill:scope-edges`,
 *    `backfill:school-mapping-snapshot`: `node dist/prisma/<name>-cli.js`.
 *  - `apps/node/programs-api/tsup.config.ts` — every `src/**` file is a build
 *    entry, so the service's own `pnpm dev` produces both.
 *
 * Why they exist here: the programs seed writes rows straight to the database
 * and emits nothing, so in a freshly seeded slot authz-api has projected no
 * program scope and answers program-scoped checks with a deny. Both write only
 * to programs-api's OWN outbox in the SLOT's programs database (the service's
 * launch env carries that slot's `DATABASE_URL`); its running relay publishes
 * and authz-api consumes. Hence "consumer ready": authz-api must be up first.
 *
 * `core/seed/profiles.ts` runs the same two commands as the online seed steps
 * of the same names.
 */
const BACKFILL_ENV = { BACKFILL_APPLY: 'true', EXEC_ENV: 'development' } as const;

function programsBackfill(id: string, entry: string, extraArgs: readonly string[], description: string): JobDef {
  return {
    id,
    service: 'programs-api',
    description,
    command: ['node', entry, ...extraArgs],
    env: BACKFILL_ENV,
    // The snapshot is lost if authz-api's queue is not bound yet: it must be up.
    alsoNeeds: ['authz-api'],
    // `EXEC_ENV` (which the school-mapping apply demands, explicitly non-production)
    // is a deployed-environment marker to programs-api's mock gate: with the mock
    // switch beside it the entrypoint refuses to load. The backfill serves nothing
    // and verifies no caller, so it runs without the mock.
    serviceIdentity: 'off',
    requires: [entry],
    schedule: 'deployed: run once by an operator, never on a schedule',
  };
}

/** The two backfills, in the order they run. Also the online seed steps (core/seed/profiles.ts). */
export const PROGRAMS_PROJECTION_BACKFILLS: readonly JobDef[] = [
  programsBackfill(
    'scope-edges-backfill',
    'dist/prisma/backfill-scope-edges-cli.js',
    [],
    "Warm authz-api's programs projection, part 1: re-emit the scope-edge snapshot of every live program, period and pod. Needs authz-api up. Safe to repeat.",
  ),
  programsBackfill(
    'school-mapping-snapshot',
    'dist/prisma/backfill-school-mapping-snapshot-cli.js',
    ['--consumer-ready', '--allow-empty'],
    "Warm authz-api's programs projection, part 2: emit the program-to-school bindings as one snapshot. Needs authz-api up. Safe to repeat.",
  ),
];

export const JOBS: readonly JobDef[] = [
  sweep(
    'attendance-sweep-plan',
    'plan',
    'Attendance sweep, plan pass: plans the session ledger for today and tomorrow.',
    'deployed: a few times before the school day',
  ),
  {
    ...sweep(
      'attendance-sweep',
      'sweep',
      'Attendance sweep, sweep pass: re-plans what changed and reconciles closed sessions against sessions-api.',
      'deployed: every 15 minutes',
    ),
    args: [
      {
        flag: '--orphan-since',
        value: { pattern: '\\d{4}-\\d{2}-\\d{2}', hint: 'YYYY-MM-DD' },
        description: 'one manual run whose orphan check looks back to this date (never on the schedule)',
      },
    ],
  },
  sweep(
    'attendance-sweep-audit',
    'audit',
    'Attendance sweep, audit pass: the rolling recheck of recent days.',
    'deployed: nightly',
  ),
  ...PROGRAMS_PROJECTION_BACKFILLS,
];
