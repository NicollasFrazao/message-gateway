import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

describe('loadConfig', () => {
  it('falls back to the docker compose defaults', () => {
    expect(loadConfig({})).toEqual({
      databaseUrl: 'postgres://gateway:gateway@localhost:5432/gateway',
      port: 3000,
      logLevel: 'info',
      apiKeyCacheTtlSeconds: 30,
      redis: { url: 'redis://localhost:6379' },
    });
  });

  it('reads every setting from the environment', () => {
    expect(loadConfig({
      DATABASE_URL: 'postgresql://app:secret@db:5433/messages',
      PORT: '8080',
      LOG_LEVEL: 'debug',
      API_KEY_CACHE_TTL_SECONDS: '5',
      REDIS_URL: 'redis://cache:6380/2',
    })).toEqual({
      databaseUrl: 'postgresql://app:secret@db:5433/messages',
      port: 8080,
      logLevel: 'debug',
      apiKeyCacheTtlSeconds: 5,
      redis: { url: 'redis://cache:6380/2' },
    });
  });

  it('treats an empty value as unset', () => {
    expect(loadConfig({
      DATABASE_URL: '',
      PORT: '',
      LOG_LEVEL: '',
      API_KEY_CACHE_TTL_SECONDS: '',
      REDIS_URL: '',
    })).toEqual(loadConfig({}));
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
