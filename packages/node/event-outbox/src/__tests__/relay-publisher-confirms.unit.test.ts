import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { OutboxRelay } from '../relay.js';
import type { OutboxRelayOpts } from '../relay.js';

afterEach(() => {
    vi.useRealTimers();
});

type ConfirmCb = (err: Error | null) => void;

/** Confirm channel whose acks/nacks the test settles explicitly. */
function makeConfirmChannel() {
    const pending: ConfirmCb[] = [];
    const ch = Object.assign(new EventEmitter(), {
        assertExchange: vi.fn().mockResolvedValue({}),
        close: vi.fn().mockResolvedValue(undefined),
        publish: vi.fn(
            (_e: string, _k: string, _c: Buffer, _o: unknown, cb: ConfirmCb) => {
                pending.push(cb);
                return true;
            },
        ),
    });
    return { ch, pending };
}

function makeRows(n: number) {
    return Array.from({ length: n }, (_, i) => ({
        event_id: `4d1c1adc-0000-4000-8000-00000000000${i}`,
        aggregate_type: 'program',
        aggregate_id: `p-${i}`,
        event_type: 'program.created',
        event_version: 1,
        payload: { id: `p-${i}` },
        meta: null,
        occurred_at: new Date('2026-07-01T00:00:00Z'),
        attempts: 0,
    }));
}

function makeRelay(
    channels: Array<ReturnType<typeof makeConfirmChannel>['ch']>,
    rowCount = 3,
    extra: Partial<OutboxRelayOpts> = {},
) {
    const rows = makeRows(rowCount);
    const queries: string[] = [];
    const client = Object.assign(new EventEmitter(), {
        query: vi.fn(async (sql: string) => {
            const text = String(sql).trim();
            queries.push(text);
            if (text.includes('FROM outbox_event')) return { rows, rowCount: rows.length };
            return { rows: [], rowCount: 1 };
        }),
        release: vi.fn(),
    });
    const newConfirmChannel = vi.fn();
    for (const c of channels) newConfirmChannel.mockResolvedValueOnce(c);
    const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const relay = new OutboxRelay({
        pool: { connect: vi.fn().mockResolvedValue(client) } as unknown as OutboxRelayOpts['pool'],
        connectionManager: {
            ensureConnected: vi.fn().mockResolvedValue(undefined),
            newConfirmChannel,
        } as unknown as OutboxRelayOpts['connectionManager'],
        exchange: 'test.events',
        logger: logger as unknown as OutboxRelayOpts['logger'],
        ...extra,
    });
    (relay as unknown as { running: boolean }).running = true;
    return { relay, queries, newConfirmChannel };
}

const drain = (relay: OutboxRelay) =>
    (relay as unknown as { drainBatch: () => Promise<void> }).drainBatch();

const marked = (queries: string[]) => queries.some((q) => q.startsWith('UPDATE outbox_event'));

const flush = () => new Promise((r) => setImmediate(r));

describe('OutboxRelay publisher confirms', () => {
    it('marks published_at only after every message is acked', async () => {
        const { ch, pending } = makeConfirmChannel();
        const { relay, queries } = makeRelay([ch]);

        const done = drain(relay);
        await flush();
        expect(ch.publish).toHaveBeenCalledTimes(3);
        expect(marked(queries)).toBe(false);

        pending[0]!(null);
        pending[1]!(null);
        await flush();
        expect(marked(queries)).toBe(false);

        pending[2]!(null);
        await done;
        expect(marked(queries)).toBe(true);
        expect(queries.at(-1)).toBe('COMMIT');
    });

    it('rolls back without marking when the broker nacks one message, then republishes on a fresh channel', async () => {
        const first = makeConfirmChannel();
        const second = makeConfirmChannel();
        const { relay, queries, newConfirmChannel } = makeRelay([first.ch, second.ch]);

        const failed = drain(relay);
        await flush();
        first.pending[0]!(null);
        first.pending[1]!(new Error('nack'));
        first.pending[2]!(null);
        await expect(failed).rejects.toThrow('nack');
        expect(marked(queries)).toBe(false);
        expect(queries).toContain('ROLLBACK');
        expect(first.ch.close).toHaveBeenCalled();

        queries.length = 0;
        const retried = drain(relay);
        await flush();
        expect(newConfirmChannel).toHaveBeenCalledTimes(2);
        expect(second.ch.publish).toHaveBeenCalledTimes(3);
        second.pending.forEach((cb) => cb(null));
        await retried;
        expect(marked(queries)).toBe(true);
    });

    it('fails fast and does not mark when the channel closes mid-batch', async () => {
        const first = makeConfirmChannel();
        const second = makeConfirmChannel();
        const { relay, queries } = makeRelay([first.ch, second.ch]);

        const failed = drain(relay);
        await flush();
        first.pending[0]!(null);
        first.ch.emit('close');
        await expect(failed).rejects.toThrow(/channel closed/);
        expect(marked(queries)).toBe(false);
        expect(queries).toContain('ROLLBACK');

        queries.length = 0;
        const retried = drain(relay);
        await flush();
        second.pending.forEach((cb) => cb(null));
        await retried;
        expect(marked(queries)).toBe(true);
    });

    it('fails fast when the channel closed between publish and the confirm wait', async () => {
        const { ch, pending } = makeConfirmChannel();
        ch.publish.mockImplementation((_e, _k, _c, _o, cb: ConfirmCb) => {
            pending.push(cb);
            if (pending.length === 3) ch.emit('close');
            return true;
        });
        const { relay, queries } = makeRelay([ch]);

        await expect(drain(relay)).rejects.toThrow(/channel closed/);
        expect(marked(queries)).toBe(false);
    });

    it('abandons the batch when confirms do not arrive within confirmTimeoutMs', async () => {
        vi.useFakeTimers();
        const { ch } = makeConfirmChannel();
        const { relay, queries } = makeRelay([ch], 2, { confirmTimeoutMs: 1_000 });

        const failed = drain(relay);
        const assertion = expect(failed).rejects.toThrow(/timed out after 1000ms awaiting publisher confirms/);
        await vi.advanceTimersByTimeAsync(1_001);
        await assertion;
        expect(marked(queries)).toBe(false);
        expect(queries).toContain('ROLLBACK');
        expect(ch.close).toHaveBeenCalled();
    });

    it('records a failure metric for every unconfirmed row when the batch is abandoned', async () => {
        const first = makeConfirmChannel();
        const onPublished = vi.fn();
        const onPublishFailed = vi.fn();
        const { relay } = makeRelay([first.ch], 3, {
            metrics: { onPublished, onPublishFailed },
        });

        const failed = drain(relay);
        await flush();
        first.pending[0]!(null);
        first.ch.emit('close');
        await expect(failed).rejects.toThrow(/channel closed/);
        await flush();

        expect(onPublished).toHaveBeenCalledTimes(1);
        expect(onPublishFailed).toHaveBeenCalledTimes(2);
    });

    it('reports a nacked row as failed, never accepted', async () => {
        const first = makeConfirmChannel();
        const kinds: string[] = [];
        const { relay } = makeRelay([first.ch], 1, {
            observe: (o) => {
                kinds.push(o.kind);
            },
        });

        const failed = drain(relay);
        await flush();
        first.pending[0]!(new Error('nack'));
        await expect(failed).rejects.toThrow('nack');
        await flush();

        expect(kinds).toEqual(['attempted', 'failed']);
    });

    it('fails with a clear error when the connection manager has no newConfirmChannel', async () => {
        const { relay } = makeRelay([]);
        (relay as unknown as { opts: { connectionManager: unknown } }).opts.connectionManager = {
            ensureConnected: vi.fn().mockResolvedValue(undefined),
            newChannel: vi.fn(),
        };
        await expect(drain(relay)).rejects.toThrow(/newConfirmChannel is missing/);
    });
});
