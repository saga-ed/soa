/**
 * Per-slot generated secrets (qboard#967) — the one place `ss` writes a secret
 * to disk, and why.
 *
 * The sessions read secret must be the SAME value in sessions-api and in every
 * reader, across separate `ss` invocations (a later `up` that relaunches only
 * connect-api) and for the attendance sweep a developer runs by hand. A value
 * held only in memory cannot do that, so it is kept in ONE file under the
 * slot's state dir:
 *
 *   <stateDir>/sessions-read-secret     mode 0600, owner-only
 *
 * The state dir is a predictable path under world-writable /tmp, so on a shared
 * host another user can get there first. Nothing is read from or written
 * through a path this user does not own:
 *  - the state dir must be a real directory owned by the current user;
 *  - the file is opened with `O_NOFOLLOW` and checked ON THE OPEN DESCRIPTOR: a
 *    symlink, a non-regular file or a file owned by someone else is REFUSED (an
 *    error naming the path), never read, written or chmod-ed;
 *  - a file of our own that other users could read (any group/other mode bit) is
 *    treated as disclosed: a value is never handed out from it. A bring-up
 *    replaces it with a new value (so every holder is relaunched on the next
 *    `up`); a read-only caller is refused;
 *  - a new value is created exclusively (`wx`), which never follows a link; a
 *    malformed file of our own is unlinked first, not overwritten in place.
 *
 * The value is generated here, per slot, from 32 random bytes; it is not a
 * deployed credential and opens nothing outside the slot's own sessions-api. The
 * state dir lives under /tmp, so the value is regenerated after a reboot — when
 * every process that held the old one is gone too.
 */

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { READ_SECRET_ENV_VAR, SESSIONS_READ_SECRET_FILE } from '../core/sessions-read-secret.js';
import type { SlotReadSecret } from '../core/sessions-read-secret.js';

/** Resolve (creating on first use) the slot's read secret; `undefined` when opted out. */
export type SlotSecretStore = (stateDir: string, opts?: SlotSecretOptions) => SlotReadSecret | undefined;

export interface SlotSecretOptions {
  /**
   * `false` ⇒ READ ONLY: return the slot's existing value, or `undefined` when
   * there is none — nothing is created, removed or re-generated. For a caller
   * that joins a running slot (`ss stack run-job`): a value generated now would
   * be one the slot's sessions-api does not hold. Default `true`.
   */
  create?: boolean;
}

const digest = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 12);

/** A plausible generated value: 64 hex characters, nothing else. */
const VALID = /^[0-9a-f]{64}$/;

/** Not ours to trust: the caller is told which path and what to do. */
function refuse(path: string, why: string): never {
  throw new Error(
    `sessions read secret: refusing to use ${path} — ${why}. Remove it (or set ${READ_SECRET_ENV_VAR}=off) and re-run.`,
  );
}

/** Owned by the current user (always true where the platform has no uids). */
function ownedByMe(st: Stats): boolean {
  return typeof process.getuid !== 'function' || st.uid === process.getuid();
}

/** Seams for the checks no unprivileged test can stage for real. */
export interface SlotSecretDeps {
  /** Is this file / dir owned by the current user? Default: uid comparison. */
  isMine?: (st: Stats) => boolean;
}

/**
 * Read the existing file's content through a descriptor that provably names a
 * regular file of ours. `null` ⇒ absent; `'disclosed'` ⇒ ours, but readable by
 * other users (its value is not to be used).
 */
function readOwned(path: string, mine: (st: Stats) => boolean): string | null | 'disclosed' {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    // ELOOP (EMLINK on some BSDs): the path is a symlink.
    if (code === 'ELOOP' || code === 'EMLINK') refuse(path, 'it is a symbolic link');
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) refuse(path, 'it is not a regular file');
    if (!mine(st)) refuse(path, 'it is owned by another user');
    if ((st.mode & 0o077) !== 0) return 'disclosed';
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function makeSlotSecretStore(env: NodeJS.ProcessEnv = process.env, deps: SlotSecretDeps = {}): SlotSecretStore {
  const mine = deps.isMine ?? ownedByMe;
  return (stateDir: string, opts: SlotSecretOptions = {}): SlotReadSecret | undefined => {
    if (env[READ_SECRET_ENV_VAR]?.trim().toLowerCase() === 'off') return undefined;
    const path = join(stateDir, SESSIONS_READ_SECRET_FILE);
    const create = opts.create !== false;

    if (create) mkdirSync(stateDir, { recursive: true });
    let dir: Stats;
    try {
      dir = lstatSync(stateDir);
    } catch (err) {
      if (!create && (err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    if (!dir.isDirectory()) refuse(stateDir, 'the state dir is not a real directory');
    if (!mine(dir)) refuse(stateDir, 'the state dir is owned by another user');

    const existing = readOwned(path, mine);
    if (existing === 'disclosed') {
      if (!create) refuse(path, 'other users can read it, so its value may be known to them (a bring-up replaces it)');
      // Ours, but readable by others: never hand that value out — replace it.
      unlinkSync(path);
    } else if (existing !== null) {
      const value = existing.trim();
      if (VALID.test(value)) return { value, id: digest(value), path };
      if (!create) return undefined;
      // A malformed file of OUR OWN is in the way: remove it, then create afresh.
      unlinkSync(path);
    }
    if (!create) return undefined;
    const value = randomBytes(32).toString('hex');
    try {
      writeFileSync(path, `${value}\n`, { mode: 0o600, flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      // Something appeared at the path between the check and the create.
      refuse(path, 'something else created it while the value was being generated');
    }
    return { value, id: digest(value), path };
  };
}
