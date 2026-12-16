/**
 * The running-slot peer-URL scan (`stack status` / `verify`): listeners resolved
 * through the SHARED `ForeignIo`, each listener's environment read through an
 * injected reader — no sockets, no `/proc` of any stack process. `readProcEnv`
 * is exercised on this test process's own pid (Linux only).
 */

import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { makeRealRunningEnvScan, readProcEnv } from '../provenance.js';
import type { ForeignIo } from '../foreign-procs.js';
import { deriveInstance } from '../../core/derive-instance.js';
import { manifest } from '../../core/manifest/index.js';
import type { ServiceId } from '../../core/manifest/index.js';

/** Listeners by port → pid; everything else is down. */
function fakeForeignIo(byPort: Record<number, number>): ForeignIo {
  return {
    pidOnPort: async (port: number) => byPort[port] ?? null,
    procInfo: async () => null,
    ownedPgids: () => [],
    killGroup: async () => false,
  } as unknown as ForeignIo;
}

describe('makeRealRunningEnvScan', () => {
  const slot8 = deriveInstance({ slot: 8 });
  const services = ['scheduling-api', 'sessions-api', 'programs-api'] as ServiceId[];

  it("reports a running service whose env points at another slot; skips what is down; lists what it can't read", async () => {
    const envs: Record<number, Record<string, string> | null> = {
      // sessions-api as found on slot 8: no SCHEDULING_API_URL set by ss, one exported in the shell.
      101: { PORT: '11007', AUTHZ_API_URL: 'http://localhost:11200', SCHEDULING_API_URL: 'http://localhost:3008' },
      102: null, // programs-api: listening, environment unreadable
    };
    const scan = makeRealRunningEnvScan(
      (pid) => envs[pid] ?? null,
      fakeForeignIo({ 11007: 101, 11006: 102 }), // scheduling-api (11008) is down
    );
    const res = await scan.scan({ manifest, slot: 8, services, portOverrides: slot8.portOverrides });
    expect(res.findings.map((f) => [f.service, f.key, f.port, f.owner.slot, f.owner.id, f.source])).toEqual([
      ['sessions-api', 'SCHEDULING_API_URL', 3008, 0, 'scheduling-api', 'running'],
    ]);
    expect(res.unreadable).toEqual(['programs-api']);
  });

  it('a clean slot reports nothing', async () => {
    const scan = makeRealRunningEnvScan(
      () => ({ SCHEDULING_API_URL: 'http://localhost:11008', PROGRAMS_API_URL: 'http://localhost:11006', PORT: '11007' }),
      fakeForeignIo({ 11007: 7 }),
    );
    expect(await scan.scan({ manifest, slot: 8, services, portOverrides: slot8.portOverrides })).toEqual({
      findings: [],
      unreadable: [],
    });
  });
});

describe('readProcEnv', () => {
  it.runIf(existsSync('/proc/self/environ'))('parses this process\'s own /proc/<pid>/environ', () => {
    const env = readProcEnv(process.pid);
    expect(env).not.toBeNull();
    expect(typeof env!.PATH).toBe('string');
  });

  it('answers null for a pid it cannot read (never throws)', () => {
    expect(readProcEnv(2 ** 30)).toBeNull();
  });
});
