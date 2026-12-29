import { Client, type ClientBase } from 'pg';

/** `code` tells a client-side timeout from a server error, whose SQLSTATE has 5 characters. */
export class QueryTimeoutError extends Error {
  readonly code = 'ERR_QUERY_TIMEOUT';
  constructor(timeoutMs: number) {
    super(`No answer from Postgres within ${timeoutMs}ms; connection closed`);
    this.name = 'QueryTimeoutError';
  }
}

type AnyFn = (...args: unknown[]) => unknown;
/** pg.Client without its overloads, so that one override serves them all. */
type LooseClient = {
  query(...args: unknown[]): unknown;
  on(event: 'error', listener: () => void): unknown;
  connection: { stream: { destroy(err: Error): void } };
};

/**
 * A `pg.Client` that closes its own connection when a query gets no complete answer in time.
 * pg's own `query_timeout` leaves the connection open and busy, and a caller that then releases it
 * without an error (Prisma transactions do) puts it back in the pool.
 */
export function queryTimeoutClient(timeoutMs: number): new () => ClientBase {
  class QueryTimeoutClient extends (Client as unknown as new (...args: unknown[]) => LooseClient) {
    private waiting = 0;
    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(...args: unknown[]) {
      super(...args);
      // The caller gets the error from its query; without a listener the event would end the process.
      this.on('error', () => undefined);
    }

    override query(...args: unknown[]): unknown {
      const first = args[0] as { submit?: unknown } | null | undefined;
      // Streams and cursors are read at the caller's pace, so they are not timed.
      if (typeof first?.submit === 'function') return super.query(...args);

      const at = args.findIndex((a) => typeof a === 'function');
      if (at >= 0) {
        const callback = args[at] as AnyFn;
        args[at] = (...result: unknown[]) => {
          this.settled();
          callback(...result);
        };
      }
      const result = super.query(...args);
      if (++this.waiting === 1) this.restart();
      if (at < 0) (result as Promise<unknown>).then(this.settled, this.settled);
      return result;
    }

    private readonly settled = (): void => {
      this.waiting--;
      this.restart();
    };

    /** A connection runs its queries one at a time, so each gets the full time from its own start. */
    private restart(): void {
      clearTimeout(this.timer);
      this.timer =
        this.waiting > 0
          ? setTimeout(() => this.connection.stream.destroy(new QueryTimeoutError(timeoutMs)), timeoutMs)
          : undefined;
    }
  }
  return QueryTimeoutClient as unknown as new () => ClientBase;
}
