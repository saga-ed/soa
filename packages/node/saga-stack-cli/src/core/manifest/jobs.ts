/**
 * The job manifest (soa#605) — PURE data, today's one source of jobs.
 *
 * A job is work a service does as a short-lived task instead of in its
 * long-running process: here, the service's own entrypoint run from its
 * checkout (docs/jobs.md).
 *
 * Add a job ONLY when its entrypoint and arguments are certain from the owning
 * repo's default branch.
 * `core/jobs.ts` consumes a `JobSource`, so a composed mesh manifest can supply
 * the list later without touching the callers.
 */

import type { JobDef } from './types.js';

/**
 * ads-adm-api's attendance sweep: one built entrypoint, run with `--mode
 * plan|sweep|audit` from the service's directory (exit 0 done or skipped, 1
 * failed, 2 bad usage). It does nothing unless its enable setting is `true`.
 * It reads sessions-api with the slot's sessions read secret, which the
 * service's launch env already carries; nothing here names it.
 */
const SWEEP_ENTRY = 'dist/bin/attendance-sweep.js';

function sweep(id: string, mode: 'plan' | 'sweep' | 'audit', description: string): JobDef {
  return {
    id,
    service: 'ads-adm-api',
    description,
    command: ['node', SWEEP_ENTRY, '--mode', mode],
    // The job is dark without it: the entrypoint logs "skipped" and exits 0.
    env: { ADS_ADM_ATTENDANCE_SWEEP_ENABLED: 'true' },
    requires: [SWEEP_ENTRY],
  };
}

/**
 * programs-api's two snapshot backfills — what warms authz-api's PROGRAMS
 * projection. Each is a built CLI of the service, run from its directory:
 *  - the scope-edge backfill re-emits a snapshot per live program / period /
 *    pod through the service's outbox; snapshot events only, so a repeat run is
 *    safe;
 *  - the school-mapping snapshot emits the program-to-school bindings as one
 *    snapshot plus its completion marker; `--consumer-ready` (the consumer must
 *    already be bound) and `--allow-empty` (a slot with no bindings completes).
 * Both are report-only unless told to apply, and the apply needs an explicitly
 * non-production environment.
 *
 * Why they exist here: the programs seed writes rows straight to the database
 * and emits nothing, so in a freshly seeded slot authz-api has projected no
 * program scope and answers program-scoped checks with a deny. Both write only
 * to programs-api's OWN outbox in the SLOT's programs database (the service's
 * launch env carries that slot's database); its running relay publishes and
 * authz-api consumes. Hence "consumer ready": authz-api must be up first.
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
  ),
  {
    ...sweep(
      'attendance-sweep',
      'sweep',
      'Attendance sweep, sweep pass: re-plans what changed and reconciles closed sessions against sessions-api.',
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
  ),
  ...PROGRAMS_PROJECTION_BACKFILLS,
];
