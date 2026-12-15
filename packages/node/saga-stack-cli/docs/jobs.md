# Jobs — running a service's short-lived task in a slot

Some of a service's work is not its long-running process. Deployed, it is a short-lived task
started on a schedule from the same image with a different command — a planning pass, a sweep, a
nightly sync. `ss stack up` launches each service as one long-running process and never runs
these. **`ss stack run-job` does**: once, in the foreground, against a slot that is already up.

```bash
ss stack jobs --slot 8                                        # what can run here, and is the slot ready
ss stack run-job ads-adm-api attendance-sweep-plan --slot 8   # the plan pass
ss stack run-job ads-adm-api attendance-sweep --slot 8        # the sweep pass
```

The job's output streams to your terminal and **the job's exit code is the command's exit code**.

## What the job gets

Nothing is assembled by hand:

- **Environment — the service's own.** The env is resolved by the same code that launches the
  service in that slot: the slot's URLs and databases, the
  [mock service identity switch](./service-identity.md), and — for a service that holds it — the
  slot's sessions read secret. On top come the few keys the job itself declares. As for a
  service, all of that is layered over your shell's environment.
- **Checkout — the service's.** The job runs from the service's directory in the checkout this
  command resolves. **`--slot N` alone is enough when a [worktree set](./worktree-sets.md) is
  bound to slot N**: the set is resolved from the slot, exactly as `--set <name>` would (and the
  command says which set). Per-repo pins still win, and `--dev` applies to the rest — the same
  flags as `up`. If the slot's running service is serving from a *different* checkout than the
  one resolved, the run is still refused: pass the pin that points at what the slot runs.
- **Arguments — only the listed ones.** Anything after `--` goes to the job, and must be an
  argument the job declares (`ss stack jobs` shows them):

  ```bash
  ss stack run-job ads-adm-api attendance-sweep --slot 8 -- --orphan-since 2026-11-01
  ```

## Preconditions: it refuses, it never fixes

Before starting, `run-job` checks that the service and everything it depends on answer their
health checks, and that the job's built entrypoint exists. If not, it says which service is down
(or that the slot is not up) and exits. **A job never starts, restarts, stops or builds anything**
— bring the slot up with `ss stack up` first.

## Looking before running

```bash
ss stack run-job ads-adm-api attendance-sweep --slot 8 --dry-run
```

prints the resolved command, the checkout, the services that must be healthy, and the env **key
names** grouped by where they come from. No value is printed — not a URL, not a connection
string — and secret-backed keys are marked `(masked)`; the sessions read secret is shown only as
its short id, as `up` shows it. `--json` (or `--output-json`) gives the same as JSON; on a real
run it also sends the job's own stdout to stderr, so stdout carries the JSON summary alone.

## Repeating: `--every`

```bash
ss stack run-job ads-adm-api attendance-sweep --slot 8 --every 15m
```

repeats the job in the foreground until you interrupt it (Ctrl-C), printing each run's exit code.
Units are `s`, `m`, `h`. Runs never overlap: the next starts only after the previous has exited —
at the interval after the previous start, or at once if a run took longer than the interval. A
failed run does not stop the loop. There is no scheduler, no daemon and nothing written to disk;
when the command ends (exit 130), so does the repetition.

## Jobs, the tunnel and the mock verifier

A job is a client, not a listener: it binds no port and no mock verifier, so the listen-address
checks `up` makes on a service do not apply to it. The switch itself is decided exactly as for
the service, unless the job declares that it runs without it (the two programs-api backfills
below). With [the tunnel attached](./service-identity.md#a-tunnel-turns-it-off) to slot 0, a
job gets the same **empty** switch its service gets, and says so. A job definition cannot set the
switch, the bind key or a secret-backed key.

One limit: a job resolves the plain local env. If the slot was started with `--sandbox` or
`--tunnel`, the service also carries that lane's URL overrides, which a job does not get.

## The sessions read secret

sessions-api and its readers share one generated value per slot
([details](./service-identity.md#the-sessions-read-secret-separate-also-local-only)). A job of a
holder is handed the slot's **existing** value — `run-job` never generates one, since a new value
would be one the running sessions-api does not hold. If the slot has none, the variable stays
unset and the command says so.

## The jobs today

| Service | Job | What it is |
|---|---|---|
| ads-adm-api | `attendance-sweep-plan` | the attendance sweep's plan pass (today and tomorrow) |
| ads-adm-api | `attendance-sweep` | the sweep pass (re-plan what changed, reconcile closed sessions); accepts `-- --orphan-since YYYY-MM-DD` |
| ads-adm-api | `attendance-sweep-audit` | the audit pass (rolling recheck of recent days) |
| programs-api | `scope-edges-backfill` | re-emit the scope-edge snapshot of every live program, period and pod |
| programs-api | `school-mapping-snapshot` | emit the program-to-school bindings as one snapshot |

Each sweep job sets `ADS_ADM_ATTENDANCE_SWEEP_ENABLED=true` — without it the entrypoint logs "skipped" and
exits 0. The sweep's other switches are left alone: export one in your shell to turn it on for a
run (`--dry-run` lists them and which are set).

### Warming authz-api's programs projection

authz-api answers program-scoped checks from a read model built out of programs-api's events,
and denies them (`authz_unavailable`) until the first is projected. A seed that writes programs
rows straight to the database emits nothing, so a freshly seeded or hydrated slot is cold. The
two programs-api jobs re-emit what the database holds, through programs-api's own outbox in
**that slot's** programs database:

```bash
ss stack run-job programs-api scope-edges-backfill --slot 8
ss stack run-job programs-api school-mapping-snapshot --slot 8
ss stack verify --slot 8        # "authz programs projection: warm since …"
```

Both need programs-api **and authz-api** up (the snapshot is lost if nothing is consuming yet —
`run-job` refuses while authz-api does not answer), set the backfill's apply switch with an
explicitly non-production environment (`EXEC_ENV=development`), and emit snapshots only —
running them again is safe.

**They run without the mock switch.** programs-api's mock gate reads `EXEC_ENV` as the mark of a
deployed task and refuses to load a process that has the mock switch beside it. A backfill serves
nothing and verifies no caller, so these two jobs get `SAGA_LOCAL_SERVICE_IDENTITY` and the bind
key **empty** (`JobDef.serviceIdentity: 'off'`); `--dry-run` shows
`service identity: off (this job runs without the mock)`. A job can drop the mock this way; it
can never ask for it. `ss stack up` and `ss stack seed` run the same two
as online seed steps (`programs-scope-edges-backfill`, `programs-school-mapping-snapshot`) after
both services are up; `--no-seed` skips them. A checkout whose build lacks the script is skipped
with a message, not failed.

## Adding a job

A job is an entry in `src/core/manifest/jobs.ts`: the service it belongs to, an id, a description,
the command (argv, run from the service's directory — the deployed task's command, relative to
it), the arguments it accepts, any env beyond the service's own, the built files it needs, any
service that must be up beyond the service's own dependencies (`alsoNeeds`), and whether it must
run without the mock switch (`serviceIdentity: 'off'`). Add
one only when its entrypoint and arguments are certain from the owning repo's default branch. The
commands read jobs through a `JobSource`, so another source can supply them later.

`ss stack verify` does not run jobs.

← [service identity](./service-identity.md) · [verify](./verify.md)
