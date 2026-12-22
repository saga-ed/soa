-- keyed-lib.sql — opt-in keyed replacement. Loaded after mirror-scrub-lib.sql only when --keyed is given.
-- Body changes need a design review. No function here ever sees the key.
--
-- mirror_keyed(schema, table, column)  override expression for <db>.scrub.sql
-- mirror_keyed_prepare / _export       driven by lib/keyed.mjs
-- mirror_keyed_join                    records a declared join for verify to count
-- mirror_keyed_verify()                raises unless token tables are locked, views show the tokens,
--                                      each kind maps 1:1, each declared join keeps its pair count and
--                                      mirror_keyed_check_constraints() passes; logs forms and joins
-- mirror_keyed_prune()                 drops token tables whose source table is gone

CREATE TEMP TABLE IF NOT EXISTS mirror_keyed_decl (
  seq int PRIMARY KEY, sch text, tbl text, col text, kind text, norm jsonb, missing boolean,
  tok text, keys text[], key_types text[], spec jsonb
);

CREATE TEMP TABLE IF NOT EXISTS mirror_keyed_join_decl (seq int PRIMARY KEY, spec jsonb);

CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_join(p jsonb)
RETURNS void LANGUAGE sql AS $fn$
  INSERT INTO pg_temp.mirror_keyed_join_decl VALUES ((p ->> 'seq')::int, p);
$fn$;

CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_table(p_schema text, p_table text, p_column text)
RETURNS text LANGUAGE sql AS $fn$
  SELECT 'mirror_keyed_' || left(md5(p_schema || '.' || p_table || '.' || p_column), 24);
$fn$;

-- The unswapped base table, or <table>_real once swapped.
CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_source(p_schema text, p_table text)
RETURNS oid LANGUAGE sql AS $fn$
  SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = p_schema AND c.relkind = 'r' AND c.relname IN (p_table, p_table || '_real')
   ORDER BY (c.relname = p_table) DESC LIMIT 1;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_norm(p_expr text, p_norm jsonb)
RETURNS text LANGUAGE plpgsql AS $fn$
DECLARE
  v text := format('(%s)::text', p_expr);
BEGIN
  IF p_norm ? 'trim' THEN v := format('btrim(%s, E'' \t\n\r\f\u000B'')', v); END IF;
  -- A fixed builtin collation: the same input lowercases the same way in every database.
  IF p_norm ? 'lower' THEN v := format('lower(%s COLLATE pg_catalog.pg_c_utf8)', v); END IF;
  RETURN v;
END;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_on(p_keys text[], p_left text)
RETURNS text LANGUAGE sql AS $fn$
  SELECT string_agg(format('mirror_k.k%s = %s.%I', i, p_left, k), ' AND ' ORDER BY i)
    FROM unnest(p_keys) WITH ORDINALITY u(k, i);
$fn$;

-- Owned by a superuser and part of an allow-listed extension.
CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_vetted(p_class regclass, p_oid oid, p_owner oid)
RETURNS boolean LANGUAGE sql STABLE AS $fn$
  SELECT EXISTS (SELECT 1 FROM pg_roles r WHERE r.oid = p_owner AND r.rolsuper)
     AND EXISTS (SELECT 1 FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
                  WHERE d.classid = p_class AND d.objid = p_oid AND d.refclassid = 'pg_extension'::regclass
                    AND d.deptype = 'e' AND e.extname IN ('citext'));
$fn$;

-- Any query on a table evaluates its index and statistics definitions as the querying role,
-- so a declared table's definitions may only call catalog or vetted code. NULL when they do.
CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_unsafe_definition(p_rel oid)
RETURNS text LANGUAGE sql STABLE AS $fn$
  WITH obj AS (
    SELECT 'pg_class'::regclass AS classid, i.indexrelid AS objid, format('index %s', i.indexrelid::regclass) AS name
      FROM pg_index i WHERE i.indrelid = p_rel
    UNION ALL
    SELECT 'pg_statistic_ext'::regclass, x.oid, format('statistics %I', x.stxname)
      FROM pg_statistic_ext x WHERE x.stxrelid = p_rel
  ), ref AS (
    SELECT o.name, d.refclassid, d.refobjid
      FROM obj o JOIN pg_depend d ON d.classid = o.classid AND d.objid = o.objid
  ), called AS (
    SELECT name, refobjid AS fn FROM ref WHERE refclassid = 'pg_proc'::regclass
    UNION ALL
    SELECT r.name, op.oprcode FROM ref r JOIN pg_operator op ON op.oid = r.refobjid
     WHERE r.refclassid = 'pg_operator'::regclass
  ), used AS (
    -- An array type stands for its element type.
    SELECT r.name, coalesce(el.oid, t.oid) AS typ
      FROM ref r JOIN pg_type t ON t.oid = r.refobjid
      LEFT JOIN pg_type el ON t.typcategory = 'A' AND el.oid = t.typelem
     WHERE r.refclassid = 'pg_type'::regclass
  )
  SELECT c.name FROM called c JOIN pg_proc f ON f.oid = c.fn
   WHERE f.pronamespace <> 'pg_catalog'::regnamespace
     AND NOT pg_temp.mirror_keyed_vetted('pg_proc', f.oid, f.proowner)
  UNION ALL
  -- Domains carry checks of their own; enums run only built-in code.
  SELECT u.name FROM used u JOIN pg_type t ON t.oid = u.typ
   WHERE t.typtype <> 'e' AND (t.typtype = 'd' OR t.typnamespace <> 'pg_catalog'::regnamespace)
     AND NOT pg_temp.mirror_keyed_vetted('pg_type', t.oid, t.typowner)
  LIMIT 1;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_prepare(p jsonb)
RETURNS void LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp SET row_security = off AS $fn$
DECLARE
  v_sch text := p ->> 'schema';
  v_tbl text := p ->> 'table';
  v_col text := p ->> 'column';
  v_name text := format('%s.%s.%s', p ->> 'schema', p ->> 'table', p ->> 'column');
  v_tok text := pg_temp.mirror_keyed_table(p ->> 'schema', p ->> 'table', p ->> 'column');
  v_src oid := pg_temp.mirror_keyed_source(p ->> 'schema', p ->> 'table');
  v_type oid;
  v_typmod int;
  v_need int;
  v_keys text[];
  v_types text[];
  v_key_colls text[];
  v_unshown text;
  v_rel oid;
  g record;
  v_unsafe text;
BEGIN
  IF v_src IS NULL THEN
    IF NOT (p ->> 'optional')::boolean THEN
      RAISE EXCEPTION 'mirror_keyed: table of % does not exist', v_name;
    END IF;
    INSERT INTO pg_temp.mirror_keyed_decl (seq, sch, tbl, col, kind, norm, missing, spec)
      VALUES ((p ->> 'seq')::int, v_sch, v_tbl, v_col, p ->> 'kind', p -> 'normalise', true, p);
    RETURN;
  END IF;
  -- Ahead of the first query on the table.
  v_unsafe := pg_temp.mirror_keyed_unsafe_definition(v_src);
  IF v_unsafe IS NOT NULL THEN
    RAISE EXCEPTION 'mirror_keyed: table of %: % depends on code outside pg_catalog', v_name, v_unsafe;
  END IF;
  PERFORM pg_temp.mirror_adopt((SELECT relowner FROM pg_class WHERE oid = v_src));

  SELECT CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END,
         CASE WHEN t.typtype = 'd' THEN t.typtypmod ELSE a.atttypmod END
    INTO v_type, v_typmod
    FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
   WHERE a.attrelid = v_src AND a.attname = v_col AND a.attnum > 0 AND NOT a.attisdropped;
  IF v_type IS NULL THEN
    RAISE EXCEPTION 'mirror_keyed: % does not exist', v_name;
  END IF;
  IF v_type = 'uuid'::regtype THEN
    IF p ->> 'shape' <> 'uuid' THEN
      RAISE EXCEPTION 'mirror_keyed: % is a uuid column and needs shape "uuid"', v_name;
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM pg_type t WHERE t.oid = v_type
                      AND (t.oid IN ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype)
                           OR (t.typname = 'citext' AND pg_temp.mirror_keyed_vetted('pg_type', t.oid, t.typowner)))) THEN
    RAISE EXCEPTION 'mirror_keyed: % has a type that cannot hold a token', v_name;
  END IF;
  IF (SELECT typname FROM pg_type WHERE oid = v_type) = 'citext' AND NOT p -> 'normalise' ? 'lower' THEN
    RAISE EXCEPTION 'mirror_keyed: % is citext and needs "lower" in normalise', v_name;
  END IF;
  v_need := CASE p ->> 'shape' WHEN 'uuid' THEN 36 WHEN 'email' THEN (p ->> 'length')::int + 16 ELSE (p ->> 'length')::int END;
  -- The view casts to the column type, which would silently truncate a longer token.
  IF v_type IN ('varchar'::regtype, 'bpchar'::regtype) AND v_typmod >= 0 AND v_typmod - 4 < v_need THEN
    RAISE EXCEPTION 'mirror_keyed: % holds % characters but the token needs %', v_name, v_typmod - 4, v_need;
  END IF;

  -- A key column keeps its source collation so both sides order rows the same way.
  SELECT array_agg(a.attname::text ORDER BY u.ord), array_agg(format_type(a.atttypid, a.atttypmod) ORDER BY u.ord),
         array_agg(coalesce((SELECT format(' COLLATE %I.%I', n.nspname, c.collname) FROM pg_collation c
                               JOIN pg_namespace n ON n.oid = c.collnamespace WHERE c.oid = a.attcollation), '') ORDER BY u.ord)
    INTO v_keys, v_types, v_key_colls
    FROM pg_index i
    CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY u(num, ord)
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.num
   WHERE i.indrelid = v_src AND i.indisprimary AND u.ord <= i.indnkeyatts;
  IF v_keys IS NULL THEN
    RAISE EXCEPTION 'mirror_keyed: table of % has no primary key', v_name;
  END IF;
  -- Token tables store the primary key, so it must be a column the view shows as it is.
  SELECT a.attname::text INTO v_unshown FROM pg_attribute a
   WHERE a.attrelid = v_src AND a.attname = ANY (v_keys)
     AND (p -> 'declared' ? a.attname::text
          OR (NOT pg_temp.mirror_exempt_type(a.atttypid)
              AND NOT EXISTS (SELECT 1 FROM pg_temp.mirror_allow m
                               WHERE m.db = current_database() AND m.tbl = v_tbl AND m.col = a.attname
                                 AND coalesce(m.sch, 'public') = v_sch)))
   LIMIT 1;
  IF v_unshown IS NOT NULL THEN
    RAISE EXCEPTION 'mirror_keyed: %: primary key column % is not shown raw (keyed or unreviewed)', v_name, v_unshown;
  END IF;

  SELECT c.oid INTO v_rel FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = v_sch AND c.relname = v_tok;
  IF v_rel IS NULL THEN
    EXECUTE format('CREATE TABLE %I.%I (%s, token text NOT NULL, PRIMARY KEY (%s))', v_sch, v_tok,
      (SELECT string_agg(format('k%s %s%s', i, v_types[i], v_key_colls[i]), ', ' ORDER BY i)
         FROM generate_subscripts(v_keys, 1) i),
      (SELECT string_agg('k' || i, ', ' ORDER BY i) FROM generate_subscripts(v_keys, 1) i));
    v_rel := format('%I.%I', v_sch, v_tok)::regclass;
    -- Default privileges may have granted the new table.
    FOR g IN
      SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END AS who
        FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
       WHERE c.oid = v_rel AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON %I.%I FROM %s', v_sch, v_tok, g.who);
    END LOOP;
  ELSIF (SELECT relkind FROM pg_class WHERE oid = v_rel) <> 'r' OR NOT pg_temp.mirror_locked(v_rel) THEN
    RAISE EXCEPTION 'mirror_keyed: %.% exists and is not a locked token table', v_sch, v_tok;
  ELSE
    EXECUTE format('TRUNCATE %I.%I', v_sch, v_tok);
  END IF;
  IF NOT pg_temp.mirror_locked(v_rel) THEN
    RAISE EXCEPTION 'mirror_keyed: %.% is not locked down', v_sch, v_tok;
  END IF;

  INSERT INTO pg_temp.mirror_allow (db, tbl, col, sch)
    SELECT current_database(), v_tok, a.attname, v_sch FROM pg_attribute a
     WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped;
  INSERT INTO pg_temp.mirror_keyed_decl
    VALUES ((p ->> 'seq')::int, v_sch, v_tbl, v_col, p ->> 'kind', p -> 'normalise', false, v_tok, v_keys, v_types, p);
END;
$fn$;

-- COPY of the next p_limit rows of (hex of the normalised value, row key...) for one declared column,
-- in primary key order, starting after the last key already in the token table.
CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_export(p_seq int, p_limit int)
RETURNS SETOF text LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp SET row_security = off AS $fn$
DECLARE
  d pg_temp.mirror_keyed_decl;
  v_cols text;
  v_names text;
  v_desc text;
  v_after text := '';
  v_loaded boolean;
BEGIN
  SELECT * INTO d FROM pg_temp.mirror_keyed_decl WHERE seq = p_seq AND NOT missing;
  IF d.seq IS NULL THEN
    RETURN;
  END IF;
  SELECT string_agg(quote_ident(k), ', ' ORDER BY i), string_agg('k' || i, ', ' ORDER BY i),
         string_agg('k' || i || ' DESC', ', ' ORDER BY i)
    INTO v_cols, v_names, v_desc FROM unnest(d.keys) WITH ORDINALITY u(k, i);
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I)', d.sch, d.tok) INTO v_loaded;
  IF v_loaded THEN
    v_after := format(' AND (%s) > (SELECT %s FROM %I.%I ORDER BY %s LIMIT 1)', v_cols, v_names, d.sch, d.tok, v_desc);
  END IF;
  RETURN NEXT format('COPY (SELECT encode(convert_to(%s, ''UTF8''), ''hex''), %s FROM %s WHERE %I IS NOT NULL%s ORDER BY %s LIMIT %s) TO STDOUT',
    pg_temp.mirror_keyed_norm(quote_ident(d.col), d.norm), v_cols,
    pg_temp.mirror_keyed_source(d.sch, d.tbl)::regclass, d.col, v_after, v_cols, p_limit);
END;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed(p_schema text, p_table text, p_column text)
RETURNS text LANGUAGE plpgsql AS $fn$
DECLARE
  d pg_temp.mirror_keyed_decl;
  v_src oid;
BEGIN
  SELECT * INTO d FROM pg_temp.mirror_keyed_decl WHERE sch = p_schema AND tbl = p_table AND col = p_column;
  IF d.seq IS NULL THEN
    RAISE EXCEPTION 'mirror_keyed: %.%.% is not declared in the keyed config', p_schema, p_table, p_column;
  END IF;
  IF d.missing THEN
    RETURN 'NULL';
  END IF;
  v_src := pg_temp.mirror_keyed_source(p_schema, p_table);
  RETURN format('(SELECT mirror_k.token FROM %I.%I mirror_k WHERE %s)', p_schema, d.tok,
    pg_temp.mirror_keyed_on(d.keys, (SELECT quote_ident(relname) FROM pg_class WHERE oid = v_src)));
END;
$fn$;

-- Foreign keys and unique indexes on the source tables, against what the config declares.
CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_check_constraints()
RETURNS void LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp SET row_security = off AS $fn$
DECLARE
  f record;
  u record;
  v_raw_cols text;
  v_norm_cols text;
  v_from text;
  v_raw bigint;
  v_norm bigint;
BEGIN
  -- Partitioned parents cannot be declared; their partitions carry the same constraints.
  WITH decl AS (
    SELECT a.attrelid AS rel, a.attnum AS num, m.kind, m.spec, format('%s.%s.%s', m.sch, m.tbl, m.col) AS name
      FROM pg_temp.mirror_keyed_decl m
      JOIN pg_attribute a ON a.attrelid = pg_temp.mirror_keyed_source(m.sch, m.tbl) AND a.attname = m.col
     WHERE NOT m.missing
  ), pairs AS (
    SELECT c.conrelid AS rel, k.num, c.confrelid AS other_rel, k.other_num
      FROM pg_constraint c CROSS JOIN LATERAL unnest(c.conkey, c.confkey) k(num, other_num)
     WHERE c.contype = 'f'
       AND NOT EXISTS (SELECT 1 FROM pg_class p WHERE p.oid IN (c.conrelid, c.confrelid) AND p.relkind = 'p')
  ), sides AS (
    SELECT rel, num, other_rel, other_num FROM pairs
    UNION ALL SELECT other_rel, other_num, rel, num FROM pairs
  )
  SELECT d.name, d.spec ? 'noJoins' AS no_joins, o.kind AS other_kind, s.other_rel::regclass AS other_tbl, a.attname AS other_col
    INTO f
    FROM sides s
    JOIN decl d ON d.rel = s.rel AND d.num = s.num
    LEFT JOIN decl o ON o.rel = s.other_rel AND o.num = s.other_num
    JOIN pg_attribute a ON a.attrelid = s.other_rel AND a.attnum = s.other_num
   WHERE d.spec ? 'noJoins' OR o.kind IS DISTINCT FROM d.kind
   ORDER BY d.name, 4, 5 LIMIT 1;
  IF f.no_joins THEN
    RAISE EXCEPTION 'mirror_keyed: % declares "noJoins" but is in a foreign key', f.name;
  ELSIF f.name IS NOT NULL THEN
    RAISE EXCEPTION 'mirror_keyed: %: foreign key to or from %.%, which is %', f.name, f.other_tbl, f.other_col,
      CASE WHEN f.other_kind IS NULL THEN 'not declared' ELSE 'of another kind' END;
  END IF;

  FOR u IN
    SELECT i.indexrelid, i.indrelid, i.indnkeyatts, pg_get_expr(i.indpred, i.indrelid) AS pred,
           min(format('%s.%s.%s', m.sch, m.tbl, m.col)) AS name
      FROM pg_temp.mirror_keyed_decl m
      JOIN pg_attribute a ON a.attrelid = pg_temp.mirror_keyed_source(m.sch, m.tbl) AND a.attname = m.col
      JOIN pg_index i ON i.indrelid = a.attrelid AND i.indisunique
       AND EXISTS (SELECT 1 FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(num, ord)
                    WHERE k.num = a.attnum AND k.ord <= i.indnkeyatts)
     WHERE NOT m.missing
     GROUP BY 1, 2, 3, 4
  LOOP
    SELECT string_agg(CASE WHEN m.col IS NULL THEN pg_get_indexdef(u.indexrelid, n, true)
                           ELSE format('(%I)::text COLLATE "C"', m.col) END, ', ' ORDER BY n),
           string_agg(CASE WHEN m.col IS NULL THEN pg_get_indexdef(u.indexrelid, n, true)
                           ELSE pg_temp.mirror_keyed_norm(quote_ident(m.col), m.norm) || ' COLLATE "C"' END, ', ' ORDER BY n)
      INTO v_raw_cols, v_norm_cols
      FROM generate_series(1, u.indnkeyatts) n
      JOIN pg_index i ON i.indexrelid = u.indexrelid
      LEFT JOIN pg_attribute a ON a.attrelid = u.indrelid AND a.attnum = i.indkey[n - 1]
      LEFT JOIN pg_temp.mirror_keyed_decl m
        ON NOT m.missing AND m.col = a.attname AND pg_temp.mirror_keyed_source(m.sch, m.tbl) = u.indrelid;
    v_from := format('%s WHERE %s', u.indrelid::regclass, coalesce(u.pred, 'true'));
    EXECUTE format('SELECT count(*) FROM (SELECT DISTINCT %s FROM %s) x', v_raw_cols, v_from) INTO v_raw;
    EXECUTE format('SELECT count(*) FROM (SELECT DISTINCT %s FROM %s) x', v_norm_cols, v_from) INTO v_norm;
    IF v_norm < v_raw THEN
      RAISE EXCEPTION 'mirror_keyed: %: a unique index holds % distinct value(s), % after normalisation', u.name, v_raw, v_norm;
    END IF;
  END LOOP;
END;
$fn$;

-- Messages carry counts only, never values.
CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_verify()
RETURNS void LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp SET row_security = off AS $fn$
DECLARE
  d record;
  k record;
  v_view regclass;
  v_real regclass;
  v_join text;
  v_bad bigint;
  v_pairs text[];
  v_raw bigint;
  v_tok bigint;
  v_both bigint;
  j record;
  v_side text;
  v_rels text[];
  v_norm jsonb;
  v_counts bigint[];
  v_name text;
  v_exact bigint;
BEGIN
  -- The scrub file runs after the token tables are created, so their locks are checked again.
  FOR d IN SELECT * FROM pg_temp.mirror_keyed_decl WHERE NOT missing LOOP
    IF NOT pg_temp.mirror_locked(format('%I.%I', d.sch, d.tok)::regclass) THEN
      RAISE EXCEPTION 'mirror_keyed: %.% is not locked down', d.sch, d.tok;
    END IF;
  END LOOP;

  -- A job compares these lines across databases; their wording is part of the contract.
  FOR k IN
    SELECT * FROM (
      SELECT DISTINCT kind, spec ->> 'shape' AS shape, spec ->> 'length' AS len,
             coalesce((SELECT string_agg(s, ',' ORDER BY o) FROM jsonb_array_elements_text(norm) WITH ORDINALITY e(s, o)), 'none') AS steps
        FROM pg_temp.mirror_keyed_decl) x
     ORDER BY kind COLLATE "C"
  LOOP
    RAISE NOTICE 'mirror_keyed: form database=% kind=% normalise=% shape=% length=%',
      current_database(), k.kind, k.steps, k.shape, k.len;
  END LOOP;
  FOR k IN
    SELECT m.sch, m.tbl, m.col, m.kind, m.missing, x ->> 'database' AS other_db, x ->> 'column' AS other_col
      FROM pg_temp.mirror_keyed_decl m, jsonb_array_elements(m.spec -> 'crossDatabase') x
     ORDER BY m.seq
  LOOP
    IF k.other_db = current_database() THEN
      RAISE EXCEPTION 'mirror_keyed: %.%.%: "crossDatabase" names this database; use "joins"', k.sch, k.tbl, k.col;
    END IF;
    RAISE NOTICE 'mirror_keyed: cross-database join database=% column=%.%.% kind=% other-database=% other-column=% present=%',
      current_database(), k.sch, k.tbl, k.col, k.kind, k.other_db, k.other_col, NOT k.missing;
  END LOOP;
  PERFORM pg_temp.mirror_keyed_check_constraints();

  FOR d IN SELECT * FROM pg_temp.mirror_keyed_decl WHERE NOT missing ORDER BY seq LOOP
    v_view := to_regclass(format('%I.%I', d.sch, d.tbl));
    v_real := to_regclass(format('%I.%I', d.sch, d.tbl || '_real'));
    IF v_real IS NULL OR NOT EXISTS (SELECT 1 FROM pg_temp.mirror_created c WHERE c.oid = v_view) THEN
      RAISE EXCEPTION 'mirror_keyed: %.% is declared but its table was not scrubbed', d.sch, d.tbl;
    END IF;
    -- The scrub file may override a key column that the column type alone let through.
    IF string_to_array(substring(obj_description(v_view, 'pg_class') FROM '^mirror-scrub:(.*)$'), ',') && d.keys THEN
      RAISE EXCEPTION 'mirror_keyed: %.%: a primary key column is not shown raw (overridden by the scrub file)', d.sch, d.tbl;
    END IF;
    v_join := format('%s r LEFT JOIN %I.%I mirror_k ON %s', v_real, d.sch, d.tok, pg_temp.mirror_keyed_on(d.keys, 'r'));

    EXECUTE format('SELECT count(*) FROM %s WHERE r.%I IS NOT NULL AND mirror_k.token IS NULL', v_join, d.col) INTO v_bad;
    IF v_bad > 0 THEN
      RAISE EXCEPTION 'mirror_keyed: %.%.%: % row(s) have no token', d.sch, d.tbl, d.col, v_bad;
    END IF;

    EXECUTE format(
      'WITH shown AS (SELECT %1$I::text AS t FROM %2$s), want AS (SELECT mirror_k.token AS t FROM %3$s)
       SELECT count(*) FROM ((SELECT t FROM shown EXCEPT ALL SELECT t FROM want)
                             UNION ALL (SELECT t FROM want EXCEPT ALL SELECT t FROM shown)) x',
      d.col, v_view, v_join) INTO v_bad;
    IF v_bad > 0 THEN
      RAISE EXCEPTION 'mirror_keyed: %.%.% does not show its tokens (% difference(s)); override it with pg_temp.mirror_keyed()',
        d.sch, d.tbl, d.col, v_bad;
    END IF;
  END LOOP;

  -- A 1:1 value/token mapping over all columns of a kind preserves every distinct and join count among them.
  FOR k IN SELECT DISTINCT kind FROM pg_temp.mirror_keyed_decl WHERE NOT missing LOOP
    v_pairs := '{}';
    FOR d IN SELECT * FROM pg_temp.mirror_keyed_decl WHERE NOT missing AND kind = k.kind LOOP
      v_pairs := v_pairs || format('SELECT %s AS raw, mirror_k.token AS tok FROM %s r JOIN %I.%I mirror_k ON %s WHERE r.%I IS NOT NULL',
        pg_temp.mirror_keyed_norm('r.' || quote_ident(d.col), d.norm),
        to_regclass(format('%I.%I', d.sch, d.tbl || '_real')), d.sch, d.tok, pg_temp.mirror_keyed_on(d.keys, 'r'), d.col);
    END LOOP;
    EXECUTE format(
      'SELECT count(DISTINCT raw COLLATE "C"), count(DISTINCT tok COLLATE "C"), count(DISTINCT (raw COLLATE "C", tok COLLATE "C")) FROM (%s) x',
      array_to_string(v_pairs, ' UNION ALL ')) INTO v_raw, v_tok, v_both;
    IF v_raw <> v_tok OR v_raw <> v_both THEN
      RAISE EXCEPTION 'mirror_keyed: kind %: % distinct value(s), % distinct token(s), % pair(s); not 1:1', k.kind, v_raw, v_tok, v_both;
    END IF;
    RAISE NOTICE 'mirror_keyed: kind %: % distinct value(s), 1:1', k.kind, v_raw;
  END LOOP;

  -- Pairs matched by each declared join: on the source tables before, on what readers see after.
  FOR j IN SELECT * FROM pg_temp.mirror_keyed_join_decl ORDER BY seq LOOP
    v_name := format('%s.%s.%s = %s.%s.%s', j.spec #>> '{left,schema}', j.spec #>> '{left,table}', j.spec #>> '{left,column}',
      j.spec #>> '{right,schema}', j.spec #>> '{right,table}', j.spec #>> '{right,column}');
    IF EXISTS (SELECT 1 FROM pg_temp.mirror_keyed_decl m, unnest(ARRAY['left', 'right']) s
                WHERE m.missing AND m.sch = j.spec -> s ->> 'schema' AND m.tbl = j.spec -> s ->> 'table') THEN
      RAISE NOTICE 'mirror_keyed: join %: skipped, an optional table is absent', v_name;
      CONTINUE;
    END IF;
    SELECT coalesce(jsonb_agg(DISTINCT step), '[]') INTO v_norm
      FROM pg_temp.mirror_keyed_decl m, jsonb_array_elements_text(m.norm) step, unnest(ARRAY['left', 'right']) s
     WHERE m.sch = j.spec -> s ->> 'schema' AND m.tbl = j.spec -> s ->> 'table' AND m.col = j.spec -> s ->> 'column';
    v_counts := '{}';
    FOREACH v_side IN ARRAY ARRAY['before', 'after'] LOOP
      IF v_side = 'before' AND EXISTS (SELECT 1 FROM unnest(ARRAY['left', 'right']) s
           WHERE pg_temp.mirror_keyed_source(j.spec -> s ->> 'schema', j.spec -> s ->> 'table') IS NULL) THEN
        RAISE EXCEPTION 'mirror_keyed: join %: a table does not exist', v_name;
      END IF;
      SELECT array_agg(format('SELECT %s COLLATE "C" AS v, count(*) AS n FROM %s WHERE %I IS NOT NULL GROUP BY 1',
               CASE WHEN v_side = 'before' THEN pg_temp.mirror_keyed_norm(quote_ident(j.spec -> s ->> 'column'), v_norm)
                    ELSE format('(%I)::text', j.spec -> s ->> 'column') END,
               CASE WHEN v_side = 'before'
                    THEN pg_temp.mirror_keyed_source(j.spec -> s ->> 'schema', j.spec -> s ->> 'table')::regclass::text
                    ELSE format('%I.%I', j.spec -> s ->> 'schema', j.spec -> s ->> 'table') END,
               j.spec -> s ->> 'column') ORDER BY i)
        INTO v_rels FROM unnest(ARRAY['left', 'right']) WITH ORDINALITY u(s, i);
      EXECUTE format('SELECT coalesce(sum(a.n * b.n), 0)::bigint FROM (%s) a JOIN (%s) b USING (v)', v_rels[1], v_rels[2])
        INTO v_bad;
      v_counts := v_counts || v_bad;
    END LOOP;
    EXECUTE format('SELECT count(*) FROM %s a JOIN %s b ON (a.%I)::text COLLATE "C" = (b.%I)::text COLLATE "C"',
      pg_temp.mirror_keyed_source(j.spec #>> '{left,schema}', j.spec #>> '{left,table}')::regclass,
      pg_temp.mirror_keyed_source(j.spec #>> '{right,schema}', j.spec #>> '{right,table}')::regclass,
      j.spec #>> '{left,column}', j.spec #>> '{right,column}') INTO v_exact;
    IF v_counts[1] <> v_counts[2] THEN
      RAISE EXCEPTION 'mirror_keyed: join %: % pair(s) before, % after, % raw pair(s)', v_name, v_counts[1], v_counts[2], v_exact;
    END IF;
    RAISE NOTICE 'mirror_keyed: join %: % pair(s) before, % after, % raw pair(s)', v_name, v_counts[1], v_counts[2], v_exact;
  END LOOP;
END;
$fn$;

CREATE OR REPLACE FUNCTION pg_temp.mirror_keyed_prune()
RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE
  d record;
BEGIN
  FOR d IN SELECT * FROM pg_temp.mirror_keyed_decl WHERE NOT missing LOOP
    IF pg_temp.mirror_keyed_source(d.sch, d.tbl) IS NULL THEN
      EXECUTE format('DROP TABLE IF EXISTS %I.%I', d.sch, d.tok);
    END IF;
  END LOOP;
END;
$fn$;
