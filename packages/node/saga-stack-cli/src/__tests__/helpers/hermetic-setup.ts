/**
 * Global vitest setup: the per-slot sessions read secret (qboard#967) writes a
 * file under the slot's state dir, so it is switched OFF here through its
 * documented opt-out — no suite touches /tmp by accident. The suites that
 * exercise it inject a fake store (`BaseCommand.prototype.getSlotSecretStore`)
 * or call the real one against their own temp dir.
 */
process.env.SAGA_STACK_SESSIONS_READ_SECRET = 'off';
