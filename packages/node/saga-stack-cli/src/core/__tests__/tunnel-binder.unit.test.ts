/**
 * `tunnel up` asks every mock binder on its slot-0 port (soa#605, review S1) —
 * the pure judgement. Fails closed: only "nothing there" and "a bare name is
 * refused" let the tunnel attach.
 */

import { describe, expect, it } from 'vitest';
import { judgeTunnelBinder, recordedSwitch, tunnelBinderRefusal } from '../service-identity.js';
import type { HttpOutcome, TunnelBinderObservation } from '../service-identity.js';

const at = (outcome: HttpOutcome, malformed?: HttpOutcome): TunnelBinderObservation['named'][number] => ({
  address: '127.0.0.1',
  outcome,
  ...(malformed ? { malformed } : {}),
});
const obs = (named: TunnelBinderObservation['named'], over: Partial<TunnelBinderObservation> = {}): TunnelBinderObservation => ({
  named,
  pidAlive: false,
  recorded: null,
  ...over,
});
const ABSENT: HttpOutcome = { absent: true };

describe('judgeTunnelBinder', () => {
  it('a bare name accepted means mock — whatever any state file says', () => {
    expect(judgeTunnelBinder('programs-api', obs([at({ status: 200 })])).verdict).toBe('mock');
    expect(judgeTunnelBinder('programs-api', obs([at({ status: 400 })], { recorded: 'off' })).verdict).toBe('mock');
    // A 403 from an allow-list checked AFTER the identity is still an identity taken.
    expect(judgeTunnelBinder('sis-api', obs([at({ status: 403 })])).verdict).toBe('mock');
  });

  it('a refusal is clear: 401, or a 403 on a probe whose 403 is a refusal', () => {
    expect(judgeTunnelBinder('programs-api', obs([at({ status: 401 })])).verdict).toBe('clear');
    expect(judgeTunnelBinder('programs-api', obs([at({ status: 403 })])).verdict).toBe('clear');
  });

  it('cannot decide ⇒ undecided (refuses): a timeout, a server error, a live pid with nothing on the port', () => {
    expect(judgeTunnelBinder('programs-api', obs([at({ error: 'no answer within 2000 ms' })])).verdict).toBe('undecided');
    expect(judgeTunnelBinder('authz-api', obs([at({ status: 503 })])).verdict).toBe('undecided');
    expect(judgeTunnelBinder('authz-api', obs([at(ABSENT)], { pidAlive: true })).verdict).toBe('undecided');
  });

  it('nothing listening and nothing recorded alive ⇒ absent', () => {
    expect(judgeTunnelBinder('authz-api', obs([at(ABSENT), { address: '[::1]', outcome: ABSENT }])).verdict).toBe('absent');
  });

  it('the worst address wins: mock on one loopback address is mock', () => {
    const v = judgeTunnelBinder('programs-api', obs([at({ status: 401 }), { address: '[::1]', outcome: { status: 200 } }]));
    expect(v.verdict).toBe('mock');
    expect(v.detail).toContain('[::1]');
  });

  it('a premock checkout that also takes a malformed value is pre-mock (reported, not refused); one that refuses it is mock', () => {
    expect(judgeTunnelBinder('sessions-api', obs([at({ status: 200 }, { status: 200 })])).verdict).toBe('pre-mock');
    expect(judgeTunnelBinder('sessions-api', obs([at({ status: 200 }, { status: 401 })])).verdict).toBe('mock');
    // Unreadable answer to the malformed value: cannot clear it ⇒ mock.
    expect(judgeTunnelBinder('sessions-api', obs([at({ status: 200 }, { error: 'reset' })])).verdict).toBe('mock');
    // Not a premock probe: a malformed value taken changes nothing.
    expect(judgeTunnelBinder('programs-api', obs([at({ status: 200 }, { status: 200 })])).verdict).toBe('mock');
  });

  it('a binder with no read-only probe that is listening is decided by its recorded launch, and refused without one', () => {
    expect(judgeTunnelBinder('chat-api', obs([at({ status: 200 })], { recorded: 'off' })).verdict).toBe('clear');
    expect(judgeTunnelBinder('chat-api', obs([at({ status: 200 })], { recorded: 'mock' })).verdict).toBe('mock');
    expect(judgeTunnelBinder('chat-api', obs([at({ status: 200 })])).verdict).toBe('undecided');
    expect(judgeTunnelBinder('chat-api', obs([at(ABSENT)])).verdict).toBe('absent');
  });

  it('recordedSwitch reads a contract body', () => {
    expect(recordedSwitch(JSON.stringify({ SAGA_LOCAL_SERVICE_IDENTITY: 'mock' }))).toBe('mock');
    expect(recordedSwitch(JSON.stringify({ SAGA_LOCAL_SERVICE_IDENTITY: '' }))).toBe('off');
    expect(recordedSwitch(JSON.stringify({ OTHER: 'x' }))).toBeNull();
    expect(recordedSwitch('{nope')).toBeNull();
    expect(recordedSwitch(null)).toBeNull();
  });

  it('the refusal names each service and the way out, including --state-dir', () => {
    const msg = tunnelBinderRefusal([
      { service: 'programs-api', verdict: 'mock', detail: 'took a bare service name' },
      { service: 'chat-api', verdict: 'undecided', detail: 'listening' },
    ]);
    expect(msg).toMatch(/^refusing to attach the tunnel/);
    expect(msg).toContain('programs-api: mock verifier bound');
    expect(msg).toContain('chat-api: cannot tell');
    expect(msg).toContain('`ss stack down`, then `ss stack up --tunnel`');
    expect(msg).toContain('--state-dir');
  });
});
