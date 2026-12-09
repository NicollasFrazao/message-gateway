import { z } from 'zod';

/** PgBouncer of the local docker compose, in transaction mode: the pooled path of the API and the worker. */
const DEFAULT_DATABASE_URL = 'postgres://gateway:gateway@localhost:6432/gateway';
/** PostgreSQL of the local docker compose, reached directly, as the migration runner's session lock needs. */
const DEFAULT_MIGRATION_DATABASE_URL = 'postgres://gateway:gateway@localhost:5432/gateway';
/** Connections one API replica opens at most. */
const DEFAULT_API_DATABASE_POOL_SIZE = 10;
/** Connections one worker opens at most: the maintenance lock, the maintenance work and the heartbeat. */
const DEFAULT_WORKER_DATABASE_POOL_SIZE = 3;
/**
 * The fewest connections a worker may open: maintenance holds one for its lock for the whole run and
 * works on another, so a single connection would wait for itself.
 */
const MIN_WORKER_DATABASE_POOL_SIZE = 2;
const DEFAULT_PORT = 3000;
const MAX_PORT = 65_535;
const DEFAULT_API_KEY_CACHE_TTL_SECONDS = 30;
const DEFAULT_REDIS_URL = 'redis://localhost:6379';
/** Requests a second one client IP may make to the authenticated routes, sustained. */
const DEFAULT_IP_RATE_LIMIT_PER_SECOND = 20;
/** The most requests one client IP may make to the authenticated routes at once. */
const DEFAULT_IP_RATE_LIMIT_BURST = 40;
/** How old, in seconds, the oldest due outbox row may get before submissions are refused. */
const DEFAULT_MAX_QUEUE_LAG_SECONDS = 60;
/** How many months of messages are kept, the current month included. */
const DEFAULT_MESSAGE_RETENTION_MONTHS = 6;
const UNIX_SOCKET_PROTOCOL = 'unix:';
const REDIS_DATABASE_PARAMETER = 'db';

/** The log levels Fastify's logger (pino) accepts, from the most to the least verbose. */
const LOG_LEVELS = [
  'trace',
  'debug',
  'info',
  'warn',
  'error',
  'fatal',
  'silent',
] as const;

/** Maps an empty variable to "not set", so `PORT=` falls back to the default instead of failing. */
const unsetWhenEmpty = (value: unknown): unknown => (value === '' ? undefined : value);

/** A boolean variable: `true` or `false` (also `1`/`0`, `yes`/`no`, `on`/`off`), `false` when unset. */
const flag = z.preprocess(
  unsetWhenEmpty,
  z.stringbool().default(false),
);

/** Builds an integer variable of at least `min`, with its default. */
const integerAtLeast = (
  min: number,
  fallback: number,
) => z.preprocess(
  unsetWhenEmpty,
  z.coerce.number().int().min(min).default(fallback),
);

/** Builds a positive integer variable, with its default. */
const positiveInteger = (fallback: number) => integerAtLeast(
  1,
  fallback,
);

/** A PostgreSQL URL variable, `undefined` when unset. */
const postgresUrl = z.preprocess(
  unsetWhenEmpty,
  z.url({ protocol: /^postgres(ql)?$/ }).optional(),
);

/**
 * Where Redis listens: a `redis://` or `rediss://` URL, which the client reads as it is, or a Unix
 * socket and the database index to select on it.
 */
type RedisConnection =
  | { readonly url: string }
  | {
    readonly path: string;
    readonly db: number;
  };

/**
 * Reads a `unix:///path[?db=N]` URL into its socket path and database index (0 when left out), or
 * keeps any other URL whole.
 *
 * @remarks
 * The client reads `redis://` and `rediss://` URLs itself, but not `unix://`, so only the socket form
 * is taken apart here. A socket URL with a host (`unix://host/path`) is refused: the host would be
 * silently ignored.
 */
function parseRedisUrl(
  value: string,
  context: z.RefinementCtx,
): RedisConnection {
  const url = new URL(value);

  if (url.protocol !== UNIX_SOCKET_PROTOCOL) {
    return { url: value };
  }

  const db = url.searchParams.get(REDIS_DATABASE_PARAMETER) ?? '0';

  if (
    url.host !== ''
    || url.pathname === ''
    || url.pathname === '/'
  ) {
    context.addIssue({
      code: 'custom',
      message: 'a Unix socket URL is unix:///absolute/path, with no host',
    });
  }

  if (!/^\d+$/.test(db)) {
    context.addIssue({
      code: 'custom',
      message: 'the db of a Unix socket URL is an integer of 0 or more',
    });
  }

  return {
    path: decodeURIComponent(url.pathname),
    db: Number(db),
  };
}

const schema = z.object({
  DATABASE_URL: postgresUrl,
  MIGRATION_DATABASE_URL: postgresUrl,
  API_DATABASE_POOL_SIZE: positiveInteger(DEFAULT_API_DATABASE_POOL_SIZE),
  WORKER_DATABASE_POOL_SIZE: integerAtLeast(
    MIN_WORKER_DATABASE_POOL_SIZE,
    DEFAULT_WORKER_DATABASE_POOL_SIZE,
  ),
  PORT: z.preprocess(
    unsetWhenEmpty,
    z.coerce.number().int().min(1).max(MAX_PORT).default(DEFAULT_PORT),
  ),
  LOG_LEVEL: z.preprocess(
    unsetWhenEmpty,
    z.enum(LOG_LEVELS).default('info'),
  ),
  API_KEY_CACHE_TTL_SECONDS: z.preprocess(
    unsetWhenEmpty,
    z.coerce.number().int().min(0).default(DEFAULT_API_KEY_CACHE_TTL_SECONDS),
  ),
  REDIS_URL: z.preprocess(
    unsetWhenEmpty,
    z.url({ protocol: /^(rediss?|unix)$/ }).default(DEFAULT_REDIS_URL).transform(parseRedisUrl),
  ),
  RATE_LIMIT_FAIL_CLOSED: flag,
  IP_RATE_LIMIT_PER_SECOND: positiveInteger(DEFAULT_IP_RATE_LIMIT_PER_SECOND),
  IP_RATE_LIMIT_BURST: positiveInteger(DEFAULT_IP_RATE_LIMIT_BURST),
  TRUST_PROXY: flag,
  MAX_QUEUE_LAG_SECONDS: positiveInteger(DEFAULT_MAX_QUEUE_LAG_SECONDS),
  MESSAGE_RETENTION_MONTHS: positiveInteger(DEFAULT_MESSAGE_RETENTION_MONTHS),
}).refine(
  (env) => env.IP_RATE_LIMIT_BURST >= env.IP_RATE_LIMIT_PER_SECOND,
  {
    error: 'is at least IP_RATE_LIMIT_PER_SECOND',
    path: ['IP_RATE_LIMIT_BURST'],
  },
);

/** A level the logger accepts. */
type LogLevel = typeof LOG_LEVELS[number];

/** Runtime settings, read from the environment. */
export interface Config {
  /**
   * Where the API, the worker, maintenance and `account:create` connect: PgBouncer in transaction
   * mode in the docker compose, or PostgreSQL itself.
   */
  databaseUrl: string;
  /**
   * Where `npm run migrate` connects: PostgreSQL directly, never PgBouncer in transaction mode, as
   * the runner holds a session advisory lock. `MIGRATION_DATABASE_URL`, else `DATABASE_URL` when that
   * is set, else the docker compose PostgreSQL.
   */
  migrationDatabaseUrl: string;
  /** The most connections one API replica opens. */
  apiDatabasePoolSize: number;
  /** The most connections one worker opens; at least two, as maintenance holds one for its lock. */
  workerDatabasePoolSize: number;
  port: number;
  logLevel: LogLevel;
  /** How long an API key lookup, found or not, is reused; 0 turns the cache off. */
  apiKeyCacheTtlSeconds: number;
  /** The Redis that holds the rate limit buckets. */
  redis: RedisConnection;
  /** Whether a request is refused with a 503, rather than let through, while the rate limiter is unavailable. */
  rateLimitFailClosed: boolean;
  /** The token bucket of each client IP on the authenticated routes, checked before the API key. */
  ipRateLimit: {
    readonly perSecond: number;
    readonly burst: number;
  };
  /**
   * Whether the client IP is read from `X-Forwarded-For`, set by a proxy in front, rather than from
   * the socket; turn it on only behind a proxy that overwrites the header.
   */
  trustProxy: boolean;
  /**
   * How old, in seconds, the oldest due outbox row may get before `POST` routes under `/v1/` answer
   * 503 `queue_lagging`.
   */
  maxQueueLagSeconds: number;
  /**
   * How many months of messages and their events are kept, the current month included; older monthly
   * partitions are dropped by maintenance.
   */
  messageRetentionMonths: number;
}

/**
 * Reads and validates the settings in `env`, falling back to the local docker compose defaults.
 *
 * @remarks
 * The only place that reads the environment. The composition roots call it once at startup, so a
 * bad value stops the process before it accepts work.
 *
 * @throws {@link Error} Naming every invalid variable when one does not parse.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);

  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);

    throw new Error(`invalid configuration: ${problems.join('; ')}`);
  }

  const databaseUrl = parsed.data.DATABASE_URL;

  return {
    databaseUrl: databaseUrl ?? DEFAULT_DATABASE_URL,
    migrationDatabaseUrl: parsed.data.MIGRATION_DATABASE_URL ?? databaseUrl ?? DEFAULT_MIGRATION_DATABASE_URL,
    apiDatabasePoolSize: parsed.data.API_DATABASE_POOL_SIZE,
    workerDatabasePoolSize: parsed.data.WORKER_DATABASE_POOL_SIZE,
    port: parsed.data.PORT,
    logLevel: parsed.data.LOG_LEVEL,
    apiKeyCacheTtlSeconds: parsed.data.API_KEY_CACHE_TTL_SECONDS,
    redis: parsed.data.REDIS_URL,
    rateLimitFailClosed: parsed.data.RATE_LIMIT_FAIL_CLOSED,
    ipRateLimit: {
      perSecond: parsed.data.IP_RATE_LIMIT_PER_SECOND,
      burst: parsed.data.IP_RATE_LIMIT_BURST,
    },
    trustProxy: parsed.data.TRUST_PROXY,
    maxQueueLagSeconds: parsed.data.MAX_QUEUE_LAG_SECONDS,
    messageRetentionMonths: parsed.data.MESSAGE_RETENTION_MONTHS,
  };
}
