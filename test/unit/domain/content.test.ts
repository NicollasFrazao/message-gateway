import { describe, expect, it } from 'vitest';
import {
  EMAIL_BODY_MAX_LENGTH,
  EMAIL_SUBJECT_MAX_LENGTH,
  PUSH_BODY_MAX_LENGTH,
  PUSH_DATA_LIMITS,
  PUSH_TITLE_MAX_LENGTH,
  SMS_TEXT_MAX_LENGTH,
  countSmsSegments,
  parseEmailContent,
  parsePushContent,
  parseSmsContent,
} from '../../../src/domain/content.js';
import { InvalidContentError } from '../../../src/domain/errors.js';

describe('parseEmailContent', () => {
  it('keeps the subject and text body, and no HTML body when none is given', () => {
    expect(parseEmailContent({
      subject: 'Your code',
      text: 'It is 123456.',
    })).toEqual({
      subject: 'Your code',
      text: 'It is 123456.',
      html: null,
    });
  });

  it('keeps an HTML body', () => {
    expect(parseEmailContent({
      subject: 'Your code',
      text: 'It is 123456.',
      html: '<p>It is <b>123456</b>.</p>',
    }).html).toBe('<p>It is <b>123456</b>.</p>');
  });

  it.each([
    [
      'a blank subject',
      {
        subject: '  ',
        text: 'body',
      },
      /subject is required/,
    ],
    [
      'a blank text body',
      {
        subject: 'subject',
        text: '',
      },
      /text body is required/,
    ],
    [
      'a blank HTML body',
      {
        subject: 'subject',
        text: 'body',
        html: ' ',
      },
      /HTML body is required/,
    ],
    [
      'a subject too long',
      {
        subject: 'a'.repeat(EMAIL_SUBJECT_MAX_LENGTH + 1),
        text: 'body',
      },
      /at most 998/,
    ],
    [
      'a text body too long',
      {
        subject: 'subject',
        text: 'a'.repeat(EMAIL_BODY_MAX_LENGTH + 1),
      },
      /at most 100000/,
    ],
  ])('refuses %s', (
    _case,
    input,
    message,
  ) => {
    expect(() => parseEmailContent(input)).toThrow(InvalidContentError);
    expect(() => parseEmailContent(input)).toThrow(message);
  });
});

describe('countSmsSegments', () => {
  it.each([
    [
      '',
      'gsm7',
      1,
    ],
    [
      'a'.repeat(160),
      'gsm7',
      1,
    ],
    [
      'a'.repeat(161),
      'gsm7',
      2,
    ],
    [
      'a'.repeat(306),
      'gsm7',
      2,
    ],
    [
      'a'.repeat(307),
      'gsm7',
      3,
    ],
    [
      'Ç ñ ü à é è @ £ ¥ Ø Å Δ ß §',
      'gsm7',
      1,
    ],
    [
      'Olá',
      'ucs2',
      1,
    ],
  ])('counts %j as %s in %i segment(s)', (
    text,
    encoding,
    segments,
  ) => {
    expect(countSmsSegments(text)).toEqual({
      encoding,
      segments,
    });
  });

  it('counts an extension character as two septets', () => {
    expect(countSmsSegments('€'.repeat(80))).toEqual({
      encoding: 'gsm7',
      segments: 1,
    });

    expect(countSmsSegments('€'.repeat(81))).toEqual({
      encoding: 'gsm7',
      segments: 2,
    });

    expect(countSmsSegments(`{${'a'.repeat(159)}`)).toEqual({
      encoding: 'gsm7',
      segments: 2,
    });
  });

  it('switches to UCS-2 for a character outside GSM-7', () => {
    expect(countSmsSegments(`${'a'.repeat(70)}ç`)).toEqual({
      encoding: 'ucs2',
      segments: 2,
    });

    expect(countSmsSegments(`${'a'.repeat(69)}õ`)).toEqual({
      encoding: 'ucs2',
      segments: 1,
    });
  });

  it('counts UCS-2 segments of 70, then of 67', () => {
    expect(countSmsSegments('ã'.repeat(70))).toEqual({
      encoding: 'ucs2',
      segments: 1,
    });

    expect(countSmsSegments('ã'.repeat(71))).toEqual({
      encoding: 'ucs2',
      segments: 2,
    });

    expect(countSmsSegments('ã'.repeat(134))).toEqual({
      encoding: 'ucs2',
      segments: 2,
    });

    expect(countSmsSegments('ã'.repeat(135))).toEqual({
      encoding: 'ucs2',
      segments: 3,
    });
  });

  it('counts an emoji as two UCS-2 code units', () => {
    expect(countSmsSegments('😀'.repeat(35))).toEqual({
      encoding: 'ucs2',
      segments: 1,
    });

    expect(countSmsSegments('😀'.repeat(36))).toEqual({
      encoding: 'ucs2',
      segments: 2,
    });
  });
});

describe('parseSmsContent', () => {
  it('keeps the text with its encoding and segment count', () => {
    expect(parseSmsContent({ text: 'Your code is 123456' })).toEqual({
      text: 'Your code is 123456',
      encoding: 'gsm7',
      segments: 1,
    });
  });

  it('accepts the maximum length, counted in characters', () => {
    expect(parseSmsContent({ text: 'a'.repeat(SMS_TEXT_MAX_LENGTH) }).segments).toBe(11);
    expect(parseSmsContent({ text: '😀'.repeat(SMS_TEXT_MAX_LENGTH) }).encoding).toBe('ucs2');
  });

  it('refuses a text over the maximum length', () => {
    expect(() => parseSmsContent({ text: 'a'.repeat(1601) })).toThrow(InvalidContentError);
  });

  it('refuses a blank text', () => {
    expect(() => parseSmsContent({ text: ' \n ' })).toThrow(/SMS text is required/);
  });
});

describe('parsePushContent', () => {
  it('keeps the title, body and data, with an empty data map by default', () => {
    expect(parsePushContent({
      title: 'Hi',
      body: 'You have a message',
    })).toEqual({
      title: 'Hi',
      body: 'You have a message',
      data: {},
    });

    expect(parsePushContent({
      title: 'Hi',
      body: 'Open it',
      data: { screen: 'inbox' },
    }).data).toEqual({ screen: 'inbox' });
  });

  it.each([
    [
      'a blank title',
      {
        title: '',
        body: 'body',
      },
    ],
    [
      'a blank body',
      {
        title: 'title',
        body: ' ',
      },
    ],
    [
      'a title too long',
      {
        title: 'a'.repeat(PUSH_TITLE_MAX_LENGTH + 1),
        body: 'body',
      },
    ],
    [
      'a body too long',
      {
        title: 'title',
        body: 'a'.repeat(PUSH_BODY_MAX_LENGTH + 1),
      },
    ],
    [
      'a nested data value',
      {
        title: 'title',
        body: 'body',
        data: { nested: { deep: 'value' } },
      },
    ],
    [
      'a number in the data',
      {
        title: 'title',
        body: 'body',
        data: { count: 3 },
      },
    ],
    [
      'an empty data key',
      {
        title: 'title',
        body: 'body',
        data: { '': 'value' },
      },
    ],
    [
      'a data key too long',
      {
        title: 'title',
        body: 'body',
        data: { ['k'.repeat(PUSH_DATA_LIMITS.maxKeyLength + 1)]: 'value' },
      },
    ],
    [
      'a data value too long',
      {
        title: 'title',
        body: 'body',
        data: { key: 'v'.repeat(PUSH_DATA_LIMITS.maxValueLength + 1) },
      },
    ],
    [
      'too many data entries',
      {
        title: 'title',
        body: 'body',
        data: Object.fromEntries(Array.from(
          { length: PUSH_DATA_LIMITS.maxEntries + 1 },
          (
            _value,
            index,
          ) => [
            `key${index}`,
            'value',
          ],
        )),
      },
    ],
  ])('refuses %s', (
    _case,
    input,
  ) => {
    expect(() => parsePushContent(input)).toThrow(InvalidContentError);
  });
});
