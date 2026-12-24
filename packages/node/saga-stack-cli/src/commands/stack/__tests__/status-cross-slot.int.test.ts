/**
 * `stack status` / `stack verify` report a RUNNING slot's peer URLs that point at
 * another slot (docs/slots.md "Peer URLs"). Report-only: neither `healthy` nor
 * verify's exit code moves. The running-env scan seam is faked
 * (`BaseCommand.prototype.getRunningEnvScan`), as is every probe — no real slot
 * is read.
 */

import { resolve } from 'node:path';
import { Config } from '@oclif/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseCommand } from '../../../base-command.js';
import type { CrossSlotFinding } from '../../../core/slot-isolation.js';
import type { HealthProber } from '../../../runtime/health.js';
import type { ForeignProcs, RunningEnvScan, RunningEnvScanOptions, RunningEnvScanResult } from '../../../runtime/index.js';
import StackStatus from '../status.js';
import StackVerify from '../verify.js';

const PKG_ROOT = process.cwd();
const SOA_ROOT = resolve(PKG_ROOT, '..', '..', '..');
const WS = ['--soa', SOA_ROOT, '--dev', '/fixed/dev'];

const FINDING: CrossSlotFinding = {
  service: 'sessions-api',
  key: 'SCHEDULING_API_URL',
  value: 'http://localhost:3008',
  port: 3008,
  owner: { slot: 0, id: 'scheduling-api', kind: 'service' },
  source: 'running',
};

let config: Config;
let out: string[];
let scans: RunningEnvScanOptions[];

function installScan(result: RunningEnvScanResult): void {
  scans = [];
  const fake: RunningEnvScan = {
    async scan(opts) {
      scans.push(opts);
      return result;
    },
  };
  vi.spyOn(BaseCommand.prototype as unknown as { getRunningEnvScan: () => RunningEnvScan }, 'getRunningEnvScan').mockReturnValue(fake);
}

beforeEach(async () => {
  config = await Config.load(PKG_ROOT);
  const prober: HealthProber = { probe: async () => ({ ok: true, status: 200 }) };
  vi.spyOn(BaseCommand.prototype as unknown as { getProber: () => HealthProber }, 'getProber').mockReturnValue(prober);
  const foreign: ForeignProcs = { find: async () => [], reap: async () => [] };
  vi.spyOn(BaseCommand.prototype as unknown as { getForeignProcs: () => ForeignProcs }, 'getForeignProcs').mockReturnValue(foreign);
  vi.spyOn(BaseCommand.prototype as unknown as { getRepoDirCheck: () => (d: string) => boolean }, 'getRepoDirCheck').mockReturnValue(() => true);
  vi.spyOn(BaseCommand.prototype as unknown as { getClaimReader: () => { read: () => null } }, 'getClaimReader').mockReturnValue({ read: () => null });
  out = [];
  vi.spyOn(BaseCommand.prototype as unknown as { log: (m?: string) => void }, 'log').mockImplementation((m?: string) => {
    out.push(String(m ?? ''));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('stack status — cross-slot peer URLs in a running slot', () => {
  it('slot 8: names the service, setting and owner; healthy is unchanged', async () => {
    installScan({ findings: [FINDING], unreadable: ['programs-api'] });
    await StackStatus.run(['--slot', '8', '--only', 'sessions-api', '--no-provenance', ...WS], config);
    expect(scans).toHaveLength(1);
    expect(scans[0]!.slot).toBe(8);
    expect(scans[0]!.portOverrides?.['sessions-api']).toBe(11007);
    expect(out).toContain("⚠ cross-slot: sessions-api SCHEDULING_API_URL=http://localhost:3008 → port 3008 is slot 0's scheduling-api");
    expect(out).toContain('· peer URLs not checked (environment unreadable): programs-api');
    expect(out.at(-1)).toMatch(/services up · ⚠ 1 setting\(s\) point at another slot$/);
  });

  it('--porcelain and --output-json carry the findings', async () => {
    installScan({ findings: [FINDING], unreadable: [] });
    await StackStatus.run(['--slot', '8', '--only', 'sessions-api', '--no-provenance', '--porcelain', ...WS], config);
    expect(out).toContain('crossSlot.sessions-api.SCHEDULING_API_URL=3008');
    expect(out).toContain('crossSlotOk=false');
    expect(out).toContain('healthy=true');

    out = [];
    await StackStatus.run(['--slot', '8', '--only', 'sessions-api', '--no-provenance', '--output-json', ...WS], config);
    const json = JSON.parse(out.join('\n'));
    expect(json.crossSlot.findings).toEqual([
      { service: 'sessions-api', key: 'SCHEDULING_API_URL', value: 'http://localhost:3008', port: 3008, ownerSlot: 0, owner: 'scheduling-api' },
    ]);
    expect(json.summary.crossSlot).toBe(1);
    expect(json.healthy).toBe(true);
  });

  it('slot 0 is not scanned', async () => {
    installScan({ findings: [FINDING], unreadable: [] });
    await StackStatus.run(['--only', 'sessions-api', '--no-provenance', '--porcelain', ...WS], config);
    expect(scans).toEqual([]);
    expect(out.some((l) => l.startsWith('crossSlot'))).toBe(false);
  });
});

describe('stack verify — cross-slot peer URLs are warn-only', () => {
  it('slot 8: reports the finding and still passes', async () => {
    installScan({ findings: [FINDING], unreadable: [] });
    const exit = vi.spyOn(StackVerify.prototype as unknown as { exit: (c?: number) => never }, 'exit');
    await StackVerify.run(['--slot', '8', '--only', 'sessions-api', ...WS], config);
    expect(out).toContain("⚠ cross-slot: sessions-api SCHEDULING_API_URL=http://localhost:3008 → port 3008 is slot 0's scheduling-api");
    expect(out.at(-1)).toMatch(/^verify: PASS .*1 setting\(s\) point at another slot/);
    expect(exit).not.toHaveBeenCalled();
  });

  it('--porcelain carries crossSlot lines', async () => {
    installScan({ findings: [FINDING], unreadable: [] });
    await StackVerify.run(['--slot', '8', '--only', 'sessions-api', '--porcelain', ...WS], config);
    expect(out).toContain('crossSlot.sessions-api.SCHEDULING_API_URL=3008');
    expect(out).toContain('passed=true');
  });
});
