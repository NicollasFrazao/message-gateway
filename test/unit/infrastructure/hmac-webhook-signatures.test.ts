import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hmacWebhookSignatures } from '../../../src/infrastructure/hmac-webhook-signatures.js';
import { verify } from '../../../src/webhook-verify.js';

const SECRET = 'whsec_adapter-current-secret';
const PREVIOUS_SECRET = 'whsec_adapter-previous-secret';
const NOW = 1_796_637_600;
const BODY = '{"id":"evt_1","event":"message.sent"}';

describe('hmacWebhookSignatures', () => {
  it('signs the HMAC-SHA256 of the timestamp, a dot and the raw body, as t=<unix>,v1=<hex>', () => {
    const expected = createHmac(
      'sha256',
      SECRET,
    ).update(`${NOW}.${BODY}`).digest('hex');

    expect(hmacWebhookSignatures.sign(
      [SECRET],
      BODY,
      NOW,
    )).toBe(`t=${NOW},v1=${expected}`);
  });

  it('writes a header the receiver verifies, with every secret it signed with', () => {
    const header = hmacWebhookSignatures.sign(
      [
        SECRET,
        PREVIOUS_SECRET,
      ],
      BODY,
      NOW,
    );

    for (const secret of [
      SECRET,
      PREVIOUS_SECRET,
    ]) {
      expect(verify(
        secret,
        BODY,
        header,
        { nowSeconds: NOW },
      )).toBe(true);
    }
  });

  it('throws a RangeError without a secret', () => {
    expect(() => hmacWebhookSignatures.sign(
      [],
      BODY,
      NOW,
    )).toThrow(RangeError);
  });
});
