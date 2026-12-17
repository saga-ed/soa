/**
 * A FAKE registry for the mesh package suites: real `.tgz` tarballs (made with the
 * system `tar`, shaped like `npm pack` output: everything under `package/`) and a
 * fake `npm` shell script that answers `npm pack <name>@<spec> --json
 * --pack-destination <dir>` from them. No suite ever contacts a registry.
 *
 * The fake npm appends its argv (one call per line) to `<root>/npm-argv.log`; with
 * `fail` set it prints that text on stderr and exits 1 (an offline or login error).
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const PKG = '@saga-ed/mesh-manifest';

/** A small SYNTHETIC manifest (public example names) that `ss mesh diff` / `closure` parse. */
export function syntheticManifest(generatedAt: string, over: Record<string, unknown> = {}): string {
  const sha = 'b'.repeat(40);
  const m = (id: string, repo: string) => ({ id, also_known_as: [], kind: 'service', repo: `example-org/${repo}` });
  return `${JSON.stringify(
    {
      schema_version: 2,
      generated_at: generatedAt,
      coverage: { state: 'complete', repos_absent: [], repos_out_of_step: [], repos_read: [{ repo: 'example-org/alpha', commit: sha }] },
      inputs: [],
      members: [m('iam-api', 'alpha'), m('sessions-api', 'alpha')],
      links: [{ from: 'sessions-api', to: 'iam-api', kind: 'call', sign_in: 'none' }],
      browser_links: [],
      jobs: [],
      ...over,
    },
    null,
    2,
  )}\n`;
}

/** `<schema>.<generated_at digits>.0`, as the publishing side computes it. */
export const versionFor = (generatedAt: string, schema = 2): string => `${schema}.${generatedAt.replace(/\D/g, '')}.0`;

export interface FakeRegistry {
  root: string;
  npm: string;
  cache: string;
  /** Every npm call so far, one argv line each. */
  calls(): string[];
  /** Add a version (a well-formed package unless `shape` says otherwise). Set `latest` to make it the dist-tag. */
  add(generatedAt: string, opts?: { latest?: boolean; shape?: 'no-manifest' | 'meta-mismatch'; coverage?: string }): string;
  /** Make every following npm call fail with this stderr (offline, 401); `undefined` restores it. */
  fail(stderr: string | undefined): void;
}

export function makeFakeRegistry(): FakeRegistry {
  const root = mkdtempSync(join(tmpdir(), 'ss-mesh-registry-'));
  const tarballs = join(root, 'tarballs');
  mkdirSync(tarballs);
  const log = join(root, 'npm-argv.log');
  const failFile = join(root, 'fail');
  const npm = join(root, 'npm');
  writeFileSync(
    npm,
    `#!/bin/sh
echo "$*" >> '${log}'
if [ -f '${failFile}' ]; then cat '${failFile}' >&2; exit 1; fi
[ "$1" = pack ] || { echo "fake npm: only pack" >&2; exit 2; }
spec=$2; dest=""; prev=""
for a in "$@"; do [ "$prev" = "--pack-destination" ] && dest=$a; prev=$a; done
v=\${spec##*@}
[ "$v" = latest ] && v=$(cat '${tarballs}/latest' 2>/dev/null)
if [ -z "$v" ] || [ ! -f '${tarballs}/'"$v.tgz" ]; then
  echo "npm error code E404" >&2; echo "npm error 404 No match found for version \${spec##*@}" >&2; exit 1
fi
cp '${tarballs}/'"$v.tgz" "$dest/saga-ed-mesh-manifest-$v.tgz"
printf '[{"name":"${PKG}","version":"%s","filename":"saga-ed-mesh-manifest-%s.tgz"}]\\n' "$v" "$v"
`,
  );
  chmodSync(npm, 0o755);
  return {
    root,
    npm,
    cache: join(root, 'cache'),
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []),
    add(generatedAt, opts = {}) {
      const version = versionFor(generatedAt);
      const src = mkdtempSync(join(root, 'src-'));
      const pkg = join(src, 'package');
      mkdirSync(join(pkg, 'manifest'), { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: PKG, version }));
      const coverage = { state: opts.coverage ?? 'complete', repos_absent: opts.coverage === 'partial' ? ['example-org/beta'] : [], repos_out_of_step: [] };
      if (opts.shape !== 'no-manifest') {
        writeFileSync(join(pkg, 'manifest', 'mesh.json'), syntheticManifest(generatedAt, { coverage: { ...coverage, repos_read: [] } }));
        writeFileSync(join(pkg, 'manifest', 'mesh-gaps.json'), JSON.stringify({ schema_version: 2, known_not_described: [] }));
      }
      const meta = {
        meta_version: 1,
        package: PKG,
        version: opts.shape === 'meta-mismatch' ? '9.9.9' : version,
        schema_version: 2,
        generated_at: generatedAt,
        coverage,
        repos_read: [{ repo: 'example-org/alpha', commit: 'b'.repeat(40) }],
        generator: { name: 'mesh', version: '0.3.0' },
        tools_commit: 'c'.repeat(40),
        counts: { members: 2, service_links: 1, event_links: 0, browser_links: 0, jobs: 0 },
      };
      writeFileSync(join(pkg, 'manifest', 'build-meta.json'), JSON.stringify(meta, null, 2));
      execFileSync('tar', ['-czf', join(tarballs, `${version}.tgz`), '-C', src, 'package']);
      if (opts.latest) writeFileSync(join(tarballs, 'latest'), version);
      return version;
    },
    fail(stderr) {
      if (stderr === undefined) rmSync(failFile, { force: true });
      else writeFileSync(failFile, `${stderr}\n`);
    },
  };
}
