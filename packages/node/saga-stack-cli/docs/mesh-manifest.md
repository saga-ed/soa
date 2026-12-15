# Service-mesh manifest — a local build artifact

← [Getting started](./getting-started.md)

`ss mesh build` produces the **service-mesh manifest** for a stack or slot: which services
exist and which of them talk to each other, as described by the files in the checkouts you
are running. ss does not compute it — it runs the separate **mesh discovery tool** (from a
checkout of the tools repository) against the checkouts ss already resolves for the slot,
and keeps the result as a **local build artifact** beside the slot's other state.

Nothing is fetched, shared or committed: the artifact is rebuilt on demand and removed with
the slot's state. Nothing in ss reads it yet.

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
