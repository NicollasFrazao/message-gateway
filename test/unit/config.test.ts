import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

describe('loadConfig', () => {
  it('falls back to the docker compose defaults', () => {
    expect(loadConfig({})).toEqual({
      databaseUrl: 'postgres://gateway:gateway@localhost:5432/gateway',
      port: 3000,
      logLevel: 'info',
      apiKeyCacheTtlSeconds: 30,
    });
  });

  it('reads every setting from the environment', () => {
    expect(loadConfig({
      DATABASE_URL: 'postgresql://app:secret@db:5433/messages',
      PORT: '8080',
      LOG_LEVEL: 'debug',
      API_KEY_CACHE_TTL_SECONDS: '5',
    })).toEqual({
      databaseUrl: 'postgresql://app:secret@db:5433/messages',
      port: 8080,
      logLevel: 'debug',
      apiKeyCacheTtlSeconds: 5,
    });
  });

  it('treats an empty value as unset', () => {
    expect(loadConfig({
      DATABASE_URL: '',
      PORT: '',
      LOG_LEVEL: '',
      API_KEY_CACHE_TTL_SECONDS: '',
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
