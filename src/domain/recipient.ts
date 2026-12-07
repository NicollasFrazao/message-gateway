import type { Channel } from './channel.js';
import { InvalidRecipientError } from './errors.js';

/** The longest e-mail address a mail server must accept (RFC 5321, a forward path less its brackets). */
export const EMAIL_ADDRESS_MAX_LENGTH = 254;

/** The fewest digits after the `+` of a phone number. */
const PHONE_NUMBER_MIN_DIGITS = 8;

/** The most digits after the `+` of a phone number (E.164). */
const PHONE_NUMBER_MAX_DIGITS = 15;

/** The shortest device token accepted. */
export const DEVICE_TOKEN_MIN_LENGTH = 32;

/** The longest device token accepted. */
export const DEVICE_TOKEN_MAX_LENGTH = 4096;

/** One local part, one `@`, and a domain with at least one dot; no whitespace anywhere. */
const EMAIL_ADDRESS_PATTERN = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u;

/** The separators people write inside phone numbers, removed before the number is checked. */
const PHONE_SEPARATORS = /[\s().-]/gu;

/** A `+`, a first digit that is not 0 (no country code starts with 0), and the remaining digits. */
const PHONE_NUMBER_PATTERN = new RegExp(
  `^\\+[1-9]\\d{${PHONE_NUMBER_MIN_DIGITS - 1},${PHONE_NUMBER_MAX_DIGITS - 1}}$`,
  'u',
);

const DEVICE_TOKEN_PATTERN = new RegExp(
  `^[A-Za-z0-9:_-]{${DEVICE_TOKEN_MIN_LENGTH},${DEVICE_TOKEN_MAX_LENGTH}}$`,
  'u',
);

/** An e-mail address, trimmed and with its domain lower-cased. */
export class EmailAddress {
  /** The normalised address. */
  readonly value: string;

  private constructor(value: string) {
    this.value = value;
  }

  /**
   * Parses and normalises an e-mail address.
   *
   * @remarks
   * Only the domain is lower-cased: the local part is case-sensitive by the standard, even though
   * most servers ignore its case.
   *
   * @throws {@link InvalidRecipientError} when the address is too long or not of the form `local@domain.tld`.
   */
  static parse(input: string): EmailAddress {
    const trimmed = input.trim();

    if (trimmed.length > EMAIL_ADDRESS_MAX_LENGTH) {
      throw new InvalidRecipientError(`an e-mail address has at most ${EMAIL_ADDRESS_MAX_LENGTH} characters`);
    }

    if (!EMAIL_ADDRESS_PATTERN.test(trimmed)) {
      throw new InvalidRecipientError('an e-mail address is of the form local@domain.tld');
    }

    const separator = trimmed.indexOf('@');

    return new EmailAddress(`${trimmed.slice(
      0,
      separator,
    )}@${trimmed.slice(separator + 1).toLowerCase()}`);
  }
}

/** A phone number in E.164 form: `+` and 8 to 15 digits, separators removed. */
export class PhoneNumber {
  /** The number in E.164 form, such as `+5511987654321`. */
  readonly value: string;

  private constructor(value: string) {
    this.value = value;
  }

  /**
   * Parses a phone number, removing spaces, dots, dashes and parentheses.
   *
   * @throws {@link InvalidRecipientError} when what is left is not `+` and 8 to 15 digits.
   */
  static parse(input: string): PhoneNumber {
    const stripped = input.replace(
      PHONE_SEPARATORS,
      '',
    );

    if (!PHONE_NUMBER_PATTERN.test(stripped)) {
      throw new InvalidRecipientError(`a phone number is + followed by ${PHONE_NUMBER_MIN_DIGITS} to ${PHONE_NUMBER_MAX_DIGITS} digits`);
    }

    return new PhoneNumber(stripped);
  }
}

/** The token a push service gives an app installation, used as the address of a push notification. */
export class DeviceToken {
  /** The token, trimmed. */
  readonly value: string;

  private constructor(value: string) {
    this.value = value;
  }

  /**
   * Parses a device token.
   *
   * @throws {@link InvalidRecipientError} when it is not 32 to 4096 characters of letters, digits, `:`, `_` or `-`.
   */
  static parse(input: string): DeviceToken {
    const trimmed = input.trim();

    if (!DEVICE_TOKEN_PATTERN.test(trimmed)) {
      throw new InvalidRecipientError(
        `a device token is ${DEVICE_TOKEN_MIN_LENGTH} to ${DEVICE_TOKEN_MAX_LENGTH} characters of letters, digits, ':', '_' or '-'`,
      );
    }

    return new DeviceToken(trimmed);
  }
}

/** The address of a message on its channel. */
export type Recipient = EmailAddress | PhoneNumber | DeviceToken;

/**
 * Parses and normalises a recipient for its channel: an e-mail address, a phone number or a device token.
 *
 * @throws {@link InvalidRecipientError} when it does not parse for the channel.
 */
export function parseRecipient(
  channel: Channel,
  input: string,
): Recipient {
  switch (channel) {
    case 'email':
      return EmailAddress.parse(input);
    case 'sms':
      return PhoneNumber.parse(input);
    case 'push':
      return DeviceToken.parse(input);
  }
}
