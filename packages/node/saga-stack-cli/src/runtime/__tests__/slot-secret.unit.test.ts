/**
 * Per-slot sessions read secret store (qboard#967). Uses a real temp dir — the
 * point of the module is the file it writes and that file's permissions.
 */

import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  READ_SECRET_ENV_KEYS,
  READ_SECRET_ID_KEY,
  SESSIONS_READ_SECRET_FILE,
  readSecretEnv,
  readSecretHolders,
} from '../../core/sessions-read-secret.js';
import { manifest } from '../../core/manifest/index.js';
import { makeSlotSecretStore } from '../slot-secret.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ss-slot-secret-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('makeSlotSecretStore', () => {
  it('generates a 256-bit value into an owner-only file under the state dir', () => {
    const stateDir = join(dir, 'state-s8'); // does not exist yet
    const secret = makeSlotSecretStore({})(stateDir)!;
    expect(secret.value).toMatch(/^[0-9a-f]{64}$/);
    expect(secret.path).toBe(join(stateDir, SESSIONS_READ_SECRET_FILE));
    expect(readFileSync(secret.path, 'utf8')).toBe(`${secret.value}\n`);
    expect(statSync(secret.path).mode & 0o777).toBe(0o600);
    // The id is a digest: short, and not a prefix of the value.
    expect(secret.id).toMatch(/^[0-9a-f]{12}$/);
    expect(secret.value.includes(secret.id)).toBe(false);
  });

  it('reuses the same value on every later call (sessions-api and its readers must agree)', () => {
    const store = makeSlotSecretStore({});
    const first = store(dir)!;
    expect(store(dir)).toEqual(first);
    expect(makeSlotSecretStore({})(dir)).toEqual(first);
  });

  it('two slots get different values', () => {
    const store = makeSlotSecretStore({});
    expect(store(join(dir, 's1'))!.value).not.toBe(store(join(dir, 's2'))!.value);
  });

  it('re-tightens a file whose mode was loosened, and replaces a malformed one', () => {
    const store = makeSlotSecretStore({});
    const first = store(dir)!;
    chmodSync(first.path, 0o644);
    expect(store(dir)).toEqual(first);
    expect(statSync(first.path).mode & 0o777).toBe(0o600);

    writeFileSync(first.path, 'not-a-secret\n', { mode: 0o644 });
    const replaced = store(dir)!;
    expect(replaced.value).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(replaced.path).mode & 0o777).toBe(0o600);
  });

  it('refuses a pre-planted symlink: the link target is neither written, chmod-ed nor trusted', () => {
    const stateDir = join(dir, 'state');
    mkdirSync(stateDir);
    const link = join(stateDir, SESSIONS_READ_SECRET_FILE);

    // (1) a link to someone's file — the old fallback overwrote it and set it 0600.
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'do not touch\n', { mode: 0o644 });
    symlinkSync(victim, link);
    expect(() => makeSlotSecretStore({})(stateDir)).toThrow(/refusing to use .*sessions-read-secret — it is a symbolic link/);
    expect(readFileSync(victim, 'utf8')).toBe('do not touch\n');
    expect(statSync(victim).mode & 0o777).toBe(0o644);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    // (2) a link to a well-formed value the planter knows — it must not be adopted.
    writeFileSync(victim, `${'a'.repeat(64)}\n`);
    expect(() => makeSlotSecretStore({})(stateDir)).toThrow(/symbolic link/);

    // (3) a dangling link — the exclusive create must not follow it.
    rmSync(victim);
    expect(() => makeSlotSecretStore({})(stateDir)).toThrow(/refusing to use/);
    expect(() => statSync(victim)).toThrow();
  });

  it('refuses a non-regular file at the path, and a state dir that is itself a symlink', () => {
    const stateDir = join(dir, 'state');
    mkdirSync(join(stateDir, SESSIONS_READ_SECRET_FILE), { recursive: true });
    expect(() => makeSlotSecretStore({})(stateDir)).toThrow(/not a regular file/);

    const real = join(dir, 'real');
    mkdirSync(real);
    symlinkSync(real, join(dir, 'linked'));
    expect(() => makeSlotSecretStore({})(join(dir, 'linked'))).toThrow(/not a real directory/);
    expect(() => statSync(join(real, SESSIONS_READ_SECRET_FILE))).toThrow();
  });

  it.runIf(typeof process.getuid === 'function')('refuses a file or state dir owned by another user', () => {
    const store = makeSlotSecretStore({});
    const first = store(dir)!;
    const uid = process.getuid!();
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    try {
      expect(() => store(dir)).toThrow(/owned by another user/);
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(first.path, 'utf8')).toBe(`${first.value}\n`);
  });

  it('SAGA_STACK_SESSIONS_READ_SECRET=off writes nothing and returns undefined', () => {
    expect(makeSlotSecretStore({ SAGA_STACK_SESSIONS_READ_SECRET: 'off' })(dir)).toBeUndefined();
    expect(() => statSync(join(dir, SESSIONS_READ_SECRET_FILE))).toThrow();
  });
});

describe('read-only (`create: false`) — a job joining a running slot', () => {
  it('returns the existing value and changes nothing', () => {
    const made = makeSlotSecretStore({})(dir)!;
    expect(makeSlotSecretStore({})(dir, { create: false })).toEqual(made);
  });

  it('never creates: no state dir, no file, a malformed file — all undefined, all left as found', () => {
    const missing = join(dir, 'state-s8');
    expect(makeSlotSecretStore({})(missing, { create: false })).toBeUndefined();
    expect(() => statSync(missing)).toThrow();

    expect(makeSlotSecretStore({})(dir, { create: false })).toBeUndefined();
    expect(() => statSync(join(dir, SESSIONS_READ_SECRET_FILE))).toThrow();

    writeFileSync(join(dir, SESSIONS_READ_SECRET_FILE), 'not a secret\n', { mode: 0o600 });
    expect(makeSlotSecretStore({})(dir, { create: false })).toBeUndefined();
    expect(readFileSync(join(dir, SESSIONS_READ_SECRET_FILE), 'utf8')).toBe('not a secret\n');
  });

  it('still refuses a symbolic link, and honours the opt-out', () => {
    writeFileSync(join(dir, 'elsewhere'), `${'a'.repeat(64)}\n`);
    symlinkSync(join(dir, 'elsewhere'), join(dir, SESSIONS_READ_SECRET_FILE));
    expect(() => makeSlotSecretStore({})(dir, { create: false })).toThrow(/symbolic link/);
    expect(makeSlotSecretStore({ SAGA_STACK_SESSIONS_READ_SECRET: 'off' })(dir, { create: false })).toBeUndefined();
  });
});

describe('who holds the read secret', () => {
  const secret = { value: 'a'.repeat(64), id: 'abcdef012345', path: '/x/sessions-read-secret' };

  it('sessions-api and each reader get the SAME value under their own env name, plus the digest marker', () => {
    expect(readSecretEnv('sessions-api', secret)).toEqual({ LIFECYCLE_READ_SHARED_SECRET: secret.value, [READ_SECRET_ID_KEY]: secret.id });
    expect(readSecretEnv('connect-api', secret)).toEqual({ SESSIONS_READ_SECRET: secret.value, [READ_SECRET_ID_KEY]: secret.id });
    expect(readSecretEnv('ads-adm-api', secret)).toEqual({ SESSIONS_READ_SECRET: secret.value, [READ_SECRET_ID_KEY]: secret.id });
    expect(readSecretEnv('iam-api', secret)).toEqual({});
  });

  it('only when sessions-api is launching — a reader alone is not handed a value nothing verifies', () => {
    expect(readSecretHolders(['iam-api', 'sessions-api', 'connect-api', 'ads-adm-api'])).toEqual(['sessions-api', 'connect-api', 'ads-adm-api']);
    expect(readSecretHolders(['connect-api', 'ads-adm-api'])).toEqual([]);
  });

  it('no manifest entry carries a value key: never a launch.env literal, never an adopt-contract key', () => {
    const valueKeys = new Set(Object.values(READ_SECRET_ENV_KEYS));
    expect(valueKeys.has(READ_SECRET_ID_KEY)).toBe(false);
    for (const def of Object.values(manifest.services)) {
      for (const key of [...Object.keys(def.launch.env), ...(def.adoptEnv ?? [])]) {
        expect(valueKeys.has(key), `${def.id}: ${key}`).toBe(false);
      }
    }
  });
});
