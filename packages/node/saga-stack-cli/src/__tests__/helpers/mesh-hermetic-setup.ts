/**
 * Global vitest setup (soa#605): a developer's own mesh-manifest settings must not
 * reach any suite. With `$SAGA_STACK_MESH_ON_UP` set in the shell, every in-process
 * `stack up` in the package would run the REAL mesh tool and write the artifact into
 * the real slot state dir; with `$SAGA_STACK_MESH_TOOLS` set, a suite would find the
 * real tool. Both are cleared before any suite loads; the suites that exercise them
 * set them explicitly against a stub tool in a temp dir.
 */
delete process.env.SAGA_STACK_MESH_ON_UP;
delete process.env.SAGA_STACK_MESH_TOOLS;
