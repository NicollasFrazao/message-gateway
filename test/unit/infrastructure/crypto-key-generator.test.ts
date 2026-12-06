import { describe, expect, it } from 'vitest';
import { cryptoKeyGenerator, uuidIdGenerator } from '../../../src/infrastructure/crypto-key-generator.js';
import { systemClock } from '../../../src/infrastructure/system-clock.js';

describe('cryptoKeyGenerator', () => {
  it('makes 32-byte secrets in base64url, never the same twice', () => {
    const first = cryptoKeyGenerator.randomSecret();

    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cryptoKeyGenerator.randomSecret()).not.toBe(first);
  });

  it('hashes with SHA-256', () => {
    expect(Buffer.from(cryptoKeyGenerator.sha256('abc')).toString('hex')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('uuidIdGenerator and systemClock', () => {
  it('makes UUIDs', () => {
    expect(uuidIdGenerator.next()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('reads the system time', () => {
    expect(Math.abs(systemClock.now().getTime() - Date.now())).toBeLessThan(1000);
  });
});
