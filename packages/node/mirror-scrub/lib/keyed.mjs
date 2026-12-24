// Keyed replacement driver: holds the key, runs psql, answers its exports with token loads.
// The key never leaves this process: not in SQL, argv, env, files or output.
//   keyed.mjs validate --config <file>
//   keyed.mjs run --config <file> (--key-fd <n> | --ephemeral-key) -- psql <args>
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const DOMAIN = 'mirror-scrub.keyed.v1';
const KEY_FORMAT = /^[0-9a-fA-F]{64}$/;
const BATCH_ROWS = 10_000;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const KIND = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const FIELDS = ['schema', 'table', 'column', 'kind', 'normalise', 'shape', 'length', 'optional', 'noJoins', 'crossDatabase'];
const STEPS = ['trim', 'lower'];
const SHAPES = ['text', 'uuid', 'email'];
const DATABASE = /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/;

function parseColumn(value) {
    const parts = typeof value === 'string' ? value.split('.') : [];
    if (parts.length === 2) parts.unshift('public');
    if (parts.length !== 3 || !parts.every((p) => IDENT.test(p))) return null;
    return { schema: parts[0], table: parts[1], column: parts[2] };
}

export function parseConfig(source) {
    const doc = JSON.parse(source);
    const fail = (msg) => {
        throw new Error(`keyed config: ${msg}`);
    };
    if (!Array.isArray(doc?.columns) || doc.columns.length === 0) fail('"columns" must be a non-empty array');
    if (Object.keys(doc).some((k) => k !== 'columns' && k !== 'joins')) {
        fail('only "columns" and "joins" are allowed at the top level');
    }
    const seen = new Set();
    const kinds = new Map();
    const columns = doc.columns.map((raw, i) => {
        const at = `columns[${i}]`;
        const unknown = Object.keys(raw).filter((k) => !FIELDS.includes(k));
        if (unknown.length) fail(`${at}: unknown field(s) ${unknown.join(', ')}`);
        const d = { schema: 'public', shape: 'text', length: 32, optional: false, ...raw };
        for (const f of ['schema', 'table', 'column']) {
            if (typeof d[f] !== 'string' || !IDENT.test(d[f])) fail(`${at}: "${f}" must be a plain identifier`);
        }
        if (typeof d.kind !== 'string' || !KIND.test(d.kind)) fail(`${at}: "kind" must match ${KIND}`);
        if (!Array.isArray(d.normalise) || d.normalise.some((s) => !STEPS.includes(s))) {
            fail(`${at}: "normalise" is required: an array drawn from ${STEPS.join(', ')} (empty = exact)`);
        }
        if (!SHAPES.includes(d.shape)) fail(`${at}: "shape" must be one of ${SHAPES.join(', ')}`);
        if (!Number.isInteger(d.length) || d.length < 16 || d.length > 64) fail(`${at}: "length" must be 16..64`);
        if (typeof d.optional !== 'boolean') fail(`${at}: "optional" must be a boolean`);
        d.normalise = STEPS.filter((s) => d.normalise.includes(s));
        if (d.noJoins !== undefined && (typeof d.noJoins !== 'string' || !d.noJoins.trim())) {
            fail(`${at}: "noJoins" must be a written reason`);
        }
        if (d.crossDatabase !== undefined) {
            if (!Array.isArray(d.crossDatabase) || d.crossDatabase.length === 0) {
                fail(`${at}: "crossDatabase" must be a non-empty array`);
            }
            if (d.noJoins !== undefined) fail(`${at}: "noJoins" and "crossDatabase" cannot both be given`);
            d.crossDatabase = d.crossDatabase.map((raw) => {
                const other = parseColumn(raw?.column);
                if (!other || !DATABASE.test(raw.database ?? '') || Object.keys(raw).length !== 2) {
                    fail(`${at}: each "crossDatabase" entry needs "database" and "column" ([schema.]table.column)`);
                }
                return { database: raw.database, column: `${other.schema}.${other.table}.${other.column}` };
            });
        }
        const name = `${d.schema}.${d.table}.${d.column}`;
        if (seen.has(name)) fail(`${at}: ${name} is declared twice`);
        seen.add(name);
        const form = JSON.stringify([d.normalise, d.shape, d.length]);
        if (kinds.has(d.kind) && kinds.get(d.kind) !== form) {
            fail(`${at}: every column of kind "${d.kind}" needs the same normalise, shape and length`);
        }
        kinds.set(d.kind, form);
        return d;
    });
    if (doc.joins !== undefined && !Array.isArray(doc.joins)) fail('"joins" must be an array');
    const joins = (doc.joins ?? []).map((raw, i) => {
        const side = (name) => parseColumn(raw?.[name]) ?? fail(`joins[${i}]: "${name}" must be [schema.]table.column`);
        if (Object.keys(raw ?? {}).some((k) => k !== 'left' && k !== 'right')) {
            fail(`joins[${i}]: only "left" and "right" are allowed`);
        }
        const join = { left: side('left'), right: side('right') };
        if (['schema', 'table', 'column'].every((f) => join.left[f] === join.right[f])) {
            fail(`joins[${i}]: "left" and "right" must be two different columns`);
        }
        return join;
    });
    const joined = new Set(joins.flatMap((j) => [j.left, j.right]).map((c) => `${c.schema}.${c.table}.${c.column}`));
    columns.forEach((d, i) => {
        const name = `${d.schema}.${d.table}.${d.column}`;
        const at = `columns[${i}]: ${name}`;
        if (d.noJoins === undefined && d.crossDatabase === undefined && !joined.has(name)) {
            fail(`${at} must be listed in "joins", declare "crossDatabase" or give a "noJoins" reason`);
        }
        if (d.noJoins !== undefined && joined.has(name)) fail(`${at} is in "joins" and also declares "noJoins"`);
    });
    return { columns, joins };
}

// The "uuid" shape is an RFC 9562 version 8 UUID: 122 bits of the MAC, not a random (v4) one.
export function token(key, decl, value) {
    if (value.length === 0) return '';
    const mac = createHmac('sha256', key).update(`${DOMAIN}\0${decl.kind}\0`).update(value).digest();
    if (decl.shape === 'uuid') {
        const b = Buffer.from(mac.subarray(0, 16));
        b[6] = (b[6] & 0x0f) | 0x80;
        b[8] = (b[8] & 0x3f) | 0x80;
        const h = b.toString('hex');
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    }
    const hex = mac.toString('hex').slice(0, decl.length);
    return decl.shape === 'email' ? `${hex}@example.invalid` : hex;
}

// Must match pg_temp.mirror_keyed_table().
const tokenTable = (d) =>
    `"${d.schema}"."mirror_keyed_${createHash('md5').update(`${d.schema}.${d.table}.${d.column}`).digest('hex').slice(0, 24)}"`;

function readKey(fd) {
    let key = readFileSync(fd);
    while (key.length && (key.at(-1) === 0x0a || key.at(-1) === 0x0d)) key = key.subarray(0, -1);
    if (!KEY_FORMAT.test(key.toString('latin1'))) throw new Error('keyed: the key must be exactly 64 hex characters');
    return key;
}

// Identifies a key across runs; its input cannot collide with a token's.
const fingerprint = (key) => createHmac('sha256', key).update(`${DOMAIN.replace('.v1', '')}.fingerprint.v1`).digest('hex').slice(0, 16);

async function drive({ columns: decls, joins }, key, [command, ...args]) {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    const nonce = randomBytes(16).toString('hex');
    const begin = `BEGIN-${nonce}`;
    const end = `END-${nonce}`;
    let pending = '';
    let rows = null;
    let onExport = null;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
        const lines = (pending + chunk).split('\n');
        pending = lines.pop();
        for (const line of lines) {
            if (line === begin) rows = [];
            else if (line === end) {
                onExport?.(rows);
                rows = null;
            } else if (rows) rows.push(line);
            else process.stdout.write(`${line}\n`);
        }
    });
    // psql may exit before reading (absent database, earlier error); its exit code is the verdict.
    child.stdin.on('error', () => {});
    const closed = new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => resolve(code ?? 1));
    });
    const send = (text) => child.stdin.write(text);

    const talk = async () => {
        // One batch is held at a time: psql reads the load before it runs the next export.
        const exportBatch = (i) => {
            const exported = new Promise((resolve) => (onExport = resolve));
            send(
                [
                    '\\o',
                    `COPY (SELECT '${begin}') TO STDOUT;`,
                    `SELECT pg_temp.mirror_keyed_export(${i}, ${BATCH_ROWS}) \\gexec`,
                    `COPY (SELECT '${end}') TO STDOUT;`,
                    '\\o /dev/null',
                    '',
                ].join('\n'),
            );
            return exported;
        };
        for (const [i, d] of decls.entries()) {
            const declared = decls.filter((o) => o.schema === d.schema && o.table === d.table).map((o) => o.column);
            const spec = JSON.stringify({ ...d, seq: i, declared });
            send(`SELECT pg_temp.mirror_keyed_prepare($k${nonce}$${spec}$k${nonce}$::jsonb);\n`);
            let got;
            do {
                got = await exportBatch(i);
                if (got.length === 0) break;
                send(`COPY ${tokenTable(d)} FROM STDIN;\n`);
                for (const line of got) {
                    const tab = line.indexOf('\t');
                    const value = Buffer.from(line.slice(0, tab), 'hex');
                    send(`${line.slice(tab + 1)}\t${token(key, d, value)}\n`);
                }
                send('\\.\n');
            } while (got.length === BATCH_ROWS);
        }
        for (const [i, j] of joins.entries()) {
            send(`SELECT pg_temp.mirror_keyed_join($k${nonce}$${JSON.stringify({ ...j, seq: i })}$k${nonce}$::jsonb);\n`);
        }
        send('\\set keyed_loaded 1\n');
        child.stdin.end();
    };

    talk().catch((e) => {
        process.stderr.write(`mirror-scrub: keyed load failed (${e.name})\n`);
        process.exitCode = 1;
        child.stdin.end();
    });
    const code = await closed;
    // Inside an export, the unfinished line is part of a raw row.
    if (pending && rows === null) process.stdout.write(pending);
    process.exitCode = code || process.exitCode || 0;
}

async function main(argv) {
    const split = argv.indexOf('--');
    const [mode, ...opts] = split < 0 ? argv : argv.slice(0, split);
    const opt = (name) => (opts.includes(name) ? opts[opts.indexOf(name) + 1] : undefined);
    const config = parseConfig(readFileSync(opt('--config'), 'utf8'));
    if (mode === 'validate') return;
    const ephemeral = opts.includes('--ephemeral-key');
    const key = ephemeral ? randomBytes(32) : readKey(Number(opt('--key-fd')));
    if (!ephemeral) process.stderr.write(`mirror-scrub: keyed: key fingerprint ${fingerprint(key)}\n`);
    await drive(config, key, argv.slice(split + 1));
}

main(process.argv.slice(2)).catch((e) => {
    // JSON parse errors quote file content; report the class only for anything unexpected.
    const ours = e.message?.startsWith('keyed');
    process.stderr.write(`mirror-scrub: ${ours ? e.message : `keyed: ${e.code ?? e.name}`}\n`);
    process.exitCode = 2;
});
