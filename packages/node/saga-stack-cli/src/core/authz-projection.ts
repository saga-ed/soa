/**
 * Is authz-api's PROGRAMS projection warm in a slot? — PURE.
 *
 * authz-api answers program-scoped checks from a read model it builds out of
 * programs-api's events. Until the first of those is projected it answers a
 * deny ('authz_unavailable') rather than serve from an empty model. A seed that
 * writes programs rows straight to the database emits nothing, so a freshly
 * seeded slot is cold until programs-api's snapshot backfills run (the online
 * seed steps `programs-scope-edges-backfill` / `programs-school-mapping-snapshot`;
 * by hand, the two `programs-api` jobs — manifest/jobs.ts).
 *
 * What is read: authz-api's unauthenticated `GET /health/details`, whose
 * `projection.warmedAt` maps each consumer to the time it first applied an
 * event (null until then). Nothing is written and no identity is presented.
 */

/** authz-api's consumer of programs-api's events — the key under `projection.warmedAt`. */
export const PROGRAMS_PROJECTION_CONSUMER = 'authz-api.programs-projection';

export type ProjectionState =
  /** The consumer has applied at least one event. */
  | 'warm'
  /** authz-api reports warmth, and this consumer has applied nothing yet. */
  | 'cold'
  /** authz-api did not answer, or its checkout does not report projection warmth. */
  | 'unknown';

export interface ProjectionCheck {
  consumer: string;
  state: ProjectionState;
  /** ISO time the consumer first applied an event; null unless warm. */
  warmedAt: string | null;
  detail: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The two commands that warm it by hand, for a slot. */
export function warmUpCommands(slot: number): string[] {
  const at = slot > 0 ? ` --slot ${slot}` : '';
  return [
    `ss stack run-job programs-api scope-edges-backfill${at}`,
    `ss stack run-job programs-api school-mapping-snapshot${at}`,
  ];
}

/**
 * Judge authz-api's `/health/details` body (parsed JSON, or null when the
 * request failed). Never throws: anything unexpected is `unknown`, with why.
 */
export function judgeProgramsProjection(body: unknown, slot = 0): ProjectionCheck {
  const consumer = PROGRAMS_PROJECTION_CONSUMER;
  const unknown = (detail: string): ProjectionCheck => ({ consumer, state: 'unknown', warmedAt: null, detail });
  if (body === null || body === undefined) return unknown('authz-api did not answer /health/details');
  const projection = isRecord(body) ? body.projection : undefined;
  if (!isRecord(projection) || !isRecord(projection.warmedAt)) {
    // An older checkout, or the stats read failed on its side: nothing to judge.
    return unknown('authz-api does not report projection warmth here (its checkout predates it, or its stats read failed)');
  }
  const at = projection.warmedAt[consumer];
  if (typeof at === 'string' && at !== '') {
    return { consumer, state: 'warm', warmedAt: at, detail: `warm since ${at}` };
  }
  return {
    consumer,
    state: 'cold',
    warmedAt: null,
    detail:
      "COLD — authz-api has projected nothing from programs-api, so program-scoped checks are denied ('authz_unavailable'). " +
      `Warm it: ${warmUpCommands(slot).join(' && ')}`,
  };
}
