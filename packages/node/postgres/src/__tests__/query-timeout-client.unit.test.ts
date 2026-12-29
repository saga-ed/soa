import 'reflect-metadata';
import net from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Client, Pool } from 'pg';
import { PostgresProvider } from '../postgres-provider.js';
import { PostgresProviderSchema } from '../postgres-provider-config.js';

const message = (type: string, body: Buffer) => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const ready = message('Z', Buffer.from('I'));
const answer = Buffer.concat([message('C', Buffer.from('SELECT 0\0')), ready]);

/** Accepts any login. Answers a simple query `wait <ms>` after that time and `hang` never. */
let server: net.Server;
let port: number;
let sockets: net.Socket[];
beforeEach(async () => {
  sockets = [];
  server = net.createServer((socket) => {
    sockets.push(socket);
    let started = false;
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      if (!started) {
        started = true;
        socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ready]));
        return;
      }
      const wait = /wait (\d+)/.exec(data.toString());
      if (wait) setTimeout(() => socket.writable && socket.write(answer), Number(wait[1]));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as net.AddressInfo).port;
});
afterEach(async () => {
  sockets.forEach((s) => s.destroy());
  await new Promise((r) => server.close(r));
});

async function connect(queryTimeoutMs?: number): Promise<PostgresProvider> {
  const provider = new PostgresProvider(
    PostgresProviderSchema.parse({
      instanceName: 't',
      host: '127.0.0.1',
      port,
      database: 'd',
      username: 'u',
      password: 'p',
      poolSize: 1,
      ...(queryTimeoutMs === undefined ? {} : { queryTimeoutMs }),
    }),
  );
  await provider.connect();
  return provider;
}
const timeout = { name: 'QueryTimeoutError', code: 'ERR_QUERY_TIMEOUT' };

it('is off by default: the pool uses the plain pg client', async () => {
  const off = await connect();
  expect((off.getPool() as Pool & { options: { Client?: unknown } }).options.Client).toBeUndefined();
  const client = await off.getPool().connect();
  expect(client.constructor).toBe(Client);
  client.release();
  await off.disconnect();
});

it('rejects a query without an answer, drops the connection, and the pool works again', async () => {
  const provider = await connect(100);
  const pool = provider.getPool();
  await expect(pool.query('hang')).rejects.toMatchObject(timeout);
  expect(pool.totalCount).toBe(0);
  await pool.query('wait 0');
  expect(sockets).toHaveLength(2);
  await provider.disconnect();
});

it('a client released without an error after a timeout still leaves the pool', async () => {
  const provider = await connect(100);
  const pool = provider.getPool();
  const client = await pool.connect();
  await expect(client.query('hang')).rejects.toMatchObject(timeout);
  await expect(client.query('ROLLBACK')).rejects.toThrow('not queryable');
  client.release();
  expect(pool.totalCount).toBe(0);
  await provider.disconnect();
});

it('times queued queries one by one, and fails all of them when one gets no answer', async () => {
  const provider = await connect(200);
  const client = await provider.getPool().connect();
  await Promise.all([client.query('wait 120'), client.query('wait 120'), client.query('wait 120')]);
  const results = await Promise.allSettled([client.query('hang'), client.query('wait 0')]);
  expect(results.map((r) => r.status === 'rejected' && r.reason.code)).toEqual([timeout.code, timeout.code]);
  client.release();
  await provider.disconnect();
});

it('an idle connection, or one used between queries, is not closed', async () => {
  const provider = await connect(80);
  const client = await provider.getPool().connect();
  await client.query('wait 0');
  await new Promise((r) => setTimeout(r, 200));
  await client.query('wait 0');
  await new Promise<void>((resolve, reject) => client.query('wait 0', (err: Error) => (err ? reject(err) : resolve())));
  client.release();
  expect(sockets).toHaveLength(1);
  await provider.disconnect();
});

it('does not time streams and cursors', async () => {
  const provider = await connect(80);
  const client = await provider.getPool().connect();
  const errors: unknown[] = [];
  const stream = { submit: () => undefined, handleError: (e: unknown) => void errors.push(e) };
  client.query(stream as never);
  await new Promise((r) => setTimeout(r, 200));
  expect(errors).toEqual([]);
  client.release(true);
  await provider.disconnect();
});
