import 'reflect-metadata';
import net from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Client, Pool, Query } from 'pg';
import { PostgresProvider } from '../postgres-provider.js';
import { PostgresProviderSchema } from '../postgres-provider-config.js';
import { queryTimeoutClient } from '../query-timeout-client.js';

const message = (type: string, body: Buffer) => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const ready = message('Z', Buffer.from('I'));
const answer = Buffer.concat([message('C', Buffer.from('SELECT 0\0')), ready]);

/** Accepts any login. Answers `wait <ms>` after that time, `block <ms>` before blocking the process, `hang` never. */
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
      const block = /block (\d+)/.exec(data.toString());
      if (block) {
        socket.write(answer);
        const end = Date.now() + Number(block[1]);
        while (Date.now() < end);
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

it('0 gives the plain client, and a value setTimeout cannot hold is refused', () => {
  expect(queryTimeoutClient(0)).toBe(Client);
  for (const bad of [NaN, -1, 0.5, Infinity, 2_147_483_648, undefined as unknown as number]) {
    expect(() => queryTimeoutClient(bad)).toThrow(RangeError);
  }
  const config = { instanceName: 't', host: 'h', database: 'd', username: 'u', password: 'p' };
  expect(PostgresProviderSchema.safeParse({ ...config, queryTimeoutMs: 2_147_483_647 }).success).toBe(true);
  expect(PostgresProviderSchema.safeParse({ ...config, queryTimeoutMs: 2_147_483_648 }).success).toBe(false);
});

it('accepts the callback inside the query config, and times that query', async () => {
  const provider = await connect(80);
  const client = await provider.getPool().connect();
  const run = (text: string) =>
    new Promise<Error | null>((resolve) => {
      const config = { text, callback: (err: Error | null) => resolve(err) };
      expect(client.query(config as never)).toBeUndefined();
    });
  expect(await run('wait 0')).toBeNull();
  await new Promise((r) => setTimeout(r, 200));
  await client.query('wait 0');
  expect(await run('hang')).toMatchObject(timeout);
  client.release();
  await provider.disconnect();
});

it('a query that throws at once is not counted', async () => {
  const provider = await connect(80);
  const client = await provider.getPool().connect();
  expect(() => client.query(null as never)).toThrow(TypeError);
  await new Promise((r) => setTimeout(r, 200));
  await client.query('wait 0');
  const hang = client.query('hang');
  expect(() => client.query(null as never)).toThrow(TypeError);
  await expect(hang).rejects.toMatchObject(timeout);
  client.release();
  await provider.disconnect();
});

it("a queued query that ends by pg's own query_timeout does not stop the timer of the running one", async () => {
  const provider = await connect(200);
  const client = await provider.getPool().connect();
  const hang = client.query('hang');
  await expect(client.query({ text: 'wait 0', query_timeout: 50 } as never)).rejects.toThrow('Query read timeout');
  await expect(hang).rejects.toMatchObject(timeout);
  client.release();
  await provider.disconnect();
});

it('a config built without the schema and without the option connects, with the timeout off', async () => {
  const config = { ...PostgresProviderSchema.parse({ instanceName: 't', host: '127.0.0.1', port, database: 'd', username: 'u', password: 'p' }) };
  delete (config as { queryTimeoutMs?: number }).queryTimeoutMs;
  const provider = new PostgresProvider(config);
  await provider.connect();
  expect((provider.getPool() as Pool & { options: { Client?: unknown } }).options.Client).toBeUndefined();
  await provider.disconnect();
});

it('does not time streams and cursors, or let a query queued behind one close them', async () => {
  const provider = await connect(100);
  const client = await provider.getPool().connect();
  const submitted = (text: string) =>
    new Promise<void>((resolve, reject) => {
      client.query(new Query(text)).on('end', () => resolve()).on('error', reject);
    });
  await Promise.all([submitted('wait 300'), client.query('wait 0')]);
  await expect(client.query('hang')).rejects.toMatchObject(timeout);
  client.release();
  await provider.disconnect();
});

it('times queries again after a stream, and those already ahead of one', async () => {
  const provider = await connect(100);
  const pool = provider.getPool();
  let client = await pool.connect();
  await new Promise<void>((resolve) => client.query(new Query('wait 200')).on('end', () => resolve()));
  await expect(client.query('hang')).rejects.toMatchObject(timeout);
  client.release();

  client = await pool.connect();
  const hang = client.query('hang');
  client.query(new Query('wait 0')).on('error', () => undefined);
  await expect(hang).rejects.toMatchObject(timeout);
  client.release();
  await provider.disconnect();
});

it('keeps an answer that arrived while the process was blocked past the deadline', async () => {
  const provider = await connect(50);
  await provider.getPool().query('block 200');
  expect(sockets).toHaveLength(1);
  await provider.disconnect();
});
