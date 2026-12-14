/** The per-link check's HTTP half (soa#605), against a fake fetch. */

import { describe, expect, it } from 'vitest';
import { checkLinks } from '../service-identity.js';
import type { IdentityFetch } from '../service-identity.js';

const baseUrl = (id: string): string => `http://localhost/${id}`;

describe('checkLinks', () => {
  it('probes a mock-binding callee twice: the caller’s bare name, then no header', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchFn: IdentityFetch = async (url, headers) => {
      calls.push({ url, headers });
      return headers['x-service-token'] === 'ads-adm-api' ? 200 : 401;
    };
    const checks = await checkLinks(fetchFn, [{ caller: 'ads-adm-api', callee: 'programs-api' }], baseUrl);

    expect(checks).toEqual([
      {
        caller: 'ads-adm-api',
        callee: 'programs-api',
        verdict: 'pass',
        detail: 'programs.listByOrganization: HTTP 200; no header refused',
      },
    ]);
    expect(calls.map((c) => c.headers)).toEqual([{ 'x-service-token': 'ads-adm-api' }, {}]);
    for (const c of calls) expect(c.url).toMatch(/^http:\/\/localhost\/programs-api\/trpc\/programs\.listByOrganization\?input=/);
  });

  it('never probes a callee without a mock verifier — it is reported as skipped, with the reason', async () => {
    const fetchFn: IdentityFetch = async () => {
      throw new Error('must not be called');
    };
    const [check] = await checkLinks(fetchFn, [{ caller: 'ads-adm-api', callee: 'sessions-api' }], baseUrl);
    expect(check).toMatchObject({ verdict: 'skip' });
    expect(check!.detail).toContain('no mock verifier yet');
  });

  it('a failed connection is "unreachable", not a thrown error', async () => {
    const fetchFn: IdentityFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const [check] = await checkLinks(fetchFn, [{ caller: 'ads-adm-api', callee: 'authz-api' }], baseUrl);
    expect(check).toMatchObject({ verdict: 'fail', detail: 'authz.valuesAt: callee unreachable' });
  });
});
