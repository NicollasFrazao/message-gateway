import { z } from 'zod';

const DEFAULT_DATABASE_URL = 'postgres://gateway:gateway@localhost:5432/gateway';
const DEFAULT_PORT = 3000;
const MAX_PORT = 65_535;
const DEFAULT_API_KEY_CACHE_TTL_SECONDS = 30;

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
  };
}
