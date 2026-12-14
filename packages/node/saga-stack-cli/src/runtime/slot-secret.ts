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
 * created exclusively (`wx`) so a symlink or a pre-existing file is never
 * written through. It is generated here, per slot, from 32 random bytes; it is
 * not a deployed credential and opens nothing outside the slot's own
 * sessions-api. The state dir lives under /tmp, so the value is regenerated
 * after a reboot — when every process that held the old one is gone too.
 */

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { READ_SECRET_ENV_VAR, SESSIONS_READ_SECRET_FILE } from '../core/sessions-read-secret.js';
import type { SlotReadSecret } from '../core/sessions-read-secret.js';

/** Resolve (creating on first use) the slot's read secret; `undefined` when opted out. */
export type SlotSecretStore = (stateDir: string) => SlotReadSecret | undefined;

const digest = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 12);

/** A plausible generated value: 64 hex characters, nothing else. */
const VALID = /^[0-9a-f]{64}$/;

export function makeSlotSecretStore(env: NodeJS.ProcessEnv = process.env): SlotSecretStore {
  return (stateDir: string): SlotReadSecret | undefined => {
    if (env[READ_SECRET_ENV_VAR]?.trim().toLowerCase() === 'off') return undefined;
    const path = join(stateDir, SESSIONS_READ_SECRET_FILE);
    try {
      const existing = readFileSync(path, 'utf8').trim();
      if (VALID.test(existing)) {
        // Re-tighten in case the file was copied or its mode loosened.
        if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
        return { value: existing, id: digest(existing), path };
      }
    } catch {
      // absent — generate below.
    }
    const value = randomBytes(32).toString('hex');
    mkdirSync(stateDir, { recursive: true });
    try {
      writeFileSync(path, `${value}\n`, { mode: 0o600, flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      // A malformed file is in the way: replace its CONTENT, keep owner-only mode.
      writeFileSync(path, `${value}\n`, { mode: 0o600 });
      chmodSync(path, 0o600);
    }
    return { value, id: digest(value), path };
  };
}
