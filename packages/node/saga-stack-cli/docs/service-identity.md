# Service identity in a local stack — the mock verifier

Deployed, one Saga service calls another with a token minted by iam-api, sent as
`x-service-token`, and the callee verifies it. **A local `ss` stack does not run that path.**
Instead `ss` sets one switch on every process it launches:

```
SAGA_LOCAL_SERVICE_IDENTITY=mock
```

and each API that would otherwise refuse the call binds a **mock verifier**: it takes the
`x-service-token` value as the caller's client id, verbatim. Callers do not change — locally
they already send their bare service name (ads-adm-api sends `ads-adm-api`).

No token is minted, iam-api is not involved, and nothing is fetched from outside the slot: no
cloud login, no credentials on your machine, works offline and in CI.

## What the mock is

- **Who binds it:** every stack service with a service-only surface of its own —
  programs-api, authz-api, sessions-api, sis-api, ads-adm-api, chat-api, transcripts-api and
  insights-api (the [binder table](#the-mock-binders) below). Without it their service-only
  procedures answer 401. iam-api has no mock: locally it does not read the service header.
- **A checkout may predate it.** A slot can run any of these from a checkout that has no mock
  yet. That is supported — see [compatibility](#compatibility-a-checkout-without-the-mock).
- **What it accepts:** a plain client id (letters, digits, `_`, `-`). No header still means
  401; anything token-shaped is rejected. Per-client allow-lists in the callee keep running
  on that id.
- **The gate is in the service, not in `ss`.** A service binds the mock only when the switch
  is exactly `mock` **and** the process is a local one (`SAGA_LOCAL=1`, no container or
  function runtime) **and** real verification is not switched on; otherwise it refuses to
  boot. Each service logs one warning at start-up when the mock is bound.

## Listen address: a mock-verifying service is on loopback only

The mock takes the caller's word for who it is. A service that binds it while listening on
every interface would let anyone on your network send `x-service-token: <a service name>` and
reach its service-only operations — on programs-api that includes a write. So whenever a launch
carries the switch, `ss` also tells each service that binds the mock to listen on this machine
only:

```
SAGA_LOCAL_BIND_HOST=127.0.0.1      # every mock binder — set together with the switch, never apart
```

A binder **refuses to boot** with the switch set and no bind host, so the two always travel
together.

**The service has to honour it.** A Node service's bare `listen(port)` binds every interface,
and nothing outside the process can change that, so `ss` does not take the setting on trust:

- **Plan time.** A service that binds the mock but declares no bind setting in the manifest
  (`ServiceDef.bind`) is refused before anything starts, and the launch env is re-checked after
  every override: the mock without the loopback bind never leaves the planner.
- **After launch.** Once a mock binder is healthy, `ss` sends its service-only probe, with a bare
  service name, to **this machine's own** non-loopback addresses (your LAN address, a container
  bridge — never another machine). A loopback-bound service refuses the connection. One that
  answers ignored the setting: `ss` stops it and fails the launch, naming the service. A
  checkout without the mock at all is left alone and reported as skipped
  ([compatibility](#compatibility-a-checkout-without-the-mock)).
  On a machine with no non-loopback address there is nothing to ask on, and `up` says so.
- **Adoption.** `SAGA_LOCAL_SERVICE_IDENTITY` and `SAGA_LOCAL_BIND_HOST` are part of every
  binder's adoption contract, so a process started without them (by an older `ss`) is refused
  instead of adopted — stop it and re-run (or `ss stack restart --only <service>`).

`ss stack up --dry-run` prints a `service bind:` line, and `--output-json` carries
`serviceIdentity.bind` (every service's listen address and what decides it) and, after a real
launch, `serviceIdentity.exposure`.

Under a tunnel the mock is off, the bind key is not set, and every service listens as it did
before. Nothing in a slot dials a mock binder on a non-loopback address: services
and browsers use `localhost`, the mesh containers do not call back into host services, and the
tunnel client forwards to `127.0.0.1`.

### The mock binders

| Service | Bind host | In its adoption contract | Probe (read-only, identity only) | A checkout without the mock |
|---|---|---|---|---|
| programs-api | `SAGA_LOCAL_BIND_HOST` | switch, bind host | `programs.listByOrganization` | refuses the bare name (401) — skipped, "no mock verifier is bound" |
| authz-api | `SAGA_LOCAL_BIND_HOST` | switch, bind host | `authz.valuesAt` | same |
| sessions-api | `SAGA_LOCAL_BIND_HOST` | switch, bind host | `sessions.service.orgsByIds` | trusts any header value — skipped, "no mock verifier in this checkout" |
| ads-adm-api | `SAGA_LOCAL_BIND_HOST` | switch, bind host (plus its own keys) | `service.attendance.getBySessionIds` | trusts any header value — skipped, as above |
| sis-api | `SAGA_LOCAL_BIND_HOST` | switch, bind host | `portability.describe` | refuses the bare name (401) — skipped |
| transcripts-api | `SAGA_LOCAL_BIND_HOST` | switch, bind host, `INGEST_CLIENT_IDS` | `sessionMetrics.bySessions` | refuses the bare name (401) — skipped |
| insights-api | `SAGA_LOCAL_BIND_HOST` | switch, bind host, `INGEST_CLIENT_IDS` | `insights.getSessionSummary` | refuses the bare name (401) — skipped |
| chat-api | `SAGA_LOCAL_BIND_HOST` | switch, bind host, `INGEST_CLIENT_IDS` | none — its service-only surface is writes only | not probed either way; says so |

Notes on the probes:

- **Each is a read, with ids that match nothing**, and asks one question: is a bare service name
  taken as an identity?
- **sessions-api** is probed on a service read gated by identity alone. Its lifecycle read is
  *also* gated by the [read secret](#the-sessions-read-secret-separate-also-local-only), so it
  would not isolate the identity check; the probe never sends the secret.
- **sis-api, transcripts-api, insights-api** keep a per-client allow-list on the probed read.
  A mock that takes the name answers 403 (identified, then not on the list); without a mock the
  answer is 401. So for these a 403 counts as "the name was accepted as an identity". On a
  declared link a 403 is reported as a failure: the allow-list does not name the caller.
- **chat-api** has no read-only service-only call, so nothing is sent. Its launch plan and
  recorded launch are still checked.

**`INGEST_CLIENT_IDS`.** The three playback services refuse a caller that is not on their own
allow-list. `ss` fills it from the service-identity links the manifest declares into each
(`ServiceDef.callerAllowlistEnv`). No stack service calls them today, so no link is declared and
the key stays unset; declaring a link is all it takes.

### Compatibility: a checkout without the mock

A slot may run any binder from a checkout that predates its mock — the default branch, an older
feature branch. The stack does not break it:

- **The two settings are harmless there.** A checkout without the mock reads neither
  `SAGA_LOCAL_SERVICE_IDENTITY` nor `SAGA_LOCAL_BIND_HOST`. It boots and listens as it always did.
- **The post-launch check skips it, and says why.** One line per service:
  `service bind: <service> skipped — …`. Nothing is stopped.
  - *It refuses a bare name (401)* — real verification only: "no mock verifier is bound".
  - *It trusts any header value* — sessions-api and ads-adm-api before their mock accepted the
    header as-is whenever real verification was off. `ss` tells this apart from a mock that
    ignored its bind by sending a second value no mock accepts: an older checkout takes it, a
    mock refuses it. "No mock verifier in this checkout". (This is how those two have always
    run locally; it is not something the stack introduced.)
- **`verify --service-identity` reports the link as skipped**, with the same reason, instead of
  passing or failing it.

The moment the checkout gains the mock, the same launch enforces the loopback bind.

### What each service listens on

| Service | Listen address | Decided by |
|---|---|---|
| the eight [mock binders](#the-mock-binders) | `127.0.0.1` while the mock is on (and the checkout has the mock); every interface otherwise | `SAGA_LOCAL_BIND_HOST`, set by `ss` |
| ap-api | `127.0.0.1` | `AP_HOST` in its launch env |
| ap-dash, ap-student | `127.0.0.1` | `--host 127.0.0.1` on the launch line |
| vishnu | `127.0.0.1` | its own dev script and vite config |
| saga-dash, staff-admin-console, connect-web, coach-web | loopback (`localhost`) | the vite dev server's default (`server.host` unset) |
| iam-api, authz-sync, scheduling-api, content-api, connect-api, rtsm-api, coach-api, staff-admin-bff, janus-mock-signer | every interface | a bare `listen(port)` — no setting; changing it needs a code change in the service |

The last row is unchanged by this rule: none of those services binds the mock verifier.

## What it does NOT exercise

The mock trusts the header. Locally you are **not** testing:

- token minting (`client_credentials` at iam-api),
- issuer and audience checks,
- expiry,
- scopes.

A misconfigured issuer or a missing grant will pass locally and fail in a deployed
environment. Those paths are covered only there.

## Deployed environments never set the switch

`SAGA_LOCAL` and `SAGA_LOCAL_SERVICE_IDENTITY` are set by `ss` at launch and by nothing else.
They must never appear in an infra template, a workflow, a deploy config, a Dockerfile or an
entrypoint — and a service that found the switch set outside a local process would refuse to
start rather than bind the mock.

## A tunnel turns it off

A tunnelled stack is reachable from outside, so `ss` does not hand any process the mock. What
counts is whether the tunnel is **attached**, not which flag one command was given — the tunnel
(`frpc`) is its own process, started and stopped by `ss stack tunnel up|down`, and it keeps
running across `ss stack down` and `ss stack restart`.

- **`ss stack up --tunnel`** forces the switch empty (the services read that as unset) and prints

  ```
  service identity: the mock verifier is OFF under --tunnel (…) — service-only calls into the services that bind it (programs-api, authz-api, sessions-api, …) will be refused.
  ```

- **Any slot-0 launch while the tunnel is running** — a plain `ss stack up`, `ss stack restart`,
  `ss e2e run`, `ss develop …` — does the same, and says the mock is off *because the tunnel is
  attached*. To get the mock back: `ss stack tunnel down`, then relaunch.
- **`ss stack tunnel up` refuses** (and `up --tunnel` refuses to start the tunnel) while
  a mock binder was launched with the switch and may still be running. Run
  `ss stack down`, then `ss stack up --tunnel`.

The launch commands themselves are not refused; browser-driven flows work as before.
`--sandbox` keeps the switch. Peer slots (`--slot N`) are never behind the tunnel — it fronts
the fixed slot-0 ports — so they keep it too. The switch (with the loopback bind key) is part of every
binder's adoption contract, so moving between a plain and a tunnelled stack refuses the
already-running process instead of adopting it — stop it (`ss stack down`) and re-run.
`ss stack restart --only` is refused while the tunnel is attached.

`ss` knows the tunnel is running from the pid file `tunnel.sh` writes. A tunnel client started
by hand, outside `ss stack tunnel` / `tunnel.sh`, is not seen.

## Seeing it

```bash
ss stack up --only ads-adm-api --dry-run           # "service identity: SAGA_LOCAL_SERVICE_IDENTITY=mock on every launched service …"
ss stack up --only ads-adm-api --dry-run --output-json | jq .serviceIdentity
ss stack verify --only ads-adm-api --service-identity
```

`verify --service-identity` makes two real calls per service-to-service link whose callee
binds the mock: the callee's service-only probe with the caller's bare name (must be
accepted) and the same call with no header (must be refused). For sessions-api and ads-adm-api
a third call carries a value no mock accepts, to recognise a checkout that predates the mock.
Links into a callee without a mock — iam-api, or a binder whose checkout predates it — are
listed as skipped, with the reason. A mock binder that **no stack service calls** (ads-adm-api
today) has no link row, so it is asked directly on the slot's own address, as
`(no stack caller) → <service>`: a plain client id must be taken, and no header and a malformed
value refused. One that refuses the client id has no mock bound and is skipped. For each service that binds the mock it also checks the listen
address: statically, that the launch plan and the launcher's recorded contract never carry the
mock without the loopback bind; and, on this machine's own non-loopback addresses, that the
service does not answer a bare name. It is slot-aware (`--slot N`), honours `--only`/`--with`,
and exits 1 on any failed check.

| Row | Meaning |
|---|---|
| `✓ ads-adm-api → programs-api` | bare name accepted, no header refused |
| `✗ … bare name was REFUSED` | the callee did not bind the mock: it was started without the switch (stop it and `ss stack up` again), or its checkout predates the mock |
| `✗ … NO header was not refused` | the callee is not gating its service-only procedure at all |
| `· … no mock verifier yet` | skipped — iam-api does not read the service header locally |
| `· … no mock verifier in the callee's checkout` | skipped — the callee runs from a checkout that predates its mock |
| `· … not probed` | skipped — the callee (chat-api) has no read-only service-only call |
| `✓ (no stack caller) → ads-adm-api` | asked directly: a plain client id taken, no header and a malformed value refused |
| `· (no stack caller) → …` | skipped — no mock verifier is bound there, or its checkout predates the mock |
| `✗ (no stack caller) → …` | it answers a call with no header, or takes a malformed value as an identity |
| `✗ … allow-list does not name <caller>` | the callee took the name but its own allow-list refused it |
| `✓ programs-api listen address` | the launch plan (and the recorded launch, if any) carries `SAGA_LOCAL_BIND_HOST=127.0.0.1` with the mock |
| `✗ … listen address` | the mock without the loopback bind: a manifest gap, or a process started by an older `ss` (`ss stack down`, then `ss stack up`) |
| `✓ programs-api beyond loopback` | not reachable on this machine's other addresses, or reachable but refusing a bare name (no mock bound) |
| `✗ … beyond loopback` | it answers a bare service name on a non-loopback address — its checkout does not honour the bind setting; stop it |
| `· … beyond loopback` | this machine has no non-loopback address to check on; or the checkout has no mock; or the service has no probe |

## The sessions read secret (separate, also local-only)

sessions-api's lifecycle read (`sessions.lifecycle.batchGet`) is gated by a shared value, not
by service identity. `ss` generates one value per slot, keeps it in
`<state dir>/sessions-read-secret` (mode 0600; `ss` refuses a state dir or file it does not
own, or a symbolic link at that path, rather than read or write through it) and hands it to sessions-api
(`LIFECYCLE_READ_SHARED_SECRET`) and its readers, connect-api and ads-adm-api
(`SESSIONS_READ_SECRET`), whenever sessions-api is launching — from `ss stack up`, `ss e2e run`
and `ss develop …` alike. `up` prints the file path, a
short digest and the holders — never the value; `up --dry-run` prints the same line with each
holder's env key name and the value masked, and generates nothing. A holder relaunched alone with
`ss stack restart --only` gets the slot's existing value. The ads-adm attendance sweep is run with
`ss stack run-job` ([jobs](./jobs.md)), which hands it the slot's value. `SAGA_STACK_SESSIONS_READ_SECRET=off` leaves the
variables unset.

← [verify](./verify.md) · [tunnel](./tunnel.md) · [jobs](./jobs.md)
