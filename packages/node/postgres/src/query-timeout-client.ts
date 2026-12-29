import { Client, type ClientBase } from 'pg';

/** `code` tells a client-side timeout from a server error, whose SQLSTATE has 5 characters. */
export class QueryTimeoutError extends Error {
  readonly code = 'ERR_QUERY_TIMEOUT';
  constructor(timeoutMs: number) {
    super(`No answer from Postgres within ${timeoutMs}ms; connection closed`);
    this.name = 'QueryTimeoutError';
  }
}

/** The longest delay setTimeout accepts; above it, the delay becomes 1 ms. */
export const MAX_QUERY_TIMEOUT_MS = 2_147_483_647;

type AnyFn = (...args: unknown[]) => unknown;
/** pg.Client without its overloads, so that one override serves them all. */
type LooseClient = {
  query(...args: unknown[]): unknown;
  on(event: 'error' | 'drain', listener: () => void): unknown;
  connection: { stream: { destroy(err: Error): void } };
};
type Entry = { timed: boolean };

/**
 * A `pg.Client` that closes its own connection when a query gets no complete answer in time; 0 gives
 * the plain client. pg's own `query_timeout` leaves the connection open and busy, and a caller that
 * then releases it without an error (Prisma transactions do) puts it back in the pool.
 */
export function queryTimeoutClient(timeoutMs: number): new () => ClientBase {
  if (timeoutMs === 0) return Client;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_QUERY_TIMEOUT_MS) {
    throw new RangeError(`Query timeout must be a whole number from 0 to ${MAX_QUERY_TIMEOUT_MS}, got ${timeoutMs}`);
  }

  class QueryTimeoutClient extends (Client as unknown as new (...args: unknown[]) => LooseClient) {
    /** Unfinished queries, oldest first. A connection runs them one at a time, in this order. */
    private entries: Entry[] = [];
    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(...args: unknown[]) {
      super(...args);
      // The caller gets the error from its query; without a listener the event would end the process.
      this.on('error', () => undefined);
      // Streams and cursors do not report their end here, but 'drain' means nothing is left.
      this.on('drain', () => {
        this.entries = [];
        this.restart();
      });
    }

    override query(...args: unknown[]): unknown {
      const first = args[0] as { submit?: unknown; callback?: unknown } | null | undefined;
      // Streams and cursors are read at the caller's pace, so they are not timed.
      const entry: Entry = { timed: typeof first?.submit !== 'function' };
      const settled = () => this.settled(entry);
      const wrap = (callback: AnyFn) => (...result: unknown[]) => {
        settled();
        callback(...result);
      };

      let hasCallback = true;
      if (entry.timed) {
        const at = typeof args[2] === 'function' ? 2 : 1;
        if (typeof args[at] === 'function') args[at] = wrap(args[at] as AnyFn);
        else if (typeof first?.callback === 'function') {
          args[0] = Object.create(first, { callback: { value: wrap(first.callback as AnyFn), writable: true } });
        } else hasCallback = false;
      }

      this.entries.push(entry);
      if (this.entries[0] === entry) this.restart();
      try {
        const result = super.query(...args);
        if (!hasCallback) void Promise.resolve(result).then(settled, settled);
        return result;
      } catch (err) {
        this.remove(entry, entry);
        throw err;
      }
    }

    /** A finished query shows that streams before it have ended, but not while a timed one is ahead. */
    private settled(entry: Entry): void {
      const firstTimed = this.entries.find((e) => e.timed);
      this.remove(firstTimed === entry ? this.entries[0]! : entry, entry);
    }

    private remove(from: Entry, to: Entry): void {
      const end = this.entries.indexOf(to);
      if (end < 0) return;
      const oldest = this.entries[0];
      const start = this.entries.indexOf(from);
      this.entries.splice(start, end - start + 1);
      if (this.entries[0] !== oldest) this.restart();
    }

    /** Gives the oldest query the full time from now, unless it is a stream or cursor. */
    private restart(): void {
      clearTimeout(this.timer);
      this.timer = undefined;
      if (!this.entries[0]?.timed) return;
      const timer = setTimeout(() => {
        // After a blocked event loop the answer can be waiting in the socket; let it be read first.
        setImmediate(() => {
          if (this.timer === timer) this.connection.stream.destroy(new QueryTimeoutError(timeoutMs));
        });
      }, timeoutMs);
      this.timer = timer;
    }
  }
  return QueryTimeoutClient as unknown as new () => ClientBase;
}
