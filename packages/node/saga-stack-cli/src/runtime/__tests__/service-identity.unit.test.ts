/** The per-link check's HTTP half (soa#605), against a fake fetch. */

import { describe, expect, it } from 'vitest';
import { checkLinks, makeMockExposureProbe, ownNonLoopbackHosts } from '../service-identity.js';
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

describe('makeMockExposureProbe — the service-only probe on this machine’s own non-loopback addresses', () => {
  it('asks every own address with a real caller’s bare name, and reports loopback-only when none answers', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const probe = makeMockExposureProbe(
      async (url, headers) => {
        calls.push({ url, headers });
        throw new Error('ECONNREFUSED');
      },
      () => ['192.0.2.10', '[2001:db8::1]'],
    );
    expect((await probe('programs-api', 3006)).verdict).toBe('loopback-only');
    expect(calls.map((c) => c.url.split('?')[0])).toEqual([
      'http://192.0.2.10:3006/trpc/programs.listByOrganization',
      'http://[2001:db8::1]:3006/trpc/programs.listByOrganization',
    ]);
    for (const c of calls) expect(c.headers).toEqual({ 'x-service-token': 'ads-adm-api' });
  });

  it('exposed when the service answers there; no-mock when it refuses; unchecked with no address', async () => {
    const at = (status: number, hosts: string[] = ['192.0.2.10']) => makeMockExposureProbe(async () => status, () => hosts);
    expect((await at(200)('authz-api', 3200)).verdict).toBe('exposed');
    expect((await at(401)('authz-api', 3200)).verdict).toBe('no-mock');
    expect((await at(200, [])('authz-api', 3200)).verdict).toBe('unchecked');
  });

  it('never probes a service that binds no mock', async () => {
    let called = 0;
    const probe = makeMockExposureProbe(async () => { called += 1; return 200; }, () => ['192.0.2.10']);
    expect((await probe('sessions-api', 3007)).verdict).toBe('unchecked');
    expect((await probe('iam-api', 3010)).verdict).toBe('unchecked');
    expect(called).toBe(0);
  });

  it('ownNonLoopbackHosts lists no loopback or link-local address', () => {
    for (const host of ownNonLoopbackHosts()) {
      expect(host).not.toMatch(/^127\./);
      expect(host.toLowerCase()).not.toMatch(/^\[(::1|fe80:)/);
    }
  });
});
