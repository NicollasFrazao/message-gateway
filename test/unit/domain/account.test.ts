import { describe, expect, it } from 'vitest';
import { Account, ACCOUNT_NAME_MAX_LENGTH, DEFAULT_RATE_LIMIT } from '../../../src/domain/account.js';
import { InvalidAccountError } from '../../../src/domain/errors.js';
import { IDENTIFIER_MAX_LENGTH } from '../../../src/domain/message.js';

const valid = {
  id: 'acct_1',
  name: 'Acme',
  rateLimit: {
    perSecond: 5,
    burst: 10,
  },
};

describe('Account.create', () => {
  it('keeps a valid account and trims its name', () => {
    const account = Account.create({
      ...valid,
      name: '  Acme Ltd ',
    });

    expect(account).toMatchObject({
      id: 'acct_1',
      name: 'Acme Ltd',
      rateLimit: {
        perSecond: 5,
        burst: 10,
      },
    });
  });

  it('accepts the limits themselves', () => {
    expect(() => Account.create({
      id: 'a'.repeat(IDENTIFIER_MAX_LENGTH),
      name: 'n'.repeat(ACCOUNT_NAME_MAX_LENGTH),
      rateLimit: {
        perSecond: 1,
        burst: 1,
      },
    })).not.toThrow();
  });

  it('has a default rate limit that passes its own rules', () => {
    expect(Account.create({
      ...valid,
      rateLimit: DEFAULT_RATE_LIMIT,
    }).rateLimit).toEqual(DEFAULT_RATE_LIMIT);
  });

  it.each([
    '',
    ' acct',
    'a'.repeat(IDENTIFIER_MAX_LENGTH + 1),
  ])('refuses the id %j', (id) => {
    expect(() => Account.create({
      ...valid,
      id,
    })).toThrow(InvalidAccountError);
  });

  it.each([
    '',
    '   ',
    'n'.repeat(ACCOUNT_NAME_MAX_LENGTH + 1),
  ])('refuses the name %j', (name) => {
    expect(() => Account.create({
      ...valid,
      name,
    })).toThrow(/account name/);
  });

  it.each([
    [
      0,
      0,
    ],
    [
      -1,
      1,
    ],
    [
      1.5,
      2,
    ],
  ])('refuses %d per second (burst %d)', (
    perSecond,
    burst,
  ) => {
    expect(() => Account.create({
      ...valid,
      rateLimit: {
        perSecond,
        burst,
      },
    })).toThrow(/rate limit per second/);
  });

  it.each([
    [
      5,
      4,
    ],
    [
      5,
      5.5,
    ],
  ])('refuses a burst of %d under %d per second', (
    perSecond,
    burst,
  ) => {
    expect(() => Account.create({
      ...valid,
      rateLimit: {
        perSecond,
        burst,
      },
    })).toThrow(/burst/);
  });

  it('carries the invalid_account code', () => {
    expect(() => Account.create({
      ...valid,
      name: '',
    })).toThrow(expect.objectContaining({ code: 'invalid_account' }));
  });
});
