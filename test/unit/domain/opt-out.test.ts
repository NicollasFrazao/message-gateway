import { describe, expect, it } from 'vitest';
import type { Channel } from '../../../src/domain/channel.js';
import { InvalidOptOutError, InvalidRecipientError } from '../../../src/domain/errors.js';
import { IDENTIFIER_MAX_LENGTH } from '../../../src/domain/message.js';
import { OptOut } from '../../../src/domain/opt-out.js';
import { parseRecipient } from '../../../src/domain/recipient.js';

const CREATED_AT = new Date('2026-12-07T10:00:00.000Z');

const TOKEN = 'a'.repeat(32);

const valid = {
  id: 'opt_1',
  accountId: 'acct_1',
  channel: 'sms' as Channel,
  recipient: '+5511987654321',
  createdAt: CREATED_AT,
};

describe('OptOut.create', () => {
  it.each([
    [
      'sms',
      '+55 11 98765-4321',
      '+5511987654321',
    ],
    [
      'sms',
      '+55 (11) 98765.4321',
      '+5511987654321',
    ],
    [
      'email',
      ' Jane.Doe@Example.COM ',
      'Jane.Doe@example.com',
    ],
    [
      'push',
      ` ${TOKEN} `,
      TOKEN,
    ],
  ] as const)('normalises a %s recipient written as %j', (
    channel,
    recipient,
    normalised,
  ) => {
    const optOut = OptOut.create({
      ...valid,
      channel,
      recipient,
    });

    expect(optOut).toMatchObject({
      id: 'opt_1',
      accountId: 'acct_1',
      channel,
      recipient: normalised,
      createdAt: CREATED_AT,
    });
  });

  it('refuses a recipient that does not parse for its channel', () => {
    expect(() => OptOut.create({
      ...valid,
      channel: 'email',
      recipient: '+5511987654321',
    })).toThrow(InvalidRecipientError);
  });

  it.each([
    [
      'an empty id',
      { id: '' },
    ],
    [
      'an id over the limit',
      { id: 'a'.repeat(IDENTIFIER_MAX_LENGTH + 1) },
    ],
    [
      'an id with surrounding whitespace',
      { id: ' opt_1' },
    ],
    [
      'an empty account id',
      { accountId: '' },
    ],
    [
      'an unknown channel',
      { channel: 'fax' as Channel },
    ],
    [
      'an invalid creation time',
      { createdAt: new Date('not a date') },
    ],
  ])('refuses %s', (
    _case,
    change,
  ) => {
    expect(() => OptOut.create({
      ...valid,
      ...change,
    })).toThrow(InvalidOptOutError);
  });

  it('accepts an id at the limit', () => {
    expect(() => OptOut.create({
      ...valid,
      id: 'a'.repeat(IDENTIFIER_MAX_LENGTH),
    })).not.toThrow();
  });
});

describe('parseRecipient', () => {
  it('parses with the parser of the channel', () => {
    expect(parseRecipient(
      'sms',
      '+1 415 555 0100',
    ).value).toBe('+14155550100');

    expect(() => parseRecipient(
      'push',
      'short',
    )).toThrow(InvalidRecipientError);
  });
});
