import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import amqplib, { type ChannelModel, type ConfirmChannel } from 'amqplib';
import { Pool } from 'pg';
import { startInfra, type InfraHandle } from '@saga-ed/soa-event-test-harness';
import { OUTBOX_EVENT_SQL, OutboxRelay, type OutboxRelayOpts } from '@saga-ed/soa-event-outbox';
import { pollUntil } from '../lib/wait.js';

/**
 * Real Postgres + RabbitMQ: a broker connection dropped in the middle of a
 * relay batch must never leave a row marked published without the broker
 * having accepted it. Rows are either acked and marked, or unmarked and
 * re-published on a later poll (duplicates are absorbed by consumed_events).
 */
const EXCHANGE = 'confirms.events';
const TOTAL = 20;

function makeLogger() {
    return { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

describe('OutboxRelay publisher confirms (integration)', () => {
    let infra: InfraHandle;
    let dbUrl: string;
    let pool: Pool;
    let sniffer: ChannelModel;
    const received: string[] = [];

    beforeAll(async () => {
        infra = await startInfra();
        dbUrl = await infra.createDatabase('publisher_confirms_test');
        await infra.runSql(dbUrl, OUTBOX_EVENT_SQL);
        pool = new Pool({ connectionString: dbUrl, max: 4 });

        sniffer = await amqplib.connect(infra.rabbitmqUrl);
        const ch = await sniffer.createChannel();
        await ch.assertExchange(EXCHANGE, 'topic', { durable: true });
        const { queue } = await ch.assertQueue('', { exclusive: true });
        await ch.bindQueue(queue, EXCHANGE, '#');
        await ch.consume(queue, (msg) => {
            if (!msg) return;
            received.push((JSON.parse(msg.content.toString()) as { eventId: string }).eventId);
            ch.ack(msg);
        });

        for (let i = 0; i < TOTAL; i++) {
            await pool.query(
                `INSERT INTO outbox_event
                   (event_id, aggregate_type, aggregate_id, event_type, event_version, payload, occurred_at)
                 VALUES (gen_random_uuid(), 'thing', $1, 'thing.created', 1, '{}'::jsonb, now() + ($2 || ' milliseconds')::interval)`,
                [`t-${i}`, String(i)],
            );
        }
    }, 120_000);

    afterAll(async () => {
        await sniffer?.close().catch(() => {});
        await pool?.end();
        await infra?.stop();
    });

    function makeManager(killAfterPublishes?: number) {
        let conn: ChannelModel | null = null;
        let publishes = 0;
        return {
            ensureConnected: async () => {
                if (conn) return;
                conn = await amqplib.connect(infra.rabbitmqUrl);
                conn.on('error', () => {});
            },
            newConfirmChannel: async (): Promise<ConfirmChannel> => {
                const connection = conn!;
                const channel = await connection.createConfirmChannel();
                channel.on('error', () => {});
                if (killAfterPublishes === undefined) return channel;
                const publish = channel.publish.bind(channel) as (...a: unknown[]) => boolean;
                (channel as unknown as { publish: (...a: unknown[]) => boolean }).publish = (...a) => {
                    const ok = publish(...a);
                    if (++publishes === killAfterPublishes) {
                        // Hard socket kill: a graceful close() would let the broker confirm in-flight publishes.
                        (connection as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
                    }
                    return ok;
                };
                return channel;
            },
            close: async () => {
                // close() on a hard-killed socket never completes its handshake.
                await Promise.race([
                    conn?.close().catch(() => {}),
                    new Promise((r) => setTimeout(r, 1_000)),
                ]);
            },
        };
    }

    const publishedCount = async (): Promise<number> =>
        Number(
            (await pool.query('SELECT count(*)::int AS n FROM outbox_event WHERE published_at IS NOT NULL'))
                .rows[0].n,
        );

    it(
        'never marks a row published unless the broker accepted it, and republishes the rest after a mid-batch connection drop',
        async () => {
            const killing = makeManager(5);
            const loggerA = makeLogger();
            const relayA = new OutboxRelay({
                pool,
                connectionManager: killing as unknown as OutboxRelayOpts['connectionManager'],
                exchange: EXCHANGE,
                logger: loggerA as unknown as OutboxRelayOpts['logger'],
                confirmTimeoutMs: 2_000,
                indexAssert: 'off',
                batchSize: TOTAL,
                pollIntervalMs: 50,
                leaderPollIntervalMs: 100,
            });
            await relayA.start();

            // The batch fails when the connection drops and is rolled back.
            await pollUntil(async () => loggerA.error.mock.calls.length, (n) => n >= 1, {
                timeoutMs: 20_000,
            });
            await relayA.stop();
            expect(await publishedCount()).toBe(0);
            await killing.close();

            const healthy = makeManager();
            const relayB = new OutboxRelay({
                pool,
                connectionManager: healthy as unknown as OutboxRelayOpts['connectionManager'],
                exchange: EXCHANGE,
                logger: makeLogger() as unknown as OutboxRelayOpts['logger'],
                indexAssert: 'off',
                batchSize: TOTAL,
                pollIntervalMs: 50,
                leaderPollIntervalMs: 100,
            });
            await relayB.start();
            await pollUntil(publishedCount, (n) => n === TOTAL, { timeoutMs: 30_000 });
            await relayB.stop();
            await healthy.close();

            const ids = (await pool.query<{ event_id: string }>('SELECT event_id FROM outbox_event')).rows.map(
                (r) => r.event_id,
            );
            await pollUntil(
                async () => ids.every((id) => received.includes(id)),
                (ok) => ok,
                { timeoutMs: 10_000 },
            );
            for (const id of ids) expect(received).toContain(id);
        },
        90_000,
    );
});
