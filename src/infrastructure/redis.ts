import { Redis, type RedisOptions } from 'ioredis';

/** How long the client waits for a connection to open before it counts as failed. */
const CONNECT_TIMEOUT_MS = 1000;

/** How long a command may wait for its reply before it fails, so a hung Redis never holds a request. */
const COMMAND_TIMEOUT_MS = 500;

/** How many reconnections a command waits through before it fails. */
const MAX_RETRIES_PER_REQUEST = 1;

/** The delay before the first reconnection; the next ones wait a multiple of it. */
const RECONNECT_STEP_MS = 50;

/** The longest wait between two reconnections, which also bounds how long a command waits for one. */
const MAX_RECONNECT_DELAY_MS = 500;

/** Where Redis listens: a `redis://` or `rediss://` URL, or a Unix socket and a database index. */
type RedisConnection =
  | { readonly url: string }
  | {
    readonly path: string;
    readonly db: number;
  };

/**
 * Opens a client on `connection`, set to fail fast rather than wait for Redis.
 *
 * @remarks
 * The rate limits run on the request path and fail open (ADR 0006), so a Redis that is down or hung
 * must cost a request a few hundred milliseconds, not seconds: a command waits through one
 * reconnection at most, for at most {@link MAX_RECONNECT_DELAY_MS}, and for its reply at most
 * {@link COMMAND_TIMEOUT_MS}. The client keeps reconnecting in the background, so it recovers on its
 * own when Redis is back. Connection errors are logged, never thrown at the process.
 *
 * @param connection - The `redis` setting of the configuration.
 */
export function createRedis(connection: RedisConnection): Redis {
  const options = {
    connectTimeout: CONNECT_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: MAX_RETRIES_PER_REQUEST,
    retryStrategy: (attempts) => Math.min(
      attempts * RECONNECT_STEP_MS,
      MAX_RECONNECT_DELAY_MS,
    ),
  } satisfies RedisOptions;

  const redis = 'url' in connection
    ? new Redis(
        connection.url,
        options,
      )
    : new Redis({
        ...options,
        path: connection.path,
        db: connection.db,
      });

  // Without a listener, ioredis reports every failed reconnection as an
  // unhandled error event; the commands that fail meanwhile reject on their own.
  redis.on(
    'error',
    (error: unknown) => {
      console.error(
        'redis connection error',
        error,
      );
    },
  );

  return redis;
}

/**
 * Resolves when Redis answers a `PING`, and rejects otherwise.
 *
 * @throws Whatever `ioredis` throws when Redis cannot be reached.
 */
export async function pingRedis(redis: Redis): Promise<void> {
  await redis.ping();
}
