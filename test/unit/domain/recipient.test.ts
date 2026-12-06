import { describe, expect, it } from 'vitest';
import { DomainError, InvalidRecipientError } from '../../../src/domain/errors.js';
import {
  DEVICE_TOKEN_MAX_LENGTH,
  DEVICE_TOKEN_MIN_LENGTH,
  DeviceToken,
  EMAIL_ADDRESS_MAX_LENGTH,
  EmailAddress,
  PhoneNumber,
} from '../../../src/domain/recipient.js';

describe('EmailAddress', () => {
  it('trims the address and lower-cases the domain only', () => {
    expect(EmailAddress.parse('  Ana.Silva@Example.COM ').value).toBe('Ana.Silva@example.com');
  });

  it('accepts an address of exactly the maximum length', () => {
    const local = 'a'.repeat(EMAIL_ADDRESS_MAX_LENGTH - '@example.com'.length);

    expect(EmailAddress.parse(`${local}@example.com`).value).toHaveLength(EMAIL_ADDRESS_MAX_LENGTH);
  });

  it('refuses an address longer than the maximum', () => {
    const local = 'a'.repeat(EMAIL_ADDRESS_MAX_LENGTH - '@example.com'.length + 1);

    expect(() => EmailAddress.parse(`${local}@example.com`)).toThrow(/at most 254 characters/);
  });

  it.each([
    '',
    'ana',
    'ana@',
    '@example.com',
    'ana@example',
    'ana@@example.com',
    'ana silva@example.com',
    'ana@example..com',
  ])('refuses %j', (input) => {
    expect(() => EmailAddress.parse(input)).toThrow(InvalidRecipientError);
  });

  it('throws a typed domain error with a stable code', () => {
    let caught: unknown;

    try {
      EmailAddress.parse('nope');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DomainError);

    expect(caught).toMatchObject({
      name: 'InvalidRecipientError',
      code: 'invalid_recipient',
    });
  });
});

describe('PhoneNumber', () => {
  it.each([
    [
      '+55 11 98765-4321',
      '+5511987654321',
    ],
    [
      '+1 (415) 555.0100',
      '+14155550100',
    ],
    [
      '+4915112345678',
      '+4915112345678',
    ],
  ])('normalises %j to %j', (
    input,
    expected,
  ) => {
    expect(PhoneNumber.parse(input).value).toBe(expected);
  });

  it('accepts 8 and 15 digits', () => {
    expect(PhoneNumber.parse('+12345678').value).toBe('+12345678');
    expect(PhoneNumber.parse('+123456789012345').value).toBe('+123456789012345');
  });

  it.each([
    '5511987654321',
    '+1234567',
    '+1234567890123456',
    '+0511987654321',
    '+55 11 9876a4321',
    '++5511987654321',
    '',
  ])('refuses %j', (input) => {
    expect(() => PhoneNumber.parse(input)).toThrow(InvalidRecipientError);
  });
});

describe('DeviceToken', () => {
  it('accepts letters, digits, colons, underscores and dashes, trimmed', () => {
    const token = 'fcm:APA91b_Ab-cdefghijklmnopqrstuvwxyz0123456789';

    expect(DeviceToken.parse(` ${token} `).value).toBe(token);
  });

  it('accepts the shortest and the longest token', () => {
    expect(DeviceToken.parse('a'.repeat(DEVICE_TOKEN_MIN_LENGTH)).value).toHaveLength(32);
    expect(DeviceToken.parse('a'.repeat(DEVICE_TOKEN_MAX_LENGTH)).value).toHaveLength(4096);
  });

  it.each([
    [
      'too short',
      'a'.repeat(31),
    ],
    [
      'too long',
      'a'.repeat(4097),
    ],
    [
      'a slash',
      `${'a'.repeat(32)}/`,
    ],
    [
      'a space inside',
      `${'a'.repeat(16)} ${'a'.repeat(16)}`,
    ],
  ])('refuses a token %s', (
    _case,
    input,
  ) => {
    expect(() => DeviceToken.parse(input)).toThrow(InvalidRecipientError);
  });
});
