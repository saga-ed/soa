import { createRequire } from 'node:module';
import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { redact, serializers } from '../pino-logger.js';
import { describeError, repeatsInput, toSafeError } from '../safe-error.js';

const MARK = 'MADEUP';

/** What reaches the log stream when an error is logged as `err`. */
function logged(err: unknown, key = 'err'): string {
  let line = '';
  const sink = new Writable({
    write(chunk, _enc, cb) {
      line += String(chunk);
      cb();
    },
  });
  pino({ redact, serializers }, sink).error({ [key]: err }, 'failed');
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
    ['a message that imitates a frame', () => new SyntaxError(`${MARK}\n    at ${MARK} (x.js:1:1)`)],
  ])('logs %s without the content', (_label, make) => {
    const err = make();
    expect(logged(err)).not.toContain(MARK);
    expect(logged(toSafeError(err))).not.toContain(MARK);
    expect(logged(err, 'error')).not.toContain(MARK);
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

  it('does not trust a truncated issue list', () => {
    expect(logged(new Error(zod3.slice(0, -4)))).not.toContain(MARK);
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
