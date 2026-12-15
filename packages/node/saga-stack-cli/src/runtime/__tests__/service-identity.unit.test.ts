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
    const [check] = await checkLinks(fetchFn, [{ caller: 'ads-adm-api', callee: 'iam-api' }], baseUrl);
    expect(check).toMatchObject({ verdict: 'skip' });
    expect(check!.detail).toContain('no mock verifier yet');
    // …nor a binder with no read-only service-only call.
    const [chat] = await checkLinks(fetchFn, [{ caller: 'connect-api', callee: 'chat-api' }], baseUrl);
    expect(chat).toMatchObject({ verdict: 'skip' });
    expect(chat!.detail).toContain('not probed: no read-only service-only call');
  });

  it('sessions-api: three GETs on the identity-only read; a mock-bound callee passes, a pre-mock one is skipped', async () => {
    const calls: Record<string, string>[] = [];
    const mock: IdentityFetch = async (url, headers) => {
      calls.push(headers);
      expect(url).toMatch(/^http:\/\/localhost\/sessions-api\/trpc\/sessions\.service\.orgsByIds\?input=/);
      return headers['x-service-token'] === 'ads-adm-api' ? 200 : 401;
    };
    const link = [{ caller: 'ads-adm-api', callee: 'sessions-api' }] as const;
    expect((await checkLinks(mock, link, baseUrl))[0]).toMatchObject({ verdict: 'pass' });
    expect(calls).toEqual([{ 'x-service-token': 'ads-adm-api' }, {}, { 'x-service-token': 'ss.not-a-client-id' }]);
    // No read-secret header is ever sent: the probe isolates the identity check.
    for (const h of calls) expect(Object.keys(h).filter((k) => k !== 'x-service-token')).toEqual([]);

    // A checkout from before the mock trusts whatever the header says.
    const premock: IdentityFetch = async (_url, headers) => (headers['x-service-token'] ? 200 : 401);
    const [skipped] = await checkLinks(premock, link, baseUrl);
    expect(skipped).toMatchObject({ verdict: 'skip' });
    expect(skipped!.detail).toContain('no mock verifier in the callee');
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
    expect((await probe('scheduling-api', 3008)).verdict).toBe('unchecked');
    expect((await probe('iam-api', 3010)).verdict).toBe('unchecked');
    // chat-api binds the mock but has no read-only service-only call: said, not guessed.
    const chat = await probe('chat-api', 6303);
    expect(chat.verdict).toBe('unchecked');
    expect(chat.detail).toContain('no read-only service-only call');
    expect(called).toBe(0);
  });

  it('a pre-mock checkout (sessions-api, ads-adm-api) is told apart from a mock that ignores its bind', async () => {
    const tokens: string[] = [];
    const answering = (malformed: number) =>
      makeMockExposureProbe(async (_url, headers) => {
        tokens.push(headers['x-service-token'] as string);
        return headers['x-service-token'] === 'ss.not-a-client-id' ? malformed : 200;
      }, () => ['192.0.2.10']);
    // Trusts anything: the checkout has no mock. Skipped, never stopped.
    expect((await answering(200)('sessions-api', 3007)).verdict).toBe('pre-mock');
    expect(tokens).toEqual(['ads-adm-api', 'ss.not-a-client-id']);
    expect((await answering(200)('ads-adm-api', 5005)).verdict).toBe('pre-mock');
    // Refuses the malformed value: that IS a mock, listening where it must not.
    expect((await answering(401)('sessions-api', 3007)).verdict).toBe('exposed');

    // Refused or unreachable on the first question: no second request is made.
    tokens.length = 0;
    const refusing = makeMockExposureProbe(async (_url, headers) => { tokens.push(headers['x-service-token'] as string); return 401; }, () => ['192.0.2.10']);
    expect((await refusing('sessions-api', 3007)).verdict).toBe('no-mock');
    expect(tokens).toEqual(['ads-adm-api']);
  });

  it('an allow-listed probe (sis-api, transcripts-api, insights-api): 403 beyond loopback is exposure, 401 is no mock', async () => {
    const at = (status: number) => makeMockExposureProbe(async () => status, () => ['192.0.2.10']);
    for (const [id, port] of [['sis-api', 3100], ['transcripts-api', 6302], ['insights-api', 6301]] as const) {
      expect((await at(403)(id, port)).verdict, id).toBe('exposed');
      expect((await at(401)(id, port)).verdict, id).toBe('no-mock');
    }
    const urls: string[] = [];
    const probe = makeMockExposureProbe(async (url) => { urls.push(url.split('?')[0] as string); return 401; }, () => ['192.0.2.10']);
    await probe('transcripts-api', 6302);
    await probe('insights-api', 6301);
    await probe('sis-api', 3100);
    expect(urls).toEqual([
      'http://192.0.2.10:6302/transcripts/v1/trpc/sessionMetrics.bySessions',
      'http://192.0.2.10:6301/insights/v1/trpc/insights.getSessionSummary',
      'http://192.0.2.10:3100/trpc/portability.describe',
    ]);
  });

  it('ownNonLoopbackHosts lists no loopback or link-local address', () => {
    for (const host of ownNonLoopbackHosts()) {
      expect(host).not.toMatch(/^127\./);
      expect(host.toLowerCase()).not.toMatch(/^\[(::1|fe80:)/);
    }
  });
});
