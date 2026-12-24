# `ss` cheatsheet

← [Getting started](./getting-started.md) — the narrated happy path. This page is the dense
one-liner reference: copy a line, adjust, go. Flags: `--slot N` (0 = baseline, 1–9 parallel),
`--set <name>` (worktree set, supplies its own slot), `--only`/`--with` (sub-stack), `--dry-run`
on almost everything, `--output-json`/`--porcelain` for scripting, `--help` at every level.

---

## Start here

Nothing works / a fresh box / something's corrupt? Reset **slot 0** to the team's known-good
baseline first. This is **destructive** — it `docker down -v`'s the mesh (drops local DB volumes),
wipes `node_modules`, forces every repo to `main`, does a clean rebuild, then brings the stack up
and verifies it. `--reinstall` is the fix for stale-dep / build corruption; `--yes` skips the prompt:

```bash
ss stack cold-start --reinstall --yes
```

On a repo with **uncommitted changes** cold-start leaves it as-is (never resets it). Want to preview
the six phases without touching anything? Run `ss stack cold-start --dry-run`. See
[cold-start](./cold-start.md).

---

## Stack is down?

Bring the stack up on **slot 0**, confirm it's healthy, then run the full `journey` flow **in the
background**, leaving a **logged-in browser held open** at the end. Run them as separate commands —
the output stays visible in your terminal:

```bash
ss stack up --slot 0
```

```bash
ss stack verify --full
```

```bash
ss e2e run saga-dash/journey --headless --hold &
```

- `ss stack up --slot 0` stands up the baseline stack (prep → migrate → launch → seed).
- `ss stack verify --full` gates on the whole stack — health + data (D1–D5) + source posture — and
  exits non-zero if a required service is down or data is missing. Wait for it to pass before the flow.
- The trailing `&` backgrounds the flow so your terminal is free while it drives Playwright (~30s);
  its output still prints inline (not redirected). Bring it back to the foreground any time with `fg`.
- `--headless` runs the flow without popping browsers per stage; **`--hold`** then mints the
  dev-persona cookie jar and opens **one logged-in browser** at saga-dash's slot-0 URL and exits 0.
  The stack stays up.

> Prefer to watch the whole thing run headed instead? Drop `--headless` and the trailing `&`, and run
> it in the foreground: `ss e2e run saga-dash/journey --hold`.

If `up` never goes green, don't chase it here — reset to the clean baseline with
[**Start here**](#start-here) above (`ss stack cold-start --reinstall --yes`), then come back.

---

## Stack lifecycle

```bash
ss stack up                          # full stack, slot 0 (prep → migrate → launch → seed)
ss stack up --only scheduling-api,sessions-api   # minimal dependency closure only
ss stack up --with dash              # a convenience bundle (dash/connect/coach/playback/qtf)
ss stack up --slot 1                 # an isolated parallel stack (slots 1–9)
ss stack up --set feat-sched         # boot from a worktree set (owns its slot)
ss stack status                      # per-service health, read-only (never exits non-zero)
ss stack status --slot 3             # …plus where each service was started from; ⚠ only if its code changed since start
ss stack status --set feat-sched     # …and compare against a set's checkouts (⚠ "not the checkout you named")
ss stack verify --only <svc,…>       # gating health check, scoped to a closure (exits non-zero if down)
ss stack verify --full               # whole-stack health + data (D1–D5) + source posture
ss stack down                        # stop services natively (kill-by-pidfile); mesh stays up
ss stack down --mesh                 # also stop postgres/redis/rabbitmq/mongo (volumes survive)
ss stack down --slot 1               # stop a specific slot   (--set <name> for a set)
```

## Profiling a running service

```bash
ss stack profile iam-api             # 15s CPU profile → .cpuprofile (Chrome DevTools / VS Code)
ss stack profile sessions-api --duration 30s   # drive load while it samples
ss stack profile coach-api --out /tmp/coach.cpuprofile
```

Attaches to the live process (SIGUSR1 + CDP) — nothing is restarted or injected at
launch. One service at a time per slot; backends only. → [instrumentation](./instrumentation.md)

## Clean slate & baselines (slot-0 only)

```bash
ss stack cold-start --dry-run        # preview the 6-phase destructive reset
ss stack cold-start                  # docker down -v → repos to main → clean build → .env → up → verify (prompts once)
ss stack cold-start --yes            # …skip the prompt (CI/agents)
ss stack cold-start --reinstall --seed full   # also wipe node_modules; seed the full dataset
ss stack bootstrap                   # non-destructive stand-up on main (ensure repos → up → seed → verify)
```

## Seed / reset / snapshot

```bash
ss stack reset                       # truncate data DBs to empty baseline + re-seed dev user
ss stack seed --with <add-on>        # seed a running stack with add-ons
ss stack seed --scenario <name>      # a named dataset/scenario  (--dry-run to preview)
ss stack snapshot store --fixture-id my-baseline   # store  (name is the --fixture-id FLAG)
ss stack snapshot list               # what's stored
ss stack snapshot restore my-baseline              # restore (name is a bare positional)
ss stack snapshot validate|delete <name>
```

## E2e flows

```bash
ss e2e list                          # discover SPAs, flows, stages, prerequisites
ss e2e run saga-dash/journey --through sessions --dry-run   # show the plan (closure, DBs, reset+seed)
ss e2e run saga-dash/journey --through sessions --headless  # run a prefix of a progressive flow
ss e2e run saga-dash/journey                     # headed (omit --headless)
ss e2e run saga-dash/journey --hold              # after green: open a logged-in browser, exit 0
ss e2e run saga-dash/journey --to pods --hold    # run UP TO (not including) a stage, then hold
ss e2e run --set feat-sched saga-dash/journey    # run a flow against a worktree set (its slot)
ss e2e run saga-dash/journey --slot 1            # run on an isolated slot
ss develop connect                   # LIVE interactive Connect: 1 tutor + 2 students, HEADED + FOREGROUND
                                     #   (opens 3 windows into a real room, holds them open; needs cam/mic + AV up).
                                     #   = `ss e2e run saga-dash/interactive-connect --headed`. Ctrl-C / Resume (▶) to end.
```

`--through <stage>` = inclusive window end; `--to <stage>` = exclusive (leaves the stack at that
stage's entry state). Both take a name, number, or stage id. `--hold` composes with any run.

### Stage checkpoints — skip the replay

```bash
ss e2e run saga-dash/journey --snapshot-stages --headless   # bake a checkpoint after each green stage
ss e2e run saga-dash/journey --from sessions                # restore predecessor ckpt, run 6→end
ss e2e run saga-dash/journey --from 6 --through 7           # restore + run just stages 6–7
ss e2e run saga-dash/journey --from schedule --to schedule --hold   # empty window: restore + hold, run nothing
```

`--from` validates the checkpoint hard (unchanged producing stages, at migration head, matching seed
profile, ≤7 days — `--from-stale-ok` overrides the age gate); it can't combine with `--skip-reset`.
Bake with `--snapshot-stages` before you can `--from`.

## Worktree sets (parallel dev contexts)

```bash
ss set create feat-sched --slot 1 --repo saga-dash \
  --path ~/dev/worktrees/saga-dash-sched --branch feat/sched-tweak   # worktree + branch + slot binding
ss set check feat-sched              # preflight: paths, build posture, drift (exits non-zero on violation)
ss set list                          # every set: name, slot, live?, repos
ss set show feat-sched               # per-repo: branch, clean/dirty, path, provenance, behind-main
ss set rm feat-sched                 # drop the set (worktrees left on disk)
ss set rm feat-sched --and-worktrees --yes         # also remove ss-created worktrees
```

A set owns its slot (1–9) — `--set` + a conflicting `--slot` is a hard error. `--set` supplies the
slot and pins its repo to your worktree; the rest of the closure comes from your default checkouts.

## Service-mesh manifest (local artifact)

```bash
ss mesh build --slot 3        # tool run against slot 3's checkouts → /tmp/sds-synthetic-s3/mesh/
ss mesh build --dry-run       # the exact tool command, nothing run
ss mesh pull                  # fetch the published manifest package (latest) and select it
ss mesh status --slot 3       # which manifest readers use (package@version / local build); built when, stale?
ss mesh diff --slot 3         # ss's own lists vs the manifest: drift report, writes nothing
ss mesh diff --exit-code      # …exit 18 when there is drift within the stack (known-local items are not drift)
ss mesh closure my-web --slot 3              # what my-web needs, from the manifest, in start order (starts nothing)
ss mesh closure my-web --via my-api --explain   # only what passes through my-api; every edge followed
ss stack up --set feat-sched --mesh-manifest   # opt-in build after a healthy up (fail-soft)
```

Needs a checkout of the mesh tool (`--mesh-tools`, `$SAGA_STACK_MESH_TOOLS`, or the
conventional sibling checkout under `<dev>`); ss never clones or installs it. → [mesh-manifest](./mesh-manifest.md)

## Integration workflows (slot-0)

```bash
ss stack overlay list                        # what's currently overlaid on slot-0 checkouts
ss stack overlay apply --prs 165 saga-dash   # overlay in-flight PR(s) onto named repo(s)
ss stack overlay reset saga-dash             # drop the overlay, back to main
ss stack login teacher@saga.org              # mint a persona cookie jar (defaults to dev@saga.org)
ss stack login --browser                     # …also open an auto-logged-in Chromium
ss stack tunnel                              # share the running stack
```

---

## Run a service's job (a scheduled task, by hand)

The slot must already be up; the job gets the service's own env and checkout, and its exit code is
the command's. `--dry-run` shows the command and env key names (no values). See [jobs](./jobs.md).

```bash
ss stack jobs --slot 8
ss stack run-job ads-adm-api attendance-sweep-plan --slot 8
ss stack run-job ads-adm-api attendance-sweep --slot 8
ss stack run-job ads-adm-api attendance-sweep --slot 8 --every 15m    # until Ctrl-C, never overlapping
ss stack run-job programs-api scope-edges-backfill --slot 8           # warm authz-api's programs projection (1 of 2)
ss stack run-job programs-api school-mapping-snapshot --slot 8        # … (2 of 2); `ss stack verify --slot 8` reports warm/cold
```

---

## Restart one service (any slot)

```bash
ss stack restart --slot 8 --only ads-adm-api              # stop it, relaunch it; nothing else is touched
ss stack restart --slot 8 --only sessions-api,ads-adm-api # several, relaunched in dependency order
ss stack restart --slot 8 --only ads-adm-api --dry-run    # what would be stopped, and from which checkout
```

The service comes back with the env the slot's bring-up gives it — the slot's URLs, the
[mock verifier switch and loopback bind](./service-identity.md), the slot's existing sessions
read secret, and the `--with` overlay the slot is running. `--slot N` resolves the
[set](./worktree-sets.md) bound to slot N, so the relaunch is from the slot's checkouts. **No
other service is stopped or started; no seed, reset, cache clear or pull happens.** It refuses
(before stopping anything) when a dependency is down, when the service is serving from a
different checkout than the one resolved, under the tunnel, and for `authz-sync`. The service's
own migrations and build prep run as on any launch.

Use it after pulling a service's checkout in a slot. The whole-stack `ss stack restart` (no
`--only`) is still slot 0 only: it takes no set or overlay, and clears caches and pulls
checkouts that are shared.

---

## Slots at a glance

| | Slot 0 | Slots 1–9 |
|---|---|---|
| Role | shared team baseline | your parallel dev contexts |
| Docker project | `soa` | `soa-sN` |
| Port band | base | base + `N×1000` |
| State dir | `/tmp/sds-synthetic` | `/tmp/sds-synthetic-sN` |
| `cold-start`/`restart`/`overlay`/`--tunnel` | ✓ | ✗ (backend sub-stack only) |
| `restart --only <service>` | ✓ | ✓ |

There's no global "which slots are up" view: `ss set list` (ACTIVE column) covers slots with a
defined set; `ss stack status --slot N` probes one slot.

---

## Peer docs

[sub-stacks](./sub-stacks-and-bundles.md) · [slots](./slots.md) · [worktree-sets](./worktree-sets.md) ·
[verify](./verify.md) · [snapshots](./snapshots.md) · [e2e](./e2e.md) · [e2e-flows](./e2e-flows.md) ·
[integration](./integration.md) · [cold-start](./cold-start.md) ·
[instrumentation](./instrumentation.md) · [jobs](./jobs.md) · [mesh-manifest](./mesh-manifest.md) · [faq](./faq.md)
</content>
</invoke>
