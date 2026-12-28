/**
 * Turns an error into something that is safe to log or trace. No imports: the tracing bootstrap loads this
 * before pino and express are instrumented.
 */

const SAFE_NAME = /^[A-Za-z_$][\w$]{0,63}$/;
const SAFE_DETAIL = /^[\w.:-]{1,100}$/;
const DETAIL_KEYS = [
  'code', 'errno', 'syscall', 'status', 'statusCode',
  'severity', 'schema', 'table', 'column', 'constraint', 'routine',
] as const;
const MAX_CAUSES = 3;
const MAX_FRAMES = 50;
const MAX_ISSUES = 10;

const STACK_FRAME = /^\s+at /;
/** What V8 puts before the message: `Error: `, `TypeError [ERR_X]: `, or just the name when it is empty. */
const STACK_PREFIX = /^[\w$.]*(?: \[\w+\])?(?:: )?$/;

/** Error types whose message repeats the value they rejected. */
const QUOTING_TYPES: ReadonlySet<string> = new Set([
  'SyntaxError',
  'URIError',
  'UnsupportedMediaTypeError',
  'PrismaClientValidationError',
]);
/** `type` values body-parser sets on errors whose message or fields repeat the request. */
const QUOTING_BODY_PARSER_TYPES: ReadonlySet<string> = new Set([
  'entity.parse.failed',
  'entity.verify.failed',
  'charset.unsupported',
  'encoding.unsupported',
]);
/** Postgres class 22, data exception: `invalid input syntax for type uuid: "..."`. */
const QUOTING_SQLSTATE = /^22[0-9A-Z]{3}$/;
/** The same messages after another error has wrapped them. */
const QUOTING_TEXT = new RegExp(
  [
    'is not valid JSON',
    'in JSON at position',
    'Failed to decode param',
    'invalid input (?:syntax|value) for ',
    'out of range for type ',
    'field value out of range',
    'malformed \\w+ literal',
    'time zone "[^"]*" not recognized',
    'invalid value "',
    'syntax error in tsquery',
    '\\)=\\(',
    'Failing row contains',
    'Code: `?2[23][0-9A-Z]{3}\\b',
    'Invalid enum value\\. Expected',
    'Unrecognized key',
  ].join('|'),
);
const LEADING_LIST = /^\s{0,20}\[\s{0,20}\{/;
const ISSUE_LIST = /\[\s{0,20}\{\s{0,20}"/;
const ISSUE_KEY = /"(?:path|code|received|expected)"/;

// The URL rules run on every logged error: each pattern reads a word once, so they stay linear.
const AFTER_SCHEME = /:\/\/\S+/g;
/** A host and optional port with nothing before them. Anything else in that place can be a user or password. */
const PLAIN_HOST = /^(?:\[[\da-f:.]+\]|[\w.-]*)(?::\d{0,5})?(?=$|[/?#"'`<>,;(){}[\]|\\])/i;
const TRAILING_MARKS: ReadonlySet<string> = new Set('.:!…');
/** An apostrophe inside a word belongs to it: `?name=O'Brien`. */
const WORD = /(?:[^\s'"`<>]|'(?=\w))+/g;

export const OMITTED_MESSAGE = 'message omitted';
const OMITTED_URL = '[omitted]';

export interface SafeErrorFields {
  type: string;
  message: string;
  stack: string;
  cause?: SafeErrorFields;
  errors?: SafeErrorFields[];
  [detail: string]: unknown;
}

/** Plain fields for a log line. Everything not listed here, such as `config`, `request` or `headers`, is dropped. */
export function describeError(err: unknown): SafeErrorFields {
  try {
    return describe(err, 0);
  } catch {
    return { type: 'Unreadable', message: OMITTED_MESSAGE, stack: '' };
  }
}

/** An Error with the same safe fields, for APIs that need an Error instance. Never throws. */
export function toSafeError(err: unknown): Error {
  return build(describeError(err));
}

/** The error's message, or a summary when the message repeats input. Never throws. */
export function safeErrorMessage(err: unknown): string {
  return describeError(err).message;
}

/** True when the message, or the stack that contains it, has to be replaced before it is recorded anywhere. */
export function repeatsInput(err: unknown): boolean {
  try {
    if (!(err instanceof Error)) return false;
    return quoteSummary(err) !== undefined || QUOTING_TEXT.test(String(err.stack));
  } catch {
    return true;
  }
}

/** The same rules for errors that were already flattened to text, such as a recorded span event. */
export function safeErrorText(
  type: string | undefined,
  message: string,
  stack = '',
): { message: string; stack: string; omitted: boolean } {
  const summary = summarise(type, message);
  const safe = summary ?? cleanUrls(message);
  if (summary === undefined && !QUOTING_TEXT.test(stack)) {
    return { message: safe, stack: cleanUrls(stack), omitted: false };
  }
  return { message: safe, stack: header(type ?? 'Error', safe, stackFrames(stack, message)), omitted: true };
}

/** Code locations only. A message can imitate a frame, so the stack header must match the message exactly. */
export function stackFrames(stack: unknown, message: unknown): string[] {
  if (typeof stack !== 'string' || typeof message !== 'string') return [];
  const headerEnd = stack.indexOf(`${message}\n`);
  if (headerEnd === -1 || !STACK_PREFIX.test(stack.slice(0, headerEnd))) return [];
  const lines = stack.slice(headerEnd + message.length + 1).split('\n');
  const end = lines.findIndex((line) => !STACK_FRAME.test(line));
  return lines.slice(0, Math.min(end === -1 ? lines.length : end, MAX_FRAMES));
}

export function errorType(err: unknown): string {
  if (!(err instanceof Error)) return 'NonError';
  const own: unknown = err.name;
  const name = own === 'Error' ? (err.constructor as { name?: unknown } | undefined)?.name : own;
  return typeof name === 'string' && SAFE_NAME.test(name) ? name : 'Error';
}

function describe(err: unknown, depth: number): SafeErrorFields {
  const type = errorType(err);
  const message = err instanceof Error ? String(err.message) : OMITTED_MESSAGE;
  const cause = err instanceof Error ? err.cause : undefined;
  const summary = err instanceof Error ? quoteSummary(err) : undefined;
  const stack = err instanceof Error && typeof err.stack === 'string' ? err.stack : '';
  const strict = summary !== undefined || QUOTING_TEXT.test(stack);
  const errors = property(err, 'errors');
  const safe = summary ?? cleanUrls(message);
  return {
    type,
    message: safe,
    stack: strict ? header(type, safe, stackFrames(stack, message)) : cleanUrls(stack),
    ...details(err),
    ...(cause instanceof Error && depth < MAX_CAUSES && { cause: describe(cause, depth + 1) }),
    ...(Array.isArray(errors) &&
      errors.length > 0 &&
      errors.every((one) => one instanceof Error) &&
      depth < MAX_CAUSES && { errors: errors.slice(0, MAX_CAUSES).map((one) => describe(one, depth + 1)) }),
  };
}

function build(fields: SafeErrorFields): Error {
  const { type, message, stack, cause, errors, ...rest } = fields;
  // Named so that a serializer which reads `constructor.name` still reports the original type.
  const Named = { [type]: class extends Error {} }[type]!;
  const safe = new Named(message);
  Object.defineProperty(safe, 'name', { value: type, configurable: true, writable: true });
  safe.stack = stack;
  if (cause) Object.defineProperty(safe, 'cause', { value: build(cause), configurable: true, writable: true });
  if (errors) Object.defineProperty(safe, 'errors', { value: errors.map(build), configurable: true, writable: true });
  return Object.assign(safe, rest);
}

/** A replacement for a message that repeats input; undefined when the message can stay. */
function summarise(type: string | undefined, message: string, err?: unknown): string | undefined {
  const issues = issuesOf(message, err);
  if (issues) return issues.length > 0 ? issueSummary(issues) : OMITTED_MESSAGE;
  const code = property(err, 'code');
  const quotes =
    (type !== undefined && (QUOTING_TYPES.has(type) || QUOTING_SQLSTATE.test(type))) ||
    err instanceof SyntaxError ||
    err instanceof URIError ||
    QUOTING_BODY_PARSER_TYPES.has(property(err, 'type') as string) ||
    (typeof code === 'string' && QUOTING_SQLSTATE.test(code)) ||
    QUOTING_TEXT.test(message);
  return quotes ? OMITTED_MESSAGE : undefined;
}

function quoteSummary(err: Error): string | undefined {
  const message = String(err.message);
  return summarise(errorType(err), message, err) ?? causeSummary(message, err.cause, 0);
}

/** Wrappers often copy the message of what they wrap. */
function causeSummary(message: string, cause: unknown, depth: number): string | undefined {
  if (!(cause instanceof Error) || depth >= MAX_CAUSES) return undefined;
  const inner = String(cause.message);
  const summary = summarise(errorType(cause), inner, cause) ?? causeSummary(inner, cause.cause, depth + 1);
  return summary !== undefined && inner !== '' && message.includes(inner) ? summary : undefined;
}

/** Zod errors carry `issues`; a tRPC client error carries the same list as JSON in its message. */
function issuesOf(message: string, err: unknown): unknown[] | undefined {
  const own = property(err, 'issues');
  if (Array.isArray(own)) return own;
  const start = message.search(ISSUE_LIST);
  if (!LEADING_LIST.test(message) && (start === -1 || !ISSUE_KEY.test(message))) return undefined;
  try {
    const parsed: unknown = JSON.parse(message.slice(start, message.lastIndexOf(']') + 1));
    return Array.isArray(parsed) && typeof property(parsed[0], 'code') === 'string' ? parsed : [];
  } catch {
    return [];
  }
}

/** Issue code and top-level field only. The field is a caller's key when the whole input is a record. */
function issueSummary(issues: unknown[]): string {
  const parts = issues.slice(0, MAX_ISSUES).map((issue) => {
    const code = property(issue, 'code');
    const path = property(issue, 'path');
    const field: unknown = Array.isArray(path) ? path[0] : undefined;
    const safeCode = typeof code === 'string' && SAFE_NAME.test(code) ? code : 'invalid';
    return typeof field === 'string' && SAFE_NAME.test(field) ? `${safeCode} at ${field}` : safeCode;
  });
  const more = issues.length > MAX_ISSUES ? `, and ${issues.length - MAX_ISSUES} more` : '';
  return `validation failed: ${parts.join(', ')}${more}`;
}

function details(err: unknown): Record<string, string | number> {
  const found: Record<string, string | number> = {};
  for (const key of DETAIL_KEYS) {
    const value = property(err, key);
    if (typeof value === 'number' || (typeof value === 'string' && SAFE_DETAIL.test(value))) found[key] = value;
  }
  return found;
}

function property(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function cleanUrls(text: string): string {
  // User and password first: a password can hold the `?` or `#` that starts a query.
  return text
    .replace(AFTER_SCHEME, (urls) => urls.split('://').map((part, i) => (i === 0 ? part : cutUserinfo(part))).join('://'))
    .replace(WORD, cutQuery);
}

/** Takes what follows `://`. */
function cutUserinfo(rest: string): string {
  let end = rest.length;
  while (end > 0 && TRAILING_MARKS.has(rest[end - 1]!)) end--;
  if (PLAIN_HOST.test(rest.slice(0, end))) return rest;
  const at = rest.lastIndexOf('@');
  if (at === -1) return rest.includes(':') ? OMITTED_URL : rest;
  const pathStart = rest.search(/[/?#]/);
  // An `@` after the path start is either part of the path or of the password.
  return pathStart === -1 || at < pathStart ? rest.slice(at + 1) : OMITTED_URL;
}

/** Cuts from the first `?` or `#` after a slash, or from any that starts `name=` or `&` pairs. */
function cutQuery(word: string): string {
  const mark = word.search(/[?#]/);
  if (mark === -1) return word;
  if (/[=&]/.test(word.slice(mark + 1))) return word.slice(0, mark);
  const slash = word.indexOf('/');
  const query = slash === -1 ? -1 : slash + word.slice(slash).search(/[?#]/);
  return query >= slash && slash !== -1 && /[\w%]/.test(word.slice(query + 1)) ? word.slice(0, query) : word;
}

function header(type: string, message: string, frames: string[]): string {
  return [`${type}: ${message}`, ...frames].join('\n');
}
