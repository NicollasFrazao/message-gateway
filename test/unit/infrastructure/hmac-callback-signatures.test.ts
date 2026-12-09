import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hmacCallbackSignatures } from '../../../src/infrastructure/hmac-callback-signatures.js';

const SECRET = 'adapter-callback-secret-of-32-chars';
const TIMESTAMP = 1_796_637_600;
const BODY = '{"provider_message_id":"sms_primary_1","status":"delivered"}';

describe('hmacCallbackSignatures', () => {
  it('signs the HMAC-SHA256 of the timestamp, a dot and the raw body, as sha256=<hex>', () => {
    const expected = createHmac(
      'sha256',
      SECRET,
    ).update(`${TIMESTAMP}.${BODY}`).digest('hex');

    expect(hmacCallbackSignatures.sign(
      SECRET,
      TIMESTAMP,
      BODY,
    )).toBe(`sha256=${expected}`);
  });

  it('verifies its own signature', () => {
    const signature = hmacCallbackSignatures.sign(
      SECRET,
      TIMESTAMP,
      BODY,
    );

    expect(hmacCallbackSignatures.verify(
      SECRET,
      TIMESTAMP,
      BODY,
      signature,
    )).toBe(true);
  });

  it.each([
    [
      'another secret',
      `${SECRET}-other`,
      TIMESTAMP,
      BODY,
    ],
    [
      'another timestamp',
      SECRET,
      TIMESTAMP + 1,
      BODY,
    ],
    [
      'a tampered body',
      SECRET,
      TIMESTAMP,
      BODY.replace(
        'delivered',
        'failed',
      ),
    ],
    [
      'the same body re-serialized',
      SECRET,
      TIMESTAMP,
      JSON.stringify(
        JSON.parse(BODY),
        null,
        1,
      ),
    ],
  ])('refuses a signature made with %s', (
    _case,
    secret,
    timestamp,
    body,
  ) => {
    const signature = hmacCallbackSignatures.sign(
      SECRET,
      TIMESTAMP,
      BODY,
    );

    expect(hmacCallbackSignatures.verify(
      secret,
      timestamp,
      body,
      signature,
    )).toBe(false);
  });

  it.each([
    '',
    'sha256=',
    'sha256=abc',
    'not a signature at all',
  ])('refuses %j, of another length, without throwing', (signature) => {
    expect(hmacCallbackSignatures.verify(
      SECRET,
      TIMESTAMP,
      BODY,
      signature,
    )).toBe(false);
  });

  it('refuses the right digest in upper case', () => {
    const signature = hmacCallbackSignatures.sign(
      SECRET,
      TIMESTAMP,
      BODY,
    );

    expect(hmacCallbackSignatures.verify(
      SECRET,
      TIMESTAMP,
      BODY,
      `sha256=${signature.slice('sha256='.length).toUpperCase()}`,
    )).toBe(false);
  });
});
