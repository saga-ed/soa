/**
 * What is true about the tunnel RIGHT NOW (soa#605) — the IO half of the rule
 * "a mock-verifying process never sits behind a public name".
 *
 * `--tunnel` on one `up` is not the tunnel's state: the reverse tunnels are a
 * separate `frpc` process that `stack tunnel up|down` starts and stops on its
 * own, and that outlives `stack down` and `stack restart`. So the switch is
 * decided from two facts read here, not from a flag:
 *
 *  - `live()` — is frpc running? vendor/tunnel.sh records its pid in
 *    `<tunnel state dir>/frpc.pid`. A launch made while it is running is a
 *    tunnelled launch, whatever flags it was given.
 *  - `mockLaunched()` — which services were last launched WITH the switch? The
 *    launcher records each guarded service's adopt contract in
 *    `<stateDir>/<id>.env-contract`; attaching the tunnel is refused while one of
 *    them records `mock` and may still be running.
 *
 * The tunnel fronts the FIXED slot-0 ports, so both apply to slot 0 only.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { manifest as defaultManifest } from '../core/manifest/index.js';
import type { Manifest, ServiceId } from '../core/manifest/index.js';
import { SERVICE_IDENTITY_ENV_KEY, contractRecordsMock } from '../core/service-identity.js';
import { contractFilePath, pidFilePath } from './launcher.js';

/** vendor/tunnel.sh `STATE` — where it keeps `frpc.pid`. Fixed there, so fixed here. */
export const TUNNEL_STATE_DIR = '/tmp/sds-synthetic';
export const FRPC_PID_FILE = 'frpc.pid';

/** A service whose recorded launch contract carries the mock switch. */
export interface MockLaunched {
  id: ServiceId;
  /** Whether the pid the launcher recorded for it is still alive. */
  pidAlive: boolean;
}

export interface TunnelState {
  /** True when the tunnel's frpc process is running. */
  live(): boolean;
  /** Services under `stateDir` last launched with the mock switch set. */
  mockLaunched(stateDir: string): MockLaunched[];
  /** The adopt contract the launcher recorded for `id` under `stateDir` (its JSON body), or null. */
  contract(stateDir: string, id: ServiceId): string | null;
}

export interface TunnelStateDeps {
  /** Where tunnel.sh keeps `frpc.pid`. Default `TUNNEL_STATE_DIR`. */
  tunnelStateDir?: string;
  /** Read a file, `null` when absent/unreadable. Default `fs.readFileSync`. */
  readFile?: (path: string) => string | null;
  /** Is this pid a live process? Default `process.kill(pid, 0)`. */
  alive?: (pid: number) => boolean;
  manifest?: Manifest;
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else — still running.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function makeTunnelState(deps: TunnelStateDeps = {}): TunnelState {
  const tunnelStateDir = deps.tunnelStateDir ?? TUNNEL_STATE_DIR;
  const readFile = deps.readFile ?? readOrNull;
  const alive = deps.alive ?? pidAlive;
  const m = deps.manifest ?? defaultManifest;

  const pidFileAlive = (path: string): boolean => {
    const raw = readFile(path)?.trim();
    if (!raw || !/^\d+$/.test(raw)) return false;
    const pid = Number.parseInt(raw, 10);
    return pid > 0 && alive(pid);
  };

  return {
    live: () => pidFileAlive(join(tunnelStateDir, FRPC_PID_FILE)),
    contract: (stateDir, id) => readFile(contractFilePath(stateDir, id)),
    mockLaunched(stateDir: string): MockLaunched[] {
      return Object.values(m.services)
        .filter((def) => def.adoptEnv?.includes(SERVICE_IDENTITY_ENV_KEY))
        .filter((def) => contractRecordsMock(readFile(contractFilePath(stateDir, def.id))))
        .map((def) => ({ id: def.id, pidAlive: pidFileAlive(pidFilePath(stateDir, def.id)) }));
    },
  };
}
