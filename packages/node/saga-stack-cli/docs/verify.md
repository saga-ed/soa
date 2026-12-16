# Verify — health, data, and source posture

← [Getting started](./getting-started.md)

`ss stack status` is a **read-only** health probe (never exits non-zero). `ss stack verify`
is the **gating** check — it exits non-zero when something that should be up isn't. All native.

## Where each service was started from (`ss stack status`)

`status` also says where every running service was started from, and warns only when the
code it serves has changed since it started. The baseline is the slot's **own launch
record** (`launch` in `<stateDir>/claim.json`, written by `up`, `restart` and the other
commands that launch services — see [slots → the claim file](./slots.md#whos-on-what-slot--ss-stack-slots-and-claim-files)),
never the checkouts this `status` command line would resolve by default. A slot started
from a worktree set, or with `--<repo> <path>` pointing at a separate clone, is reported
as such and is not a fault.

```
✓ iam-api          http://localhost:6010/health  (200)
✓ programs-api     http://localhost:6006/health  (200)
started from  (launch record: `saga-stack stack:up --set feat-x`, 2026-12-16 08:48)
  rostering   /work/sets/feat-x/rostering  feat-x@a1b2c3d       1 service
  program-hub /work/clones/program-hub-b   main@c3d4e5f         1 service
2/2 services up
```

One line per checkout, not per service. When every running service runs from the default
checkouts and nothing needs a note, the block collapses to a single
`started from  the default checkouts (…)` line; type `--provenance` to always list every
checkout. `--no-provenance` skips all of it.

| What `status` sees | Reported as |
|---|---|
| HEAD of the checkout differs from the launch record's HEAD | `⚠ … code changed since start` + `started at <branch@sha>, now <branch@sha>` + the restart command |
| clean at launch, uncommitted (tracked) changes now | `⚠ … code changed since start` + `clean at launch, uncommitted changes now` + the restart command |
| dirty at launch, still dirty | note `(dirty at launch)` — not a warning |
| the record has no path for that repo (written before paths were recorded) | note `(launch path not recorded)` — never a mismatch |
| the service started before the record was written (kept running across a later `up`, or not part of a later `restart --only`) | note `(started before the launch record)`; staleness falls back to "HEAD moved after the process started" |
| no record at all | `(no launch record: found by pid only)`; same fallback |
| you named checkouts on THIS invocation (`--set`, `--dev`, `--<repo> <path>`) and the service runs from another one | `⚠ … not the checkout you named` + `serving from` / `you named` — no restart advice |

The restart command for a stale service relaunches it from the **same** checkout it is
running from, by passing that repo path explicitly:

```
⚠ iam-api          http://localhost:6010/health  (200)  code changed since start
    checkout      /work/sets/feat-x/rostering  ·  started at feat-x@a1b2c3d, now feat-x@b2c3d4e
    pid 41210 — to serve what is on disk, restart it from the same checkout:
      ss stack restart --slot 3 --only iam-api --rostering /work/sets/feat-x/rostering
```

The footer counts up/down and, separately, `⚠ N stale (code changed since start)` and
`⚠ N not on the checkout you named` — each only when present.

**Machine-readable.** `--output-json` keeps every existing key (`provenance[].verdict`,
`expectedRoot`, `actualRoot`, `summary.suspect`, `provenanceOk`, …) and adds, per
`provenance[]` entry, `branch`, `headSha`, `dirty`, `basis`
(`launch-record` | `launch-path-not-recorded` | `launch-record-other-checkout` |
`started-before-launch-record` | `no-launch-record`), `launchRoot`, `launchBranch`,
`launchHeadSha`, `dirtyAtLaunch`, `staleReason` (`head-moved` | `became-dirty` |
`head-moved-since-start` | null), `requestedRoot` and `restartCommand`; a top-level
`launchRecord` (`command`, `at`, `set`, `kind`); and `summary.stale` / `summary.mismatch`.
`verdict: "wrong-checkout"` now appears only when you named a checkout on that invocation;
`expectedRoot` is the checkout the verdict was judged against (named, else the launch
record's, else the one it runs from) and `refMovedAt` is when the HEAD of the checkout it
runs from last moved. `--porcelain` keeps its lines and adds one
`source.<id>=<checkout>` line per running service.

## Health only (the default gate)

```bash
ss stack verify --only scheduling-api,sessions-api
```

<details><summary>✓ each service's manifest-derived health endpoint returns 200 — else exit 1</summary>

```
── service health ──
✓ iam-api          http://localhost:3010/health  (200)
✓ programs-api     http://localhost:3006/health  (200)
✓ scheduling-api   http://localhost:3008/health  (200)
✓ sessions-api     http://localhost:3007/health  (200)
✓ verify: health green
```

Scope with `--only`/`--with` so a partial `up` verifies just what it launched. `--tolerate a,b`
allows named services to be down. Because health is manifest-derived, `verify` covers
endpoints the hand-maintained `verify.sh` list missed.
</details>

## `--full` — health + data + source posture

```bash
ss stack verify --full
```

<details><summary>✓ health gate + data checks (D1–D5) + source-posture — posture is warn-only</summary>

```
── service health ──
✓ iam-api … (200)   ✓ programs-api … (200)   ✓ scheduling-api … (200)   …
── data ──
✓ iam_local seeded (users present)
✓ sis_db migrated · connect-mongo reachable
✓ deterministic ids present · admin personas seeded
── source posture ──
· soa on gh_214 (not main) — leaving overlay/feature branch as-is
⚠ rostering behind origin/main by 3 — pull to refresh
✓ verify --full: health + data green (2 posture warning(s))
```
</details>

## What FAILS vs what WARNS

This is the important contract:

| Check | Class | Effect on exit code |
|---|---|---|
| A required service is **down** | health | **fails** (exit 1) |
| iam not seeded / sis_db unmigrated / mongo unreachable | data | **fails** (exit 1) |
| On a feature branch, behind origin, unmerged pin, unpinned overlay | **source posture** | **warn only** — never fails |
| `users == 205` | note | never fails (journey/partial profiles vary) |

Source-posture (P1–P4) is *drift detection* — it prints warnings so you notice a stale
checkout, but it **cannot** flip verify's verdict (that's guaranteed by construction — the
posture result type has no "fail" variant). gh/git/network hiccups during posture degrade to
a "couldn't check" note, never a crash.

## Service identity

`ss stack verify --service-identity` checks the local mock service verifier per
service-to-service link (bare caller name accepted, no header refused), and that each service
binding the mock listens on loopback only. It is a standalone
check, not part of `--full`. → [service-identity.md](./service-identity.md)

← [Getting started](./getting-started.md) · [snapshots →](./snapshots.md)
