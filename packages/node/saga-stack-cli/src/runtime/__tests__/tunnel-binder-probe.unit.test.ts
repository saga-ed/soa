/**
 * The HTTP half of the `tunnel up` binder check (soa#605, review S1): the real
 * outcome fetch against real local sockets, and the probe's questions.
 */

import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { MALFORMED_CLIENT_ID } from '../../core/service-identity.js';
import type { HttpOutcome } from '../../core/service-identity.js';
import { makeRealOutcomeFetch, makeTunnelBinderProbe } from '../service-identity.js';
import { SERVICE_TOKEN_HEADER as H } from '../../core/service-identity.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

describe('makeRealOutcomeFetch', () => {
  it('a status is a status', async () => {
    const port = await listen((_req, res) => res.writeHead(401).end());
    expect(await makeRealOutcomeFetch()(`http://127.0.0.1:${port}/x`, {})).toEqual({ status: 401 });
  });

  it('a closed port is absent (nothing listens)', async () => {
    const port = await listen((_req, res) => res.end());
    await new Promise((r) => servers.pop()!.close(r));
    expect(await makeRealOutcomeFetch()(`http://127.0.0.1:${port}/x`, {})).toEqual({ absent: true });
  });

  it('a listener that never answers is an error, NOT absent', async () => {
    const port = await listen(() => undefined);
    const got = await makeRealOutcomeFetch(150)(`http://127.0.0.1:${port}/x`, {});
    expect(got).toEqual({ error: 'no answer within 150 ms' });
  });
});

describe('makeTunnelBinderProbe', () => {
  it('asks the bare caller name on BOTH loopback addresses at the slot-0 port, and the malformed value only of a premock probe that took it', async () => {
    const asked: { url: string; token?: string }[] = [];
    const fetchFn = async (url: string, headers: Record<string, string>): Promise<HttpOutcome> => {
      asked.push({ url, token: headers[H] });
      if (!url.includes('127.0.0.1')) return { absent: true };
      return { status: headers[H] === MALFORMED_CLIENT_ID ? 401 : 200 };
    };
    const check = await makeTunnelBinderProbe(fetchFn)('sessions-api', 3500, { pidAlive: false, recorded: null, healthPath: '/health' });
    expect(asked.map((a) => new URL(a.url).host)).toEqual(expect.arrayContaining(['127.0.0.1:3500', '[::1]:3500']));
    expect(asked.filter((a) => a.token === MALFORMED_CLIENT_ID)).toHaveLength(1);
    expect(check.verdict).toBe('mock');
  });

  it('a binder with no read-only probe is asked its health path, carrying no header', async () => {
    const asked: { url: string; headers: Record<string, string> }[] = [];
    const check = await makeTunnelBinderProbe(async (url, headers) => {
      asked.push({ url, headers });
      return { status: 200 };
    })('chat-api', 3300, { pidAlive: false, recorded: 'off', healthPath: 'health' });
    expect(asked.every((a) => a.url.endsWith(':3300/health') && Object.keys(a.headers).length === 0)).toBe(true);
    expect(check.verdict).toBe('clear');
  });

  it('end to end over a real socket: a server that takes the bare name is mock', async () => {
    const port = await listen((req, res) => res.writeHead(req.headers[H] ? 200 : 401).end('{}'));
    const fetchFn = makeRealOutcomeFetch(500);
    const check = await makeTunnelBinderProbe(fetchFn)('programs-api', port, { pidAlive: false, recorded: null, healthPath: '/health' });
    expect(check.verdict).toBe('mock');
  });
});
