import { CHANNELS, type Channel } from './channel.js';
import { InvalidOptOutError } from './errors.js';
import { IDENTIFIER_MAX_LENGTH } from './message.js';
import { parseRecipient } from './recipient.js';

/** What an opt-out is created from; the recipient as the client wrote it. */
export interface OptOutInput {
  id: string;
  accountId: string;
  channel: Channel;
  recipient: string;
  createdAt: Date;
}

/**
 * Checks that an id has 1 to {@link IDENTIFIER_MAX_LENGTH} characters and no surrounding whitespace.
 *
 * @throws {@link InvalidOptOutError} when it does not.
 */
function requireIdentifier(
  field: string,
  value: string,
): string {
  if (
    value.length === 0
    || value.length > IDENTIFIER_MAX_LENGTH
    || value.trim() !== value
  ) {
    throw new InvalidOptOutError(`the ${field} has 1 to ${IDENTIFIER_MAX_LENGTH} characters and no surrounding whitespace`);
  }

  return value;
}

/**
 * A recipient an account must no longer send to on one channel.
 *
 * @remarks
 * The recipient is stored normalised, through the same parsers a message uses, so `+55 11 98765-4321`
 * and `+5511987654321` are one opt-out. Its rules repeat the `CHECK` constraints of
 * `migrations/004_opt_outs.sql`, and the pair (channel, recipient) is unique per account there.
 */
export class OptOut {
  readonly id: string;

  readonly accountId: string;

  readonly channel: Channel;

  /** The normalised recipient: an e-mail address, an E.164 phone number or a device token. */
  readonly recipient: string;

  readonly createdAt: Date;

  private constructor(input: OptOutInput) {
    this.id = input.id;
    this.accountId = input.accountId;
    this.channel = input.channel;
    this.recipient = input.recipient;
    this.createdAt = input.createdAt;
  }

  /**
   * Validates an opt-out and normalises its recipient for its channel.
   *
   * @throws {@link InvalidOptOutError} when the id, the account id, the channel or the creation time is invalid.
   * @throws {@link InvalidRecipientError} when the recipient does not parse for the channel.
   */
  static create(input: OptOutInput): OptOut {
    if (!CHANNELS.includes(input.channel)) {
      throw new InvalidOptOutError(`the channel is one of ${CHANNELS.join(', ')}`);
    }

    if (Number.isNaN(input.createdAt.getTime())) {
      throw new InvalidOptOutError('createdAt is not a valid date');
    }

    return new OptOut({
      id: requireIdentifier(
        'opt-out id',
        input.id,
      ),
      accountId: requireIdentifier(
        'account id',
        input.accountId,
      ),
      channel: input.channel,
      recipient: parseRecipient(
        input.channel,
        input.recipient,
      ).value,
      createdAt: input.createdAt,
    });
  }
}
