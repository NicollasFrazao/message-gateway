import { z } from 'zod';
import { CHANNELS, type Channel } from './domain/channel.js';
import type { CircuitBreakerSettings } from './domain/circuit-breaker.js';
import { InvalidRoutePlanError } from './domain/errors.js';
import type { RetryPolicy } from './domain/retry-policy.js';
import { createRoutePlan, type RoutePlan } from './domain/routing.js';
import type { LatencyDistribution } from './infrastructure/providers/simulated-provider.js';

/** PgBouncer of the local docker compose, in transaction mode: the pooled path of the API and the worker. */
const DEFAULT_DATABASE_URL = 'postgres://gateway:gateway@localhost:6432/gateway';
/** PostgreSQL of the local docker compose, reached directly, as the migration runner's session lock needs. */
const DEFAULT_MIGRATION_DATABASE_URL = 'postgres://gateway:gateway@localhost:5432/gateway';
/** Connections one API replica opens at most. */
const DEFAULT_API_DATABASE_POOL_SIZE = 10;
/**
 * Connections one worker opens at most: the maintenance lock, the maintenance work, and one each for
 * the outbox drain and the webhook dispatcher, which the heartbeat shares.
 */
const DEFAULT_WORKER_DATABASE_POOL_SIZE = 4;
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
/** How long after it is due a message may still be sent: a day. */
const DEFAULT_MESSAGE_TTL_SECONDS = 86_400;
/** The cap on the delay before the first retry, in milliseconds. */
const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
/** The cap on any retry delay, in milliseconds: five minutes. */
const DEFAULT_RETRY_MAX_DELAY_MS = 300_000;
/** The most attempts a message gets, the first one included. */
const DEFAULT_RETRY_MAX_ATTEMPTS = 5;
/** The deliveries one worker handles at once, whatever their provider. */
const DEFAULT_WORKER_MAX_IN_FLIGHT = 16;
/** How many failed calls within the window open a provider's breaker. */
const DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD = 5;
/** How far back, in milliseconds, the failures that open a breaker are counted: thirty seconds. */
const DEFAULT_CIRCUIT_BREAKER_WINDOW_MS = 30_000;
/** How long, in milliseconds, an open breaker refuses calls before it lets a probe through: thirty seconds. */
const DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS = 30_000;
/** How far, in seconds, a provider callback's timestamp may be from now, in either direction: five minutes. */
const DEFAULT_CALLBACK_TIMESTAMP_TOLERANCE_SECONDS = 300;
/** The shortest provider callback secret: 32 characters, so a guessable one is refused at startup. */
const MIN_CALLBACK_SECRET_LENGTH = 32;
/** How long a stopping worker waits for the deliveries in flight before it releases their rows. */
const DEFAULT_WORKER_SHUTDOWN_DEADLINE_MS = 10_000;
/** The most a webhook post may take, from connecting to the response's status line, in milliseconds. */
const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
/** The most attempts a webhook delivery gets, the first one included. */
const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 10;
/** The cap on the delay before the first retry of a webhook delivery, in milliseconds. */
const DEFAULT_WEBHOOK_RETRY_BASE_DELAY_MS = 1000;
/** The cap on any retry delay of a webhook delivery, in milliseconds: an hour. */
const DEFAULT_WEBHOOK_RETRY_MAX_DELAY_MS = 3_600_000;
/** The webhook posts one worker has in flight at once. */
const DEFAULT_WEBHOOK_MAX_IN_FLIGHT = 16;

/** The simulated providers when `PROVIDERS` is unset, two per channel, with the channel each one delivers. */
const DEFAULT_PROVIDERS: Readonly<Record<string, Channel>> = {
  email_primary: 'email',
  email_backup: 'email',
  sms_primary: 'sms',
  sms_backup: 'sms',
  push_primary: 'push',
  push_backup: 'push',
};

/** A simulated send's latency unless `PROVIDER_<NAME>_LATENCY` says otherwise: normal, mean 80 ms, deviation 20 ms. */
const DEFAULT_PROVIDER_LATENCY = 'normal:80,20';
const DEFAULT_PROVIDER_RETRYABLE_RATE = 0.05;
const DEFAULT_PROVIDER_PERMANENT_RATE = 0.01;
const DEFAULT_PROVIDER_RATE_LIMIT_PER_SECOND = 50;
const DEFAULT_PROVIDER_CALLBACK_DELIVERED_RATE = 0.95;
const DEFAULT_PROVIDER_CALLBACK_DELAY_MS = 1000;
/**
 * The calls one worker may have in flight to one provider: half of the default in-flight limit, so a
 * provider that hangs can hold at most half of a worker (ADR 0008).
 */
const DEFAULT_PROVIDER_CONCURRENCY = 8;
/** The largest seed, as the generator reads its seed as a 32-bit unsigned integer. */
const MAX_PROVIDER_SEED = 4_294_967_295;
const FNV_OFFSET_BASIS = 0x81_1C_9D_C5;
const FNV_PRIME = 0x01_00_01_93;
/** A provider name: lower-case letters, digits and underscores, starting with a letter, so it maps to variable names. */
const PROVIDER_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
const FIXED_LATENCY_PATTERN = /^fixed:(\d+)$/;
const NORMAL_LATENCY_PATTERN = /^normal:(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/;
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

/** An `http://` or `https://` URL, or unset; a trailing slash is dropped, so paths join on it cleanly. */
const httpUrl = z.preprocess(
  unsetWhenEmpty,
  z.url({ protocol: /^https?$/ }).transform((url) => (url.endsWith('/') ? url.slice(
    0,
    -1,
  ) : url)).optional(),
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

/** Builds a share variable, a number from 0 to 1, with its default. */
const rate = (fallback: number) => z.preprocess(
  unsetWhenEmpty,
  z.coerce.number().min(0).max(1).default(fallback),
);

/** Splits a comma-separated list, trimming each item and dropping the empty ones. */
function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * Reads `fixed:<ms>` or `normal:<mean ms>,<deviation ms>` into a latency distribution.
 *
 * @remarks
 * Anything else is reported as an issue, and the value returned then is never used.
 */
function parseLatency(
  value: string,
  context: z.RefinementCtx,
): LatencyDistribution {
  const fixed = FIXED_LATENCY_PATTERN.exec(value);

  if (fixed !== null) {
    return {
      kind: 'fixed',
      ms: Number(fixed[1]),
    };
  }

  const normal = NORMAL_LATENCY_PATTERN.exec(value);

  if (normal === null) {
    context.addIssue({
      code: 'custom',
      message: 'is fixed:<ms> or normal:<mean ms>,<deviation ms>',
    });

    return z.NEVER;
  }

  return {
    kind: 'normal',
    meanMs: Number(normal[1]),
    deviationMs: Number(normal[2]),
  };
}

/**
 * Computes the 32-bit FNV-1a hash of a provider name: its default seed.
 *
 * @remarks
 * Derived from the name, so each provider draws its own sequence and keeps it when the list is reordered.
 */
function defaultSeed(name: string): number {
  let hash = FNV_OFFSET_BASIS;

  for (const character of name) {
    hash = Math.imul(
      hash ^ (character.codePointAt(0) ?? 0),
      FNV_PRIME,
    ) >>> 0;
  }

  return hash;
}

/** The `PROVIDERS` variable: names, comma-separated, each once; the six default providers when unset. */
const providerNames = z.preprocess(
  unsetWhenEmpty,
  z.string().default(Object.keys(DEFAULT_PROVIDERS).join(',')),
).transform((
  value,
  context,
) => {
  const names = splitList(value);

  for (const name of names.filter((item) => !PROVIDER_NAME_PATTERN.test(item))) {
    context.addIssue({
      code: 'custom',
      message: `${name} is not lower-case letters, digits and underscores, starting with a letter`,
    });
  }

  if (new Set(names).size !== names.length) {
    context.addIssue({
      code: 'custom',
      message: 'lists a provider twice',
    });
  }

  return names;
});

/**
 * Builds the schema of one provider's variables, read without their `PROVIDER_<NAME>_` prefix.
 *
 * @remarks
 * `CHANNEL` is required, except for the default providers, which know theirs.
 */
function providerSchema(name: string) {
  const knownChannel = DEFAULT_PROVIDERS[name];
  const channel = z.enum(CHANNELS);

  return z.object({
    CHANNEL: z.preprocess(
      unsetWhenEmpty,
      knownChannel === undefined ? channel : channel.default(knownChannel),
    ),
    LATENCY: z.preprocess(
      unsetWhenEmpty,
      z.string().default(DEFAULT_PROVIDER_LATENCY).transform(parseLatency),
    ),
    RETRYABLE_RATE: rate(DEFAULT_PROVIDER_RETRYABLE_RATE),
    PERMANENT_RATE: rate(DEFAULT_PROVIDER_PERMANENT_RATE),
    RATE_LIMIT_PER_SECOND: positiveInteger(DEFAULT_PROVIDER_RATE_LIMIT_PER_SECOND),
    SEED: z.preprocess(
      unsetWhenEmpty,
      z.coerce.number().int().min(0).max(MAX_PROVIDER_SEED).default(defaultSeed(name)),
    ),
    CALLBACK_DELIVERED_RATE: rate(DEFAULT_PROVIDER_CALLBACK_DELIVERED_RATE),
    CALLBACK_DELAY_MS: integerAtLeast(
      0,
      DEFAULT_PROVIDER_CALLBACK_DELAY_MS,
    ),
    CONCURRENCY: positiveInteger(DEFAULT_PROVIDER_CONCURRENCY),
    CALLBACK_SECRET: z.preprocess(
      unsetWhenEmpty,
      z.string().min(
        MIN_CALLBACK_SECRET_LENGTH,
        { error: `has at least ${MIN_CALLBACK_SECRET_LENGTH} characters` },
      ).optional(),
    ),
  }).refine(
    (settings) => settings.RETRYABLE_RATE + settings.PERMANENT_RATE <= 1,
    {
      error: 'added to RETRYABLE_RATE, is at most 1',
      path: ['PERMANENT_RATE'],
    },
  );
}

/** The variable suffixes of a provider, after `PROVIDER_<NAME>_`. */
const PROVIDER_VARIABLES = [
  'CHANNEL',
  'LATENCY',
  'RETRYABLE_RATE',
  'PERMANENT_RATE',
  'RATE_LIMIT_PER_SECOND',
  'SEED',
  'CALLBACK_DELIVERED_RATE',
  'CALLBACK_DELAY_MS',
  'CONCURRENCY',
  'CALLBACK_SECRET',
] as const;

/** Formats zod issues as `<variable>: <message>`, the variable being the issue path after `prefix`. */
function describeIssues(
  issues: readonly z.core.$ZodIssue[],
  prefix: string,
): string[] {
  return issues.map((issue) => `${prefix}${issue.path.join('.')}: ${issue.message}`);
}

/**
 * Reads `PROVIDERS` and every listed provider's `PROVIDER_<NAME>_*` variables.
 *
 * @returns The providers in list order, or `undefined` after adding to `problems` when one does not parse.
 */
function parseProviders(
  env: NodeJS.ProcessEnv,
  problems: string[],
): ProviderSettings[] | undefined {
  const names = providerNames.safeParse(env.PROVIDERS);

  if (!names.success) {
    problems.push(...describeIssues(
      names.error.issues,
      'PROVIDERS',
    ));

    return undefined;
  }

  const found = problems.length;
  const providers: ProviderSettings[] = [];

  for (const name of names.data) {
    const prefix = `PROVIDER_${name.toUpperCase()}_`;

    const variables = Object.fromEntries(PROVIDER_VARIABLES.map((variable) => [
      variable,
      env[`${prefix}${variable}`],
    ]));

    const parsed = providerSchema(name).safeParse(variables);

    if (parsed.success) {
      providers.push({
        name,
        channel: parsed.data.CHANNEL,
        latency: parsed.data.LATENCY,
        retryableRate: parsed.data.RETRYABLE_RATE,
        permanentRate: parsed.data.PERMANENT_RATE,
        rateLimitPerSecond: parsed.data.RATE_LIMIT_PER_SECOND,
        seed: parsed.data.SEED,
        callback: {
          deliveredRate: parsed.data.CALLBACK_DELIVERED_RATE,
          delayMs: parsed.data.CALLBACK_DELAY_MS,
        },
        concurrency: parsed.data.CONCURRENCY,
        callbackSecret: parsed.data.CALLBACK_SECRET ?? null,
      });
    } else {
      problems.push(...describeIssues(
        parsed.error.issues,
        prefix,
      ));
    }
  }

  return problems.length === found ? providers : undefined;
}

/** Lists what is wrong with the providers a route names: not configured, or of another channel. */
function routeProblems(
  channel: Channel,
  listed: readonly string[],
  providers: ReadonlyMap<string, ProviderSettings>,
): string[] {
  return listed.flatMap((name) => {
    const provider = providers.get(name);

    if (provider === undefined) {
      return [`${name} is not configured in PROVIDERS`];
    }

    return provider.channel === channel ? [] : [`${name} delivers ${provider.channel}, not ${channel}`];
  });
}

/**
 * Builds the route plan of every channel from `ROUTE_<CHANNEL>`, or, when unset, from the channel's
 * providers in `PROVIDERS` order.
 *
 * @returns One plan per channel, in {@link CHANNELS} order, or `undefined` after adding to `problems`
 * when a route names a provider that is not configured or of another channel, is empty, or lists one twice.
 *
 * @throws Whatever {@link createRoutePlan} throws other than {@link InvalidRoutePlanError}.
 */
function parseRoutePlans(
  env: NodeJS.ProcessEnv,
  providers: readonly ProviderSettings[],
  problems: string[],
): RoutePlan[] | undefined {
  const byName = new Map(providers.map((provider) => [
    provider.name,
    provider,
  ]));

  const plans: RoutePlan[] = [];
  const before = problems.length;

  for (const channel of CHANNELS) {
    const variable = `ROUTE_${channel.toUpperCase()}`;
    const route = unsetWhenEmpty(env[variable]);

    const listed = typeof route === 'string'
      ? splitList(route)
      : providers.filter((provider) => provider.channel === channel).map((provider) => provider.name);

    const found = routeProblems(
      channel,
      listed,
      byName,
    );

    try {
      plans.push(createRoutePlan(
        channel,
        listed,
      ));
    } catch (error) {
      if (!(error instanceof InvalidRoutePlanError)) {
        throw error;
      }

      found.push(error.message);
    }

    problems.push(...found.map((problem) => `${variable}: ${problem}`));
  }

  return problems.length === before ? plans : undefined;
}

/** The environments the process may run in; only `development` relaxes a production rule. */
const NODE_ENVIRONMENTS = [
  'development',
  'test',
  'production',
] as const;

const schema = z.object({
  NODE_ENV: z.preprocess(
    unsetWhenEmpty,
    z.enum(NODE_ENVIRONMENTS).default('production'),
  ),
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
  MESSAGE_TTL_SECONDS: positiveInteger(DEFAULT_MESSAGE_TTL_SECONDS),
  RETRY_BASE_DELAY_MS: positiveInteger(DEFAULT_RETRY_BASE_DELAY_MS),
  RETRY_MAX_DELAY_MS: positiveInteger(DEFAULT_RETRY_MAX_DELAY_MS),
  RETRY_MAX_ATTEMPTS: positiveInteger(DEFAULT_RETRY_MAX_ATTEMPTS),
  WORKER_MAX_IN_FLIGHT: positiveInteger(DEFAULT_WORKER_MAX_IN_FLIGHT),
  // Renamed to WORKER_MAX_IN_FLIGHT; refused rather than ignored, so a deployment that still sets it
  // does not silently run with the default.
  WORKER_CONCURRENCY: z.preprocess(
    unsetWhenEmpty,
    z.undefined({ error: 'was renamed to WORKER_MAX_IN_FLIGHT' }),
  ),
  WORKER_SHUTDOWN_DEADLINE_MS: integerAtLeast(
    0,
    DEFAULT_WORKER_SHUTDOWN_DEADLINE_MS,
  ),
  CIRCUIT_BREAKER_FAILURE_THRESHOLD: positiveInteger(DEFAULT_CIRCUIT_BREAKER_FAILURE_THRESHOLD),
  CIRCUIT_BREAKER_WINDOW_MS: positiveInteger(DEFAULT_CIRCUIT_BREAKER_WINDOW_MS),
  CIRCUIT_BREAKER_COOLDOWN_MS: positiveInteger(DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS),
  CALLBACK_TIMESTAMP_TOLERANCE_SECONDS: positiveInteger(DEFAULT_CALLBACK_TIMESTAMP_TOLERANCE_SECONDS),
  CALLBACK_BASE_URL: httpUrl,
  WEBHOOK_TIMEOUT_MS: positiveInteger(DEFAULT_WEBHOOK_TIMEOUT_MS),
  WEBHOOK_MAX_ATTEMPTS: positiveInteger(DEFAULT_WEBHOOK_MAX_ATTEMPTS),
  WEBHOOK_RETRY_BASE_DELAY_MS: positiveInteger(DEFAULT_WEBHOOK_RETRY_BASE_DELAY_MS),
  WEBHOOK_RETRY_MAX_DELAY_MS: positiveInteger(DEFAULT_WEBHOOK_RETRY_MAX_DELAY_MS),
  WEBHOOK_MAX_IN_FLIGHT: positiveInteger(DEFAULT_WEBHOOK_MAX_IN_FLIGHT),
}).refine(
  (env) => env.IP_RATE_LIMIT_BURST >= env.IP_RATE_LIMIT_PER_SECOND,
  {
    error: 'is at least IP_RATE_LIMIT_PER_SECOND',
    path: ['IP_RATE_LIMIT_BURST'],
  },
).refine(
  (env) => env.RETRY_MAX_DELAY_MS >= env.RETRY_BASE_DELAY_MS,
  {
    error: 'is at least RETRY_BASE_DELAY_MS',
    path: ['RETRY_MAX_DELAY_MS'],
  },
).refine(
  (env) => env.WEBHOOK_RETRY_MAX_DELAY_MS >= env.WEBHOOK_RETRY_BASE_DELAY_MS,
  {
    error: 'is at least WEBHOOK_RETRY_BASE_DELAY_MS',
    path: ['WEBHOOK_RETRY_MAX_DELAY_MS'],
  },
);

/** An environment the process may run in. */
type NodeEnvironment = typeof NODE_ENVIRONMENTS[number];

/** A level the logger accepts. */
type LogLevel = typeof LOG_LEVELS[number];

/** How one simulated provider behaves, read from `PROVIDER_<NAME>_*`. */
interface ProviderSettings {
  /** The name `PROVIDERS` and the routes list it by, lower case. */
  readonly name: string;
  readonly channel: Channel;
  readonly latency: LatencyDistribution;
  /** The share of sends, from 0 to 1, that answer a transient error. */
  readonly retryableRate: number;
  /** The share of sends, from 0 to 1, that answer a permanent error. */
  readonly permanentRate: number;
  /** The sends a second the provider takes before it answers `rate_limited`. */
  readonly rateLimitPerSecond: number;
  /** Where the provider's random draws start. */
  readonly seed: number;
  /** The status callback the provider sends after each accepted send, when it has a callback secret. */
  readonly callback: {
    /** The share of accepted sends, from 0 to 1, later reported delivered. */
    readonly deliveredRate: number;
    /** How long after acceptance the callback comes. */
    readonly delayMs: number;
  };
  /** The most calls one worker may have in flight to the provider: its bulkhead. */
  readonly concurrency: number;
  /**
   * The secret the provider signs its status callbacks with, at least 32 characters, or `null` when
   * unset: the simulated provider then does not call back, and every callback in its name is refused.
   */
  readonly callbackSecret: string | null;
}

/** How the worker's webhook dispatcher runs, read from `WEBHOOK_*`. */
interface WebhookDispatchSettings {
  /** The most one post may take, from connecting to the response's status line, in milliseconds. */
  readonly timeoutMs: number;
  /**
   * The backoff between the attempts of a delivery and the most attempts, the first one included;
   * the 24-hour deadline from the delivery's creation stops them too.
   */
  readonly retryPolicy: RetryPolicy;
  /** The posts one worker has in flight at once: the dispatcher's concurrency. */
  readonly maxInFlight: number;
}

/** Runtime settings, read from the environment. */
export interface Config {
  /**
   * The environment the process runs in, `production` unless `NODE_ENV` says otherwise.
   *
   * @remarks
   * Only `development` allows a webhook to point at `http://localhost`; every other environment
   * takes `https` URLs alone.
   */
  nodeEnv: NodeEnvironment;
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
  /**
   * The most connections one worker opens; at least two, as maintenance holds one for its lock. The
   * outbox drain and the webhook dispatcher share the rest.
   */
  workerDatabasePoolSize: number;
  port: number;
  logLevel: LogLevel;
  /** How long an API key lookup, found or not, is reused; 0 turns the cache off. */
  apiKeyCacheTtlSeconds: number;
  /** The Redis that holds the rate limit buckets and the circuit breakers. */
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
  /**
   * How long, in seconds, after it is due (its schedule, or its acceptance) a message may still be
   * sent; after that it fails as `expired`.
   */
  messageTtlSeconds: number;
  /** How often and how far apart a failed attempt is retried. */
  retryPolicy: RetryPolicy;
  /** The deliveries one worker handles at once, whatever their provider: the drain's concurrency. */
  workerMaxInFlight: number;
  /**
   * How long, in milliseconds, a worker that received SIGTERM waits for the deliveries in flight
   * before it releases their outbox rows and closes its pool.
   */
  workerShutdownDeadlineMs: number;
  /** When the circuit breaker of a provider opens and how long it stays open; the same for every provider. */
  circuitBreaker: CircuitBreakerSettings;
  /**
   * How far, in seconds, the timestamp of a provider callback may be from now, before or after, for
   * the callback to be accepted.
   */
  callbackTimestampToleranceSeconds: number;
  /**
   * Where the worker's simulated providers send their status callbacks: the API's base URL, without a
   * trailing slash, to which `/v1/providers/<name>/callbacks` is added. `http://localhost:<PORT>`
   * unless `CALLBACK_BASE_URL` says otherwise.
   */
  callbackBaseUrl: string;
  /** How the worker posts webhook deliveries, how often it retries them, and how many at once. */
  webhookDispatch: WebhookDispatchSettings;
  /** The simulated providers, in `PROVIDERS` order. */
  providers: readonly ProviderSettings[];
  /** The providers of each channel in the order they are tried, one plan per channel. */
  routePlans: readonly RoutePlan[];
}

/**
 * Reads and validates the settings in `env`, falling back to the local docker compose defaults.
 *
 * @remarks
 * The only place that reads the environment. The composition roots call it once at startup, so a
 * bad value stops the process before it accepts work; so does a route that names a provider
 * `PROVIDERS` does not configure.
 *
 * @throws {@link Error} Naming every invalid variable when one does not parse.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);

  const problems = parsed.success ? [] : describeIssues(
    parsed.error.issues,
    '',
  );

  const providers = parseProviders(
    env,
    problems,
  );

  const routePlans = providers === undefined ? undefined : parseRoutePlans(
    env,
    providers,
    problems,
  );

  if (
    !parsed.success
    || providers === undefined
    || routePlans === undefined
  ) {
    throw new Error(`invalid configuration: ${problems.join('; ')}`);
  }

  const databaseUrl = parsed.data.DATABASE_URL;

  return {
    nodeEnv: parsed.data.NODE_ENV,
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
    messageTtlSeconds: parsed.data.MESSAGE_TTL_SECONDS,
    retryPolicy: {
      baseDelayMs: parsed.data.RETRY_BASE_DELAY_MS,
      maxDelayMs: parsed.data.RETRY_MAX_DELAY_MS,
      maxAttempts: parsed.data.RETRY_MAX_ATTEMPTS,
    },
    workerMaxInFlight: parsed.data.WORKER_MAX_IN_FLIGHT,
    workerShutdownDeadlineMs: parsed.data.WORKER_SHUTDOWN_DEADLINE_MS,
    circuitBreaker: {
      failureThreshold: parsed.data.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
      windowMs: parsed.data.CIRCUIT_BREAKER_WINDOW_MS,
      cooldownMs: parsed.data.CIRCUIT_BREAKER_COOLDOWN_MS,
    },
    callbackTimestampToleranceSeconds: parsed.data.CALLBACK_TIMESTAMP_TOLERANCE_SECONDS,
    callbackBaseUrl: parsed.data.CALLBACK_BASE_URL ?? `http://localhost:${parsed.data.PORT}`,
    webhookDispatch: {
      timeoutMs: parsed.data.WEBHOOK_TIMEOUT_MS,
      retryPolicy: {
        baseDelayMs: parsed.data.WEBHOOK_RETRY_BASE_DELAY_MS,
        maxDelayMs: parsed.data.WEBHOOK_RETRY_MAX_DELAY_MS,
        maxAttempts: parsed.data.WEBHOOK_MAX_ATTEMPTS,
      },
      maxInFlight: parsed.data.WEBHOOK_MAX_IN_FLIGHT,
    },
    providers,
    routePlans,
  };
}
