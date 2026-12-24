/**
 * A tiny FAKE mesh tool for the soa#605 artifact suites: a tools-checkout-shaped
 * temp dir holding `tools/mesh/install.sh`, `tools/mesh/bin/mesh` and
 * `tools/mesh/data/repos.yaml`, all stubs. No suite ever runs the real tool.
 *
 *  - `install.sh` exits `$STUB_CHECK_EXIT` (default 0), echoing `$STUB_CHECK_STDERR`.
 *  - `bin/mesh` records its argv (one per line) to `$STUB_ARGV_FILE`, writes three
 *    placeholder files into `--out` when `$STUB_BUILD_EXIT` is 0 (the default;
 *    `mesh.json` is `$STUB_MESH_JSON` when set), prints a counts line and one
 *    invented finding on stderr, then exits `$STUB_BUILD_EXIT`. With
 *    `$STUB_OLD_TOOL` set it is a tool from before `--allow-partial`: given that
 *    flag it prints a usage error naming it and exits 2.
 *  - `repos.yaml` lists only the keys given (invented repository list).
 *
 * Also `realStateRootSnapshot`: what each real `/tmp/sds-synthetic*` dir's `mesh/`
 * looks like (absent, or its mtime), so a suite can assert it left them untouched.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const STUB_ENV_KEYS = ['STUB_CHECK_EXIT', 'STUB_CHECK_STDERR', 'STUB_BUILD_EXIT', 'STUB_ARGV_FILE', 'STUB_MESH_JSON', 'STUB_OLD_TOOL'] as const;

const INSTALL = `#!/bin/sh
[ -n "$STUB_CHECK_STDERR" ] && echo "$STUB_CHECK_STDERR" >&2
exit "\${STUB_CHECK_EXIT:-0}"
`;

const MESH = `#!/bin/sh
[ -n "$STUB_ARGV_FILE" ] && printf '%s\\n' "$@" > "$STUB_ARGV_FILE"
out=""; prev=""
for a in "$@"; do
  [ "$prev" = "--out" ] && out=$a; prev=$a
  if [ -n "$STUB_OLD_TOOL" ] && [ "$a" = "--allow-partial" ]; then
    echo "mesh: unknown option '--allow-partial'" >&2; echo "usage: mesh build [--strict] --repo <key>=<path> ..." >&2; exit 2
  fi
done
code=\${STUB_BUILD_EXIT:-0}
if [ "$code" = 0 ]; then
  mkdir -p "$out"
  for f in mesh.json mesh-gaps.json mesh.md; do echo '{}' > "$out/$f"; done
  [ -n "$STUB_MESH_JSON" ] && printf '%s\\n' "$STUB_MESH_JSON" > "$out/mesh.json"
  echo "mesh: 3 members, 2 service links, 1 event links, 0 browser links, 0 jobs; wrote $out" >&2
  echo "warning: E_TEST: an invented finding" >&2
else
  echo "mesh: an invented build error" >&2
fi
exit "$code"
`;

/** Create a stub tools checkout in a fresh temp dir; returns its root. */
export function makeStubMeshTools(keys: readonly string[], parent?: string, name?: string): string {
  const root = parent !== undefined && name !== undefined ? join(parent, name) : mkdtempSync(join(tmpdir(), 'ss-mesh-tools-'));
  const mesh = join(root, 'tools', 'mesh');
  mkdirSync(join(mesh, 'bin'), { recursive: true });
  mkdirSync(join(mesh, 'data'), { recursive: true });
  writeFileSync(join(mesh, 'install.sh'), INSTALL);
  writeFileSync(join(mesh, 'bin', 'mesh'), MESH);
  chmodSync(join(mesh, 'install.sh'), 0o755);
  chmodSync(join(mesh, 'bin', 'mesh'), 0o755);
  writeFileSync(join(mesh, 'data', 'repos.yaml'), `version: 1\nrepos:\n${keys.map((k) => `  - key: ${k}\n    repo: example/${k}\n`).join('')}`);
  return root;
}

/** `<root>/<key>` for every key, created on disk when listed in `create`. Returns the `--<repo>` pins. */
export function pinRepos(root: string, allKeys: readonly string[], create: readonly string[]): string[] {
  const argv: string[] = [];
  for (const k of allKeys) {
    const p = join(root, k);
    if (create.includes(k)) mkdirSync(p, { recursive: true });
    argv.push(`--${k}`, p);
  }
  return argv;
}

/** The real slot state dirs' `mesh/` state: path → mtime (ms) or 'absent'. */
export function realStateRootSnapshot(): Record<string, number | 'absent'> {
  const snap: Record<string, number | 'absent'> = {};
  for (const d of readdirSync('/tmp').filter((n) => /^sds-synthetic(-s\d+)?$/.test(n))) {
    const mesh = join('/tmp', d, 'mesh');
    snap[mesh] = existsSync(mesh) ? statSync(mesh).mtimeMs : 'absent';
  }
  return snap;
}
