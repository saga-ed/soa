/**
 * What is true about the tunnel RIGHT NOW (soa#605) — the IO half of the rule
 * "a mock-verifying process never sits behind a public name".
 *
 * `--tunnel` on one `up` is not the tunnel's state: the reverse tunnels are a
 * separate `frpc` process that `stack tunnel up|down` starts and stops on its
 * own, and that outlives `stack down` and `stack restart`. So the switch is
 * decided from facts read here, not from a flag:
 *
 *  - `live()` — may frpc be running? True when the pid vendor/tunnel.sh records
 *    in `<tunnel state dir>/frpc.pid` is alive, OR any process named `frpc` is
 *    running (one started by hand never writes that pid file), OR the process
 *    list cannot be read at all (fail closed: the mock stays off). A launch made
 *    while it is live is a tunnelled launch, whatever flags it was given.
 *  - `mockLaunched()` — which services were last launched WITH the switch? The
 *    launcher records each guarded service's adopt contract in
 *    `<stateDir>/<id>.env-contract`; attaching the tunnel is refused while one of
 *    them records `mock` and may still be running.
 *
 * The tunnel fronts the FIXED slot-0 ports, so both apply to slot 0 only.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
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

/** Why the tunnel counts as attached (or that it does not). */
export type TunnelLiveness =
  | { live: false }
  | { live: true; why: 'pid-file' | 'process' | 'unknown'; detail: string };

export interface TunnelState {
  /** True when the tunnel's frpc process is, or cannot be ruled out to be, running. */
  live(): boolean;
  /** `live()` with the reason. Optional so a test fake can supply `live()` alone. */
  liveness?(): TunnelLiveness;
  /** Is the pid the launcher recorded for `id` under `stateDir` alive? Optional for test fakes (⇒ false). */
  servicePidAlive?(stateDir: string, id: ServiceId): boolean;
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
  /**
   * The pids of every running process named `frpc`; `null` when the process
   * list cannot be read. Default `findFrpcProcesses`.
   */
  findFrpc?: () => number[] | null;
}

/** The process name the tunnel client runs as. */
export const FRPC_PROCESS_NAME = 'frpc';

/**
 * Every running process named `frpc`, however it was started: `/proc/<pid>/comm`
 * where there is a `/proc`, else `pgrep -x frpc`. `null` when neither can answer
 * (the caller then treats the tunnel as attached). Never throws.
 */
export function findFrpcProcesses(): number[] | null {
  let entries: string[] | null = null;
  try {
    entries = readdirSync('/proc');
  } catch {
    entries = null;
  }
  if (entries !== null && entries.includes('self')) {
    const pids: number[] = [];
    for (const e of entries) {
      if (!/^\d+$/.test(e)) continue;
      let comm: string;
      try {
        comm = readFileSync(`/proc/${e}/comm`, 'utf8').trim();
      } catch {
        continue; // exited between the listing and the read
      }
      if (comm === FRPC_PROCESS_NAME) pids.push(Number.parseInt(e, 10));
    }
    return pids;
  }
  try {
    const out = execFileSync('pgrep', ['-x', FRPC_PROCESS_NAME], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\s+/).filter((t) => /^\d+$/.test(t)).map((t) => Number.parseInt(t, 10));
  } catch (err) {
    // pgrep: exit 1 = no match. Anything else (not installed, error) = cannot tell.
    return (err as { status?: number }).status === 1 ? [] : null;
  }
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
  const findFrpc = deps.findFrpc ?? findFrpcProcesses;

  const pidFileAlive = (path: string): boolean => {
    const raw = readFile(path)?.trim();
    if (!raw || !/^\d+$/.test(raw)) return false;
    const pid = Number.parseInt(raw, 10);
    return pid > 0 && alive(pid);
  };

  const liveness = (): TunnelLiveness => {
    const pidFile = join(tunnelStateDir, FRPC_PID_FILE);
    if (pidFileAlive(pidFile)) return { live: true, why: 'pid-file', detail: `the pid in ${pidFile} is running` };
    const procs = findFrpc();
    if (procs === null) {
      return { live: true, why: 'unknown', detail: 'the process list could not be read, so a running frpc cannot be ruled out' };
    }
    if (procs.length > 0) {
      return { live: true, why: 'process', detail: `an frpc process is running (pid ${procs.join(', ')}) that tunnel.sh did not record` };
    }
    return { live: false };
  };

  return {
    live: () => liveness().live,
    liveness,
    servicePidAlive: (stateDir, id) => pidFileAlive(pidFilePath(stateDir, id)),
    contract: (stateDir, id) => readFile(contractFilePath(stateDir, id)),
    mockLaunched(stateDir: string): MockLaunched[] {
      return Object.values(m.services)
        .filter((def) => def.adoptEnv?.includes(SERVICE_IDENTITY_ENV_KEY))
        .filter((def) => contractRecordsMock(readFile(contractFilePath(stateDir, def.id))))
        .map((def) => ({ id: def.id, pidAlive: pidFileAlive(pidFilePath(stateDir, def.id)) }));
    },
  };
}
