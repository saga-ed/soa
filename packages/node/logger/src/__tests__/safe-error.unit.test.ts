import { createRequire } from 'node:module';
import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { formatters, redact, serializers } from '../pino-logger.js';
import { describeError, repeatsInput, toSafeError } from '../safe-error.js';

const MARK = 'MADEUP';

/** What reaches the log stream when an error is logged as `err`. */
function logged(err: unknown, wrap: (err: unknown) => object = (one) => ({ err: one })): string {
  let line = '';
  const sink = new Writable({
    write(chunk, _enc, cb) {
      line += String(chunk);
      cb();
    },
  });
  pino({ redact, formatters, serializers }, sink).error(wrap(err), 'failed');
  return line;
}

function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected a throw');
}

const parseError = () => thrown(() => JSON.parse(`${MARK} {"password":"${MARK}"}`));

describe('errors that carry request content', () => {
  it.each([
    ['a body-parser error', () => Object.assign(parseError(), { status: 400, type: 'entity.parse.failed', body: `{"token":"${MARK}"` })],
    ['a short unparseable body', () => thrown(() => JSON.parse(MARK))],
    ['an undecodable path', () => Object.assign(new URIError(`Failed to decode param '${MARK}%zz'`), { status: 400 })],
    ['a bad charset', () => Object.assign(new Error(`unsupported charset "${MARK}"`), { type: 'charset.unsupported', charset: MARK })],
    ['a wrapped parse error', () => { const cause = parseError(); return new Error(cause.message, { cause }); }],
    ['a parse error quoted in a longer message', () => new Error(`upstream: ${parseError().message}`)],
    ['a deeper cause', () => new Error('outer', { cause: new Error('middle', { cause: parseError() }) })],
    ['a Postgres value error', () => Object.assign(new Error(`invalid input syntax for type uuid: "${MARK}"`), { code: '22P02' })],
    ['a Postgres unique violation', () => Object.assign(new Error('duplicate key'), { code: '23505', detail: `Key (email)=(${MARK}) already exists.` })],
    ['a wrapped Postgres value error', () => new Error(`query failed: invalid input syntax for type uuid: "${MARK}"`)],
    ['a Prisma raw query error', () => Object.assign(new Error(`Raw query failed. Code: \`22P02\`. Message: \`${MARK}\``), { code: 'P2010' })],
    ['a copied unique violation detail', () => new Error(`Key (lower(email))=(${MARK}) already exists.`)],
    ['a wrapped constraint error', () => new Error(`Raw query failed. Code: \`23502\`. Message: \`${MARK}\``)],
    ['a wrapped constraint error without marks', () => new Error(`query failed. Code: 23514 ${MARK}`)],
    ['a copied failing row', () => new Error(`Failing row contains (1, ${MARK}, null).`)],
    ['a malformed array', () => new Error(`malformed array literal: "${MARK}"`)],
    ['a bad time zone', () => new Error(`time zone "${MARK}" not recognized`)],
    ['a bad date part', () => new Error(`invalid value "${MARK}" for "YYYY"`)],
    ['a bad search query', () => new Error(`syntax error in tsquery: "${MARK}"`)],
    ['a relative URL', () => new TypeError(`Failed to parse URL from /login?code=${MARK}`)],
    ['a message that imitates a frame', () => new SyntaxError(`${MARK}\n    at ${MARK} (x.js:1:1)`)],
  ])('logs %s without the content', (_label, make) => {
    const err = make();
    expect(logged(err)).not.toContain(MARK);
    expect(logged(toSafeError(err))).not.toContain(MARK);
  });
});

describe('errors from failed service calls', () => {
  const failed = () =>
    Object.assign(new Error(`GET https://api.example.test/v1/users?code=${MARK} failed`), {
      code: 'ERR_BAD_REQUEST',
      status: 401,
      config: { headers: { Authorization: `Bearer ${MARK}` }, data: MARK },
      request: { _header: `Cookie: ${MARK}` },
      response: { status: 401, headers: { 'set-cookie': MARK }, data: MARK },
      requestHeaders: { authorization: MARK },
      meta: { response: { headers: MARK }, responseJSON: [MARK] },
    });

  it.each([['the error itself', failed], ['a wrapper', () => new Error('sync failed', { cause: failed() })]])(
    'drops headers, bodies and query strings from %s',
    (_label, make) => {
      const line = logged(make());
      expect(line).not.toContain(MARK);
      expect(line).toContain('https://api.example.test/v1/users failed');
      expect(line).toContain('ERR_BAD_REQUEST');
    },
  );
});

describe('errors under other keys', () => {
  const err = Object.assign(new Error('no'), { config: { headers: MARK } });

  it.each([
    ['error', (one: unknown) => ({ error: one })],
    ['reason', (one: unknown) => ({ reason: one })],
    ['nested', (one: unknown) => ({ ctx: { err: one } })],
    ['a list', (one: unknown) => ({ errors: [one] })],
  ])('are treated the same: %s', (_label, wrap) => {
    const line = logged(err, wrap);
    expect(line).not.toContain(MARK);
    expect(line).toContain('"message":"no"');
  });

  it('still logs when a value cannot be read', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const ctx = { get x() { throw new Error(MARK); } };
    const line = JSON.parse(logged(err, () => ({ ctx, proxy, route: '/x' })));
    expect(line).toMatchObject({ ctx: '[unreadable]', proxy: '[unreadable]', route: '/x', msg: 'failed' });
  });

  it('leaves the data of the caller and other values unchanged', () => {
    const data = { at: new Date(0), list: [1], ctx: { err } };
    const line = JSON.parse(logged(data, (one) => one as object));
    expect(line).toMatchObject({ at: '1970-01-01T00:00:00.000Z', list: [1] });
    expect(data.ctx.err).toBe(err);
  });
});

describe('validation errors', () => {
  const issues = () =>
    thrown(() =>
      z
        .object({ role: z.enum(['a', 'b']), byName: z.record(z.string(), z.number()) })
        .strict()
        .parse({ role: MARK, byName: { [MARK]: 'x' }, [MARK]: 1 }),
    );
  const zod3 = JSON.stringify([
    { received: MARK, code: 'invalid_enum_value', path: ['role', MARK], message: `Invalid enum value, received '${MARK}'` },
  ]);

  it('names the rule and the top-level field only', () => {
    const line = logged(issues());
    expect(line).not.toContain(MARK);
    expect(JSON.parse(line).err.message).toBe(
      'validation failed: invalid_value at role, invalid_type at byName, unrecognized_keys',
    );
  });

  it('summarises an issue list that arrives as text from another service', () => {
    const line = logged(new Error(zod3));
    expect(line).not.toContain(MARK);
    expect(JSON.parse(line).err.message).toBe('validation failed: invalid_enum_value at role');
  });

  it('summarises a wrapper that copied the message', () => {
    const cause = issues();
    expect(describeError(new Error(cause.message, { cause })).message).toContain('invalid_value at role');
  });

  it.each([
    ['a prefixed issue list', () => new Error(`Validation failed: ${zod3}`)],
    ['one copied enum message', () => new Error(`Invalid enum value. Expected 'a' | 'b', received '${MARK}'`)],
    ['a wrapper that prefixes its cause', () => { const cause = issues(); return new Error(`Bad: ${cause.message}`, { cause }); }],
  ])('omits the values of %s', (_label, make) => {
    expect(logged(make())).not.toContain(MARK);
  });

  it.each([
    ['cut off at the end', zod3.slice(0, -4)],
    ['cut off after the first value', `[{"received":"${MARK}","co`],
    ['cut off with a prefix and one known key', `Validation failed: [{"received":"${MARK}","co`],
    ['of an unknown shape', `[{"${MARK}":"${MARK}"}]`],
    ['with other quotes', `[ { ${MARK}: '${MARK}' } ]`],
  ])('omits a list %s', (_label, text) => {
    expect(logged(new Error(text))).not.toContain(MARK);
    expect(describeError(new Error(text)).message).toBe('message omitted');
  });
});

describe('URLs in error text', () => {
  it('omits a message that was changed after a stack that repeats input', () => {
    const err = new Error(`Failing row contains (${MARK})`);
    void err.stack;
    err.message = 'https://a.test/users/5';
    expect(describeError(err).message).toBe('message omitted');
    expect(logged(err)).not.toContain(MARK);
  });

  it('shows only issue codes that Zod defines', () => {
    const text = `[{"code":"${MARK}","path":["role"]},{"code":"too_big","path":["name"]}]`;
    expect(describeError(new Error(text)).message).toBe('validation failed: invalid at role, too_big at name');
  });

  it.each([
    ['/login?flag&code=S3', '/login'],
    ['/login?S3', '/login'],
    ['/reset#S3', '/reset'],
    ['https://a.test/cb?flag&code=S3', 'https://a.test/cb'],
    [`/login?${'n'.repeat(200)}=S3`, '/login'],
    [`/login?name=O'S3`, '/login'],
    ['login?flag&code=S3', 'login'],
    ['/login?a=1"&token=S3', '/login'],
    ['/search?q=<S3>', '/search'],
    ['/search?"S3"', '/search'],
  ])('cuts the query of %s', (url, kept) => {
    expect(describeError(new Error(`GET ${url} failed`)).message).toBe(`GET ${kept} failed`);
  });

  it('cuts a query that stands alone', () => {
    expect(describeError(new Error('bad query ?&code=S3 here')).message).toBe('bad query  here');
  });

  it.each([
    ['https://user:S3@a.test/x', 'https://[omitted]@a.test/x'],
    ['postgres://user:S3@S3@db.test:5432/main', 'postgres://[omitted]@db.test:5432/main'],
    ['amqp://user:S3@mq.test', 'amqp://[omitted]@mq.test'],
    ['redis://:S3@cache.test:6379', 'redis://[omitted]@cache.test:6379'],
    ['mongodb+srv://user:S3@c.test/db?w=1', 'mongodb+srv://[omitted]@c.test/db'],
    ['https://S3@a.test/x', 'https://[omitted]@a.test/x'],
    ['postgres://user:S3?S3@db.test/main', 'postgres://[omitted]'],
    ['postgres://user:#S3@db.test/main', 'postgres://[omitted]'],
    ...['"', '/', '(', ')', ',', ';', '{', '|', '\\', '<', '`', "'", '12345/', ':', '://'].map((mark) => [
      `postgres://user:${mark}S3@db.test/main`,
      'postgres://[omitted]@db.test/main',
    ]),
    ['http://CORP\\S3:S3@proxy.test:80/x', 'http://[omitted]@proxy.test:80/x'],
    ['redis://a.test,redis://:S3@b.test', 'redis://[omitted]@b.test'],
    ['file:///x,redis://:S3@b.test', 'file://[omitted]@b.test'],
    ['https://a.test/x?q=S3&to=me@b.test', 'https://[omitted]'],
    ['https://a.test/x?to=me@b.test&code=S3', 'https://[omitted]'],
    ['https://a.test/x#me@b.test/S3', 'https://[omitted]'],
    ['https://user:S3@a.test/x?to=me@b.test&code=S3', 'https://[omitted]'],
    ['postgres://user:S3', 'postgres://[omitted]'],
    ['postgres://user:(S3', 'postgres://[omitted]'],
  ])('removes user and password from %s', (url, kept) => {
    const err = new Error(`connect ${url} failed`);
    expect(describeError(err).message).toBe(`connect ${kept} failed`);
    expect(logged(err)).not.toContain('S3');
  });

  it.each([
    'connect ECONNREFUSED http://localhost:4000: refused',
    'GET http://[::1]:3000/x failed',
    'proxy http://host:4000->http://b:5000 closed',
    'GET http://m\u00fcnchen.test:80/x failed',
    'listen on https://a.test:443, https://b.test: retry',
    'file "/a/b"? or (/a/b?)',
    'at run (file:///app/node_modules/.pnpm/@scope+pkg@1.2.3/node_modules/@scope/pkg/x.js:1:2)',
    '{"url":"https://a.test","owner":"team"}',
    'is it on? yes, and/or? no',
    "Cannot read properties of undefined (reading 'x') at Foo.#bar",
    'handled in soa#515 by team@b.test',
  ])('keeps %s', (text) => {
    expect(describeError(new Error(text)).message).toBe(text);
  });
});

describe('ordinary errors', () => {
  it('keeps type, message, stack, codes and cause', () => {
    class PoolError extends Error {}
    const err = Object.assign(new PoolError('pool exhausted', { cause: new TypeError('no client') }), { code: 'ECONNREFUSED' });

    const { err: out } = JSON.parse(logged(err));

    expect(out).toMatchObject({
      type: 'PoolError',
      message: 'pool exhausted',
      code: 'ECONNREFUSED',
      stack: err.stack,
      cause: { type: 'TypeError', message: 'no client' },
    });
    expect(repeatsInput(err)).toBe(false);
  });

  it('keeps the type when a serializer reads the constructor', () => {
    class PoolError extends Error {}
    expect(toSafeError(new PoolError('x')).constructor.name).toBe('PoolError');
  });

  it('leaves values that are not errors alone', () => {
    expect(JSON.parse(logged({ reason: 'closed' })).err).toEqual({ reason: 'closed' });
  });
});

describe('detail operators need', () => {
  it('keeps the errors of an AggregateError', () => {
    const err = new AggregateError([Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })]);
    expect(JSON.parse(logged(err)).err.errors[0]).toMatchObject({ message: 'connect ECONNREFUSED 127.0.0.1:1' });
    expect(JSON.parse(logged(toSafeError(err))).err.errors[0].code).toBe('ECONNREFUSED');
  });

  it('keeps messages that only look like a parse error', () => {
    expect(JSON.parse(logged(new Error('Unexpected token type: refresh'))).err.message).toBe('Unexpected token type: refresh');
  });

  it.each(['http://', '?a=', '[{"', 'Key (', '[ ', "'", 'malformed a', 'time zone "', '?a', '/a?b', '://', '://a:b@', '://a.', '@', '://[', '://a:1', ':(', '\u2026', '.', "a'", ':', '?', '/'])('stays fast on a long run of %s', (piece) => {
    const run = piece.repeat(200_000 / piece.length);
    const started = performance.now();
    describeError(new Error(run));
    describeError(new Error(`x://a${run}~`));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('unreadable errors', () => {
  it.each([
    ['a throwing getter', Object.defineProperty(new Error(MARK), 'code', { get: () => { throw new Error(MARK); } })],
    ['a revoked proxy', (() => { const { proxy, revoke } = Proxy.revocable(new Error(MARK), {}); revoke(); return proxy; })()],
    ['a cause loop', (() => { const err = new Error('loop'); err.cause = err; return err; })()],
    ['a null-prototype object', Object.create(null)],
  ])('never throws on %s', (_label, value) => {
    expect(() => toSafeError(value)).not.toThrow();
    expect(() => repeatsInput(value)).not.toThrow();
    expect(JSON.stringify(describeError(value))).not.toContain(MARK);
  });
});

it('safe-error loads nothing, so tracing can import it before instrumentation', () => {
  const source = createRequire(import.meta.url)('node:fs').readFileSync(new URL('../safe-error.ts', import.meta.url), 'utf8');
  expect(source).not.toMatch(/^import /m);
});
