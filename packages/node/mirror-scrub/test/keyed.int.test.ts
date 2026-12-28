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
const driver = path.resolve(here, '../lib/keyed.mjs');
const dropSql = path.resolve(here, '../sql/keyed-drop.sql');
const fixture = path.resolve(here, 'fixture');
const read = (f: string) => readFileSync(path.join(fixture, f), 'utf8');
const scrubFile = path.join(fixture, 'keyed.scrub.sql');
const configFile = path.join(fixture, 'keyed.json');
const image = process.env.MIRROR_SCRUB_PG_IMAGE ?? 'postgres:18';
const KEY = '0123456789abcdef'.repeat(4);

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
        const other = 'fedcba9876543210'.repeat(4);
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
        rolledBack(r, db, 'exactly 64 hex characters');
        expect(r.out).not.toContain('short-secret');
    });

    it.each([
        ['no normalise', { table: 'account', column: 'ref_code', kind: 'k' }],
        ['unknown field', { table: 'account', column: 'ref_code', kind: 'k', normalise: [], extra: 1 }],
        ['bad identifier', { table: 'account; x', column: 'ref_code', kind: 'k', normalise: [] }],
        ['short length', { table: 'account', column: 'ref_code', kind: 'k', normalise: [], length: 8 }],
    ])('exits 2 on a config with %s', (_name, decl) => {
        const { db, allow } = freshDb();
        const r = run(db, allow, file(`${db}.json`, JSON.stringify({ columns: [{ noJoins: 'standalone', ...decl }] })));
        expect(r.code, r.out).toBe(2);
        expect(viewState(db)).toBe('r');
    });

    it('exits 2 when run lacks a key descriptor, or check is given one', () => {
        const { db, allow } = freshDb();
        expect(run(db, allow, configFile, null).code).toBe(2);
        const c = cliRun(['check', '--db', db, '--scrub', scrubFile, '--allow', allow, '--keyed', configFile, '--key-fd', '3']);
        expect(c.code).toBe(2);
    });

    it('never prints exported rows when psql dies mid-export', () => {
        // A stand-in psql: opens the export, writes part of one row, then dies.
        const fake = file(
            'fake-psql.sh',
            `while IFS= read -r line; do
               case "$line" in *"SELECT 'BEGIN-"*) b="\${line#*\\'}"; printf '%s\\n' "\${b%%\\'*}"; printf 'PARTIAL-ROW-7261772d'; exit 3 ;; esac
             done`,
        );
        const r = spawnSync(
            'bash',
            ['-c', 'printf %s "$FIXTURE_KEY" | { exec 3<&0; node "$0" run --config "$1" --key-fd 3 -- bash "$2" </dev/null; }', driver, configFile, fake],
            { env: { ...env, FIXTURE_KEY: KEY }, encoding: 'utf8' },
        );
        expect(r.status).toBe(3);
        expect(r.stdout + r.stderr).not.toContain('PARTIAL-ROW');
    });

    it('refuses a primary key that is itself a keyed column', () => {
        const { db, allow } = freshDb('ALTER TABLE invite DROP CONSTRAINT invite_pkey; ALTER TABLE invite ADD PRIMARY KEY (ref_code, seq)');
        rolledBack(run(db, allow), db, 'is not shown raw');
    });

    it('refuses an unreviewed primary key', () => {
        const { db, allow } = freshDb(
            `ALTER TABLE invite ADD COLUMN login text; UPDATE invite SET login = 'raw-login-' || account_group || seq;
             ALTER TABLE invite DROP CONSTRAINT invite_pkey; ALTER TABLE invite ADD PRIMARY KEY (login)`,
        );
        const r = run(db, allow);
        rolledBack(r, db, 'is not shown raw');
        expect(r.out).not.toContain('raw-login-');
    });

    it('rolls back when the scrub masks a primary key column', () => {
        const { db, allow } = freshDb();
        const scrub = file(
            `${db}.scrub.sql`,
            read('keyed.scrub.sql').replace("'ref_code', pg_temp.mirror_keyed('public', 'account', 'ref_code'),", "'id', $e$gen_random_uuid()$e$, $&"),
        );
        rolledBack(run(db, allow, configFile, KEY, [], scrub), db, 'is not shown raw');
    });

    it('keyed-drop.sql removes token tables from a clone and refuses while views still use them', () => {
        const { db, allow } = freshDb();
        expect(run(db, allow).code).toBe(0);
        const drop = () => spawnSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', dropSql], { env, encoding: 'utf8' });
        expect(drop().status).not.toBe(0);
        expect(tokenTables(db)).toBe('4');
        // What a clone does before handing the database on: views become tables.
        const r = psql(
            db,
            ['account', 'invite']
                .map((t) => `CREATE TABLE ${t}_m AS SELECT * FROM ${t}; DROP VIEW ${t}; DROP TABLE ${t}_real; ALTER TABLE ${t}_m RENAME TO ${t}`)
                .join('; '),
        );
        expect(r.code, r.err).toBe(0);
        expect(drop().status).toBe(0);
        expect(tokenTables(db)).toBe('0');
        expect(psql(db, 'SELECT count(ref_code) FROM account').out).toBe('2');
    });

    it('loads a large column in bounded memory, over a composite primary key with a collation', () => {
        const { db, allow } = freshDb(
            `INSERT INTO account (ref_code) SELECT 'bulk-' || g || repeat('x', 40) FROM generate_series(1, 300000) g;
             ALTER TABLE invite ADD COLUMN tag text COLLATE "C" NOT NULL DEFAULT 'a';
             INSERT INTO invite SELECT 3, g, 'bulk-' || g || repeat('x', 40), CASE WHEN g % 2 = 0 THEN 'B' ELSE 'a' END FROM generate_series(1, 25000) g;
             ALTER TABLE invite DROP CONSTRAINT invite_pkey; ALTER TABLE invite ADD PRIMARY KEY (tag, account_group, seq)`,
        );
        writeFileSync(allow, `INSERT INTO pg_temp.mirror_allow (db, tbl, col) VALUES ('${db}', 'invite', 'tag');\n`);
        const r = cliRun(['run', '--db', db, '--scrub', scrubFile, '--allow', allow, '--keyed', configFile, '--key-fd', '3'], KEY, {
            NODE_OPTIONS: '--max-old-space-size=40',
        });
        expect(r.code, r.out).toBe(0);
        expect(column(db, 'SELECT count(ref_code) FROM account')).toEqual(['300002']);
        expect(column(db, 'SELECT count(ref_code) FROM invite')).toEqual(['25004']);
    }, 240_000);

    it.each([
        ['63 hex characters', 'a'.repeat(63)],
        ['64 characters that are not hex', 'g'.repeat(64)],
        ['more than 64 hex characters', 'a'.repeat(66)],
    ])('refuses a key of %s', (_name, key) => {
        const { db, allow } = freshDb();
        rolledBack(run(db, allow, configFile, key), db, 'exactly 64 hex characters');
    });

    it('logs a fingerprint that identifies the key without revealing it', () => {
        const { db, allow } = freshDb();
        const r = run(db, allow);
        const print = createHmac('sha256', KEY).update('mirror-scrub.keyed.fingerprint.v1').digest('hex').slice(0, 16);
        expect(r.out).toContain(`key fingerprint ${print}`);
        expect(r.out).not.toContain(KEY);
    });

    const joinConfig = (db: string, change: (c: { columns: { kind: string }[] }) => void = () => {}) => {
        const config = JSON.parse(read('keyed.json'));
        config.joins = [{ left: 'invite.ref_code', right: 'public.account.ref_code' }];
        change(config);
        return file(`${db}.json`, JSON.stringify(config));
    };

    it('counts a declared join before and after', () => {
        const { db, allow } = freshDb();
        const r = run(db, allow, joinConfig(db));
        expect(r.code, r.out).toBe(0);
        expect(r.out).toContain('join public.invite.ref_code = public.account.ref_code: 2 pair(s) before, 2 after, 0 raw pair(s)');
    });

    it('rolls back when a declared join loses pairs', () => {
        const { db, allow } = freshDb();
        const config = joinConfig(db, (c) => (c.columns[1]!.kind = 'other-ref'));
        rolledBack(run(db, allow, config), db, '2 pair(s) before, 0 after');
    });

    it('rolls back a citext column declared without "lower"', () => {
        const { db, allow } = freshDb('CREATE EXTENSION citext; ALTER TABLE account ALTER COLUMN contact TYPE citext');
        const config = JSON.parse(read('keyed.json'));
        config.columns[3].normalise = [];
        rolledBack(run(db, allow, file(`${db}.json`, JSON.stringify(config))), db, 'needs "lower"');
    });

    it('rolls back when a token table is granted before commit', () => {
        const { db, allow } = freshDb();
        const scrub = file(
            `${db}.scrub.sql`,
            `${read('keyed.scrub.sql')}
DO $g$ BEGIN EXECUTE format('GRANT SELECT ON public.%I TO mirror_check_ro', pg_temp.mirror_keyed_table('public', 'account', 'ref_code')); END $g$;
`,
        );
        rolledBack(run(db, allow, configFile, KEY, [], scrub), db, 'is not locked down');
    });

    const edited = (db: string, change: (c: any) => void) => {
        const config = JSON.parse(read('keyed.json'));
        change(config);
        return file(`${db}.json`, JSON.stringify(config));
    };

    it.each([
        ['declares neither a join nor noJoins', (c: any) => delete c.columns[2].noJoins, 'columns[2]: public.account.device'],
        ['is left out of every join', (c: any) => delete c.joins, 'columns[0]: public.account.ref_code'],
        ['gives an empty reason', (c: any) => (c.columns[2].noJoins = '  '), '"noJoins" must be a written reason'],
        ['declares noJoins and is joined', (c: any) => (c.columns[0].noJoins = 'standalone'), 'is in "joins" and also declares "noJoins"'],
        [
            'is joined to itself',
            (c: any) => c.joins.push({ left: 'account.ref_code', right: 'public.account.ref_code' }),
            'must be two different columns',
        ],
        [
            'declares both noJoins and crossDatabase',
            (c: any) => (c.columns[2].crossDatabase = [{ database: 'other_db', column: 'gadget.device' }]),
            '"noJoins" and "crossDatabase" cannot both be given',
        ],
        ['gives an empty crossDatabase list', (c: any) => (c.columns[2].crossDatabase = []), 'must be a non-empty array'],
        [
            'gives a crossDatabase entry without a database',
            (c: any) => {
                delete c.columns[2].noJoins;
                c.columns[2].crossDatabase = [{ column: 'gadget.device' }];
            },
            'needs "database" and "column"',
        ],
    ])('exits 2 before any load when a keyed column %s', (_name, change, message) => {
        const { db, allow } = freshDb();
        const r = run(db, allow, edited(db, change));
        expect(r.code, r.out).toBe(2);
        expect(r.out).toContain(message);
        expect(viewState(db)).toBe('r');
        expect(tokenTables(db)).toBe('0');
    });

    const unjoined = (c: any) => {
        delete c.joins;
        for (const col of c.columns.slice(0, 2)) col.noJoins = 'standalone';
    };
    const elsewhere = [{ database: 'other_db', column: 'gadget.device' }];

    it('accepts a foreign key between declared columns of one kind', () => {
        const { db, allow } = freshDb(
            'ALTER TABLE account ADD UNIQUE (ref_code); ALTER TABLE invite ADD FOREIGN KEY (ref_code) REFERENCES account (ref_code) NOT VALID',
        );
        const r = run(db, allow);
        expect(r.code, r.out).toBe(0);
    });

    it('rolls back when a foreign key reaches an undeclared column', () => {
        const { db, allow } = freshDb(
            'ALTER TABLE account ADD UNIQUE (ref_code); CREATE TABLE note (id int PRIMARY KEY, ref varchar(64) REFERENCES account (ref_code))',
        );
        rolledBack(run(db, allow), db, 'which is not declared');
    });

    it('rolls back when a foreign key links two kinds', () => {
        const { db, allow } = freshDb(
            'ALTER TABLE account ADD UNIQUE (ref_code); ALTER TABLE invite ADD FOREIGN KEY (ref_code) REFERENCES account (ref_code) NOT VALID',
        );
        const config = edited(db, (c) => {
            delete c.joins;
            c.columns[0].crossDatabase = elsewhere;
            c.columns[1].crossDatabase = elsewhere;
            c.columns[1].kind = 'other-ref';
        });
        rolledBack(run(db, allow, config), db, 'which is of another kind');
    });

    it('rolls back when a noJoins column is in a foreign key', () => {
        const { db, allow } = freshDb(
            'ALTER TABLE account ADD UNIQUE (ref_code); ALTER TABLE invite ADD FOREIGN KEY (ref_code) REFERENCES account (ref_code) NOT VALID',
        );
        rolledBack(run(db, allow, edited(db, unjoined)), db, 'declares "noJoins" but is in a foreign key');
    });

    it.each([
        ['single', `CREATE UNIQUE INDEX ON account (ref_code); INSERT INTO account (ref_code) VALUES ('RAW-BETA')`],
        ['composite', 'CREATE UNIQUE INDEX ON invite (account_group, ref_code)'],
    ])('rolls back when normalisation merges values of a %s unique index', (_name, sql) => {
        const { db, allow } = freshDb(sql);
        rolledBack(run(db, allow), db, 'after normalisation');
    });

    it.each([
        ['composite', 'CREATE UNIQUE INDEX ON invite (seq, ref_code)'],
        ['partial', 'CREATE UNIQUE INDEX ON invite (account_group, ref_code) WHERE seq = 1'],
    ])('accepts a %s unique index whose values stay distinct', (_name, sql) => {
        const { db, allow } = freshDb(sql);
        const r = run(db, allow);
        expect(r.code, r.out).toBe(0);
    });

    // Raises only for the scrubbing role, so setup can build the definition and any later evaluation shows.
    const ownerFunction = `CREATE FUNCTION public.tag(text) RETURNS text IMMUTABLE LANGUAGE plpgsql AS
        $f$ BEGIN IF current_user = 'mirror_check_master' THEN RAISE EXCEPTION 'OWNER_CODE_RAN'; END IF; RETURN $1; END $f$;`;

    it.each([
        ['index expression', `CREATE UNIQUE INDEX ON account ((ref_code || public.tag('x')))`],
        ['index predicate', `CREATE UNIQUE INDEX ON account (ref_code) WHERE public.tag('x') = 'x'`],
        ['non-unique index', `CREATE INDEX ON account ((public.tag(ref_code)))`],
        ['operator', `CREATE FUNCTION public.same(text, text) RETURNS boolean IMMUTABLE LANGUAGE plpgsql AS
            $f$ BEGIN IF current_user = 'mirror_check_master' THEN RAISE EXCEPTION 'OWNER_CODE_RAN'; END IF; RETURN true; END $f$;
            CREATE OPERATOR public.=== (FUNCTION = public.same, LEFTARG = text, RIGHTARG = text);
            CREATE INDEX ON account (ref_code) WHERE 'x'::text OPERATOR(public.===) 'x'::text`],
        ['domain', `CREATE DOMAIN public.checked AS text CHECK (public.tag(VALUE) IS DISTINCT FROM 'x');
            CREATE INDEX ON account (((ref_code::public.checked)::text))`],
        ['statistics', `CREATE STATISTICS account_stats ON (ref_code || public.tag('x')) FROM account`],
    ])('refuses a table whose %s depends on code outside pg_catalog, without running it', (name, sql) => {
        const { db, allow } = freshDb(`${ownerFunction} ${sql}`);
        const r = run(db, allow);
        expect(r.out).not.toContain('OWNER_CODE_RAN');
        rolledBack(r, db, 'depends on code outside pg_catalog');
    });

    it.each([
        ['enum predicate', `CREATE TYPE public.state AS ENUM ('a', 'b'); ALTER TABLE account ADD COLUMN state public.state;
            CREATE UNIQUE INDEX ON account (ref_code) WHERE state IN ('a', 'b')`],
        ['trusted extension expression', `CREATE EXTENSION citext; CREATE UNIQUE INDEX ON account ((ref_code::citext))`],
    ])('accepts an index with an %s', (_name, sql) => {
        const { db, allow } = freshDb(sql);
        const r = run(db, allow);
        expect(r.code, r.out).toBe(0);
    });

    it('refuses a table where row-level security would apply to the reader', () => {
        const { db, allow } = freshDb(
            'ALTER TABLE account ENABLE ROW LEVEL SECURITY; ALTER TABLE account FORCE ROW LEVEL SECURITY; CREATE POLICY p ON account USING (true)',
        );
        rolledBack(run(db, allow), db, 'row-level security');
    });

    it('logs the form of each kind for its database', () => {
        const { db, allow } = freshDb();
        const r = run(db, allow);
        expect(r.code, r.out).toBe(0);
        expect(r.out).toContain(`mirror_keyed: form database=${db} kind=account-ref normalise=trim,lower shape=text length=32\n`);
        expect(r.out).toContain(`mirror_keyed: form database=${db} kind=device normalise=none shape=uuid length=32\n`);
    });

    it('logs the raw pair count of a join next to the normalised one', () => {
        const { db, allow } = freshDb("INSERT INTO invite VALUES (3, 1, 'raw-beta')");
        const r = run(db, allow);
        expect(r.code, r.out).toBe(0);
        expect(r.out).toContain('3 pair(s) before, 3 after, 1 raw pair(s)');
    });

    it('accepts and logs a column joined from another database', () => {
        const { db, allow } = freshDb();
        const config = edited(db, (c) => {
            delete c.columns[2].noJoins;
            c.columns[2].crossDatabase = elsewhere;
        });
        const r = run(db, allow, config);
        expect(r.code, r.out).toBe(0);
        expect(r.out).toContain(
            `cross-database join database=${db} column=public.account.device kind=device other-database=other_db other-column=public.gadget.device present=t`,
        );
    });

    it('rolls back when crossDatabase names the scrubbed database', () => {
        const { db, allow } = freshDb();
        const config = edited(db, (c) => {
            delete c.columns[2].noJoins;
            c.columns[2].crossDatabase = [{ database: db, column: 'gadget.device' }];
        });
        rolledBack(run(db, allow, config), db, 'names this database');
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
