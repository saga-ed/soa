import type { ReadinessRouter } from '../readiness.js';
import { buildIdentity } from '../health.js';
import type { DeepReadiness, DetailLevel } from './types.js';

/** `?strict=1`. Reads `url` so it works on any Node-style request. */
function isStrict(req: unknown): boolean {
  const url = (req as { url?: unknown } | null | undefined)?.url;
  if (typeof url !== 'string' || !url.includes('?')) return false;
  return new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('strict') === '1';
}

/**
 * Mounts /health/live (always 200), /health/ready (TG, cache only) and /health/deep (smoke, probes).
 * Framework-free: any router with `get(path, handler)` and a `res.status(n).json(b)` response works
 * (Express, and the other shapes mountReadinessRoutes accepts). Mount BEFORE any auth perimeter.
 */
export function mountDeepReadiness(app: ReadinessRouter, dr: DeepReadiness): void {
  // A throwing authorizer (sync or async) must downgrade to public, never fail /health/ready.
  const levelOf = async (req: unknown): Promise<DetailLevel> => {
    try {
      return (await dr.authorizeInternal(req)) ? 'internal' : 'public';
    } catch {
      return 'public';
    }
  };

  app.get('/health/live', (_req, res) => {
    res.json({ status: 'ok', ...buildIdentity(undefined, dr.identity) });
  });

  app.get('/health/ready', async (req, res) => {
    try {
      const r = dr.report(await levelOf(req));
      res.status(r.httpStatus).json(r);
    } catch {
      res.status(503).json({ schema: 'saga.readiness/v1', verdict: 'not_ready', httpStatus: 503 });
    }
  });

  app.get('/health/deep', async (req, res) => {
    try {
      const r = await dr.deepReport(await levelOf(req), { strict: isStrict(req) });
      res.status(r.httpStatus).json(r);
    } catch {
      res.status(503).json({ schema: 'saga.readiness/v1', verdict: 'not_ready', httpStatus: 503 });
    }
  });
}
