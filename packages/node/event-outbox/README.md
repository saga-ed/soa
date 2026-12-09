# @saga-ed/soa-event-outbox

Transactional outbox for cross-service domain events. `writeOutbox()` appends
an envelope to `outbox_event` inside the same Postgres transaction as your
domain write; `OutboxRelay` polls that table and ships rows to RabbitMQ with
at-least-once delivery.

```typescript
import { writeOutbox } from '@saga-ed/soa-event-outbox';

await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({ data: { ... } });
    await writeOutbox(tx, buildEnvelope({ eventType: 'iam.user.created', ... }));
});
```

```typescript
import { OutboxRelay, createOutboxPool } from '@saga-ed/soa-event-outbox';

const relay = new OutboxRelay({
    pool: createOutboxPool(process.env.DATABASE_URL!),
    connectionManager,
    logger,
    exchange: 'iam.events',
});
await relay.start();
```

See `packages/node/claude/event-driven.md` for the fuller adopter conventions
(sector pattern, contract testing, observability wiring).

## Migrating to 0.1.0 — every consumer must migrate BEFORE upgrading

0.1.0 (2026-09-15) is the first stable release; its contents are identical to `0.1.0-dev.9`.

This version adds a startup check (`indexAssert`, default `'throw'`) that
fails `OutboxRelay.start()` if `outbox_event` doesn't have a valid partial
index on `(occurred_at) WHERE published_at IS NULL`. Every consumer whose
migration was generated from the old `PRISMA_MODEL_FRAGMENT` has a
non-partial index under that name instead (iac#719 — the root cause: the
relay's poll query seq-scanned a 257k-row table ~12x/sec across 6 tasks).

**Run the index migration first, then bump the package version** — not the
other way around, or the service fails to boot.

Two migrations, one statement each, in this order:

1. `OUTBOX_UNPUBLISHED_INDEX_SQL` — creates `outbox_event_unpublished_idx`,
   the correct partial index. Safe regardless of whether the old broken
   index exists: the name is new, so this is never a no-op.
2. `OUTBOX_LEGACY_INDEX_DROP_SQL` — drops the old non-partial
   `idx_outbox_event_unpublished` the pre-fix `PRISMA_MODEL_FRAGMENT` left
   behind, once (1) is confirmed in use. A no-op if that index never
   existed (fresh installs).

Both are `CREATE/DROP INDEX CONCURRENTLY`, which cannot run inside a
transaction block. Prisma 7.8+ already runs a single-statement migration
file outside a transaction; older Prisma or other migration tools need each
split out as its own non-transactional step.

If you can't migrate every consumer before the version bump, pass
`indexAssert: 'warn'` (logs at error level, starts anyway) or `'off'`
temporarily — but the relay is still seq-scanning until the index is fixed.

## Single-relay leader election

`OutboxRelay` now elects a single leader per schema via
`pg_try_advisory_lock`, so running it in every task of every color (e.g. an
iam-api blue/green deploy with 3+3 tasks) no longer means 6 relays polling
the same table. Losing instances retry every `leaderPollIntervalMs` (default
5000ms) without querying `outbox_event` at all. No code changes required —
this is on by default once you bump the version.

The lock key combines a fixed namespace with `current_schema()`, so per-PR
preview schemas on a shared Postgres instance each get their own lock instead
of contending for one across every preview.

### Stale-leader watchdog

Leadership used to be lost only when the leader's advisory-lock client
emitted `'error'`. That misses two failure modes where the client is fine but
the relay itself is not:

- **A tick that keeps failing.** A dead broker channel that never recovers, a
  poisoned pg client, or pool exhaustion can make every `tick()` fail forever
  without ever touching the advisory-lock client. `leaderYieldAfterMs`
  (default `60_000`) tracks the wall-clock length of the current unbroken
  failure streak (reset on the next successful drain) and, once it exceeds
  the threshold, calls `yieldLeadership('failures')`. This does **not** apply
  to the fatal-pg-error path (auth failure, missing table, …) — that already
  halts the relay outright rather than handing the lock to a sibling that
  would hit the same error immediately.
- **A tick that never returns at all.** A separate watchdog timer tracks how
  long the current leader tick has been in flight and, past
  `leaderTickTimeoutMs` (default `(txIdleTimeoutMs ?? 300_000) +
  (drainTimeoutMs ?? 30_000)`), calls `yieldLeadership('tick-timeout')`. The
  wedged tick itself can't be aborted, but when it eventually settles it runs
  through the normal `scheduleNext` → `tick` → `isLeader` check and finds
  leadership already gone, so it does not drain again on its own.

Either path releases the advisory lock (destroying the client instead of
waiting forever if even the unlock query itself is wedged — Postgres drops
session-level advisory locks on disconnect, so destroying is enough), waits
`leaderYieldBackoffMs` (default `2 * leaderPollIntervalMs`) before
re-pursuing so a healthy sibling task wins the lock first, and fires
`metrics.onLeaderLost` + `metrics.onLeaderYielded(reason)`. If no sibling is
running, the same task re-acquires after the backoff — that's the intended
fallback, not a bug. Set either option to `0` to disable that watchdog.

Set `instanceLabel` (e.g. your blue/green deployment color) to have it passed
through, unexamined, to every leader metrics hook — so a dashboard can tell a
dark color idling by design from a live color that can't get the lock.

### Activity gate (blue/green idle colour)

Pass `gate` (`{ isActive(), on('change', cb) }`) to keep an idle colour out of
the election. While the gate is inactive the relay never pursues the lock
(`getStatus().state === 'standby'`, healthy by design); on `change` to
inactive a sitting leader releases the lock, on `change` to active it
pursues it. A batch already open when the gate flips commits under its own
row locks. Omit `gate` for always-on behaviour.

## Retention — opt-in, leader-only

`outbox_event` has no retention by default; published rows accumulate
forever. Enable it via the `retention` option:

```typescript
const relay = new OutboxRelay({
    pool, connectionManager, logger, exchange: 'iam.events',
    retention: {
        retentionDays: 7, batchSize: 1000, intervalMs: 60 * 60 * 1000,
        maxRowsPerSweep: 50_000, maxSweepDurationMs: 30_000,
    }, // all optional; these are the defaults
});
```

The relay drives the sweep itself, gated on leadership at each interval —
only the elected leader ever sweeps. Rows are moved (not deleted outright)
into `outbox_event_archive` (`OUTBOX_EVENT_ARCHIVE_SQL`) so a bad sweep or an
unexpected downstream gap can be replayed. Each sweep loops single-batch
DELETE/INSERT round-trips (size `batchSize`) until a short batch (backlog
drained), `maxRowsPerSweep`, or `maxSweepDurationMs` is hit — one
`batchSize`-sized batch per `intervalMs` alone can't clear a real backlog or
keep up with sustained publish volume above `batchSize / (intervalMs / 1000)`
events/sec. `maxRowsPerSweep` counts rows *removed from* `outbox_event`
(moved), not rows newly archived, so a replay-heavy sweep still trips the cap
even when most rows skip the insert. The archive insert uses
`ON CONFLICT (event_id) DO NOTHING`, so a replayed event_id re-entering the
sweep window (see the replay recipe below) doesn't fail the batch.

When `retention` is set, `indexAssert` also requires the partial index on
`(published_at) WHERE published_at IS NOT NULL` that the sweep's
`published_at < ...` predicate needs — run `OUTBOX_PUBLISHED_AT_INDEX_SQL` on
an existing table before enabling retention (fresh tables get it for free
from `OUTBOX_EVENT_SQL`). Same `indexAssert` mode governs both checks.

`OutboxRetention` is also exported standalone (its own `start()`/`stop()`) for
consumers who want to drive it outside `OutboxRelay`.

### Replay recipe

```sql
INSERT INTO outbox_event
SELECT
    event_id, aggregate_type, aggregate_id, event_type, event_version,
    payload, meta, occurred_at, claimed_at, NULL AS published_at,
    attempts, last_error
FROM outbox_event_archive
WHERE occurred_at >= '2026-09-01' AND occurred_at < '2026-09-08'  -- adjust filter
ON CONFLICT (event_id) DO NOTHING;
```

`published_at` is reset to `NULL` so the relay picks the rows back up on its
next poll. **Dedup caveat:** any consumer whose `consumed_events` table
already recorded these `event_id`s will short-circuit on the unique
constraint and silently skip them — replay only reaches consumers that never
saw the event (e.g. one added after the original publish, or one whose
`consumed_events` row was itself pruned). If you need consumers that already
processed the event to re-run their handler, that's a distinct operation
(delete the matching `consumed_events` rows for that consumer first) and
carries its own idempotency risk — not something this recipe does for you.

## Publisher confirms (0.4.0)

The relay publishes on a confirm channel (`connectionManager.newConfirmChannel()`,
`@saga-ed/soa-rabbitmq` >= 1.2.0) and writes `published_at` only after the broker
has acked every message in the batch. A nack, a channel error/close, or no ack
within `confirmTimeoutMs` (default 30s) rolls the transaction back, discards the
channel, and leaves the rows unmarked, so a later poll re-acquires a confirm
channel and re-publishes them. Re-publishing can duplicate messages; consumers
dedupe on `event_id` via `consumed_events`.

`connectionManager` must now provide `newConfirmChannel` (and `ensureConnected`);
a manager exposing only `newChannel` makes the relay fail with a descriptive error
rather than silently publishing without confirms. Publishing is not `mandatory`:
the broker acks unroutable messages, and an event type with no bound queue is
legitimate, so a returned message does not block the outbox.

### Event statistics observer (0.3.0)

The optional `observe` callback reports transport attempts, client acceptance and
transport failure independently of existing metrics. Since 0.4.0 acceptance means
broker-acked (not outbox transaction completion); a rolled-back batch is re-attempted. Observer and publish-metrics callback
failures are isolated from business publishing. See
[event-stats](../event-stats/README.md) for integration and counting semantics.
