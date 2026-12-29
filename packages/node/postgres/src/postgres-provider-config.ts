import { z } from 'zod';
import { MAX_QUERY_TIMEOUT_MS } from './query-timeout-client.js';

/**
 * TLS options for a static {@link PostgresProviderConfig}. JSON-friendly
 * (PEM strings, not Buffers) since this path is parsed from a Secrets
 * Manager payload. Mirrors {@link PostgresSslConfig} from the loader so
 * both config shapes can pin a CA bundle (e.g. the Amazon RDS roots).
 */
export const PostgresSslSchema = z.object({
  ca: z.string().optional(),
  rejectUnauthorized: z.boolean().optional(),
  cert: z.string().optional(),
  key: z.string().optional(),
  servername: z.string().optional(),
});

/**
 * Config schema for {@link PostgresProvider}.
 *
 * Matches the secret payload written by ``saga-provision-credentials``
 * for the postgres engine: `{username, password, host, port, database, engine}`.
 * The `engine` discriminator lets a shared secret store distinguish
 * engine types when consumers fetch by ARN.
 *
 * Pool tuning fields are provider-side knobs that don't belong in the
 * Secrets Manager payload — they're set per-consumer and default to
 * conservative values suitable for a typical API service.
 */
export const PostgresProviderSchema = z.object({
  configType: z.literal('POSTGRES').default('POSTGRES'),
  instanceName: z.string().min(1),

  // Connection target — matches the SM payload shape from
  // saga-provision-credentials: {username, password, host, port, database}.
  host: z.string().min(1),
  port: z.number().int().positive().default(5432),
  database: z.string().min(1),
  username: z.string().min(1),
  password: z.string().min(1),

  // TLS: `true`/`false` toggle, or a CA-pinning object (see
  // PostgresSslSchema) when the server cert chains to a root outside
  // Node's default trust store. Required for managed RDS / RDS Proxy;
  // dev db-host containers can leave this off.
  ssl: z.union([z.boolean(), PostgresSslSchema]).default(false),

  // Optional pool tuning. Sensible defaults for an API service.
  poolSize: z.number().int().positive().default(10),
  idleTimeoutMs: z.number().int().nonnegative().default(30_000),
  connectionTimeoutMs: z.number().int().positive().default(10_000),

  // Per-connection session-level timeouts. 0 disables.
  // Default 0 (disabled) — services that want statement deadlines
  // should set these explicitly.
  statementTimeoutMs: z.number().int().nonnegative().default(0),
  lockTimeoutMs: z.number().int().nonnegative().default(0),

  // Client-side deadline per query for lost connections; 0 is off. When it passes, the connection is
  // closed, but the statement may still finish, so the outcome of a write is unknown. Not timed:
  // streams, cursors, and a query sent before one has fully ended (its `end` handler included); if
  // that query hangs, those queued behind it are not timed either. Do not combine with pg's own
  // query_timeout. When on, a connection error between queries is not raised; the next query on
  // that client fails with "not queryable".
  // Set it above the pool's longest query, and only in the server's entry point, not in setup code
  // shared with migrations, exports or backfills.
  queryTimeoutMs: z.number().int().nonnegative().max(MAX_QUERY_TIMEOUT_MS).default(0),

  // Reap connections left `idle in transaction` past this many ms (gh-186). Off by
  // default: on RDS the guard is a per-role server-side GUC, and a client SET pins
  // RDS Proxy (hipponot/iac#850). Set >0 only for a DB without the server-side GUC.
  idleInTransactionSessionTimeoutMs: z.number().int().nonnegative().default(0),
});

export type PostgresProviderConfig = z.infer<typeof PostgresProviderSchema>;
