/**
 * Tunnel state (soa#605) — the real store over a temp dir. The global setup
 * replaces `makeTunnelState` with an inert fake, so the real one is imported
 * explicitly here.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contractRecordsMock, tunnelRefusal } from '../../core/service-identity.js';

const { makeTunnelState, TUNNEL_STATE_DIR } =
  await vi.importActual<typeof import('../tunnel-state.js')>('../tunnel-state.js');

const KEY = 'SAGA_LOCAL_SERVICE_IDENTITY';
/** A pid that cannot be a live process (above the kernel's pid_max ceiling). */
const DEAD_PID = 2 ** 30;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ss-tunnel-state-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('tunnel state — is frpc running', () => {
  it('reads the pid file tunnel.sh writes, in tunnel.sh’s own state dir', () => {
    expect(TUNNEL_STATE_DIR).toBe('/tmp/sds-synthetic');
    const state = makeTunnelState({ tunnelStateDir: dir });
    expect(state.live()).toBe(false); // no pid file

    writeFileSync(join(dir, 'frpc.pid'), `${process.pid}\n`);
    expect(state.live()).toBe(true);

    writeFileSync(join(dir, 'frpc.pid'), `${DEAD_PID}\n`);
    expect(state.live()).toBe(false); // tunnel.sh down / frpc died

    writeFileSync(join(dir, 'frpc.pid'), 'not-a-pid\n');
    expect(state.live()).toBe(false);
  });

  it('a pid that exists but belongs to another user still counts as running', () => {
    const eperm = Object.assign(new Error('eperm'), { code: 'EPERM' });
    const spy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw eperm;
    });
    writeFileSync(join(dir, 'frpc.pid'), '4242\n');
    try {
      expect(makeTunnelState({ tunnelStateDir: dir }).live()).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('tunnel state — who was launched with the mock switch', () => {
  it('lists exactly the mock-capable services whose recorded contract says mock', () => {
    const state = makeTunnelState({ tunnelStateDir: dir });
    expect(state.mockLaunched(dir)).toEqual([]);

    writeFileSync(join(dir, 'programs-api.env-contract'), JSON.stringify({ CORS_ORIGIN: 'x', [KEY]: 'mock' }));
    writeFileSync(join(dir, 'programs-api.pid'), `${process.pid}\n`);
    // Launched under a tunnel: the switch is recorded EMPTY.
    writeFileSync(join(dir, 'authz-api.env-contract'), JSON.stringify({ CORS_ORIGIN: 'x', [KEY]: '' }));
    // Not a mock-capable service: its contract never carries the key, and is not consulted.
    writeFileSync(join(dir, 'iam-api.env-contract'), JSON.stringify({ [KEY]: 'mock' }));
    expect(state.mockLaunched(dir)).toEqual([{ id: 'programs-api', pidAlive: true }]);

    writeFileSync(join(dir, 'authz-api.env-contract'), JSON.stringify({ [KEY]: 'mock' }));
    writeFileSync(join(dir, 'authz-api.pid'), `${DEAD_PID}\n`);
    expect(state.mockLaunched(dir)).toEqual([
      { id: 'authz-api', pidAlive: false },
      { id: 'programs-api', pidAlive: true },
    ]);
  });

  it('contractRecordsMock: only the exact value, never a malformed or absent record', () => {
    expect(contractRecordsMock(JSON.stringify({ [KEY]: 'mock' }))).toBe(true);
    expect(contractRecordsMock(JSON.stringify({ [KEY]: '' }))).toBe(false);
    expect(contractRecordsMock(JSON.stringify({ CORS_ORIGIN: 'mock' }))).toBe(false);
    expect(contractRecordsMock('null')).toBe(false);
    expect(contractRecordsMock('{not json')).toBe(false);
    expect(contractRecordsMock(null)).toBe(false);
  });

  it('the refusal names the services and the way out', () => {
    const msg = tunnelRefusal(['programs-api']);
    expect(msg).toContain('refusing to attach the tunnel: programs-api was launched with SAGA_LOCAL_SERVICE_IDENTITY=mock');
    expect(msg).toContain('`ss stack down`, then `ss stack up --tunnel`');
  });
});
