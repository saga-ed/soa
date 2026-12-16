/**
 * Slot isolation of peer URLs (docs/slots.md "Peer URLs").
 *
 * 1. Every peer-URL setting ss sets resolves to the SAME slot's peer port, at slot 0
 *    and at slot N — table-driven over the settings each service reads (code
 *    defaults verified against the services' sources; the mesh manifest's link
 *    `via.settings` name the same keys).
 * 2. The systematic net: at every slot 1..9, no service ss launches there has a
 *    single setting on another slot's port.
 * 3. The finder itself: cross-slot URLs found; external hosts, own-slot ports,
 *    loopback ports ss does not own, and inherited bare `*_PORT` numbers are not.
 */

import { describe, expect, it } from 'vitest';
import { deriveInstance } from '../derive-instance.js';
import { defaultLaunchContext, resolveLaunchEnv } from '../launch-plan.js';
import type { LaunchContext } from '../launch-plan.js';
import { getService, manifest } from '../manifest/index.js';
import type { RepoKey, ServiceId } from '../manifest/index.js';
import {
  crossSlotFindings,
  crossSlotOwner,
  crossSlotRefusal,
  findingLine,
  launchCrossSlotFindings,
  loopbackPorts,
  maskCredentials,
  peerPorts,
  runningCrossSlotFindings,
} from '../slot-isolation.js';

const REPO_ROOTS = new Proxy({} as Record<RepoKey, string>, { get: (_t, k) => `/fake/${String(k)}` });

/** A slot's launch context exactly as base-command assembles it. */
function slotCtx(slot: number, withJanusMock = false): LaunchContext {
  const profile = deriveInstance({ slot });
  return defaultLaunchContext({
    repoRoots: REPO_ROOTS,
    vendorDir: '/fake/vendor',
    portOverrides: profile.portOverrides,
    meshOffset: profile.meshOffset,
    withJanusMock,
  });
}

const env = (id: ServiceId, slot: number): Record<string, string> => resolveLaunchEnv(id, 'stack', slotCtx(slot));

/** A peer's port at `slot` (base + slot * 1000, whether or not it runs there). */
const peerPort = (peer: ServiceId, slot: number): number => getService(peer).port + slot * 1000;

describe('sessions-api — the hole found on slot 8 (ad-hoc create dialled slot 0)', () => {
  it('slot 0: SCHEDULING_API_URL and PROGRAMS_API_URL are the base ports (the code defaults, now explicit)', () => {
    expect(env('sessions-api', 0).SCHEDULING_API_URL).toBe('http://localhost:3008');
    expect(env('sessions-api', 0).PROGRAMS_API_URL).toBe('http://localhost:3006');
  });

  it("slot 8: both point at slot 8's own scheduling-api / programs-api", () => {
    expect(env('sessions-api', 8).SCHEDULING_API_URL).toBe('http://localhost:11008');
    expect(env('sessions-api', 8).PROGRAMS_API_URL).toBe('http://localhost:11006');
  });
});

/**
 * Every peer URL ss sets, by service: [service, setting, peer, form]. `origin` =
 * `http://localhost:<port>`; `prefix` = that origin followed by a path.
 */
const PEER_URL_SETTINGS: ReadonlyArray<readonly [ServiceId, string, ServiceId, 'origin' | 'prefix']> = [
  // sessions-api — all four peers (inversify.config.ts defaults :3010 required / :3200 / :3008 / :3006)
  ['sessions-api', 'IAM_API_URL', 'iam-api', 'origin'],
  ['sessions-api', 'AUTHZ_API_URL', 'authz-api', 'origin'],
  ['sessions-api', 'SCHEDULING_API_URL', 'scheduling-api', 'origin'],
  ['sessions-api', 'PROGRAMS_API_URL', 'programs-api', 'origin'],
  // programs-api / scheduling-api — authz (literal :3200 default)
  ['programs-api', 'AUTHZ_API_URL', 'authz-api', 'origin'],
  ['programs-api', 'IAM_API_URL', 'iam-api', 'origin'],
  ['scheduling-api', 'AUTHZ_API_URL', 'authz-api', 'origin'],
  ['scheduling-api', 'IAM_API_URL', 'iam-api', 'origin'],
  ['content-api', 'IAM_API_URL', 'iam-api', 'origin'],
  // iam-api — the /demo page's sis-api URL (literal :3100 default)
  ['iam-api', 'SIS_API_URL', 'sis-api', 'origin'],
  ['sis-api', 'IAM_BASEURL', 'iam-api', 'prefix'],
  ['sis-api', 'IAM_TOKENURL', 'iam-api', 'prefix'],
  ['authz-api', 'IAM_AUTH_JWKSURL', 'iam-api', 'prefix'],
  ['authz-api', 'IAM_AUTH_USERJWKSURL', 'iam-api', 'prefix'],
  // ads-adm-api
  ['ads-adm-api', 'SESSIONS_API_CLIENT_BASEURL', 'sessions-api', 'origin'],
  ['ads-adm-api', 'PROGRAMS_API_CLIENT_BASEURL', 'programs-api', 'origin'],
  ['ads-adm-api', 'IAM_API_CLIENT_BASEURL', 'iam-api', 'prefix'],
  ['ads-adm-api', 'AUTHZ_API_CLIENT_BASEURL', 'authz-api', 'origin'],
  // connect-api
  ['connect-api', 'SESSIONS_API_BASE_URL', 'sessions-api', 'origin'],
  ['connect-api', 'SESSIONS_API_URL', 'sessions-api', 'origin'],
  ['connect-api', 'CONTENT_API_URL', 'content-api', 'origin'],
  ['connect-api', 'RTSM_API_URL', 'rtsm-api', 'origin'],
  ['connect-api', 'IAM_API_URL', 'iam-api', 'origin'],
  // coach-api
  ['coach-api', 'IAM_API_TARGET', 'iam-api', 'origin'],
  ['coach-api', 'AUTH_JWKSURL', 'iam-api', 'prefix'],
  // staff-admin BFF — every upstream in backend/src/config.ts with a literal localhost default
  ['staff-admin-bff', 'IAM_API_URL', 'iam-api', 'origin'],
  ['staff-admin-bff', 'PROGRAMS_API_URL', 'programs-api', 'origin'],
  ['staff-admin-bff', 'SIS_API_URL', 'sis-api', 'origin'],
  ['staff-admin-bff', 'CONTENT_API_URL', 'content-api', 'origin'],
  ['staff-admin-bff', 'AUTHZ_API_URL', 'authz-api', 'origin'],
  ['staff-admin-bff', 'COACH_API_URL', 'coach-api', 'origin'],
  ['staff-admin-bff', 'SESSIONS_API_URL', 'sessions-api', 'origin'],
  ['staff-admin-bff', 'CONNECTV3_API_URL', 'connect-api', 'origin'],
  ['staff-admin-bff', 'TRANSCRIPTS_API_URL', 'transcripts-api', 'origin'],
  ['staff-admin-bff', 'CHAT_API_URL', 'chat-api', 'origin'],
  ['staff-admin-bff', 'CONNECT_URL', 'connect-web', 'origin'],
  ['staff-admin-console', 'BFF_URL', 'staff-admin-bff', 'origin'],
  // frontends' browser-facing peers
  ['connect-web', 'VITE_CONNECTV3_API_URL', 'connect-api', 'origin'],
  ['connect-web', 'VITE_IAM_API_URL', 'iam-api', 'origin'],
  ['connect-web', 'VITE_SURVEYS_API_URL', 'ads-adm-api', 'origin'],
  ['connect-web', 'VITE_RTSM_BOOTSTRAP_URL', 'rtsm-api', 'origin'],
  ['coach-web', 'PUBLIC_COACH_API_URL', 'coach-api', 'origin'],
  ['coach-web', 'PUBLIC_IAM_API_URL', 'iam-api', 'origin'],
  ['coach-web', 'PUBLIC_PROGRAMS_API_URL', 'programs-api', 'origin'],
];

describe('every peer URL ss sets is the same slot\'s peer port (table-driven)', () => {
  it.each([0, 1, 8])('slot %i', (slot) => {
    for (const [service, key, peer, form] of PEER_URL_SETTINGS) {
      const value = env(service, slot)[key];
      const origin = `http://localhost:${peerPort(peer, slot)}`;
      expect(value, `${service} ${key} at slot ${slot}`).toBeDefined();
      if (form === 'origin') expect(value, `${service} ${key} at slot ${slot}`).toBe(origin);
      else expect(value!.startsWith(`${origin}/`), `${service} ${key}=${value} at slot ${slot}`).toBe(true);
    }
  });
});

describe('no service ss launches at slot N has a setting on another slot\'s port (the systematic net)', () => {
  const slots = [1, 2, 5, 8, 9];
  it.each(slots)('slot %i — every launchable service, with and without the janus mock', (slot) => {
    const excluded = new Set(deriveInstance({ slot }).excludedServices);
    const launchable = (Object.keys(manifest.services) as ServiceId[]).filter((id) => !excluded.has(id));
    for (const withJanusMock of [false, true]) {
      const ctx = slotCtx(slot, withJanusMock);
      for (const id of launchable) {
        const findings = launchCrossSlotFindings(slot, id, resolveLaunchEnv(id, 'stack', ctx), {});
        expect(findings.map(findingLine), `${id} at slot ${slot}`).toEqual([]);
      }
    }
  });

  // The dash's routing JSON (DASH_CONFIG_LOCAL_JSON) is covered in
  // runtime/__tests__/dash-defaults.unit.test.ts (core tests may not import runtime).

  it("peerPorts gives a slot-excluded service the slot's offset port, not the base port it keeps in portOverrides", () => {
    const profile = deriveInstance({ slot: 3 });
    expect(profile.portOverrides['transcripts-api']).toBe(6302); // where it would listen (excluded)
    const ports = peerPorts(profile.portOverrides, 3, profile.excludedServices);
    expect(ports['transcripts-api']).toBe(9302);
    expect(ports['chat-api']).toBe(9303);
    expect(ports['sessions-api']).toBe(6007); // a slottable service is untouched
    expect(peerPorts(deriveInstance({ slot: 0 }).portOverrides, 0, [])).toEqual(deriveInstance({ slot: 0 }).portOverrides);
  });
});

describe('crossSlotFindings — what counts as another slot', () => {
  it('finds a localhost URL on a slot-0 peer port at slot 8, naming the owner', () => {
    const [f] = crossSlotFindings(8, 'svc-a', { PEER_URL: 'http://localhost:3008' }, 'ss', 'all');
    expect(f).toMatchObject({ service: 'svc-a', key: 'PEER_URL', port: 3008, owner: { slot: 0, id: 'scheduling-api', kind: 'service' } });
    expect(findingLine(f!)).toBe("svc-a PEER_URL=http://localhost:3008 → port 3008 is slot 0's scheduling-api");
  });

  it("finds another NON-zero slot's port too (slot 8 pointing at slot 2), and mesh ports", () => {
    const found = crossSlotFindings(8, 'svc-a', { A: 'http://127.0.0.1:5007', DB: 'postgresql://u:pw@localhost:5432/x' }, 'ss', 'all');
    expect(found.map((f) => [f.key, f.owner.slot, f.owner.id])).toEqual([
      ['A', 2, 'sessions-api'],
      ['DB', 0, 'postgres'],
    ]);
    expect(found[1]!.value).toBe('postgresql://u:***@localhost:5432/x'); // credentials masked
  });

  it('no false positives: own-slot ports, external hosts, non-loopback hosts, ports no slot owns', () => {
    const quiet = {
      OWN: 'http://localhost:11008',
      OWN_LIST: 'http://localhost:16900,http://localhost:14210', // slot 8's dash + connect-web
      EXTERNAL: 'https://scheduling.example.test',
      EXTERNAL_PORT: 'https://svc.example.test:3008',
      OTHER_IP: 'http://10.0.0.5:3008',
      LONGER_NAME: 'http://mylocalhost:3008',
      SHARED_AV: 'ws://localhost:7880',
      RECORDER: 'http://127.0.0.1:7890',
      UNOWNED: 'http://localhost:5000',
      NOT_A_URL: '3008',
    };
    expect(crossSlotFindings(8, 'svc-a', quiet, 'ss', 'all')).toEqual([]);
  });

  it('a bare *_PORT number is judged for ss keys, never for inherited ones', () => {
    expect(crossSlotFindings(8, 'svc-a', { POSTGRES_PORT: '5432' }, 'ss', 'all').map((f) => f.owner.id)).toEqual(['postgres']);
    expect(crossSlotFindings(8, 'svc-a', { POSTGRES_PORT: '5432' }, 'shell', 'none')).toEqual([]);
    expect(crossSlotFindings(8, 'svc-a', { POSTGRES_PORT: '6432' }, 'ss', 'all').map((f) => f.owner.slot)).toEqual([1]);
    expect(crossSlotFindings(8, 'svc-a', { POSTGRES_PORT: '13432' }, 'ss', 'all')).toEqual([]); // slot 8's own
  });

  it('loopbackPorts reads every loopback host:port in a value (lists, JSON, bare host)', () => {
    expect(loopbackPorts('localhost:3010/demo')).toEqual([3010]);
    expect(loopbackPorts('{"a":{"url":"http://localhost:4007"},"b":"http://[::1]:4008"}')).toEqual([4007, 4008]);
    expect(loopbackPorts('http://0.0.0.0:1,http://localhost:1')).toEqual([1]);
  });

  it('crossSlotOwner prefers no owner for a slot\'s own port, and slot 0 among others', () => {
    expect(crossSlotOwner(11007, 8)).toBeNull();
    expect(crossSlotOwner(3007, 8)).toEqual({ slot: 0, id: 'sessions-api', kind: 'service' });
    expect(crossSlotOwner(3007, 0)).toBeNull();
  });

  it('maskCredentials hides the password of user:password@ URLs only', () => {
    expect(maskCredentials('amqp://admin:secret@localhost:5672')).toBe('amqp://admin:***@localhost:5672');
    expect(maskCredentials('http://localhost:3008')).toBe('http://localhost:3008');
  });
});

describe('launchCrossSlotFindings + crossSlotRefusal — the launch guard', () => {
  it('refuses an ss-set setting AND an inherited one, naming service, setting, port and owner', () => {
    const findings = launchCrossSlotFindings(
      8,
      'svc-a',
      { OWN_URL: 'http://localhost:11007', SYNTH_PEER_URL: 'http://localhost:3008' },
      { SHELL_PEER_URL: 'http://localhost:3006', SYNTH_PEER_URL: 'http://localhost:3010', EDITOR_PORT: '3007' },
    );
    // SYNTH_PEER_URL is ss's value (the ambient one is overridden); EDITOR_PORT is an inherited bare port.
    expect(findings.map((f) => [f.key, f.port, f.source])).toEqual([
      ['SYNTH_PEER_URL', 3008, 'ss'],
      ['SHELL_PEER_URL', 3006, 'shell'],
    ]);
    const msg = crossSlotRefusal(8, findings);
    expect(msg).toContain('refusing to launch at slot 8');
    expect(msg).toContain("svc-a SYNTH_PEER_URL=http://localhost:3008 → port 3008 is slot 0's scheduling-api");
    expect(msg).toContain("svc-a SHELL_PEER_URL=http://localhost:3006 → port 3006 is slot 0's programs-api (inherited from the shell that ran ss)");
    expect(msg).toContain('unset it');
    expect(msg).toContain('manifest bug');
  });

  it('a long JSON value is cut to the part around the port', () => {
    const blob = JSON.stringify({ pad: 'x'.repeat(200), svc: 'http://localhost:3008', more: 'y'.repeat(200) }, null, 2);
    const [f] = launchCrossSlotFindings(8, 'svc-a', { BLOB: blob }, {});
    const line = findingLine(f!);
    expect(line).toContain('localhost:3008');
    expect(line.length).toBeLessThan(220);
    expect(line).not.toContain('\n');
  });
});

describe('runningCrossSlotFindings — a running process environment', () => {
  it('judges URLs anywhere, bare *_PORT numbers only for keys the manifest sets for the service', () => {
    const procEnv = {
      SCHEDULING_API_URL: 'http://localhost:3008', // URL: always judged
      PORT: '3007', // sessions-api's listen-port key: judged (slot 0's sessions-api)
      SOME_TOOL_PORT: '3010', // not a manifest key for sessions-api: not judged
    };
    const found = runningCrossSlotFindings(8, 'sessions-api', procEnv);
    expect(found.map((f) => [f.key, f.port, f.source])).toEqual([
      ['PORT', 3007, 'running'],
      ['SCHEDULING_API_URL', 3008, 'running'],
    ]);
  });
});
