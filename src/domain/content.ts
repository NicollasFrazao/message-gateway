import { InvalidContentError } from './errors.js';
import { parseStringMap } from './string-map.js';

/** The longest e-mail subject: the line length limit of RFC 5322. */
export const EMAIL_SUBJECT_MAX_LENGTH = 998;

/** The longest e-mail body, text or HTML, in characters. */
export const EMAIL_BODY_MAX_LENGTH = 100_000;

/** The longest SMS text, in characters, which is ten concatenated GSM-7 segments and some. */
export const SMS_TEXT_MAX_LENGTH = 1600;

/** Characters in a single GSM-7 SMS. */
const GSM7_SINGLE_SEGMENT_LENGTH = 160;

/** Characters in each part of a concatenated GSM-7 SMS; the user data header takes the rest. */
const GSM7_MULTIPART_SEGMENT_LENGTH = 153;

/** UTF-16 code units in a single UCS-2 SMS. */
const UCS2_SINGLE_SEGMENT_LENGTH = 70;

/** UTF-16 code units in each part of a concatenated UCS-2 SMS. */
const UCS2_MULTIPART_SEGMENT_LENGTH = 67;

/** The longest push notification title. */
export const PUSH_TITLE_MAX_LENGTH = 256;

/** The longest push notification body. */
export const PUSH_BODY_MAX_LENGTH = 2048;

/** How large the data map of a push notification may be. */
export const PUSH_DATA_LIMITS = {
  name: 'push data',
  maxEntries: 32,
  maxKeyLength: 64,
  maxValueLength: 1024,
} as const;

/** The GSM 03.38 basic character set: each one takes one septet. */
const GSM7_BASIC_CHARACTERS = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
);

/** The GSM 03.38 extension table: each one takes two septets, an escape and the character. */
const GSM7_EXTENDED_CHARACTERS = new Set('\f^{}\\[~]|€');

/** How an SMS text is encoded on the air: GSM-7 when every character allows it, UCS-2 otherwise. */
type SmsEncoding = 'gsm7' | 'ucs2';

/** The encoding an SMS text needs, and how many segments it is sent as. */
export interface SmsSegmentation {
  encoding: SmsEncoding;
  segments: number;
}

/** The subject and body of an e-mail, as submitted. */
interface EmailContentInput {
  subject: string;
  text: string;
  html?: string;
}

/** The text of an SMS, as submitted. */
interface SmsContentInput {
  text: string;
}

/** The title, body and data of a push notification, as submitted. */
interface PushContentInput {
  title: string;
  body: string;
  data?: Readonly<Record<string, unknown>>;
}

/** An e-mail's subject and text body, with an optional HTML body. */
export interface EmailContent {
  readonly subject: string;
  readonly text: string;
  readonly html: string | null;
}

/** An SMS text, with the encoding and the segment count it is sent with. */
export interface SmsContent extends SmsSegmentation {
  readonly text: string;
}

/** A push notification's title, body and flat string data map. */
export interface PushContent {
  readonly title: string;
  readonly body: string;
  readonly data: Readonly<Record<string, string>>;
}

/** Content as submitted, for each channel. */
export interface ContentInputs {
  email: EmailContentInput;
  sms: SmsContentInput;
  push: PushContentInput;
}

/**
 * Checks that `value` has at least one non-blank character and at most `maxLength` characters.
 *
 * @throws {@link InvalidContentError} When it does not.
 */
function requireText(
  field: string,
  value: string,
  maxLength: number,
): string {
  if (value.trim().length === 0) {
    throw new InvalidContentError(`${field} is required`);
  }

  if (value.length > maxLength) {
    throw new InvalidContentError(`${field} has at most ${maxLength} characters`);
  }

  return value;
}

/**
 * Validates the content of an e-mail.
 *
 * @throws {@link InvalidContentError} When the subject or the text body is blank, or a field is too long.
 */
export function parseEmailContent(input: EmailContentInput): EmailContent {
  return Object.freeze({
    subject: requireText(
      'the e-mail subject',
      input.subject,
      EMAIL_SUBJECT_MAX_LENGTH,
    ),
    text: requireText(
      'the e-mail text body',
      input.text,
      EMAIL_BODY_MAX_LENGTH,
    ),
    html: input.html === undefined
      ? null
      : requireText(
          'the e-mail HTML body',
          input.html,
          EMAIL_BODY_MAX_LENGTH,
        ),
  });
}

/**
 * Counts the segments an SMS text is sent as.
 *
 * @remarks
 * GSM-7 is used when every character is in the GSM 03.38 table; an extension character such as `€`
 * or `{` takes two septets. Any other character switches the whole text to UCS-2, where a
 * character outside the Basic Multilingual Plane (an emoji) takes two code units. A text that fits
 * one segment uses the whole of it; a longer one loses room in each part to the concatenation header.
 */
export function countSmsSegments(text: string): SmsSegmentation {
  let septets = 0;

  for (const character of text) {
    if (GSM7_BASIC_CHARACTERS.has(character)) {
      septets += 1;
    } else if (GSM7_EXTENDED_CHARACTERS.has(character)) {
      septets += 2;
    } else {
      return {
        encoding: 'ucs2',
        segments: segmentsFor(
          text.length,
          UCS2_SINGLE_SEGMENT_LENGTH,
          UCS2_MULTIPART_SEGMENT_LENGTH,
        ),
      };
    }
  }

  return {
    encoding: 'gsm7',
    segments: segmentsFor(
      septets,
      GSM7_SINGLE_SEGMENT_LENGTH,
      GSM7_MULTIPART_SEGMENT_LENGTH,
    ),
  };
}

/** Counts how many segments `units` of text take, given the room in a single and in a concatenated segment. */
function segmentsFor(
  units: number,
  singleLength: number,
  multipartLength: number,
): number {
  if (units <= singleLength) {
    return 1;
  }

  return Math.ceil(units / multipartLength);
}

/**
 * Validates the text of an SMS and computes its segment count.
 *
 * @remarks
 * The length limit counts characters (code points), what a person writing the text sees.
 *
 * @throws {@link InvalidContentError} When the text is blank or longer than {@link SMS_TEXT_MAX_LENGTH} characters.
 */
export function parseSmsContent(input: SmsContentInput): SmsContent {
  if (input.text.trim().length === 0) {
    throw new InvalidContentError('the SMS text is required');
  }

  if (Array.from(input.text).length > SMS_TEXT_MAX_LENGTH) {
    throw new InvalidContentError(`the SMS text has at most ${SMS_TEXT_MAX_LENGTH} characters`);
  }

  return Object.freeze({
    text: input.text,
    ...countSmsSegments(input.text),
  });
}

/**
 * Validates the content of a push notification.
 *
 * @throws {@link InvalidContentError} When the title or body is blank or too long, or the data map
 * is not a flat map of strings within {@link PUSH_DATA_LIMITS}.
 */
export function parsePushContent(input: PushContentInput): PushContent {
  return Object.freeze({
    title: requireText(
      'the push title',
      input.title,
      PUSH_TITLE_MAX_LENGTH,
    ),
    body: requireText(
      'the push body',
      input.body,
      PUSH_BODY_MAX_LENGTH,
    ),
    data: parseStringMap(
      input.data ?? {},
      PUSH_DATA_LIMITS,
      (reason) => new InvalidContentError(reason),
    ),
  });
}
