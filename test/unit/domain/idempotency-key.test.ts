import { describe, expect, it } from 'vitest';
import { InvalidIdempotencyKeyError } from '../../../src/domain/errors.js';
import { parseIdempotencyKey } from '../../../src/domain/idempotency-key.js';

describe('parseIdempotencyKey', () => {
  it.each([
    [
      'one character',
      'k',
    ],
    [
      'a UUID',
      '6f1c2a7e-0d4b-4e8a-9a51-3f0c8f1d2b61',
    ],
    [
      '255 characters',
      'k'.repeat(255),
    ],
    [
      '255 characters outside the Basic Multilingual Plane',
      '😀'.repeat(255),
    ],
  ])('accepts %s, unchanged', (
    _case,
    key,
  ) => {
    expect(parseIdempotencyKey(key)).toBe(key);
  });

  it.each([
    [
      'an empty key',
      '',
    ],
    [
      '256 characters',
      'k'.repeat(256),
    ],
  ])('refuses %s', (
    _case,
    key,
  ) => {
    expect(() => parseIdempotencyKey(key)).toThrow(InvalidIdempotencyKeyError);

    expect(() => parseIdempotencyKey(key)).toThrow(expect.objectContaining({ code: 'invalid_idempotency_key' }));
  });
});
