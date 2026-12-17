/**
 * `saga-stack mesh pull` — fetch the published service-mesh manifest package into
 * ss's cache and select it, so `ss mesh diff` / `ss mesh closure` read it with no
 * network call and no local build.
 *
 * Fetches `<package>@<--version>` (default `latest`) with the user's own npm: the
 * `@saga-ed` registry and its login come from npm's config, the same login the soa
 * packages need (`scripts/co-login.sh`). An exact version already in the cache is
 * selected with no network call. Writes only the cache (`~/.saga-stack/mesh-package`
 * or `$SAGA_STACK_MESH_CACHE`); never touches a slot.
 *
 * Exit status: 0 pulled (or already cached) and selected; `MESH_PULL_EXIT` 21 the
 * registry could not be reached or refused the login, 22 no such package or
 * version, 23 the tarball is not a mesh manifest package. One line on stderr each.
 *
 *   ss mesh pull
 *   ss mesh pull --version 3.20261216225626.0
 */

import { Flags } from '@oclif/core';
import { BaseCommand } from '../../base-command.js';
import {
  MESH_PULL_EXIT,
  MeshPackageCache,
  isExactVersion,
  makeRealMeshPackageFetcher,
  meshSourceLine,
} from '../../runtime/mesh-package.js';

export default class MeshPull extends BaseCommand {
  static description =
    "Fetch the published service-mesh manifest package (latest, or --version) from the @saga-ed registry into ss's cache and select it for `ss mesh diff` and `ss mesh closure`. Uses your npm login (scripts/co-login.sh); writes only the cache.";

  static examples = ['<%= config.bin %> <%= command.id %>', '<%= config.bin %> <%= command.id %> --version 3.20261216225626.0'];

  static flags = {
    ...BaseCommand.baseFlags,
    version: Flags.string({ description: 'an exact version (x.y.z) or latest', default: 'latest' }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(MeshPull);
    const cache = MeshPackageCache.fromEnv();
    const spec = flags.version.trim();
    const fail = (exit: number, message: string): never => {
      if (flags['output-json']) this.log(JSON.stringify({ pulled: false, exit, message }, null, 2));
      else this.logToStderr(message);
      return this.exit(exit);
    };
    if (spec !== 'latest' && !isExactVersion(spec)) {
      return fail(MESH_PULL_EXIT.notFound, `--version '${spec}' is not an exact version (x.y.z) or latest`);
    }

    const cached = spec === 'latest' ? null : cache.entry(spec);
    const r = cached ? { ok: true as const, entry: cached } : await makeRealMeshPackageFetcher().fetch(spec, cache);
    if (!r.ok) {
      return fail(r.kind === 'registry' ? MESH_PULL_EXIT.registry : r.kind === 'not-found' ? MESH_PULL_EXIT.notFound : MESH_PULL_EXIT.badPackage, r.message);
    }
    const pulledAt = new Date();
    cache.setCurrent({ name: cache.name, version: r.entry.version, spec, pulledAt: pulledAt.toISOString() });
    const m = r.entry.meta;
    this.emit(
      flags,
      { pulled: true, fetched: cached === null, name: r.entry.name, version: r.entry.version, spec, dir: r.entry.dir, manifest: r.entry.manifest, meta: m },
      [
        `${cached ? 'selected (already cached)' : 'pulled'}: ${meshSourceLine({ kind: 'package', path: r.entry.manifest, entry: r.entry, fetched: false }, pulledAt).replace(/^mesh manifest: /, '')}`,
        `from ${m.repos_read.length} repositor${m.repos_read.length === 1 ? 'y' : 'ies'}${m.tools_commit && m.tools_commit !== 'unknown' ? `, tool @ ${m.tools_commit.slice(0, 12)}` : ''} → ${r.entry.dir}`,
        ...(m.coverage.state !== 'complete' ? [`coverage ${m.coverage.state}: absent ${m.coverage.repos_absent.join(', ') || 'none'}; out of step ${m.coverage.repos_out_of_step.join(', ') || 'none'}`] : []),
      ],
    );
  }
}
