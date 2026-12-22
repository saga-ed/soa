-- keyed-drop.sql — removes keyed token tables from a COPY of a scrubbed database, after its views have
-- been turned into tables: psql -v ON_ERROR_STOP=1 -d <copy> -f sql/keyed-drop.sql
-- Never CASCADE: while a view still reads a token table this raises and drops nothing.
DO $$
DECLARE
  t record;
  n int := 0;
BEGIN
  FOR t IN
    SELECT ns.nspname, c.relname FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
     WHERE c.relkind = 'r' AND c.relname ~ '^mirror_keyed_[0-9a-f]{24}$'
  LOOP
    EXECUTE format('DROP TABLE %I.%I RESTRICT', t.nspname, t.relname);
    n := n + 1;
  END LOOP;
  RAISE NOTICE 'keyed-drop: % token table(s) dropped', n;
END
$$;
