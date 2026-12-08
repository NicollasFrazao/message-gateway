import { z } from 'zod';

const DEFAULT_DATABASE_URL = 'postgres://gateway:gateway@localhost:5432/gateway';
const DEFAULT_PORT = 3000;
const MAX_PORT = 65_535;
const DEFAULT_API_KEY_CACHE_TTL_SECONDS = 30;
const DEFAULT_REDIS_URL = 'redis://localhost:6379';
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

/** An empty variable means "not set", so `PORT=` falls back to the default instead of failing. */
const unsetWhenEmpty = (value: unknown): unknown => (value === '' ? undefined : value);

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
  DATABASE_URL: z.preprocess(
    unsetWhenEmpty,
    z.url({ protocol: /^postgres(ql)?$/ }).default(DEFAULT_DATABASE_URL),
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
});

/** A level the logger accepts. */
type LogLevel = typeof LOG_LEVELS[number];

/** Runtime settings, read from the environment. */
export interface Config {
  databaseUrl: string;
  port: number;
  logLevel: LogLevel;
  /** How long an API key lookup, found or not, is reused; 0 turns the cache off. */
  apiKeyCacheTtlSeconds: number;
  /** The Redis that holds the rate limit buckets. */
  redis: RedisConnection;
}

/**
 * Reads and validates the settings in `env`, falling back to the local docker compose defaults.
 *
 * @remarks
 * The only place that reads the environment. The composition roots call it once at startup, so a
 * bad value stops the process before it accepts work.
 *
 * @throws {@link Error} naming every invalid variable when one does not parse.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);

  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);

    throw new Error(`invalid configuration: ${problems.join('; ')}`);
  }

  return {
    databaseUrl: parsed.data.DATABASE_URL,
    port: parsed.data.PORT,
    logLevel: parsed.data.LOG_LEVEL,
    apiKeyCacheTtlSeconds: parsed.data.API_KEY_CACHE_TTL_SECONDS,
    redis: parsed.data.REDIS_URL,
  };
}
