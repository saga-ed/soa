import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../bin/mirror-scrub');
const fixture = path.resolve(here, 'fixture');
const read = (f: string) => readFileSync(path.join(fixture, f), 'utf8');
const scrubFile = path.join(fixture, 'keyed.scrub.sql');
const configFile = path.join(fixture, 'keyed.json');
const image = process.env.MIRROR_SCRUB_PG_IMAGE ?? 'postgres:18';
const KEY = 'fixture-key-0123456789abcdef-0123456789';

let pg: StartedPostgreSqlContainer;
let env: NodeJS.ProcessEnv;
let tmp: string;
let dbSeq = 0;

function psql(db: string, sql: string, extraEnv: NodeJS.ProcessEnv = {}) {
    const r = spawnSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-tA', '-d', db, '-c', sql], {
        env: { ...env, ...extraEnv },
        encoding: 'utf8',
    });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

/** Runs the CLI with `key` on descriptor 3, as a caller's secret fetch would supply it. */
function cliRun(args: string[], key: string | null = KEY, extraEnv: NodeJS.ProcessEnv = {}) {
    const script = key === null ? '"$0" "$@"' : 'printf %s "$FIXTURE_KEY" | { exec 3<&0; "$0" "$@" </dev/null; }';
    const r = spawnSync('bash', ['-c', script, cli, ...args], {
        env: { ...env, PGOPTIONS: '-c role=mirror_check_master', FIXTURE_KEY: key ?? '', ...extraEnv },
        encoding: 'utf8',
    });
    return { code: r.status, out: r.stdout + r.stderr };
}

function file(name: string, body: string) {
    const p = path.join(tmp, name);
    writeFileSync(p, body);
    return p;
}

const seed = `
  INSERT INTO account (id, ref_code, device, contact) VALUES
    ('00000000-0000-0000-0000-000000000001', 'RAW-Alpha ', '11111111-1111-1111-1111-111111111111', 'Raw.One@Example.test'),
    ('00000000-0000-0000-0000-000000000002', 'raw-beta', '11111111-1111-1111-1111-111111111111', 'raw.two@example.test'),
    ('00000000-0000-0000-0000-000000000003', NULL, NULL, NULL);
  INSERT INTO invite VALUES (1, 1, 'raw-alpha'), (1, 2, ' RAW-ALPHA'), (2, 1, 'raw-gamma'), (2, 2, '');`;

/** A fresh database holding the keyed fixture, owned by mirror_check_owner. */
function freshDb(extraSql = '') {
    const db = `keyed_${++dbSeq}`;
    expect(psql('postgres', `CREATE DATABASE ${db}`).code).toBe(0);
    const r = psql(
        db,
        `${read('keyed.schema.sql')} ${seed} ${extraSql};
         GRANT USAGE, CREATE ON SCHEMA public TO mirror_check_master;
         ALTER TABLE account OWNER TO mirror_check_owner; ALTER TABLE invite OWNER TO mirror_check_owner;
         GRANT SELECT ON account, invite TO mirror_check_ro;`,
    );
    expect(r.code, r.err).toBe(0);
    return { db, allow: file(`${db}.allow.sql`, `INSERT INTO pg_temp.mirror_allow (db, tbl, col) VALUES ('${db}', 'none', '*');\n`) };
}

const run = (db: string, allow: string, config = configFile, key: string | null = KEY, extra: string[] = [], scrub = scrubFile) =>
    cliRun(
        ['run', '--db', db, '--scrub', scrub, '--allow', allow, '--keyed', config, ...(key === null ? [] : ['--key-fd', '3']), ...extra],
        key,
    );

const ro = { PGOPTIONS: '-c role=mirror_check_ro' };
const column = (db: string, sql: string) => psql(db, sql, ro).out.split('\n');
const hmac = (kind: string, value: string, key = KEY) =>
    createHmac('sha256', key).update(`mirror-scrub.keyed.v1\0${kind}\0${value}`).digest('hex');
const tokenTables = (db: string) => psql(db, "SELECT count(*) FROM pg_class WHERE relname ~ '^mirror_keyed_' AND relkind = 'r'").out;
const viewState = (db: string) => psql(db, "SELECT relkind FROM pg_class WHERE relname = 'account'").out;

beforeAll(async () => {
    pg = await new PostgreSqlContainer(image).start();
    env = {
        ...process.env,
        PGHOST: pg.getHost(),
        PGPORT: String(pg.getPort()),
        PGUSER: pg.getUsername(),
        PGPASSWORD: pg.getPassword(),
        PGOPTIONS: '',
    };
    tmp = mkdtempSync(path.join(tmpdir(), 'mirror-scrub-keyed-'));
    expect(
        psql(
            'postgres',
            `CREATE ROLE mirror_check_owner NOLOGIN; CREATE ROLE mirror_check_ro NOLOGIN;
             CREATE ROLE mirror_check_master NOLOGIN NOSUPERUSER CREATEROLE; GRANT mirror_check_owner TO mirror_check_master;`,
        ).code,
    ).toBe(0);
});

afterAll(async () => {
    await pg?.stop();
});

describe('mirror-scrub keyed replacement', () => {
    it('shows keyed tokens of the normalised value, preserving shapes and joins', () => {
        const { db, allow } = freshDb();
        const r = run(db, allow);
        expect(r.code, r.out).toBe(0);
        expect(r.out).toContain('kind account-ref: 4 distinct value(s), 1:1');
        expect(r.out).not.toContain(KEY);
        expect(r.out).not.toMatch(/raw-|raw\./i);

        const alpha = hmac('account-ref', 'raw-alpha').slice(0, 32);
        expect(column(db, 'SELECT ref_code FROM account ORDER BY id')).toEqual([alpha, hmac('account-ref', 'raw-beta').slice(0, 32)]);
        expect(column(db, 'SELECT ref_code FROM invite ORDER BY account_group, seq').slice(0, 2)).toEqual([alpha, alpha]);
        expect(column(db, "SELECT count(*) FROM invite WHERE ref_code = ''")).toEqual(['1']);
        expect(column(db, 'SELECT count(*) FROM account a JOIN invite i USING (ref_code)')).toEqual(['2']);
        expect(column(db, 'SELECT count(DISTINCT device) FROM account')).toEqual(['1']);
        expect(column(db, 'SELECT device FROM account ORDER BY id LIMIT 1')[0]).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        expect(column(db, 'SELECT contact FROM account ORDER BY id')[0]).toBe(
            `${hmac('contact', 'raw.one@example.test').slice(0, 32)}@example.invalid`,
        );
        expect(column(db, 'SELECT count(*) FROM account WHERE ref_code IS NULL AND device IS NULL AND contact IS NULL')).toEqual(['1']);

        expect(tokenTables(db)).toBe('4');
        const tok = psql(db, "SELECT min(relname) FROM pg_class WHERE relname ~ '^mirror_keyed_' AND relkind = 'r'").out;
        expect(psql(db, `SELECT count(*) FROM ${tok}`, ro).err).toContain('permission denied');
    });

    it('is deterministic across databases and re-runs, and differs under another key', () => {
        const a = freshDb();
        const b = freshDb();
        const q = 'SELECT ref_code, device, contact FROM account ORDER BY id';
        expect(run(a.db, a.allow).code).toBe(0);
        expect(run(b.db, b.allow).code).toBe(0);
        const first = column(a.db, q);
        expect(column(b.db, q)).toEqual(first);
        const again = run(a.db, a.allow);
        expect(again.code, again.out).toBe(0);
        expect(column(a.db, q)).toEqual(first);
        const other = 'another-key-0123456789abcdef-012345678';
        expect(run(b.db, b.allow, configFile, other).code).toBe(0);
        expect(column(b.db, q)).not.toEqual(first);
    });

    it('revokes default privileges on the token tables', () => {
        const { db, allow } = freshDb('ALTER DEFAULT PRIVILEGES FOR ROLE mirror_check_master IN SCHEMA public GRANT SELECT ON TABLES TO mirror_check_ro');
        const r = run(db, allow);
        expect(r.code, r.out).toBe(0);
        const granted = psql(
            db,
            `SELECT count(*) FROM pg_class c, aclexplode(c.relacl) a
              WHERE c.relname ~ '^mirror_keyed_' AND c.relkind = 'r' AND a.grantee <> c.relowner`,
        ).out;
        expect(granted).toBe('0');
    });

    it('--dry-run leaves no view and no token table', () => {
        const { db, allow } = freshDb();
        const r = run(db, allow, configFile, KEY, ['--dry-run']);
        expect(r.code, r.out).toBe(40);
        expect(viewState(db)).toBe('r');
        expect(tokenTables(db)).toBe('0');
    });

    const rolledBack = (r: { code: number | null; out: string }, db: string, message: string) => {
        expect(r.code, r.out).toBe(20);
        expect(r.out).toContain(message);
        expect(viewState(db)).toBe('r');
        expect(tokenTables(db)).toBe('0');
    };

    it('rolls back when a declared column is not overridden with its token', () => {
        const { db, allow } = freshDb();
        const scrub = file(`${db}.scrub.sql`, read('keyed.scrub.sql').replace("pg_temp.mirror_keyed('public', 'invite', 'ref_code')", "$e$ref_code$e$"));
        rolledBack(run(db, allow, configFile, KEY, [], scrub), db, 'does not show its tokens');
    });

    it('rolls back when a column is too narrow for its token', () => {
        const { db, allow } = freshDb('ALTER TABLE account ALTER COLUMN ref_code TYPE varchar(20)');
        rolledBack(run(db, allow), db, 'but the token needs 32');
    });

    it('rolls back when a declared table has no primary key', () => {
        const { db, allow } = freshDb('ALTER TABLE invite DROP CONSTRAINT invite_pkey');
        rolledBack(run(db, allow), db, 'has no primary key');
    });

    it('rolls back when the override names an undeclared column', () => {
        const { db, allow } = freshDb();
        const config = JSON.parse(read('keyed.json'));
        config.columns.pop();
        rolledBack(run(db, allow, file(`${db}.json`, JSON.stringify(config))), db, 'is not declared in the keyed config');
    });

    it('rolls back with a short key and never echoes it', () => {
        const { db, allow } = freshDb();
        const r = run(db, allow, configFile, 'short-secret');
        rolledBack(r, db, 'at least 32 bytes');
        expect(r.out).not.toContain('short-secret');
    });

    it.each([
        ['no normalise', { table: 'account', column: 'ref_code', kind: 'k' }],
        ['unknown field', { table: 'account', column: 'ref_code', kind: 'k', normalise: [], extra: 1 }],
        ['bad identifier', { table: 'account; x', column: 'ref_code', kind: 'k', normalise: [] }],
        ['short length', { table: 'account', column: 'ref_code', kind: 'k', normalise: [], length: 8 }],
    ])('exits 2 on a config with %s', (_name, decl) => {
        const { db, allow } = freshDb();
        const r = run(db, allow, file(`${db}.json`, JSON.stringify({ columns: [decl] })));
        expect(r.code, r.out).toBe(2);
        expect(viewState(db)).toBe('r');
    });

    it('exits 2 when run lacks a key descriptor, or check is given one', () => {
        const { db, allow } = freshDb();
        expect(run(db, allow, configFile, null).code).toBe(2);
        const c = cliRun(['check', '--db', db, '--scrub', scrubFile, '--allow', allow, '--keyed', configFile, '--key-fd', '3']);
        expect(c.code).toBe(2);
    });

    it('check passes with a throwaway key', () => {
        const { db, allow } = freshDb();
        const r = cliRun(['check', '--db', db, '--scrub', scrubFile, '--allow', allow, '--keyed', configFile], null, {
            PGOPTIONS: '',
            MIRROR_SCRUB_THROWAWAY: '1',
        });
        expect(r.code, r.out).toBe(0);
    });
});
