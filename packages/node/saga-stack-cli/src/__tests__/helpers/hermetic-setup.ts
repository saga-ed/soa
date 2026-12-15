/**
 * Global vitest setup: nothing a suite does may depend on, or touch, the real
 * `/tmp/sds-synthetic` of the machine running it.
 *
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
 * `real-state-guard.ts` (globalSetup) FAILS the run if anything under the real
 * state root is created or modified anyway.
 */
import { vi } from 'vitest';

delete process.env.SAGA_STACK_MESH_ON_UP;
delete process.env.SAGA_STACK_MESH_TOOLS;

vi.mock('../../runtime/claim.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../runtime/claim.js')>();
  return {
    ...real,
    makeClaimWriter: (deps?: Parameters<typeof real.makeClaimWriter>[0]) =>
      deps === undefined ? { write: async (): Promise<void> => {} } : real.makeClaimWriter(deps),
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
