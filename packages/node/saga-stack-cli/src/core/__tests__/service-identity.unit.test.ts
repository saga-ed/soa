/**
 * Service identity in a slot (soa#605): the mock verifier switch `ss` sets, the
 * link list it derives from, the coverage of that list, and the verify verdict.
 * PURE — the real manifest, no IO.
 */

import { describe, expect, it } from 'vitest';
import { defaultLaunchContext, resolveLaunchEnv } from '../launch-plan.js';
import type { LaunchContextInputs } from '../launch-plan.js';
import { manifest } from '../manifest/index.js';
import type { Lane, RepoKey, ServiceId } from '../manifest/index.js';
import {
  IDENTITY_TARGETS,
  SERVICE_IDENTITY_ENV_KEY,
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
    const binders = (Object.keys(IDENTITY_TARGETS) as ServiceId[]).filter((id) => 'probe' in IDENTITY_TARGETS[id]!);
    expect(binders.sort()).toEqual(['authz-api', 'programs-api']);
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
