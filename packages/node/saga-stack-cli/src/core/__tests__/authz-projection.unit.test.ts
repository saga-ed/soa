/** Is authz-api's programs projection warm — the pure judgement over `/health/details`. */

import { describe, expect, it } from 'vitest';
import { PROGRAMS_PROJECTION_CONSUMER, judgeProgramsProjection, warmUpCommands } from '../authz-projection.js';

const body = (warmedAt: unknown): unknown => ({ status: 'healthy', projection: { ready: true, warmedAt } });

describe('judgeProgramsProjection', () => {
  it('warm when the programs consumer has a warmed-at time', () => {
    const check = judgeProgramsProjection(
      body({ 'authz-api.iam-projection': '2026-12-01T00:00:00.000Z', [PROGRAMS_PROJECTION_CONSUMER]: '2026-12-14T10:00:00.000Z' }),
    );
    expect(check).toEqual({
      consumer: 'authz-api.programs-projection',
      state: 'warm',
      warmedAt: '2026-12-14T10:00:00.000Z',
      detail: 'warm since 2026-12-14T10:00:00.000Z',
    });
  });

  it('cold when authz-api reports warmth and the programs consumer has none — the iam one being warm does not count', () => {
    for (const warmedAt of [{ 'authz-api.iam-projection': '2026-12-01T00:00:00.000Z' }, { [PROGRAMS_PROJECTION_CONSUMER]: null }, {}]) {
      const check = judgeProgramsProjection(body(warmedAt), 8);
      expect(check.state).toBe('cold');
      expect(check.warmedAt).toBeNull();
      expect(check.detail).toContain("denied ('authz_unavailable')");
      // The fix is named, for THIS slot.
      expect(check.detail).toContain('ss stack run-job programs-api scope-edges-backfill --slot 8');
      expect(check.detail).toContain('ss stack run-job programs-api school-mapping-snapshot --slot 8');
    }
  });

  it('unknown — never cold, never a throw — when there is nothing to judge', () => {
    expect(judgeProgramsProjection(null).detail).toBe('authz-api did not answer /health/details');
    for (const b of [undefined, 'ok', 42, [], {}, { projection: null }, { projection: {} }, { projection: { warmedAt: 'x' } }, { projection: { statsError: 'stats_unavailable' } }]) {
      const check = judgeProgramsProjection(b);
      expect(check.state, JSON.stringify(b)).toBe('unknown');
      expect(check.warmedAt).toBeNull();
    }
    expect(judgeProgramsProjection({ projection: {} }).detail).toContain('does not report projection warmth');
  });

  it('the warm-up commands are the two programs-api jobs, slot-aware', () => {
    expect(warmUpCommands(0)).toEqual([
      'ss stack run-job programs-api scope-edges-backfill',
      'ss stack run-job programs-api school-mapping-snapshot',
    ]);
    expect(warmUpCommands(3)[1]).toBe('ss stack run-job programs-api school-mapping-snapshot --slot 3');
  });
});
