/**
 * The sessions lifecycle read secret in a slot (qboard#967, soa#488) — PURE.
 *
 * sessions-api gates its lifecycle read on a value shared with its readers.
 * Unset, it answers 503 and every reader quietly switches its feature off —
 * which is how every local stack ran before `ss` set it.
 *
 * It is a value shared between processes of ONE slot, so `ss` generates one per
 * slot and hands it to sessions-api and to every reader.
 *
 * The value is merged into the holder's env at spawn only: it is never part of
 * `resolveLaunchEnv`, never printed, and never part of an adopt contract. What
 * the contract carries instead is `READ_SECRET_ID_KEY` — a short digest of the
 * value — so a reader and a sessions-api launched against DIFFERENT generations
 * of the slot secret are refused rather than adopted into a mesh that 401s.
 */

import type { ServiceId } from './manifest/index.js';

/** File under the slot's state dir holding the generated value (mode 0600). */
export const SESSIONS_READ_SECRET_FILE = 'sessions-read-secret';

/** Non-secret launch-env key carrying a short digest of the value (adopt-contract key). */
export const READ_SECRET_ID_KEY = 'SAGA_STACK_SESSIONS_READ_SECRET_ID';

/** Opt-out env var (`off`): leave the read secret unset, exactly as before. */
export const READ_SECRET_ENV_VAR = 'SAGA_STACK_SESSIONS_READ_SECRET';

/**
 * Who holds the value, and under which env name (the name each service reads).
 * ads-adm-api's holder is its sweep job (`ss stack run-job`), not the API process.
 */
export const READ_SECRET_ENV_KEYS: Partial<Record<ServiceId, string>> = {
  'sessions-api': 'LIFECYCLE_READ_SHARED_SECRET',
  'connect-api': 'SESSIONS_READ_SECRET',
  'ads-adm-api': 'SESSIONS_READ_SECRET',
};

/** The generated value plus what may be shown about it. */
export interface SlotReadSecret {
  /** The secret itself — spawn env only. */
  value: string;
  /** Short digest of `value` — safe to print and to fingerprint. */
  id: string;
  /** Absolute path of the 0600 file it is kept in. */
  path: string;
}

/** Services in `services` that hold the read secret (only when sessions-api is launching). */
export function readSecretHolders(services: readonly ServiceId[]): ServiceId[] {
  if (!services.includes('sessions-api')) return [];
  return services.filter((id) => READ_SECRET_ENV_KEYS[id] !== undefined);
}

/** The launch env one holder gets: the secret under its own name, plus the digest marker. */
export function readSecretEnv(service: ServiceId, secret: SlotReadSecret): Record<string, string> {
  const key = READ_SECRET_ENV_KEYS[service];
  return key === undefined ? {} : { [key]: secret.value, [READ_SECRET_ID_KEY]: secret.id };
}
