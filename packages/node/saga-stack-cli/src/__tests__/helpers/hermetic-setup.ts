/**
 * Global vitest setup: nothing a suite does may depend on, or touch, the real
 * `/tmp/sds-synthetic` of the machine running it.
 *
 *  - The per-slot sessions read secret (qboard#967) writes a file under the
 *    slot's state dir, so it is switched OFF here through its documented
 *    opt-out. The suites that exercise it inject a fake store
 *    (`BaseCommand.prototype.getSlotSecretStore`) or call the real one against
 *    their own temp dir.
 *  - The tunnel state (soa#605) reads tunnel.sh's `frpc.pid`, the process list
 *    and the launcher's recorded contracts there; a developer with a live tunnel would otherwise
 *    see every launch test flip the mock switch off. The default store is
 *    replaced by "no tunnel, nothing recorded". The suites that exercise it spy
 *    `BaseCommand.prototype.getTunnelState`, or build the real one over their
 *    own temp dir via `vi.importActual`.
 *  - The exposure check (soa#605): see the mock at the bottom.
 *  - The advisory slot claim: every command that drives a slot writes
 *    `<stateDir>/claim.json` on entry, so a suite that runs `stack up --slot 8`
 *    in-process would overwrite the real slot 8's "who last drove this" record.
 *    The default writer is replaced by a no-op. The suites that exercise it spy
 *    `BaseCommand.prototype.getClaimWriter`, or build the real one with their own
 *    injected deps (any deps ⇒ the real writer).
 *  - The mesh manifest settings (soa#605): with `$SAGA_STACK_MESH_ON_UP` set in a
 *    developer's shell, every in-process `stack up` would run the REAL mesh tool
 *    into the real state dir; with `$SAGA_STACK_MESH_TOOLS` set, a suite would find
 *    the real tool. Both are cleared; the suites that exercise them set them
 *    explicitly against a stub tool in a temp dir.
 *
 *  - The pulled mesh package: an empty temp cache and an offline `npm` (below).
 *
 *  - Listener provenance + checkout state (`stack status`): with no injected IO
 *    the real seams would read whatever happens to listen on the slot's ports
 *    on the machine running the suite, and run git in the checkouts those
 *    processes serve from. By default nothing listens and every checkout reads
 *    as unknown; the suites that exercise them spy `getProvenance` /
 *    `getCheckoutProbe`, or pass their own IO (any IO ⇒ the real builder).
 *
 * `real-state-guard.ts` (globalSetup) FAILS the run if anything under the real
 * state root is created, modified or removed anyway.
 */
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';

process.env.SAGA_STACK_SESSIONS_READ_SECRET = 'off';
delete process.env.SAGA_STACK_MESH_ON_UP;
delete process.env.SAGA_STACK_MESH_TOOLS;

// The pulled mesh package: a reader (`mesh diff`, `mesh closure`) with nothing cached
// would run the developer's real `npm` against the real registry and write the real
// cache under ~/.saga-stack. Every suite gets an empty temp cache and an `npm` that
// answers like a machine with no network; the suites that exercise the package set
// their own fake npm and cache.
{
  const dir = mkdtempSync(join(tmpdir(), 'ss-mesh-pkg-hermetic-'));
  const npm = join(dir, 'npm-offline');
  writeFileSync(npm, '#!/bin/sh\necho "npm error code ENOTFOUND" >&2\nexit 1\n');
  chmodSync(npm, 0o755);
  process.env.SAGA_STACK_NPM = npm;
  process.env.SAGA_STACK_MESH_CACHE = join(dir, 'cache');
  delete process.env.SAGA_STACK_MESH_VERSION;
  delete process.env.SAGA_STACK_MESH_PACKAGE;
  delete process.env.SAGA_STACK_MESH_SOURCE;
}

vi.mock('../../runtime/tunnel-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtime/tunnel-state.js')>()),
  makeTunnelState: () => ({ live: () => false, mockLaunched: () => [], contract: () => null, servicePidAlive: () => false }),
}));

// The post-launch exposure check (soa#605) sends requests to the machine's own
// non-loopback addresses. By default a suite sees a machine with none; the
// suites that exercise it inject a probe (`BaseCommand.prototype.getMockExposureProbe`)
// or call `makeMockExposureProbe` with their own fetch and address list.
vi.mock('../../runtime/service-identity.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../runtime/service-identity.js')>();
  return {
    ...real,
    makeMockExposureProbe: (fetchFn?: Parameters<typeof real.makeMockExposureProbe>[0], hosts = () => [] as string[]) => real.makeMockExposureProbe(fetchFn, hosts),
    // `stack verify` reads authz-api's /health/details for the projection check: a
    // suite must not ask whatever real slot is listening. Default: no answer.
    makeRealJsonFetch: () => async (): Promise<unknown> => null,
    // `tunnel up` asks every mock binder on its slot-0 port: a suite must not ask
    // whatever real slot 0 is listening. Default: nothing listens anywhere.
    makeTunnelBinderProbe: (fetchFn?: Parameters<typeof real.makeTunnelBinderProbe>[0]) =>
      real.makeTunnelBinderProbe(fetchFn ?? (async () => ({ absent: true as const }))),
  };
});

vi.mock('../../runtime/claim.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../runtime/claim.js')>();
  return {
    ...real,
    makeClaimWriter: (deps?: Parameters<typeof real.makeClaimWriter>[0]) =>
      deps === undefined ? { write: async (): Promise<void> => {} } : real.makeClaimWriter(deps),
  };
});

vi.mock('../../runtime/provenance.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../runtime/provenance.js')>();
  const nothingListens = {
    pidOnPort: async (): Promise<null> => null,
    procInfo: async (): Promise<null> => null,
    ownedPgids: (): number[] => [],
    killGroup: async (): Promise<boolean> => false,
  };
  const noProcIo = { procOrigin: async (): Promise<null> => null, refMovedAt: (): null => null, canonical: (p: string): string => p };
  return {
    ...real,
    makeRealProvenance: (...args: Parameters<typeof real.makeRealProvenance>) =>
      args.length === 0 ? real.makeRealProvenance(noProcIo, nothingListens) : real.makeRealProvenance(...args),
    makeRealCheckoutProbe: (...args: Parameters<typeof real.makeRealCheckoutProbe>) =>
      args.length === 0
        ? {
            state: async () => ({ branch: null, headSha: null, dirty: null, refMovedAtMs: null }),
            canonical: (p: string): string => p,
          }
        : real.makeRealCheckoutProbe(...args),
  };
});

// The generated rtsm fleet files are written into the slot's state dir. With a
// real slot on the machine that dir exists, so a suite running `--slot 2` would
// rewrite the live slot's file. Under a real state dir the generators answer
// `null` (their documented "could not write" result, and what a machine with no
// slot dirs — CI — already gets); any other path is the suite's own.
vi.mock('../../runtime/tunnel-prep.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../runtime/tunnel-prep.js')>();
  const live = (outPath: string): boolean => outPath.startsWith('/tmp/sds-synthetic');
  return {
    ...real,
    generateSlotFleetConfig: (opts: Parameters<typeof real.generateSlotFleetConfig>[0]) =>
      live(opts.outPath) ? null : real.generateSlotFleetConfig(opts),
    generateTunnelFleetConfig: (opts: Parameters<typeof real.generateTunnelFleetConfig>[0]) =>
      live(opts.outPath) ? null : real.generateTunnelFleetConfig(opts),
  };
});
