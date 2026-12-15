/**
 * Service identity in a slot (soa#605): the mock verifier switch `ss` sets, the
 * link list it derives from, the coverage of that list, and the verify verdict.
 * PURE — the real manifest, no IO.
 */

import { describe, expect, it } from 'vitest';
import { defaultLaunchContext, resolveLaunchEnv } from '../launch-plan.js';
import type { LaunchContextInputs } from '../launch-plan.js';
import { manifest } from '../manifest/index.js';
import type { Lane, Manifest, RepoKey, ServiceId } from '../manifest/index.js';
import {
  BIND_HOST_ENV_KEY,
  IDENTITY_TARGETS,
  LOOPBACK_HOST,
  MALFORMED_CLIENT_ID,
  VERIFY_CLIENT_ID,
  allowlistedCallers,
  judgeBinder,
  unlinkedBinders,
  mockBinders,
  SERVICE_IDENTITY_ENV_KEY,
  bindLine,
  bindReport,
  bindsMock,
  exposureRefusal,
  identityLaunchEnv,
  judgeExposure,
  mockBindProblem,
  plannedBinds,
  staticBindChecks,
  identityGaps,
  identityLinks,
  judgeLink,
  manifestLinkSource,
  serviceIdentityEnv,
  serviceIdentityMode,
} from '../service-identity.js';
import type { LinkSource } from '../service-identity.js';

const REPO_ROOTS = Object.fromEntries(
  ['SOA', ...new Set(Object.values(manifest.services).map((s) => s.repo))].map((repo) => [repo, `/w/${repo}`]),
) as Record<RepoKey, string>;
const ALL = Object.keys(manifest.services) as ServiceId[];
const ctx = (extra: Partial<LaunchContextInputs> = {}) =>
  defaultLaunchContext({ repoRoots: REPO_ROOTS, vendorDir: '/w/vendor', ...extra });

describe('the switch', () => {
  it('is mock on EVERY launched service, in the stack and sandbox lanes', () => {
    const lanes: [Lane, ReturnType<typeof ctx>][] = [
      ['stack', ctx()],
      ['sandbox', ctx({ sandbox: { name: 'sb' } })],
    ];
    for (const [lane, c] of lanes) {
      for (const id of ALL) expect(resolveLaunchEnv(id, lane, c)[SERVICE_IDENTITY_ENV_KEY], `${lane}/${id}`).toBe('mock');
    }
  });

  it('is forced EMPTY on every service once the stack is tunnelled, whatever the lane', () => {
    const tunnelled = ctx({ tunnel: { domain: 't.example' } });
    for (const lane of ['stack', 'tunnel'] as const) {
      for (const id of ALL) expect(resolveLaunchEnv(id, lane, tunnelled)[SERVICE_IDENTITY_ENV_KEY], `${lane}/${id}`).toBe('');
    }
    expect(serviceIdentityMode(true)).toBe('off');
    // Present-but-empty, not absent: the launcher layers this env over the parent
    // shell's, so an absent key would inherit an exported `mock`.
    expect(serviceIdentityEnv(true)).toEqual({ [SERVICE_IDENTITY_ENV_KEY]: '' });
  });

  it('no manifest entry sets the switch or turns a real verifier on', () => {
    for (const def of Object.values(manifest.services)) {
      expect(Object.keys(def.launch.env), def.id).not.toContain(SERVICE_IDENTITY_ENV_KEY);
      expect(Object.keys(def.launch.env), def.id).not.toContain('SVCCRED_ENABLED');
    }
  });

  it('every callee that binds the mock fingerprints the switch in its adopt contract', () => {
    // Otherwise `up --tunnel` would adopt a still-running mock-verifying process
    // behind a public name, and a process started before the switch existed
    // would be adopted and keep refusing every service-only call.
    const binders = mockBinders();
    expect([...binders].sort()).toEqual(ALL.filter(bindsMock).sort());
    // iam-api is the one callee of a service-identity link with no mock.
    expect((Object.keys(IDENTITY_TARGETS) as ServiceId[]).filter((id) => !bindsMock(id))).toEqual(['iam-api']);
    for (const id of binders) expect(manifest.services[id].adoptEnv, id).toContain(SERVICE_IDENTITY_ENV_KEY);
  });
});

describe('ads-adm-api dials its own slot’s authz-api', () => {
  it('AUTHZ_API_CLIENT_BASEURL is the slot origin (no /trpc) and is adoption-guarded', () => {
    expect(resolveLaunchEnv('ads-adm-api', 'stack', ctx()).AUTHZ_API_CLIENT_BASEURL).toBe('http://localhost:3200');
    const slot2 = ctx({ portOverrides: { 'authz-api': 3220 } });
    expect(resolveLaunchEnv('ads-adm-api', 'stack', slot2).AUTHZ_API_CLIENT_BASEURL).toBe('http://localhost:3220');
    expect(manifest.services['ads-adm-api'].adoptEnv).toContain('AUTHZ_API_CLIENT_BASEURL');
  });
});

describe('the link list', () => {
  const pairs = (within?: ServiceId[]) => identityLinks(manifestLinkSource(), within).map((l) => `${l.caller}->${l.callee}`);

  it('carries the ADM path’s service-identity calls', () => {
    expect(pairs()).toEqual(
      expect.arrayContaining([
        'ads-adm-api->programs-api',
        'ads-adm-api->authz-api',
        'ads-adm-api->sessions-api',
        'ads-adm-api->iam-api',
        'transcripts-api->sessions-api', // not a dependsOn edge — UNORDERED_LINKS
      ]),
    );
    // authz-api only relays the staff cookie to iam-api: not a service-identity link.
    expect(pairs()).not.toContain('authz-api->iam-api');
  });

  it('`within` keeps only links whose BOTH ends are in the set', () => {
    expect(pairs(['ads-adm-api', 'programs-api'])).toEqual(['ads-adm-api->programs-api']);
    expect(pairs(['ads-adm-api'])).toEqual([]);
  });

  it('COVERAGE: every service-identity link’s callee has an IDENTITY_TARGETS entry', () => {
    expect(identityGaps()).toEqual([]);
  });

  it('…and a link from any other source to an uncovered callee is reported', () => {
    const source: LinkSource = {
      links: [
        { caller: 'ads-adm-api', callee: 'scheduling-api', kind: 's2s', serviceIdentity: true },
        { caller: 'ads-adm-api', callee: 'content-api', kind: 'url', serviceIdentity: false },
      ],
    };
    expect(identityGaps(source)).toEqual([
      { service: 'scheduling-api', problem: 'target of a service-identity link with no IDENTITY_TARGETS entry' },
    ]);
  });
});

describe('judgeLink', () => {
  const link = { caller: 'ads-adm-api', callee: 'programs-api' } as const;
  const judge = (namedStatus: number, bareStatus: number) => judgeLink(link, 'p.q', { namedStatus, bareStatus });

  it('passes when the bare name is accepted and no header is refused', () => {
    expect(judge(200, 401)).toMatchObject({ verdict: 'pass', detail: 'p.q: HTTP 200; no header refused' });
    // A 4xx that is not an auth refusal means the caller was identified and the input rejected.
    expect(judge(400, 401).verdict).toBe('pass');
  });

  it('fails when the bare name is refused — the callee did not bind the mock', () => {
    for (const status of [401, 403]) {
      const check = judge(status, 401);
      expect(check.verdict).toBe('fail');
      expect(check.detail).toContain('SAGA_LOCAL_SERVICE_IDENTITY=mock');
    }
  });

  it('fails when a call with no header is NOT refused, when the callee errors, or is unreachable', () => {
    expect(judge(200, 200).detail).toContain('NO header was not refused (HTTP 200)');
    expect(judge(200, 0).verdict).toBe('fail');
    expect(judge(500, 401).detail).toBe('p.q: HTTP 500');
    expect(judge(0, 0).detail).toBe('p.q: callee unreachable');
  });
});

describe('the listen address — a mock-verifying process is loopback-bound', () => {
  const MOCK_BINDERS = ALL.filter(bindsMock);
  const ENV_BIND = { kind: 'env', key: BIND_HOST_ENV_KEY } as const;

  it('every stack service that binds the mock is declared, each with a bind setting in its adopt contract', () => {
    expect([...MOCK_BINDERS].sort()).toEqual(['ads-adm-api', 'authz-api', 'chat-api', 'insights-api', 'programs-api', 'sessions-api', 'sis-api', 'transcripts-api']);
    for (const id of MOCK_BINDERS) {
      expect(manifest.services[id].bind, id).toEqual(ENV_BIND);
      // A process started without the bind key (an older CLI) is not adopted.
      expect(manifest.services[id].adoptEnv, id).toEqual(expect.arrayContaining([SERVICE_IDENTITY_ENV_KEY, BIND_HOST_ENV_KEY]));
    }
  });

  it('INVARIANT: no launch env carries the mock on a mock binder without the loopback bind — every service, lane and context', () => {
    const contexts: [Lane, ReturnType<typeof ctx>][] = [
      ['stack', ctx()],
      ['stack', ctx({ portOverrides: { 'programs-api': 3306, 'authz-api': 3500 } as Record<ServiceId, number> })],
      ['sandbox', ctx({ sandbox: { name: 'sb' } })],
      ['stack', ctx({ tunnel: { domain: 't.example' } })],
      ['tunnel', ctx({ tunnel: { domain: 't.example' } })],
      ['stack', ctx({ tunnelAttached: true })],
    ];
    for (const [lane, c] of contexts) {
      for (const id of ALL) {
        const env = resolveLaunchEnv(id, lane, c);
        if (env[SERVICE_IDENTITY_ENV_KEY] === 'mock' && bindsMock(id)) expect(env[BIND_HOST_ENV_KEY], `${lane}/${id}`).toBe(LOOPBACK_HOST);
        expect(mockBindProblem(id, manifest.services[id].bind, env), `${lane}/${id}`).toBeNull();
      }
    }
  });

  it('with the mock on, every binder gets the bind key; no other service does', () => {
    const c = ctx();
    for (const id of ALL) {
      expect(resolveLaunchEnv(id, 'stack', c)[BIND_HOST_ENV_KEY], id).toBe(bindsMock(id) ? LOOPBACK_HOST : undefined);
    }
  });

  it('under a tunnel (flag or attached) the bind key is NOT set: the mock is off and the listen address is unchanged', () => {
    for (const c of [ctx({ tunnel: { domain: 't.example' } }), ctx({ tunnelAttached: true })]) {
      for (const id of ALL) {
        const env = resolveLaunchEnv(id, 'stack', c);
        expect(env[SERVICE_IDENTITY_ENV_KEY], id).toBe('');
        expect(BIND_HOST_ENV_KEY in env, id).toBe(false);
      }
    }
    expect(identityLaunchEnv('programs-api', ENV_BIND, true)).toEqual({ [SERVICE_IDENTITY_ENV_KEY]: '' });
  });

  it('identityLaunchEnv: the switch and the bind are produced together', () => {
    expect(identityLaunchEnv('programs-api', ENV_BIND, false)).toEqual({
      [SERVICE_IDENTITY_ENV_KEY]: 'mock',
      [BIND_HOST_ENV_KEY]: LOOPBACK_HOST,
    });
    // A service's own key name is honoured.
    expect(identityLaunchEnv('authz-api', { kind: 'env', key: 'X_HOST' }, false)).toMatchObject({ X_HOST: LOOPBACK_HOST });
    // Declared loopback on every launch: nothing to add.
    expect(identityLaunchEnv('authz-api', { kind: 'loopback', by: 'test' }, false)).toEqual({ [SERVICE_IDENTITY_ENV_KEY]: 'mock' });
    // Not a mock binder: the switch only, bind setting or not.
    expect(identityLaunchEnv('iam-api', undefined, false)).toEqual({ [SERVICE_IDENTITY_ENV_KEY]: 'mock' });
    expect(identityLaunchEnv('scheduling-api', ENV_BIND, false)).toEqual({ [SERVICE_IDENTITY_ENV_KEY]: 'mock' });
    // A binder with no probe (chat-api) is a binder all the same.
    expect(identityLaunchEnv('chat-api', ENV_BIND, false)[BIND_HOST_ENV_KEY]).toBe(LOOPBACK_HOST);
    expect(() => identityLaunchEnv('chat-api', undefined, false)).toThrow(/refusing to launch chat-api/);
  });

  it('REFUSES a mock binder that cannot be told its listen address — at plan time, with the reason', () => {
    expect(() => identityLaunchEnv('programs-api', undefined, false)).toThrow(/refusing to launch programs-api .* no `bind` setting/);
    // …but not under a tunnel, where it gets no mock.
    expect(identityLaunchEnv('programs-api', undefined, true)).toEqual({ [SERVICE_IDENTITY_ENV_KEY]: '' });

    const { bind: _dropped, ...programs } = manifest.services['programs-api'];
    const noBind = { ...manifest, services: { ...manifest.services, 'programs-api': programs } } as Manifest;
    expect(() => resolveLaunchEnv('programs-api', 'stack', ctx(), noBind)).toThrow(/refusing to launch programs-api/);
    expect(resolveLaunchEnv('iam-api', 'stack', ctx(), noBind)[SERVICE_IDENTITY_ENV_KEY]).toBe('mock');
    expect(resolveLaunchEnv('programs-api', 'stack', ctx({ tunnelAttached: true }), noBind)[SERVICE_IDENTITY_ENV_KEY]).toBe('');
  });

  it('REFUSES the launch when a later env layer undoes the bind (checked on the final env)', () => {
    const def = manifest.services['authz-api'];
    for (const value of ['0.0.0.0', '', '::']) {
      const widened = {
        ...manifest,
        services: { ...manifest.services, 'authz-api': { ...def, launch: { ...def.launch, env: { ...def.launch.env, [BIND_HOST_ENV_KEY]: value } } } },
      } as Manifest;
      expect(() => resolveLaunchEnv('authz-api', 'stack', ctx(), widened), value).toThrow(
        /authz-api carries SAGA_LOCAL_SERVICE_IDENTITY=mock without SAGA_LOCAL_BIND_HOST=127\.0\.0\.1/,
      );
      // Tunnelled: no mock, so the same manifest launches.
      expect(() => resolveLaunchEnv('authz-api', 'stack', ctx({ tunnelAttached: true }), widened)).not.toThrow();
    }
  });

  it('mockBindProblem judges a final env', () => {
    const mock = { [SERVICE_IDENTITY_ENV_KEY]: 'mock' };
    expect(mockBindProblem('programs-api', ENV_BIND, { ...mock, [BIND_HOST_ENV_KEY]: LOOPBACK_HOST })).toBeNull();
    expect(mockBindProblem('programs-api', ENV_BIND, mock)).toMatch(/without SAGA_LOCAL_BIND_HOST=127\.0\.0\.1 \(unset\)/);
    expect(mockBindProblem('programs-api', ENV_BIND, { ...mock, [BIND_HOST_ENV_KEY]: 'localhost' })).toMatch(/"localhost"/);
    expect(mockBindProblem('programs-api', undefined, mock)).toMatch(/no `bind` setting/);
    expect(mockBindProblem('programs-api', { kind: 'loopback', by: 'x' }, mock)).toBeNull();
    // Mock off, or not a mock binder: nothing to hold.
    expect(mockBindProblem('programs-api', ENV_BIND, { [SERVICE_IDENTITY_ENV_KEY]: '' })).toBeNull();
    expect(mockBindProblem('iam-api', undefined, mock)).toBeNull();
  });

  it('reports every service’s listen address, for --dry-run and JSON output', () => {
    const binds = plannedBinds(ALL, false);
    expect(binds['programs-api']).toEqual({ address: '127.0.0.1', via: 'SAGA_LOCAL_BIND_HOST=127.0.0.1', loopback: true });
    expect(binds['authz-api']?.loopback).toBe(true);
    expect(binds['iam-api']).toEqual({
      address: 'all interfaces',
      via: 'no bind setting (a code change in the service is needed)',
      loopback: false,
    });
    expect(binds['saga-dash']).toMatchObject({ address: 'loopback', loopback: true });
    expect(binds['ap-api']).toMatchObject({ loopback: true, via: 'launch env AP_HOST=127.0.0.1' });
    // Every service is accounted for, and the declared-loopback ones really are pinned by their launch line/env.
    expect(Object.keys(binds).sort()).toEqual([...ALL].sort());
    expect(manifest.services['ap-api'].launch.env.AP_HOST).toBe('127.0.0.1');
    for (const id of ['ap-dash', 'ap-student'] as const) expect(manifest.services[id].launch.cmd).toContain('--host 127.0.0.1');

    // Tunnelled: the binders are back on their own default, and the report says why.
    const tunnelled = plannedBinds(['programs-api', 'vishnu'], true);
    expect(tunnelled['programs-api']).toEqual({
      address: 'all interfaces',
      via: 'SAGA_LOCAL_BIND_HOST not set (the mock verifier is off)',
      loopback: false,
    });
    expect(tunnelled.vishnu?.loopback).toBe(true);

    expect(bindLine(plannedBinds(['iam-api', 'programs-api', 'authz-api', 'vishnu'], false))).toBe(
      'service bind: programs-api, authz-api on 127.0.0.1 (SAGA_LOCAL_BIND_HOST; they bind the mock verifier); all interfaces: iam-api',
    );
    expect(bindLine(plannedBinds(['vishnu'], false))).toBe('service bind: every launched service is on loopback');
    expect(bindReport('programs-api', ENV_BIND, { [BIND_HOST_ENV_KEY]: '0.0.0.0' }).loopback).toBe(false);
  });
});

describe('staticBindChecks — verify’s static listen-address assertion', () => {
  const none = (): null => null;

  it('passes for the real manifest: the plan carries the bind with the mock; only mock binders are checked', () => {
    const checks = staticBindChecks(ALL, false, none);
    expect(checks.map((c) => c.service).sort()).toEqual(['ads-adm-api', 'authz-api', 'chat-api', 'insights-api', 'programs-api', 'sessions-api', 'sis-api', 'transcripts-api']);
    for (const c of checks) {
      expect(c.verdict, c.service).toBe('pass');
      expect(c.detail).toBe('launch plan sets the mock with SAGA_LOCAL_BIND_HOST=127.0.0.1; no recorded launch');
    }
    expect(staticBindChecks(['iam-api', 'scheduling-api', 'content-api'], false, none)).toEqual([]);
  });

  it('passes under a tunnel, where the plan has no mock', () => {
    expect(staticBindChecks(['programs-api'], true, none)).toEqual([
      { service: 'programs-api', verdict: 'pass', detail: 'launch plan has the mock off (tunnel), listen address unchanged; no recorded launch' },
    ]);
  });

  it('fails when the plan cannot carry the bind (a mock binder with no bind setting)', () => {
    const { bind: _dropped, ...authz } = manifest.services['authz-api'];
    const noBind = { ...manifest, services: { ...manifest.services, 'authz-api': authz } } as Manifest;
    const [check] = staticBindChecks(['authz-api'], false, none, noBind);
    expect(check).toMatchObject({ service: 'authz-api', verdict: 'fail' });
    expect(check!.detail).toMatch(/^launch plan: refusing to launch authz-api/);
  });

  it('fails when the RECORDED launch has the mock without the bind (started by an older CLI)', () => {
    const recorded = (id: ServiceId): string | null =>
      id === 'programs-api'
        ? JSON.stringify({ CORS_ORIGIN: 'x', [SERVICE_IDENTITY_ENV_KEY]: 'mock' })
        : JSON.stringify({ [SERVICE_IDENTITY_ENV_KEY]: 'mock', [BIND_HOST_ENV_KEY]: LOOPBACK_HOST });
    const checks = staticBindChecks(['programs-api', 'authz-api'], false, recorded);
    expect(checks[0]).toMatchObject({ service: 'programs-api', verdict: 'fail' });
    expect(checks[0]!.detail).toMatch(/^recorded launch: programs-api carries .* \(unset\).*`ss stack down`/);
    expect(checks[1]).toMatchObject({ service: 'authz-api', verdict: 'pass' });
    expect(checks[1]!.detail).toContain('recorded launch agrees');
  });

  it('a recorded launch with the mock off, or an unreadable record, is not a failure', () => {
    for (const body of [JSON.stringify({ [SERVICE_IDENTITY_ENV_KEY]: '' }), 'not json', 'null', '[]']) {
      expect(staticBindChecks(['programs-api'], false, () => body)[0]!.verdict, body).toBe('pass');
    }
  });
});

describe('judgeExposure — does a mock binder answer beyond loopback', () => {
  it('loopback-only when no non-loopback address reaches it', () => {
    expect(judgeExposure('programs-api', [{ address: '192.0.2.10', status: 0 }, { address: '[2001:db8::1]', status: 0 }])).toEqual({
      service: 'programs-api',
      verdict: 'loopback-only',
      detail: 'not reachable on 192.0.2.10, [2001:db8::1]',
    });
  });

  it('exposed when ANY address answers the bare name with anything but a refusal (fail-closed)', () => {
    for (const status of [200, 400, 404, 500]) {
      const check = judgeExposure('authz-api', [{ address: '192.0.2.10', status: 0 }, { address: '198.51.100.7', status }]);
      expect(check.verdict, String(status)).toBe('exposed');
      expect(check.detail).toContain('198.51.100.7');
      expect(check.detail).not.toContain('192.0.2.10');
    }
  });

  it('no-mock when it is reachable but refuses the bare name (a checkout without the mock)', () => {
    for (const status of [401, 403]) {
      expect(judgeExposure('programs-api', [{ address: '192.0.2.10', status }]).verdict).toBe('no-mock');
    }
  });

  it('unchecked when the machine has no non-loopback address', () => {
    expect(judgeExposure('programs-api', []).verdict).toBe('unchecked');
  });

  it('the refusal names the service, the setting and what to do, and whether it was stopped', () => {
    const check = judgeExposure('programs-api', [{ address: '192.0.2.10', status: 200 }]);
    const msg = exposureRefusal(check, manifest.services['programs-api'].bind, true);
    expect(msg).toContain('programs-api answers a service-only call carrying a bare service name on 192.0.2.10');
    expect(msg).toContain('SAGA_LOCAL_BIND_HOST=127.0.0.1 and did not honour it');
    expect(msg).toContain('It has been stopped.');
    expect(exposureRefusal(check, undefined, false)).toContain('ss could NOT stop it');
  });
});

describe('compatibility — a binder running from a checkout WITHOUT the mock', () => {
  const sessions = (IDENTITY_TARGETS['sessions-api'] as { probe: Parameters<typeof judgeExposure>[2] & object }).probe;
  const adsAdm = (IDENTITY_TARGETS['ads-adm-api'] as { probe: typeof sessions }).probe;
  const sis = (IDENTITY_TARGETS['sis-api'] as { probe: typeof sessions }).probe;

  it('the malformed value is one no mock verifier accepts, and is not token-shaped', () => {
    // Every service's mock takes only /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.
    expect(MALFORMED_CLIENT_ID).not.toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
    expect(MALFORMED_CLIENT_ID.startsWith('eyJ')).toBe(false);
    for (const id of ALL) expect(MALFORMED_CLIENT_ID, id).not.toBe(id);
  });

  it('only the two services whose older checkouts trusted the header are asked the second question', () => {
    const premock = mockBinders().filter((id) => {
      const t = IDENTITY_TARGETS[id]!;
      return 'probe' in t && t.probe.premock !== undefined;
    });
    expect(premock.sort()).toEqual(['ads-adm-api', 'sessions-api']);
  });

  it('pre-mock: it answers a bare name AND a malformed one beyond loopback — skipped with the reason, not exposed', () => {
    for (const [id, probe] of [['sessions-api', sessions], ['ads-adm-api', adsAdm]] as const) {
      const check = judgeExposure(id, [{ address: '192.0.2.10', status: 200, malformedStatus: 200 }, { address: '198.51.100.7', status: 0 }], probe);
      expect(check.verdict, id).toBe('pre-mock');
      expect(check.detail).toContain('no mock verifier in this checkout');
      expect(check.detail).toContain('192.0.2.10');
      expect(check.detail).not.toContain('198.51.100.7');
    }
  });

  it('…but a mock-bound one that ignores the bind refuses the malformed value: still EXPOSED (fail-closed)', () => {
    for (const malformedStatus of [401, 403, 0, 500, undefined]) {
      const check = judgeExposure('sessions-api', [{ address: '192.0.2.10', status: 200, malformedStatus }], sessions);
      expect(check.verdict, String(malformedStatus)).toBe('exposed');
    }
    // One address answering as a mock is enough.
    expect(
      judgeExposure('sessions-api', [
        { address: '192.0.2.10', status: 200, malformedStatus: 200 },
        { address: '198.51.100.7', status: 200, malformedStatus: 401 },
      ], sessions).verdict,
    ).toBe('exposed');
  });

  it('a probe without `premock` never takes the exception: programs-api and authz-api are judged exactly as before', () => {
    const programs = (IDENTITY_TARGETS['programs-api'] as { probe: typeof sessions }).probe;
    expect(judgeExposure('programs-api', [{ address: '192.0.2.10', status: 200, malformedStatus: 200 }], programs).verdict).toBe('exposed');
    expect(judgeExposure('programs-api', [{ address: '192.0.2.10', status: 401 }], programs).verdict).toBe('no-mock');
    expect(judgeExposure('programs-api', [{ address: '192.0.2.10', status: 403 }], programs).verdict).toBe('no-mock');
  });

  it('no-mock: a checkout with real verification only refuses the bare name (401) — every binder', () => {
    for (const id of mockBinders()) {
      const t = IDENTITY_TARGETS[id]!;
      if (!('probe' in t)) continue;
      expect(judgeExposure(id, [{ address: '192.0.2.10', status: 401 }], t.probe).verdict, id).toBe('no-mock');
    }
  });

  it('an allow-listed probe: 403 means the name WAS taken as an identity — exposed; 401 means no mock', () => {
    for (const id of ['sis-api', 'transcripts-api', 'insights-api'] as const) {
      const probe = (IDENTITY_TARGETS[id] as { probe: typeof sessions }).probe;
      expect(probe.forbidden, id).toBe('identified');
      expect(judgeExposure(id, [{ address: '192.0.2.10', status: 403 }], probe).verdict, id).toBe('exposed');
      expect(judgeExposure(id, [{ address: '192.0.2.10', status: 200 }], probe).verdict, id).toBe('exposed');
      expect(judgeExposure(id, [{ address: '192.0.2.10', status: 401 }], probe).verdict, id).toBe('no-mock');
      expect(judgeExposure(id, [{ address: '192.0.2.10', status: 0 }], probe).verdict, id).toBe('loopback-only');
    }
    expect(sis.path).toBe('/trpc/portability.describe');
  });

  it('judgeLink: a pre-mock callee is SKIPPED with the reason; a mock-bound one passes; a refusing one fails', () => {
    const link = { caller: 'ads-adm-api', callee: 'sessions-api' } as const;
    const pre = judgeLink(link, sessions, { namedStatus: 200, bareStatus: 401, malformedStatus: 200 });
    expect(pre.verdict).toBe('skip');
    expect(pre.detail).toContain('no mock verifier in the callee’s checkout'.replace('’', "'"));
    expect(judgeLink(link, sessions, { namedStatus: 200, bareStatus: 401, malformedStatus: 401 })).toMatchObject({
      verdict: 'pass',
      detail: 'sessions.service.orgsByIds: HTTP 200; no header refused',
    });
    expect(judgeLink(link, sessions, { namedStatus: 401, bareStatus: 401, malformedStatus: 401 }).verdict).toBe('fail');
  });

  it('judgeLink: on an allow-listed probe a 403 says the allow-list does not name the caller', () => {
    const insights = (IDENTITY_TARGETS['insights-api'] as { probe: typeof sessions }).probe;
    const link = { caller: 'ads-adm-api', callee: 'insights-api' } as const;
    const denied = judgeLink(link, insights, { namedStatus: 403, bareStatus: 401 });
    expect(denied.verdict).toBe('fail');
    expect(denied.detail).toContain('allow-list does not name ads-adm-api');
    expect(judgeLink(link, insights, { namedStatus: 200, bareStatus: 401 }).verdict).toBe('pass');
  });

  it('the sessions-api probe is gated by identity alone — it is not the read-secret-gated lifecycle read', () => {
    expect(sessions.procedure).toBe('sessions.service.orgsByIds');
    expect(sessions.path).not.toContain('lifecycle');
    expect(decodeURIComponent(sessions.path)).toContain('"ids":["00000000-0000-4000-8000-0000000005e0"]');
  });
});

describe('the caller allow-list (INGEST_CLIENT_IDS)', () => {
  const PLAYBACK = ['chat-api', 'transcripts-api', 'insights-api'] as const;

  it('the three services with their own allow-list declare its key and fingerprint it', () => {
    for (const id of PLAYBACK) {
      expect(manifest.services[id].callerAllowlistEnv, id).toBe('INGEST_CLIENT_IDS');
      expect(manifest.services[id].adoptEnv, id).toContain('INGEST_CLIENT_IDS');
    }
    expect(ALL.filter((id) => manifest.services[id].callerAllowlistEnv !== undefined).sort()).toEqual([...PLAYBACK].sort());
  });

  it('the manifest declares no service-identity link into them today, so the key stays unset', () => {
    for (const id of PLAYBACK) {
      expect(allowlistedCallers(id), id).toEqual([]);
      expect('INGEST_CLIENT_IDS' in resolveLaunchEnv(id, 'stack', ctx()), id).toBe(false);
    }
  });

  it('a declared link fills it with the callers’ bare names, in order, once each', () => {
    const source: LinkSource = {
      links: [
        { caller: 'connect-api', callee: 'chat-api', kind: 's2s', serviceIdentity: true },
        { caller: 'ads-adm-api', callee: 'chat-api', kind: 's2s', serviceIdentity: true },
        { caller: 'connect-api', callee: 'chat-api', kind: 's2s', serviceIdentity: true },
        { caller: 'saga-dash', callee: 'chat-api', kind: 'browser', serviceIdentity: false },
      ],
    };
    expect(allowlistedCallers('chat-api', source)).toEqual(['connect-api', 'ads-adm-api']);

    // Through the launch plan, from a manifest that declares the edge.
    const connect = manifest.services['connect-api'];
    const withLink = {
      ...manifest,
      services: {
        ...manifest.services,
        'connect-api': { ...connect, dependsOn: [...connect.dependsOn, 'chat-api'], depKinds: { ...connect.depKinds, 'chat-api': 's2s' } },
      },
    } as Manifest;
    expect(resolveLaunchEnv('chat-api', 'stack', ctx(), withLink).INGEST_CLIENT_IDS).toBe('connect-api');
    expect('INGEST_CLIENT_IDS' in resolveLaunchEnv('insights-api', 'stack', ctx(), withLink)).toBe(false);

    // An explicit launch.env entry wins.
    const chat = manifest.services['chat-api'];
    const pinned = {
      ...withLink,
      services: { ...withLink.services, 'chat-api': { ...chat, launch: { ...chat.launch, env: { ...chat.launch.env, INGEST_CLIENT_IDS: 'x' } } } },
    } as Manifest;
    expect(resolveLaunchEnv('chat-api', 'stack', ctx(), pinned).INGEST_CLIENT_IDS).toBe('x');
  });
});

describe('a mock binder no stack service calls is asked directly', () => {
  const probeOf = (id: ServiceId) => {
    const target = IDENTITY_TARGETS[id];
    if (target === undefined || !('probe' in target)) throw new Error(`${id} has no probe`);
    return target.probe;
  };

  it('ads-adm-api has no caller in the stack, so it is one; a binder that IS a callee is not', () => {
    const all = unlinkedBinders();
    expect(all).toContain('ads-adm-api');
    expect(all).not.toContain('programs-api');
    expect(all).not.toContain('authz-api');
    // No mock ⇒ nothing to ask.
    expect(all).not.toContain('iam-api');
    // Scoped to the service set, like the links: with its caller out of the set, programs-api is asked directly.
    expect(unlinkedBinders(undefined, ['iam-api', 'programs-api'])).toEqual(['programs-api']);
    expect(unlinkedBinders(undefined, ['iam-api'])).toEqual([]);
    // sessions-api is a callee only while its caller is in the set.
    expect(unlinkedBinders(undefined, ['sessions-api'])).toEqual(['sessions-api']);
    expect(unlinkedBinders(undefined, ['sessions-api', 'ads-adm-api'])).toEqual(['ads-adm-api']);
  });

  it('the client id it presents is a plain one a mock accepts, and no service name', () => {
    expect(VERIFY_CLIENT_ID).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
    expect(Object.keys(manifest.services)).not.toContain(VERIFY_CLIENT_ID);
  });

  it('a bound mock: the name is taken, no header and a malformed value are refused — pass', () => {
    const adm = probeOf('ads-adm-api');
    expect(judgeBinder('ads-adm-api', adm, { namedStatus: 200, bareStatus: 401, malformedStatus: 401 }).verdict).toBe('pass');
    // The probe's input being rejected AFTER the identity check still shows the identity was taken.
    const rejected = judgeBinder('ads-adm-api', adm, { namedStatus: 400, bareStatus: 401, malformedStatus: 401 });
    expect(rejected.verdict).toBe('pass');
    expect(rejected.detail).toContain('identified; probe input rejected');
  });

  it('a checkout from before the mock (it trusts any value) is skipped with the reason, never passed', () => {
    const check = judgeBinder('ads-adm-api', probeOf('ads-adm-api'), { namedStatus: 200, bareStatus: 401, malformedStatus: 200 });
    expect(check.verdict).toBe('skip');
    expect(check.detail).toContain('no mock verifier in this checkout');
  });

  it('a binder that refuses the name has no mock bound: skipped (nothing calls it), not failed', () => {
    const check = judgeBinder('sis-api', probeOf('sis-api'), { namedStatus: 401, bareStatus: 401, malformedStatus: 401 });
    expect(check.verdict).toBe('skip');
    expect(check.detail).toContain('no mock verifier is bound');
  });

  it('an allow-listed probe: 403 to the name is "identified" — pass only while the malformed value gets 401', () => {
    const sis = probeOf('sis-api');
    expect(judgeBinder('sis-api', sis, { namedStatus: 403, bareStatus: 401, malformedStatus: 401 })).toMatchObject({ verdict: 'pass' });
    // 403 to the malformed value too: it was taken as an identity — not a mock.
    expect(judgeBinder('sis-api', sis, { namedStatus: 403, bareStatus: 401, malformedStatus: 403 }).verdict).toBe('fail');
  });

  it('fails closed: unreachable, a 5xx, a headerless call that is answered, a malformed value taken with no pre-mock story', () => {
    const adm = probeOf('ads-adm-api');
    expect(judgeBinder('ads-adm-api', adm, { namedStatus: 0, bareStatus: 0, malformedStatus: 0 }).verdict).toBe('fail');
    expect(judgeBinder('ads-adm-api', adm, { namedStatus: 500, bareStatus: 401, malformedStatus: 401 }).verdict).toBe('fail');
    expect(judgeBinder('ads-adm-api', adm, { namedStatus: 200, bareStatus: 200, malformedStatus: 401 }).verdict).toBe('fail');
    const plain = { ...adm, premock: undefined };
    expect(judgeBinder('ads-adm-api', plain, { namedStatus: 200, bareStatus: 401, malformedStatus: 200 }).verdict).toBe('fail');
  });
});
