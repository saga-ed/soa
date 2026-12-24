# Service-mesh manifest — a pulled package or a local build artifact

← [Getting started](./getting-started.md)

> **Two ways to get it.** The published manifest is a versioned npm package in the
> `@saga-ed` registry: `ss mesh pull` fetches it ([below](#the-published-package-ss-mesh-pull)),
> and the readers (`ss mesh diff`, `ss mesh closure`) prefer it. `ss mesh build` (this
> section) builds one from the checkouts under test instead — the fallback, and the way to
> see the mesh of a branch.

`ss mesh build` produces the **service-mesh manifest** for a stack or slot: which services
exist and which of them talk to each other, as described by the files in the checkouts you
are running. ss does not compute it — it runs the separate **mesh discovery tool** (from a
checkout of the tools repository) against the checkouts ss already resolves for the slot,
and keeps the result as a **local build artifact** beside the slot's other state.

`ss mesh build` fetches, shares and commits nothing: the artifact is rebuilt on demand and removed with
the slot's state. Only `ss mesh diff` ([below](#compare-with-sss-own-lists-ss-mesh-diff)) and
`ss mesh closure` ([below](#what-a-target-needs-ss-mesh-closure)) read it, to report; nothing in
bring-up reads it.

> Not the docker *infrastructure* mesh (postgres / redis / rabbitmq / mongo) that
> `stack up` starts and `stack down --mesh` stops — this is a description of the services.

## Build and inspect

```bash
ss mesh build --slot 3                  # the checkouts of slot 3's worktree set → /tmp/sds-synthetic-s3/mesh/
ss mesh build --set my-set              # the same, by set name
ss mesh build                           # slot 0: your default checkouts → /tmp/sds-synthetic/mesh/
ss mesh build --strict                  # passed through: every finding is an error (default: --allow-partial)
ss mesh build --out /tmp/my-mesh        # write somewhere else
ss mesh build --dry-run                 # print the tool, the checkouts and the exact command; run nothing
ss mesh status --slot 3                 # where it is, when it was built, from which checkouts, stale?
```

`build` prints the tool's own counts line and the artifact path:

```
mesh: <N> members, <N> service links, <N> event links, <N> browser links, <N> jobs; wrote … → /tmp/sds-synthetic-s3/mesh
from 7 checkout(s): rostering@my-branch, sds@my-branch, …
skipped: soa (not a tool repository), janus (no checkout)
```

### Which checkouts

Exactly the ones ss would run for that slot: `--set <name>`, else the worktree set bound to
`--slot N`, then your `--<repo>` pins, `$<REPO>` env vars, and `<dev>/<repo>`. Each is passed
as `--repo <key>=<path>@<HEAD sha>`, so the manifest records the branches under test, not main.
A repository with no checkout, or one the tool does not describe, is skipped and listed.
To leave one out, pin it to a path that does not exist (`--<repo> /nonexistent`).

### What lands where

| File | From |
|---|---|
| `<state-dir>/mesh/mesh.json` | the tool — the manifest |
| `<state-dir>/mesh/mesh-gaps.json` | the tool — what it could not settle |
| `<state-dir>/mesh/mesh.md` | the tool — a readable page |
| `<state-dir>/mesh/ss-mesh-build.json` | ss — when, `--strict` or not, the tool's exit and counts line, the tool checkout, and each input checkout's path, branch and sha |

The state dir is `/tmp/sds-synthetic` (slot 0) or `/tmp/sds-synthetic-s<N>` — outside every
checkout. A rebuild first removes the previous files, so a failed build never leaves an old
manifest looking current. Under `--strict`, a build with findings writes only
`<out>/rejected/` (the tool's rule), never the manifest.

`ss mesh status` reads only `ss-mesh-build.json` and each recorded checkout's HEAD:
`absent`, `built`, `failed` (the tool exited non-zero, or a file is missing) or `stale`
(a checkout has moved since the build).

## Where the tool comes from

In order: `--mesh-tools <dir>`, `$SAGA_STACK_MESH_TOOLS`, then the conventional sibling
checkout under `<dev>` (the same `<dev>/<repo>` convention as every other repository).
Before building, ss runs the tool's own `tools/mesh/install.sh --check`. **ss never clones or
installs anything**: a tool that is not ready is one line on stderr naming what is missing,
with its own exit code.

| Exit | Meaning | The line says |
|---|---|---|
| 0 | built | — |
| 1 | the tool's build failed, or `--strict` found findings | the tool's last line |
| 2 | the tool's usage error, or a missing repository under `--strict` | the tool's last line |
| 10 | no tool at the resolved location | pass `--mesh-tools <checkout>` or set `$SAGA_STACK_MESH_TOOLS` |
| 11 | no `node` on PATH, or Node older than 24 | `nvm install 24 …` |
| 12 | the tool's libraries are not installed | the `install.sh` command to run |
| 13 | `install.sh --check` failed for another reason | its last line, and to run `install.sh` |
| 14 | the tool is too old to know `--allow-partial` | update the mesh tool checkout |

## Partial builds

Without `--strict`, ss passes the tool's `--allow-partial`: a repository that is absent, or out
of step with the tool's own data, is skipped and listed instead of failing the build, and the
manifest's top-level `coverage.state` says `partial`. ss reads that one field after a build and
prints one line:

```
mesh manifest is PARTIAL: 2 repositories absent, 1 out of step; absent: sds; out of step: rostering (coverage.state in mesh.json)
```

Only repository keys ss itself knows are named; any other is counted. The coverage is recorded
in `ss-mesh-build.json` and shown by `ss mesh status` (`coverage:` line, `coverage` in JSON).
A consumer that needs the whole mesh must build with `--strict` (ss then passes the tool's
`--strict` and not `--allow-partial`), or check `coverage.state == "complete"`.

## The published package (`ss mesh pull`)

The mesh tool's repository builds the manifest from every input repository's `main` and
publishes it as the npm package `@saga-ed/mesh-manifest` (version
`<schema_version>.<build time YYYYMMDDHHMMSS>.0`; the major version is the manifest schema). ss
pulls it with **your own npm**: the `@saga-ed` registry and its login are whatever npm already
uses for the soa packages, so an expired login is fixed the same way (`scripts/co-login.sh`).

```bash
ss mesh pull                          # fetch latest, cache it, select it
ss mesh pull --version 3.20261216225626.0   # select an exact version (no network if already cached)
ss mesh status                        # "readers use: @saga-ed/mesh-manifest@<v>, built <t> (<n> days ago), coverage complete"
ss mesh diff --source build --slot 3  # ignore the package: the local build of slot 3
```

**Which manifest a reader uses** (`ss mesh diff`, `ss mesh closure`):

1. `--manifest <file>` or `--out <dir>`: exactly that.
2. The pulled package: `$SAGA_STACK_MESH_VERSION` (an exact version, or `latest`) if set, else
   the version `ss mesh pull` last selected, else `latest`. A version already in the cache is
   read with **no network call**; only a version not yet cached is fetched (so the first read
   on a new machine pulls `latest` itself). Offline, `latest` falls back to the newest cached
   version; a pinned exact version never falls back to a different one.
3. The slot's local build (`<state-dir>/mesh/mesh.json`), with a `note:` line on stderr saying
   why the package was not used.

The package describes `main`. To compare against **your branches** (the slot's own
`ss mesh build`), pass `--source build`: in `auto` the package wins even when the slot has a
local build, and a `note:` line says the local build was not read. The first read that has to
fetch `latest` selects it (as `ss mesh pull` would), so later reads need no network.

`--source package` or `--source build` (default `$SAGA_STACK_MESH_SOURCE`, else `auto`) uses only
that one. The reader names its source on stderr (`mesh manifest: @saga-ed/mesh-manifest@<v>, built …`).
`ss mesh status` shows the same resolution without fetching, with the age (and a hint once it
is older than 7 days), the coverage and when it was pulled.

**The cache** is `~/.saga-stack/mesh-package/<version>/` (the unpacked package; the manifest is
`manifest/mesh.json`, with `mesh-gaps.json`, `mesh.md` and `build-meta.json` beside it) plus
`current.json` (the selected version). `$SAGA_STACK_MESH_CACHE` moves it. ss reads only those
files; it never runs the package's JavaScript.

| Setting | Meaning |
|---|---|
| `$SAGA_STACK_MESH_VERSION` | pin: an exact version or `latest`; wins over the version `ss mesh pull` selected |
| `$SAGA_STACK_MESH_SOURCE` | default for `--source`: `auto`, `package` or `build` |
| `$SAGA_STACK_MESH_CACHE` | the cache dir |
| `$SAGA_STACK_MESH_PACKAGE` | another package name (a fork or a test registry) |
| `$SAGA_STACK_NPM` | the npm executable (default `npm` on PATH) |

| Exit (`ss mesh pull`, or a reader under `--source package`) | Meaning |
|---|---|
| 0 | pulled (or already cached) and selected |
| 21 | the registry could not be reached, or refused the login: run `scripts/co-login.sh` (after `aws sso login`), then retry |
| 22 | no such package or version (also: `--version` that is not `x.y.z` or `latest`) |
| 23 | the tarball is not a mesh manifest package (no `manifest/mesh.json`, or `build-meta.json` names another version) |
| 24 | the cache dir cannot be written (permissions, disk full): `$SAGA_STACK_MESH_CACHE` moves it. In `auto` a reader falls back to the local build instead |

## Compare with ss's own lists (`ss mesh diff`)

ss still runs the stack from its own hand-written topology: the services and their
`dependsOn` / `depKinds` edges, `UNORDERED_LINKS`, the jobs and the identity targets.
`ss mesh diff` reports how those lists differ from the manifest, so they can later move onto
it one at a time, with evidence. It **changes nothing**: no list, no bring-up, no slot state. It
never runs the mesh tool; the only thing it may write is the package cache, when it has to
fetch the package ([above](#the-published-package-ss-mesh-pull)).

```bash
ss mesh diff                                 # the pulled package (else slot 0's local build)
ss mesh diff --slot 3 --source build         # the manifest `ss mesh build --slot 3` wrote (your branches)
ss mesh diff --out /tmp/my-mesh              # <dir>/mesh.json
ss mesh diff --manifest ./mesh.json          # any mesh.json
ss mesh diff --all                           # also list matches and items outside the stack
ss mesh diff --output-json                   # the whole report (versioned shape, below)
ss mesh diff --exit-code                     # exit 18 when there is drift within the stack
ss mesh diff --gaps ./mesh-gaps.json         # name the gaps file (default: beside the manifest)
```

**Names.** ss and the manifest mostly use the same names. The few that differ are one table in
`core/mesh-diff.ts` (`SS_TO_MESH_NAMES`: `connect-api` → `connectv3-api`, `connect-web` →
`connectv3-web`, `rtsm-api` → `rtsm`, `vishnu` → `vishnu-api`); a member's `also_known_as`
is used too. An ss service that resolves to no member is listed as unmapped, never guessed.

**Buckets.** Every service, link, job and identity target lands in exactly one:

| Bucket | Meaning | Drift? |
|---|---|---|
| `match` | both have it, and agree on the kind | no |
| `ss-only` | ss has it; the manifest, which read that repository, does not | yes |
| `manifest-only` | the manifest has it, ss does not — *within the stack* (both ends are ss services) | yes |
| | …*outside the stack* (an end ss does not run): counted, listed only with `--all` | no |
| `kind-mismatch` | same two ends, a different kind (links), or frontend vs backend (services) | yes |
| `unknown` | ss has it, but the manifest did not read the repository it would come from | no |
| `known-local` | ss has it, the manifest does not, and the manifest's gaps file names it as known and deliberately not described (it only runs locally) | no |

**The gaps file (`known-local`).** Beside `mesh.json` the mesh tool writes `mesh-gaps.json`,
what it could not see or chose not to describe. Its `known_not_described` list is a list of
objects, each with a member-style `id` (plus a reason and who references it, which ss
ignores): things the manifest knows exist but leaves out because they only run locally. ss
reads that file from the manifest's directory (or `--gaps <file>`), and an ss item the manifest
lacks lands in `known-local` instead of `ss-only` when its name *after the name map* below (the
member it resolved to, else the table's name, else its own) is in that list — for a link, when
either end is; for a job, its service; for an identity target, the callee. Coverage still comes
first: an item from a repository the manifest did not read stays `unknown`. `known-local` is
never drift, so `--exit-code` ignores it. The default view shows it as one count line; `--all`
lists it. The file is never required:

- **missing** — not an error; the report runs as before and says in one line
  `gaps file not found at <path> — local-only items the manifest knows of may show as ss-only drift`;
- **unreadable** (any read error) or **malformed** (not JSON, not an object, or
  `known_not_described` not a list) — a warning on stderr, then read as absent (the same line,
  naming the state); never a crash, and the exit codes keep their meaning.

A file without a `known_not_described` key is read as having no known items.

**Kinds.** ss links are `url` / `s2s` / `event` / `browser`, the manifest's are its link kind plus
how the caller signs in. The map: an `event` link ↔ `event` (the manifest points publisher →
consumer, ss consumer → publisher, so ends are swapped); `browser_links` ↔ `browser`; a call
signed in with `service-token` ↔ `s2s`; `none` / `user-cookie` ↔ `url`; `unknown`,
`service-identity-possible`, `token-mint` and `verifies-keyset` fit either `s2s` or `url`. A
service is a frontend in ss when the member's kind is `web`. Jobs pair on (service, id) ↔
(member, id); ss jobs carry no kind, so a job is never a kind mismatch. Identity targets (the
`IDENTITY_TARGETS` keys) follow the same map: a target matches when some call to it may be
`s2s` (any call that fits `s2s` above), and a callee the manifest lists without an ss target is
manifest-only only when a call to it is certainly `s2s` (`service-token`). Each ss link first
takes the manifest entries of its own family on its pair (service call, event or browser); only
a link left with none takes another family's as a kind mismatch, so the result does not depend
on the order of ss's lists. A link, job or target listed twice in ss counts once.

**Coverage first.** The report's first line is the manifest's coverage. A repository counts as
read when it is in `coverage.repos_read` and in neither `repos_absent` nor `repos_out_of_step`;
any item ss has that the manifest lacks, and whose service (or either end, for a link) lives in
a repository not read, is `unknown`, not drift. ss maps a service's repository key to the
repository name by its default checkout dir (`sds` → `student-data-system`) and compares names
only, not owners. A schema_version 1 manifest has no coverage block: the coverage is
**unknown**, never complete, and a repository counts as read only if the manifest's inputs or
members name it.

Against a small synthetic manifest (`example-org/*`, one repository read, `coach` absent):

```
mesh manifest is PARTIAL: 1 repository absent, 0 out of step; absent: coach — ss-only items from those repositories are reported as unknown, not drift
mesh diff: 5 match, 11 ss-only, 1 manifest-only in the stack, 0 kind mismatch, 62 unknown (repository not read); 2 manifest-only outside the stack
unmapped ss names (no member, not guessed): …
ss-only (in ss, not in the manifest):
  service   transcripts-api (maps to no member)
  …
manifest-only, within the stack:
  job       programs-api/example-backfill (scheduled)
unknown (repository not read — not drift):
  service   coach-api [coach not read]
  …
outside the stack: 2 manifest-only item(s) not listed (--all to list)
```

| Exit | Meaning |
|---|---|
| 0 | the report was printed (drift or not) |
| 1 | an uncaught error (oclif's own; never drift) |
| 2 | usage error (e.g. `--out` with `--manifest`) |
| 15 | no manifest (no package, no local build) — one line: pull one with `ss mesh pull`, or build one with `ss mesh build`. Under `--source package`, the `ss mesh pull` codes 21–23 instead |
| 16 | the manifest cannot be read, or is not a JSON object |
| 17 | wrong schema: no integer `schema_version` of 1 or more, or a list that is not a list |
| 18 | `--exit-code` and there is drift within the stack (`unknown` and `known-local` do not count) |

On 15, 16 and 17 the message goes to stderr; with `--output-json` it is one JSON object on
stdout instead: `{ "version": 1, "error": "no-manifest|unreadable|wrong-schema", "exit": 15, "message": "…" }`.

Later schema versions only add fields, so any `schema_version` ≥ 1 is read (1, 2 and 3 are
tested) and unknown keys are ignored. `--output-json` prints the report (`MeshDiffReport` in `core/mesh-diff.ts`):

```jsonc
{
  "version": 1,                                   // this shape's version
  "manifest": { "path": "…/mesh.json", "schemaVersion": 2, "generatedAt": "…" },
  "coverage": { "state": "complete|partial|unknown", "absent": [], "outOfStep": [], "read": ["…"] },
  "names": [{ "ss": "connect-api", "member": "connectv3-api", "via": "same|table|alias|null" }],
  "summary": { "match": 0, "ss-only": 0, "manifest-only": 0, "kind-mismatch": 0, "unknown": 0, "outside": 0, "known-local": 0 },
  "drift": false,                                 // what --exit-code tests
  "gaps": { "state": "read|absent|unreadable|malformed", "path": "…/mesh-gaps.json", "known": ["…"], "message": "(unreadable / malformed only)" },
  "services": [{ "bucket": "…", "scope": "stack|outside", "ss": "…", "member": "…", "ssKind": "frontend|backend", "memberKind": "…", "repo": "(unknown only)" }],
  "links": [{ "bucket": "…", "scope": "…", "caller": "…", "callee": "…",
              "ss": { "kind": "url|s2s|event|browser", "origin": "dependsOn|unordered" },
              "manifest": [{ "from": "…", "to": "…", "kind": "…", "signIn": "…", "list": "links|browser_links", "event": "…", "toRead": false }],
              "repo": "(unknown only)" }],
  "jobs": [{ "bucket": "…", "scope": "…", "service": "…", "id": "…", "member": "…", "kind": "…", "repo": "…" }],
  "identityTargets": [{ "bucket": "…", "scope": "…", "callee": "…", "member": "…", "repo": "…" }]
}
```

`summary["manifest-only"]` counts the stack scope only; `summary.outside` counts the rest.
`--porcelain` prints the counts and `drift` as `key=value` lines, then `gaps=<state>`.
`summary["known-local"]`, the `known-local` bucket value, `gaps` and the porcelain
`known-local=` / `gaps=` lines are additive: the report `version` stays 1.

## What a target needs (`ss mesh closure`)

`stack up --only` starts a dependency closure computed from ss's own hand-written lists, and
`ss mesh diff` shows those lists miss links the manifest has (event consumption especially).
`ss mesh closure` names target systems and lets the **manifest** decide what else must run. It
only **prints** the closure and why: it never runs the mesh tool, never starts, stops, reads or
writes any stack, and writes no file. The manifest is found exactly as `ss mesh diff` finds it
(`--slot` / `--state-dir`, `--out <dir>`, `--manifest <file>`; the gaps file beside it or `--gaps`).

```bash
ss mesh closure example-web --slot 3                     # the closure, in start order, with one line of why each
ss mesh closure example-web --via example-api            # only what passes through example-api
ss mesh closure example-web --without example-worker     # drop it and what only it pulls in
ss mesh closure example-api --isolate                    # the target alone; what it would need mocked
ss mesh closure example-api --include-conditional        # also follow links that need a setting on
ss mesh closure example-api --include-all-envs           # also follow links whose envs lack dev
ss mesh closure example-web --explain                    # every edge followed (and every edge a cut removed)
ss mesh closure example-web --output-json | --porcelain
```

Targets are ss service names or manifest member ids (or a member's `also_known_as`); the
`SS_TO_MESH_NAMES` table applies both ways, and members ss runs under another name show it
(`connectv3-api (ss: connect-api)`). An unknown name exits 19 with close matches, and says when
ss runs it or the gaps file knows it but no member describes it.

**Edge rules.** "A needs B" means B must run for A.

| Manifest link | Followed | Why |
|---|---|---|
| `links[]` `call` | caller → callee | it calls it |
| `links[]` `token-mint` | caller → issuer | it gets a service token from it |
| `links[]` `verifies-keyset` | caller → issuer | it fetches the issuer's signing keys to check tokens |
| `links[]` `invoke` | caller → function | it invokes it |
| `links[]` `unknown`, or any kind not in this table | **not followed** | listed under `skipped: unknown link kind` with the kind string, so a new kind is visible rather than silently dropped |
| `links[]` `event` (from = publisher, to = consumer) | **backwards**: consumer → publisher | a consumer needs its publisher |
| `browser_links[]` | front end → what its browser calls | only out of a front-end (`web`) **target**, or a page a browser link reached; never out of a front end a service pulled in. `--no-browser` turns them off |

**Environments.** The local stack stands for dev. A link whose manifest `envs` does not include
`dev` (a prod-only link) is not followed: it is listed under `skipped: not in dev` with its envs
(grouped per pair; `--explain` lists each), and `--include-all-envs` follows it. A link with **no**
`envs` field is present in every environment, so it is followed.

A link marked `conditional` (it exists only when a setting is on) is skipped unless
`--include-conditional`, and is always listed as skipped (grouped per pair; `--explain` lists each),
with `(in the closure anyway)` when another edge already pulls the peer in. A peer no member
describes is never added: it is listed, marked `(gaps: known, not described)` when the gaps file
names it. A member's scheduled jobs are listed, not started. The datastores and brokers the
members attach to (the manifest's `datastores`) are listed as infrastructure.

**Cuts.**

- `--via <system…>` (repeatable or comma-separated): a member is kept only if it is a target, a
  via system, on a followed path from a target to a via system, or reachable from a via system.
  The rest are dropped and listed. A via system outside the closure is a usage error (exit 2).
- `--without <system…>`: those systems are never entered, so everything reachable only through
  them falls out; a member also reachable another way stays. Each dropped member is listed against
  the system whose removal alone drops it, or as dropped only by the cuts together.
- `--isolate`: the targets alone; every edge out of them is listed as needing a mock or a running
  peer. It cannot be combined with `--via` or `--without`.

**Start order** is topological over the followed edges, dependencies first, in waves
(alphabetical within a wave). Members that need each other form a cycle: reported, started in the
same wave, never fatal.

**The footer** compares with ss's own closure for the same targets (the set
`stack up --only <targets> --dry-run` resolves): in both, mesh only (marked when ss does not run
the member at all), ss only (marked when the gaps file names it as known and not described). It
is the evidence for when the hand-written closure can be retired.

Against a small synthetic manifest:

```
mesh closure for example-web: 4 of 5 members
start order (dependencies first):
    1  example-auth    example-api: calls it
    2  example-events  example-api: consumes event example.ping.v1 from it
    3  example-api     example-web: its browser calls it
    4  example-web     target (web)
skipped conditional links (exist only when a setting is on; --include-conditional to follow):
  example-api -> example-reports: calls it [conditional]
needed but not described by the manifest (not added; not started by this closure):
  example-api -> example-local-only: calls it (gaps: known, not described)
jobs (listed, not started): example-api/example-sweep (scheduled)
infrastructure: example-db (datastore; 1 member)
compared with ss's own closure (stack up --only example-web --dry-run): 3 in both, 1 mesh only, 0 ss only
  mesh only: example-events (ss does not run it)
```

| Exit | Meaning |
|---|---|
| 0 | the closure was printed |
| 2 | usage error (oclif's, `--isolate` with a cut, `--without` naming a target, `--via` outside the closure) |
| 15 / 16 / 17 | no manifest / unreadable / wrong schema — as `ss mesh diff` |
| 19 | a target, `--via` or `--without` name resolves to no member (close matches listed) |

Errors go to stderr; with `--output-json` they are one JSON object on stdout:
`{ "version": 1, "error": "no-manifest|unreadable|wrong-schema|unknown-target|usage", "exit": N, "message": "…" }`.
Schema versions 1 and later are read (1, 2 and 3 are tested).

`--output-json` prints `MeshClosureReport` (`core/mesh-closure.ts`), version 1:

```jsonc
{
  "version": 1,
  "manifest": { "path": "…", "schemaVersion": 2, "generatedAt": "…", "coverage": "complete|partial|unknown", "absent": [], "outOfStep": [], "memberCount": 0 },
  "targets": [{ "input": "connect-api", "member": "connectv3-api", "via": "same|table|alias" }],
  "options": { "includeConditional": false, "browser": true, "via": [], "without": [], "isolate": false, "includeAllEnvs": false },
  "members": [{ "id": "…", "ss": "…|null", "kind": "…", "order": 1, "wave": 0, "role": "target|via|needed",
                "why": { "dependent": "…", "peer": "…", "linkKind": "call|event|browser|…", "event": "…", "signIn": "…",
                         "conditional": false, "envs": ["dev", "prod"], "list": "links|browser_links", "text": "…" } | null, "cycle": 0 }],
  "edges": [/* every edge followed, same shape as why */],
  "skipped": [/* edges not followed: + "reason": "unknown-kind|not-in-dev|conditional|browser-rule|not-described|isolate|without|via", "knownLocal", "peerInClosure" */],
  "cycles": [["…", "…"]],
  "cuts": { "via": { "systems": [], "dropped": [] } | null, "without": [{ "system": "…", "dropped": [] }], "withoutTogether": [], "isolate": false },
  "jobs": [{ "member": "…", "id": "…", "kind": "scheduled" }],
  "infrastructure": [{ "id": "…", "kind": "datastore|broker", "for": ["…"] }],
  "gaps": { "state": "read|absent|unreadable|malformed", "path": "…" },
  "comparison": { "ssTargets": [], "notInSs": [], "ssClosure": [], "both": [{ "member": "…", "ss": "…" }],
                  "meshOnly": [{ "member": "…", "ssRuns": true }], "ssOnly": [{ "ss": "…", "member": "…|null", "knownLocal": false }],
                  "counts": { "both": 0, "meshOnly": 0, "ssOnly": 0 }, "cut": false, "error": "(only when ss's closure failed)" }
}
```

`--porcelain` prints one `key=value` per line, lists comma-joined: `version`, `coverage`, `targets`,
`members`, `order` (start order), `edges`, `conditional_skipped`, `not_described`, `browser_skipped`,
`via_dropped`, `without_dropped`, `isolate_needs`, `cycles`, `jobs`, `infrastructure` (ids), `both`,
`mesh_only`, `ss_only`, `not_in_dev_skipped`, `unknown_kind_skipped`. New keys may be added; existing
keys keep their meaning within version 1 (`envs` on an edge, `includeAllEnvs`, the two skip reasons
and the two porcelain keys were added without a version bump).

It deliberately does **not** start anything, change `stack up`, or read a member's `trusts` / `verifies_tokens_of`
(the `verifies-keyset` and `token-mint` links already carry those). A later step will let
`ss stack up --for <targets>` use this closure.

## During `stack up` (opt-in)

```bash
ss stack up --set my-set --mesh-manifest          # build the artifact after a healthy bring-up
export SAGA_STACK_MESH_ON_UP=1                    # …or always; --no-mesh-manifest wins over it
```

Off by default, so a plain `up` is unchanged. When on, it runs after the stack is up, from the
same checkouts that `up` resolved, non-strict (`--allow-partial`), into the slot's
`<state-dir>/mesh/`, and only when the seed succeeded. It is **fail-soft**: an unready tool or
a failed build is one `ⓘ mesh manifest …` line (plus one for a partial manifest), and `up`'s
exit status never changes. `up --dry-run` says when a build would run. With the tool ready it adds about a second; with no tool it
costs nothing measurable. `--output-json` carries the outcome as `meshManifest`.

## Teardown

The artifact lives in the slot's state dir, so it follows that dir: `stack down` keeps it
(like logs and the claim), `stack wipe --slot N` removes it with the rest of the state, and
`ss mesh status` reports it `stale` once a checkout moves.
