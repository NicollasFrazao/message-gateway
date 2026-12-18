import { describe, expect, it } from 'vitest';
import { type Config, loadConfig } from '../../src/config.js';

/** The configuration of an empty environment, whose providers and routes the tests below compare with. */
const DEFAULTS = loadConfig({});

/** A configured provider. */
type ProviderSettings = Config['providers'][number];

/**
 * Narrows a configured provider to a simulated one.
 *
 * @throws {@link Error} When it is another kind, which fails the test.
 */
function simulated(provider: ProviderSettings | undefined): Extract<ProviderSettings, { kind: 'simulated' }> {
  if (provider?.kind !== 'simulated') {
    throw new Error(`expected a simulated provider, got ${provider?.kind ?? 'none'}`);
  }

  return provider;
}

describe('loadConfig', () => {
  it('falls back to the docker compose defaults', () => {
    expect(loadConfig({})).toEqual({
      nodeEnv: 'production',
      databaseUrl: 'postgres://gateway:gateway@localhost:6432/gateway',
      migrationDatabaseUrl: 'postgres://gateway:gateway@localhost:5432/gateway',
      apiDatabasePoolSize: 10,
      workerDatabasePoolSize: 4,
      port: 3000,
      logLevel: 'info',
      apiKeyCacheTtlSeconds: 30,
      redis: { url: 'redis://localhost:6379' },
      rateLimitFailClosed: false,
      ipRateLimit: {
        perSecond: 20,
        burst: 40,
      },
      trustProxy: false,
      maxQueueLagSeconds: 60,
      messageRetentionMonths: 6,
      messageTtlSeconds: 86_400,
      retryPolicy: {
        baseDelayMs: 1000,
        maxDelayMs: 300_000,
        maxAttempts: 5,
      },
      workerMaxInFlight: 16,
      workerShutdownDeadlineMs: 10_000,
      circuitBreaker: {
        failureThreshold: 5,
        windowMs: 30_000,
        cooldownMs: 30_000,
      },
      callbackTimestampToleranceSeconds: 300,
      callbackBaseUrl: 'http://localhost:3000',
      webhookDispatch: {
        timeoutMs: 10_000,
        retryPolicy: {
          baseDelayMs: 1000,
          maxDelayMs: 3_600_000,
          maxAttempts: 10,
        },
        maxInFlight: 16,
      },
      providers: DEFAULTS.providers,
      routePlans: DEFAULTS.routePlans,
    });
  });

  it('reads every setting from the environment', () => {
    expect(loadConfig({
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://app:secret@db:5433/messages',
      MIGRATION_DATABASE_URL: 'postgresql://owner:secret@db-direct:5432/messages',
      API_DATABASE_POOL_SIZE: '20',
      WORKER_DATABASE_POOL_SIZE: '8',
      PORT: '8080',
      LOG_LEVEL: 'debug',
      API_KEY_CACHE_TTL_SECONDS: '5',
      REDIS_URL: 'redis://cache:6380/2',
      RATE_LIMIT_FAIL_CLOSED: 'true',
      IP_RATE_LIMIT_PER_SECOND: '5',
      IP_RATE_LIMIT_BURST: '5',
      TRUST_PROXY: 'true',
      MAX_QUEUE_LAG_SECONDS: '120',
      MESSAGE_RETENTION_MONTHS: '12',
      MESSAGE_TTL_SECONDS: '3600',
      RETRY_BASE_DELAY_MS: '500',
      RETRY_MAX_DELAY_MS: '60000',
      RETRY_MAX_ATTEMPTS: '3',
      WORKER_MAX_IN_FLIGHT: '4',
      WORKER_SHUTDOWN_DEADLINE_MS: '0',
      CIRCUIT_BREAKER_FAILURE_THRESHOLD: '3',
      CIRCUIT_BREAKER_WINDOW_MS: '10000',
      CIRCUIT_BREAKER_COOLDOWN_MS: '60000',
      CALLBACK_TIMESTAMP_TOLERANCE_SECONDS: '60',
      CALLBACK_BASE_URL: 'https://gateway.internal:8443/',
      WEBHOOK_TIMEOUT_MS: '2500',
      WEBHOOK_MAX_ATTEMPTS: '4',
      WEBHOOK_RETRY_BASE_DELAY_MS: '250',
      WEBHOOK_RETRY_MAX_DELAY_MS: '30000',
      WEBHOOK_MAX_IN_FLIGHT: '8',
    })).toEqual({
      nodeEnv: 'development',
      databaseUrl: 'postgresql://app:secret@db:5433/messages',
      migrationDatabaseUrl: 'postgresql://owner:secret@db-direct:5432/messages',
      apiDatabasePoolSize: 20,
      workerDatabasePoolSize: 8,
      port: 8080,
      logLevel: 'debug',
      apiKeyCacheTtlSeconds: 5,
      redis: { url: 'redis://cache:6380/2' },
      rateLimitFailClosed: true,
      ipRateLimit: {
        perSecond: 5,
        burst: 5,
      },
      trustProxy: true,
      maxQueueLagSeconds: 120,
      messageRetentionMonths: 12,
      messageTtlSeconds: 3600,
      retryPolicy: {
        baseDelayMs: 500,
        maxDelayMs: 60_000,
        maxAttempts: 3,
      },
      workerMaxInFlight: 4,
      workerShutdownDeadlineMs: 0,
      circuitBreaker: {
        failureThreshold: 3,
        windowMs: 10_000,
        cooldownMs: 60_000,
      },
      callbackTimestampToleranceSeconds: 60,
      callbackBaseUrl: 'https://gateway.internal:8443',
      webhookDispatch: {
        timeoutMs: 2500,
        retryPolicy: {
          baseDelayMs: 250,
          maxDelayMs: 30_000,
          maxAttempts: 4,
        },
        maxInFlight: 8,
      },
      providers: DEFAULTS.providers,
      routePlans: DEFAULTS.routePlans,
    });
  });

  it('treats an empty value as unset', () => {
    expect(loadConfig({
      NODE_ENV: '',
      DATABASE_URL: '',
      MIGRATION_DATABASE_URL: '',
      API_DATABASE_POOL_SIZE: '',
      WORKER_DATABASE_POOL_SIZE: '',
      PORT: '',
      LOG_LEVEL: '',
      API_KEY_CACHE_TTL_SECONDS: '',
      REDIS_URL: '',
      RATE_LIMIT_FAIL_CLOSED: '',
      IP_RATE_LIMIT_PER_SECOND: '',
      IP_RATE_LIMIT_BURST: '',
      TRUST_PROXY: '',
      MAX_QUEUE_LAG_SECONDS: '',
      MESSAGE_RETENTION_MONTHS: '',
      MESSAGE_TTL_SECONDS: '',
      RETRY_BASE_DELAY_MS: '',
      RETRY_MAX_DELAY_MS: '',
      RETRY_MAX_ATTEMPTS: '',
      WORKER_MAX_IN_FLIGHT: '',
      WORKER_CONCURRENCY: '',
      WORKER_SHUTDOWN_DEADLINE_MS: '',
      CIRCUIT_BREAKER_FAILURE_THRESHOLD: '',
      CIRCUIT_BREAKER_WINDOW_MS: '',
      CIRCUIT_BREAKER_COOLDOWN_MS: '',
      CALLBACK_TIMESTAMP_TOLERANCE_SECONDS: '',
      CALLBACK_BASE_URL: '',
      WEBHOOK_TIMEOUT_MS: '',
      WEBHOOK_MAX_ATTEMPTS: '',
      WEBHOOK_RETRY_BASE_DELAY_MS: '',
      WEBHOOK_RETRY_MAX_DELAY_MS: '',
      WEBHOOK_MAX_IN_FLIGHT: '',
      PROVIDERS: '',
      PROVIDER_EMAIL_PRIMARY_LATENCY: '',
      PROVIDER_EMAIL_PRIMARY_CALLBACK_SECRET: '',
      PROVIDER_EMAIL_PRIMARY_SEED: '',
      ROUTE_EMAIL: '',
    })).toEqual(loadConfig({}));
  });

  it.each([
    'yes',
    'false',
  ])('reads RATE_LIMIT_FAIL_CLOSED=%s as a boolean', (value) => {
    expect(loadConfig({ RATE_LIMIT_FAIL_CLOSED: value }).rateLimitFailClosed).toBe(value === 'yes');
  });

  it.each([
    'maybe',
    '2',
  ])('refuses RATE_LIMIT_FAIL_CLOSED=%s and TRUST_PROXY=%s', (value) => {
    expect(() => loadConfig({ RATE_LIMIT_FAIL_CLOSED: value })).toThrow(/RATE_LIMIT_FAIL_CLOSED: /);
    expect(() => loadConfig({ TRUST_PROXY: value })).toThrow(/TRUST_PROXY: /);
  });

  it.each([
    'IP_RATE_LIMIT_PER_SECOND',
    'IP_RATE_LIMIT_BURST',
    'MAX_QUEUE_LAG_SECONDS',
    'MESSAGE_RETENTION_MONTHS',
    'MESSAGE_TTL_SECONDS',
    'RETRY_BASE_DELAY_MS',
    'RETRY_MAX_ATTEMPTS',
    'WORKER_MAX_IN_FLIGHT',
    'CIRCUIT_BREAKER_FAILURE_THRESHOLD',
    'CIRCUIT_BREAKER_WINDOW_MS',
    'CIRCUIT_BREAKER_COOLDOWN_MS',
    'CALLBACK_TIMESTAMP_TOLERANCE_SECONDS',
    'WEBHOOK_TIMEOUT_MS',
    'WEBHOOK_MAX_ATTEMPTS',
    'WEBHOOK_RETRY_BASE_DELAY_MS',
    'WEBHOOK_RETRY_MAX_DELAY_MS',
    'WEBHOOK_MAX_IN_FLIGHT',
  ])('refuses %s when it is not a positive integer', (name) => {
    expect(() => loadConfig({ [name]: '0' })).toThrow(new RegExp(`${name}: `));
    expect(() => loadConfig({ [name]: '1.5' })).toThrow(new RegExp(`${name}: `));
  });

  it('refuses an IP burst below the IP rate', () => {
    expect(() => loadConfig({
      IP_RATE_LIMIT_PER_SECOND: '10',
      IP_RATE_LIMIT_BURST: '9',
    })).toThrow(/IP_RATE_LIMIT_BURST: is at least IP_RATE_LIMIT_PER_SECOND/);
  });

  it('refuses a retry delay cap below the base delay', () => {
    expect(() => loadConfig({
      RETRY_BASE_DELAY_MS: '2000',
      RETRY_MAX_DELAY_MS: '1999',
    })).toThrow(/RETRY_MAX_DELAY_MS: is at least RETRY_BASE_DELAY_MS/);
  });

  it('refuses a webhook retry delay cap below its base delay', () => {
    expect(() => loadConfig({
      WEBHOOK_RETRY_BASE_DELAY_MS: '2000',
      WEBHOOK_RETRY_MAX_DELAY_MS: '1999',
    })).toThrow(/WEBHOOK_RETRY_MAX_DELAY_MS: is at least WEBHOOK_RETRY_BASE_DELAY_MS/);
  });

  it('refuses WORKER_CONCURRENCY, renamed to WORKER_MAX_IN_FLIGHT, rather than ignoring it', () => {
    expect(() => loadConfig({ WORKER_CONCURRENCY: '4' })).toThrow(/WORKER_CONCURRENCY: was renamed to WORKER_MAX_IN_FLIGHT/);
  });

  it('refuses a negative WORKER_SHUTDOWN_DEADLINE_MS', () => {
    expect(() => loadConfig({ WORKER_SHUTDOWN_DEADLINE_MS: '-1' })).toThrow(/WORKER_SHUTDOWN_DEADLINE_MS: /);
  });

  it.each([
    'abc',
    '0',
    '-1',
    '1.5',
    '65536',
  ])('refuses PORT=%s', (value) => {
    expect(() => loadConfig({ PORT: value })).toThrow(/^invalid configuration: PORT: /);
  });

  it('sends the provider callbacks to the API on PORT unless CALLBACK_BASE_URL says otherwise', () => {
    expect(loadConfig({ PORT: '8080' }).callbackBaseUrl).toBe('http://localhost:8080');
    expect(loadConfig({ CALLBACK_BASE_URL: 'http://localhost:4000/' }).callbackBaseUrl).toBe('http://localhost:4000');
  });

  it.each([
    'not a url',
    'redis://localhost:6379',
  ])('refuses CALLBACK_BASE_URL=%s', (value) => {
    expect(() => loadConfig({ CALLBACK_BASE_URL: value })).toThrow(/CALLBACK_BASE_URL: /);
  });

  it.each([
    'not a url',
    'mysql://app@db/messages',
  ])('refuses DATABASE_URL=%s', (value) => {
    expect(() => loadConfig({ DATABASE_URL: value })).toThrow(/DATABASE_URL: /);
  });

  it.each([
    'not a url',
    'redis://cache:6379',
  ])('refuses MIGRATION_DATABASE_URL=%s', (value) => {
    expect(() => loadConfig({ MIGRATION_DATABASE_URL: value })).toThrow(/MIGRATION_DATABASE_URL: /);
  });

  it('migrates through DATABASE_URL when it is set and MIGRATION_DATABASE_URL is not', () => {
    expect(loadConfig({ DATABASE_URL: 'postgres://app:secret@db:5432/messages' }).migrationDatabaseUrl).toBe('postgres://app:secret@db:5432/messages');
  });

  it('migrates through MIGRATION_DATABASE_URL over DATABASE_URL', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgres://app:secret@pgbouncer:6432/messages',
      MIGRATION_DATABASE_URL: 'postgres://app:secret@db:5432/messages',
    });

    expect(config.databaseUrl).toBe('postgres://app:secret@pgbouncer:6432/messages');
    expect(config.migrationDatabaseUrl).toBe('postgres://app:secret@db:5432/messages');
  });

  it('accepts an API pool of one connection', () => {
    expect(loadConfig({ API_DATABASE_POOL_SIZE: '1' }).apiDatabasePoolSize).toBe(1);
  });

  it.each([
    '0',
    '-1',
    '1.5',
    'many',
  ])('refuses API_DATABASE_POOL_SIZE=%s', (value) => {
    expect(() => loadConfig({ API_DATABASE_POOL_SIZE: value })).toThrow(/API_DATABASE_POOL_SIZE: /);
  });

  it('accepts a worker pool of two connections, the lock and the work', () => {
    expect(loadConfig({ WORKER_DATABASE_POOL_SIZE: '2' }).workerDatabasePoolSize).toBe(2);
  });

  it.each([
    '1',
    '0',
    '2.5',
    'many',
  ])('refuses WORKER_DATABASE_POOL_SIZE=%s', (value) => {
    expect(() => loadConfig({ WORKER_DATABASE_POOL_SIZE: value })).toThrow(/WORKER_DATABASE_POOL_SIZE: /);
  });

  it('accepts API_KEY_CACHE_TTL_SECONDS=0, which turns the cache off', () => {
    expect(loadConfig({ API_KEY_CACHE_TTL_SECONDS: '0' }).apiKeyCacheTtlSeconds).toBe(0);
  });

  it.each([
    '-1',
    '1.5',
    'soon',
  ])('refuses API_KEY_CACHE_TTL_SECONDS=%s', (value) => {
    expect(() => loadConfig({ API_KEY_CACHE_TTL_SECONDS: value })).toThrow(/API_KEY_CACHE_TTL_SECONDS: /);
  });

  it.each([
    'redis://localhost:6379',
    'redis://:secret@cache:6380/3',
    'rediss://app:secret@cache.example.com:6380',
  ])('keeps REDIS_URL=%s whole, for the client to read', (value) => {
    expect(loadConfig({ REDIS_URL: value }).redis).toEqual({ url: value });
  });

  it('reads a Unix socket URL into its path and database 0', () => {
    expect(loadConfig({ REDIS_URL: 'unix:///var/run/redis/redis.sock' }).redis).toEqual({
      path: '/var/run/redis/redis.sock',
      db: 0,
    });
  });

  it('reads the db of a Unix socket URL', () => {
    expect(loadConfig({ REDIS_URL: 'unix:///var/run/redis/redis.sock?db=7' }).redis).toEqual({
      path: '/var/run/redis/redis.sock',
      db: 7,
    });
  });

  it('decodes an escaped character in a Unix socket path', () => {
    expect(loadConfig({ REDIS_URL: 'unix:///run/my%20redis.sock' }).redis).toEqual({
      path: '/run/my redis.sock',
      db: 0,
    });
  });

  it.each([
    'not a url',
    'postgres://cache:6379',
    'memcached://cache:11211',
    'unix://cache/var/run/redis.sock',
    'unix:///',
    'unix:///var/run/redis.sock?db=',
    'unix:///var/run/redis.sock?db=-1',
    'unix:///var/run/redis.sock?db=1.5',
    'unix:///var/run/redis.sock?db=two',
  ])('refuses REDIS_URL=%s', (value) => {
    expect(() => loadConfig({ REDIS_URL: value })).toThrow(/REDIS_URL: /);
  });

  it.each([
    'development',
    'test',
    'production',
  ] as const)('reads NODE_ENV %s', (nodeEnv) => {
    expect(loadConfig({ NODE_ENV: nodeEnv }).nodeEnv).toBe(nodeEnv);
  });

  it('refuses an unknown NODE_ENV', () => {
    expect(() => loadConfig({ NODE_ENV: 'staging' })).toThrow(/NODE_ENV: /);
  });

  it('refuses an unknown LOG_LEVEL', () => {
    expect(() => loadConfig({ LOG_LEVEL: 'verbose' })).toThrow(/LOG_LEVEL: /);
  });

  it('names every invalid variable at once', () => {
    expect(() => loadConfig({
      PORT: 'abc',
      LOG_LEVEL: 'verbose',
    })).toThrow(/PORT: .*; LOG_LEVEL: /);
  });
});

describe('loadConfig providers', () => {
  /** Two SMS providers, the only ones configured, with every route but SMS's left out. */
  const SMS_ONLY = {
    PROVIDERS: 'sms_a,sms_b',
    PROVIDER_SMS_A_CHANNEL: 'sms',
    PROVIDER_SMS_B_CHANNEL: 'sms',
    ROUTE_EMAIL: 'sms_a',
  };

  it('configures two simulated providers per channel by default', () => {
    const config = loadConfig({});

    expect(config.providers.map((provider) => [
      provider.name,
      provider.channel,
    ])).toEqual([
      [
        'email_primary',
        'email',
      ],
      [
        'email_backup',
        'email',
      ],
      [
        'sms_primary',
        'sms',
      ],
      [
        'sms_backup',
        'sms',
      ],
      [
        'push_primary',
        'push',
      ],
      [
        'push_backup',
        'push',
      ],
    ]);

    expect(simulated(config.providers[0]).seed).toBeTypeOf('number');

    expect(config.providers.every((provider) => provider.kind === 'simulated')).toBe(true);

    expect(config.providers[0]).toMatchObject({
      kind: 'simulated',
      name: 'email_primary',
      channel: 'email',
      latency: {
        kind: 'normal',
        meanMs: 80,
        deviationMs: 20,
      },
      retryableRate: 0.05,
      permanentRate: 0.01,
      rateLimitPerSecond: 50,
      callback: {
        deliveredRate: 0.95,
        delayMs: 1000,
      },
      concurrency: 8,
      callbackSecret: null,
    });

    expect(config.routePlans).toEqual([
      {
        channel: 'email',
        providers: [
          'email_primary',
          'email_backup',
        ],
      },
      {
        channel: 'sms',
        providers: [
          'sms_primary',
          'sms_backup',
        ],
      },
      {
        channel: 'push',
        providers: [
          'push_primary',
          'push_backup',
        ],
      },
    ]);
  });

  it('gives each default provider a seed of its own, the same on every start', () => {
    const seeds = loadConfig({}).providers.map((provider) => simulated(provider).seed);

    expect(new Set(seeds).size).toBe(seeds.length);
    expect(loadConfig({}).providers.map((provider) => simulated(provider).seed)).toEqual(seeds);
  });

  it('reads every setting of a provider', () => {
    const config = loadConfig({
      PROVIDERS: ' mail_x , email_primary,sms_primary,push_primary',
      PROVIDER_MAIL_X_CHANNEL: 'email',
      PROVIDER_MAIL_X_LATENCY: 'fixed:25',
      PROVIDER_MAIL_X_RETRYABLE_RATE: '0.3',
      PROVIDER_MAIL_X_PERMANENT_RATE: '0.7',
      PROVIDER_MAIL_X_RATE_LIMIT_PER_SECOND: '5',
      PROVIDER_MAIL_X_SEED: '4294967295',
      PROVIDER_MAIL_X_CALLBACK_DELIVERED_RATE: '1',
      PROVIDER_MAIL_X_CALLBACK_DELAY_MS: '0',
      PROVIDER_MAIL_X_CONCURRENCY: '2',
      PROVIDER_MAIL_X_CALLBACK_SECRET: 'mail-x-callback-secret-of-32-chars',
      PROVIDER_EMAIL_PRIMARY_LATENCY: 'normal:120.5,0',
      ROUTE_EMAIL: 'email_primary, mail_x',
    });

    expect(config.providers[0]).toEqual({
      kind: 'simulated',
      name: 'mail_x',
      channel: 'email',
      latency: {
        kind: 'fixed',
        ms: 25,
      },
      retryableRate: 0.3,
      permanentRate: 0.7,
      rateLimitPerSecond: 5,
      seed: 4_294_967_295,
      callback: {
        deliveredRate: 1,
        delayMs: 0,
      },
      concurrency: 2,
      callbackSecret: 'mail-x-callback-secret-of-32-chars',
    });

    expect(simulated(config.providers[1]).latency).toEqual({
      kind: 'normal',
      meanMs: 120.5,
      deviationMs: 0,
    });

    expect(config.routePlans[0]).toEqual({
      channel: 'email',
      providers: [
        'email_primary',
        'mail_x',
      ],
    });
  });

  it('routes a channel through its providers in PROVIDERS order when its route is unset', () => {
    const config = loadConfig({
      PROVIDERS: 'push_b,email_primary,push_a,sms_primary',
      PROVIDER_PUSH_A_CHANNEL: 'push',
      PROVIDER_PUSH_B_CHANNEL: 'push',
    });

    expect(config.routePlans[2]).toEqual({
      channel: 'push',
      providers: [
        'push_b',
        'push_a',
      ],
    });
  });

  it('fails at startup when a route names a provider that is not configured', () => {
    expect(() => loadConfig({ ROUTE_SMS: 'sms_primary,sms_ghost' })).toThrow(/ROUTE_SMS: sms_ghost is not configured in PROVIDERS/);
  });

  it('fails when a route names a provider of another channel', () => {
    expect(() => loadConfig({ ROUTE_PUSH: 'push_primary,email_backup' })).toThrow(/ROUTE_PUSH: email_backup delivers email, not push/);
  });

  it('fails when a route lists a provider twice', () => {
    expect(() => loadConfig({ ROUTE_EMAIL: 'email_primary,email_primary' })).toThrow(/ROUTE_EMAIL: the route plan for email lists a provider twice/);
  });

  it.each([
    ' , ',
    ',',
  ])('fails when ROUTE_EMAIL=%s lists no provider', (value) => {
    expect(() => loadConfig({ ROUTE_EMAIL: value })).toThrow(/ROUTE_EMAIL: the route plan for email has no provider/);
  });

  it('fails when a channel has no provider at all, naming each such channel', () => {
    expect(() => loadConfig(SMS_ONLY)).toThrow(/ROUTE_EMAIL: sms_a delivers sms, not email.*ROUTE_PUSH: the route plan for push has no provider/);
  });

  it('requires the channel of a provider that is not a default one', () => {
    expect(() => loadConfig({
      PROVIDERS: 'email_primary,sms_primary,push_primary,mail_x',
    })).toThrow(/PROVIDER_MAIL_X_CHANNEL: /);
  });

  it.each([
    [
      'CHANNEL',
      'fax',
    ],
    [
      'LATENCY',
      'slow',
    ],
    [
      'LATENCY',
      'fixed:-1',
    ],
    [
      'LATENCY',
      'fixed:1.5',
    ],
    [
      'LATENCY',
      'normal:80',
    ],
    [
      'LATENCY',
      'normal:80,-5',
    ],
    [
      'RETRYABLE_RATE',
      '1.5',
    ],
    [
      'RETRYABLE_RATE',
      'often',
    ],
    [
      'PERMANENT_RATE',
      '-0.1',
    ],
    [
      'RATE_LIMIT_PER_SECOND',
      '0',
    ],
    [
      'RATE_LIMIT_PER_SECOND',
      '2.5',
    ],
    [
      'SEED',
      '-1',
    ],
    [
      'SEED',
      '4294967296',
    ],
    [
      'SEED',
      '1.5',
    ],
    [
      'CALLBACK_DELIVERED_RATE',
      '2',
    ],
    [
      'CALLBACK_DELAY_MS',
      '-1',
    ],
    [
      'CONCURRENCY',
      '0',
    ],
    [
      'CONCURRENCY',
      '1.5',
    ],
    [
      'CALLBACK_SECRET',
      'x'.repeat(31),
    ],
  ])('refuses PROVIDER_SMS_PRIMARY_%s=%s', (
    variable,
    value,
  ) => {
    expect(() => loadConfig({ [`PROVIDER_SMS_PRIMARY_${variable}`]: value })).toThrow(new RegExp(`PROVIDER_SMS_PRIMARY_${variable}: `));
  });

  it('names a short callback secret without writing it in the error', () => {
    const secret = 'short-secret-not-to-be-echoed';

    expect(() => loadConfig({ PROVIDER_SMS_PRIMARY_CALLBACK_SECRET: secret })).toThrow(/PROVIDER_SMS_PRIMARY_CALLBACK_SECRET: has at least 32 characters/);
    expect(() => loadConfig({ PROVIDER_SMS_PRIMARY_CALLBACK_SECRET: secret })).not.toThrow(new RegExp(secret));
  });

  it('refuses failure rates that add up to more than 1', () => {
    expect(() => loadConfig({
      PROVIDER_EMAIL_BACKUP_RETRYABLE_RATE: '0.6',
      PROVIDER_EMAIL_BACKUP_PERMANENT_RATE: '0.5',
    })).toThrow(/PROVIDER_EMAIL_BACKUP_PERMANENT_RATE: added to RETRYABLE_RATE, is at most 1/);
  });

  it.each([
    [
      'Email',
      /PROVIDERS: Email is not lower-case/,
    ],
    [
      '1st',
      /PROVIDERS: 1st is not lower-case/,
    ],
    [
      'email_primary,email_primary',
      /PROVIDERS: lists a provider twice/,
    ],
  ])('refuses PROVIDERS=%s', (
    value,
    message,
  ) => {
    expect(() => loadConfig({ PROVIDERS: value })).toThrow(message);
  });

  it('names invalid provider settings with the other invalid variables', () => {
    expect(() => loadConfig({
      PORT: 'abc',
      PROVIDER_PUSH_BACKUP_SEED: 'x',
    })).toThrow(/PORT: .*; PROVIDER_PUSH_BACKUP_SEED: /);
  });
});

describe('loadConfig PROVIDER_<NAME>_KIND', () => {
  /** An SES provider in front of the simulated e-mail backup, with the required settings only. */
  const SES = {
    PROVIDERS: 'ses_primary,email_backup,sms_primary,push_primary',
    PROVIDER_SES_PRIMARY_KIND: 'ses',
    PROVIDER_SES_PRIMARY_REGION: 'eu-west-1',
    PROVIDER_SES_PRIMARY_FROM_ADDRESS: 'noreply@example.com',
  };

  it('builds every provider as simulated when no KIND is set', () => {
    expect(loadConfig({}).providers.map((provider) => provider.kind)).toEqual(Array.from(
      { length: 6 },
      () => 'simulated',
    ));

    expect(loadConfig({ PROVIDER_EMAIL_PRIMARY_KIND: 'simulated' })).toEqual(DEFAULTS);
    expect(loadConfig({ PROVIDER_EMAIL_PRIMARY_KIND: '' })).toEqual(DEFAULTS);
  });

  it('reads a valid SES provider with the default timeout and no configuration set', () => {
    expect(loadConfig(SES).providers[0]).toEqual({
      kind: 'ses',
      name: 'ses_primary',
      channel: 'email',
      concurrency: 8,
      callbackSecret: null,
      region: 'eu-west-1',
      fromAddress: 'noreply@example.com',
      configurationSet: null,
      timeoutMs: 10_000,
    });
  });

  it('reads every setting of an SES provider', () => {
    expect(loadConfig({
      ...SES,
      PROVIDER_SES_PRIMARY_CHANNEL: 'email',
      PROVIDER_SES_PRIMARY_REGION: 'us-gov-west-1',
      PROVIDER_SES_PRIMARY_CONFIGURATION_SET: 'gateway-events_1',
      PROVIDER_SES_PRIMARY_TIMEOUT_MS: '30000',
      PROVIDER_SES_PRIMARY_CONCURRENCY: '4',
    }).providers[0]).toEqual({
      kind: 'ses',
      name: 'ses_primary',
      channel: 'email',
      concurrency: 4,
      callbackSecret: null,
      region: 'us-gov-west-1',
      fromAddress: 'noreply@example.com',
      configurationSet: 'gateway-events_1',
      timeoutMs: 30_000,
    });
  });

  it('routes e-mail through an SES provider and a simulated backup together', () => {
    const config = loadConfig({
      ...SES,
      ROUTE_EMAIL: 'ses_primary,email_backup',
    });

    expect(config.routePlans[0]).toEqual({
      channel: 'email',
      providers: [
        'ses_primary',
        'email_backup',
      ],
    });

    expect(config.providers.slice(
      0,
      2,
    ).map((provider) => [
      provider.name,
      provider.kind,
    ])).toEqual([
      [
        'ses_primary',
        'ses',
      ],
      [
        'email_backup',
        'simulated',
      ],
    ]);
  });

  it.each([
    'REGION',
    'FROM_ADDRESS',
  ])('fails at startup, naming PROVIDER_SES_PRIMARY_%s, when it is unset', (variable) => {
    expect(() => loadConfig({
      ...SES,
      [`PROVIDER_SES_PRIMARY_${variable}`]: '',
    })).toThrow(new RegExp(`PROVIDER_SES_PRIMARY_${variable}: is required by a ses provider`));
  });

  it.each([
    [
      'REGION',
      'Europe',
    ],
    [
      'REGION',
      'westeurope',
    ],
    [
      'FROM_ADDRESS',
      'not-an-address',
    ],
    [
      'CONFIGURATION_SET',
      'has spaces',
    ],
    [
      'TIMEOUT_MS',
      '0',
    ],
    [
      'TIMEOUT_MS',
      '30001',
    ],
    [
      'TIMEOUT_MS',
      'abc',
    ],
    [
      'CONCURRENCY',
      '0',
    ],
  ])('fails at startup when PROVIDER_SES_PRIMARY_%s=%s, naming the variable and never the value', (
    variable,
    value,
  ) => {
    const load = () => loadConfig({
      ...SES,
      [`PROVIDER_SES_PRIMARY_${variable}`]: value,
    });

    expect(load).toThrow(new RegExp(`PROVIDER_SES_PRIMARY_${variable}: `));
    expect(load).not.toThrow(value);
  });

  it('says why the SES timeout is capped', () => {
    expect(() => loadConfig({
      ...SES,
      PROVIDER_SES_PRIMARY_TIMEOUT_MS: '30001',
    })).toThrow(/PROVIDER_SES_PRIMARY_TIMEOUT_MS: is at most 30000, so a call ends well within the worker's lease/);
  });

  it('refuses an SES provider of another channel', () => {
    expect(() => loadConfig({
      ...SES,
      PROVIDER_SES_PRIMARY_CHANNEL: 'sms',
    })).toThrow(/PROVIDER_SES_PRIMARY_CHANNEL: a ses provider delivers email only/);
  });

  it('refuses KIND=ses on a default provider of another channel', () => {
    expect(() => loadConfig({
      PROVIDER_SMS_PRIMARY_KIND: 'ses',
      PROVIDER_SMS_PRIMARY_REGION: 'eu-west-1',
      PROVIDER_SMS_PRIMARY_FROM_ADDRESS: 'noreply@example.com',
    })).toThrow(/PROVIDER_SMS_PRIMARY_CHANNEL: a ses provider delivers email only/);
  });

  it('refuses an unknown kind, naming the variable', () => {
    expect(() => loadConfig({
      PROVIDERS: 'email_primary,sms_primary,push_primary,x',
      PROVIDER_X_CHANNEL: 'email',
      PROVIDER_X_KIND: 'pigeon',
    })).toThrow(/PROVIDER_X_KIND: /);
  });

  it.each([
    [
      'LATENCY',
      'fixed:10',
    ],
    [
      'SEED',
      '1',
    ],
    [
      'CALLBACK_SECRET',
      'x'.repeat(32),
    ],
  ])('refuses the simulated setting PROVIDER_SES_PRIMARY_%s on an SES provider', (
    variable,
    value,
  ) => {
    expect(() => loadConfig({
      ...SES,
      [`PROVIDER_SES_PRIMARY_${variable}`]: value,
    })).toThrow(new RegExp(`PROVIDER_SES_PRIMARY_${variable}: is not read by a ses provider`));
  });

  it.each([
    [
      'REGION',
      'eu-west-1',
    ],
    [
      'TIMEOUT_MS',
      '1000',
    ],
  ])('refuses the SES setting PROVIDER_EMAIL_PRIMARY_%s on a simulated provider', (
    variable,
    value,
  ) => {
    expect(() => loadConfig({ [`PROVIDER_EMAIL_PRIMARY_${variable}`]: value })).toThrow(new RegExp(`PROVIDER_EMAIL_PRIMARY_${variable}: is not read by a simulated provider`));
  });

  it('names a bad kind with the other invalid variables', () => {
    expect(() => loadConfig({
      PORT: 'abc',
      PROVIDER_PUSH_BACKUP_KIND: 'pigeon',
    })).toThrow(/PORT: .*; PROVIDER_PUSH_BACKUP_KIND: /);
  });
});

describe('loadConfig PROVIDER_<NAME>_KIND=aws_sms', () => {
  /** An AWS End User Messaging SMS provider in front of the simulated SMS backup, with the required settings only. */
  const AWS_SMS = {
    PROVIDER_SMS_PRIMARY_KIND: 'aws_sms',
    PROVIDER_SMS_PRIMARY_REGION: 'eu-west-1',
    PROVIDER_SMS_PRIMARY_ORIGINATION_IDENTITY: '+15550100',
  };

  it('reads a valid aws_sms provider, transactional with the default timeout', () => {
    const config = loadConfig(AWS_SMS);

    expect(config.providers.find((provider) => provider.name === 'sms_primary')).toEqual({
      kind: 'aws_sms',
      name: 'sms_primary',
      channel: 'sms',
      concurrency: 8,
      callbackSecret: null,
      region: 'eu-west-1',
      originationIdentity: '+15550100',
      messageType: 'transactional',
      timeoutMs: 10_000,
    });

    expect(config.routePlans.find((plan) => plan.channel === 'sms')).toEqual({
      channel: 'sms',
      providers: [
        'sms_primary',
        'sms_backup',
      ],
    });
  });

  it('reads every setting of an aws_sms provider', () => {
    expect(loadConfig({
      ...AWS_SMS,
      PROVIDER_SMS_PRIMARY_CHANNEL: 'sms',
      PROVIDER_SMS_PRIMARY_ORIGINATION_IDENTITY: 'arn:aws:sms-voice:eu-west-1:123456789012:pool/pool-1a2b',
      PROVIDER_SMS_PRIMARY_MESSAGE_TYPE: 'promotional',
      PROVIDER_SMS_PRIMARY_TIMEOUT_MS: '5000',
      PROVIDER_SMS_PRIMARY_CONCURRENCY: '2',
    }).providers.find((provider) => provider.name === 'sms_primary')).toEqual({
      kind: 'aws_sms',
      name: 'sms_primary',
      channel: 'sms',
      concurrency: 2,
      callbackSecret: null,
      region: 'eu-west-1',
      originationIdentity: 'arn:aws:sms-voice:eu-west-1:123456789012:pool/pool-1a2b',
      messageType: 'promotional',
      timeoutMs: 5000,
    });
  });

  it.each([
    'REGION',
    'ORIGINATION_IDENTITY',
  ])('fails at startup, naming PROVIDER_SMS_PRIMARY_%s, when it is unset', (variable) => {
    expect(() => loadConfig({
      ...AWS_SMS,
      [`PROVIDER_SMS_PRIMARY_${variable}`]: '',
    })).toThrow(new RegExp(`PROVIDER_SMS_PRIMARY_${variable}: is required by a aws_sms provider`));
  });

  it.each([
    [
      'MESSAGE_TYPE',
      'marketing',
    ],
    [
      'MESSAGE_TYPE',
      'TRANSACTIONAL',
    ],
    [
      'REGION',
      'Europe',
    ],
    [
      'ORIGINATION_IDENTITY',
      'has spaces',
    ],
    [
      'TIMEOUT_MS',
      '30001',
    ],
    [
      'CONCURRENCY',
      '0',
    ],
  ])('fails at startup when PROVIDER_SMS_PRIMARY_%s=%s, naming the variable and never the value', (
    variable,
    value,
  ) => {
    const load = () => loadConfig({
      ...AWS_SMS,
      [`PROVIDER_SMS_PRIMARY_${variable}`]: value,
    });

    expect(load).toThrow(new RegExp(`PROVIDER_SMS_PRIMARY_${variable}: `));
    expect(load).not.toThrow(value);
  });

  it('names the message types an invalid one may be', () => {
    expect(() => loadConfig({
      ...AWS_SMS,
      PROVIDER_SMS_PRIMARY_MESSAGE_TYPE: 'marketing',
    })).toThrow(/PROVIDER_SMS_PRIMARY_MESSAGE_TYPE: is one of transactional, promotional/);
  });

  it('refuses an aws_sms provider of another channel', () => {
    expect(() => loadConfig({
      ...AWS_SMS,
      PROVIDER_SMS_PRIMARY_CHANNEL: 'email',
    })).toThrow(/PROVIDER_SMS_PRIMARY_CHANNEL: an aws_sms provider delivers sms only/);
  });

  it('refuses KIND=aws_sms on a default provider of another channel', () => {
    expect(() => loadConfig({
      PROVIDER_EMAIL_PRIMARY_KIND: 'aws_sms',
      PROVIDER_EMAIL_PRIMARY_REGION: 'eu-west-1',
      PROVIDER_EMAIL_PRIMARY_ORIGINATION_IDENTITY: '+15550100',
    })).toThrow(/PROVIDER_EMAIL_PRIMARY_CHANNEL: an aws_sms provider delivers sms only/);
  });

  it.each([
    [
      'FROM_ADDRESS',
      'noreply@example.com',
    ],
    [
      'SEED',
      '1',
    ],
  ])('refuses the setting PROVIDER_SMS_PRIMARY_%s of another kind', (
    variable,
    value,
  ) => {
    expect(() => loadConfig({
      ...AWS_SMS,
      [`PROVIDER_SMS_PRIMARY_${variable}`]: value,
    })).toThrow(new RegExp(`PROVIDER_SMS_PRIMARY_${variable}: is not read by a aws_sms provider`));
  });

  it.each([
    [
      'ORIGINATION_IDENTITY',
      '+15550100',
    ],
    [
      'MESSAGE_TYPE',
      'transactional',
    ],
  ])('refuses the aws_sms setting PROVIDER_%s on providers of other kinds', (
    variable,
    value,
  ) => {
    expect(() => loadConfig({ [`PROVIDER_SMS_BACKUP_${variable}`]: value })).toThrow(new RegExp(`PROVIDER_SMS_BACKUP_${variable}: is not read by a simulated provider`));

    expect(() => loadConfig({
      PROVIDERS: 'ses_primary,sms_primary,push_primary',
      PROVIDER_SES_PRIMARY_KIND: 'ses',
      PROVIDER_SES_PRIMARY_REGION: 'eu-west-1',
      PROVIDER_SES_PRIMARY_FROM_ADDRESS: 'noreply@example.com',
      [`PROVIDER_SES_PRIMARY_${variable}`]: value,
    })).toThrow(new RegExp(`PROVIDER_SES_PRIMARY_${variable}: is not read by a ses provider`));
  });
});
