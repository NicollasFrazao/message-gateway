import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

describe('loadConfig', () => {
  it('falls back to the docker compose defaults', () => {
    expect(loadConfig({})).toEqual({
      databaseUrl: 'postgres://gateway:gateway@localhost:6432/gateway',
      migrationDatabaseUrl: 'postgres://gateway:gateway@localhost:5432/gateway',
      apiDatabasePoolSize: 10,
      workerDatabasePoolSize: 3,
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
    });
  });

  it('reads every setting from the environment', () => {
    expect(loadConfig({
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
    })).toEqual({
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
    });
  });

  it('treats an empty value as unset', () => {
    expect(loadConfig({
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

  it.each([
    'abc',
    '0',
    '-1',
    '1.5',
    '65536',
  ])('refuses PORT=%s', (value) => {
    expect(() => loadConfig({ PORT: value })).toThrow(/^invalid configuration: PORT: /);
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
