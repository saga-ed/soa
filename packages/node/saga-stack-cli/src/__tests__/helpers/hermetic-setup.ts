/**
 * Global vitest setup: nothing a suite does may depend on, or touch, the real
 * `/tmp/sds-synthetic` of the machine running it.
 *
 *  - The per-slot sessions read secret (qboard#967) writes a file under the
 *    slot's state dir, so it is switched OFF here through its documented
 *    opt-out. The suites that exercise it inject a fake store
 *    (`BaseCommand.prototype.getSlotSecretStore`) or call the real one against
 *    their own temp dir.
 *  - The tunnel state (soa#605) reads tunnel.sh's `frpc.pid` and the launcher's
 *    recorded contracts there; a developer with a live tunnel would otherwise
 *    see every launch test flip the mock switch off. The default store is
 *    replaced by "no tunnel, nothing recorded". The suites that exercise it spy
 *    `BaseCommand.prototype.getTunnelState`, or build the real one over their
 *    own temp dir via `vi.importActual`.
 *  - The exposure check (soa#605): see the mock at the bottom.
 */
import { vi } from 'vitest';

process.env.SAGA_STACK_SESSIONS_READ_SECRET = 'off';

vi.mock('../../runtime/tunnel-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtime/tunnel-state.js')>()),
  makeTunnelState: () => ({ live: () => false, mockLaunched: () => [], contract: () => null }),
}));

// The post-launch exposure check (soa#605) sends requests to the machine's own
// non-loopback addresses. By default a suite sees a machine with none; the
// suites that exercise it inject a probe (`BaseCommand.prototype.getMockExposureProbe`)
// or call `makeMockExposureProbe` with their own fetch and address list.
vi.mock('../../runtime/service-identity.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../runtime/service-identity.js')>();
  return { ...real, makeMockExposureProbe: (fetchFn?: Parameters<typeof real.makeMockExposureProbe>[0], hosts = () => [] as string[]) => real.makeMockExposureProbe(fetchFn, hosts) };
});
