import { describe, expect, it } from 'vitest';
import { hmacCallbackSignatures } from '../../../src/infrastructure/hmac-callback-signatures.js';
import { FakeClock } from '../../support/fakes.js';
import { CALLBACK_SECRET, SIGNED_PROVIDER, testApp, UNSIGNED_PROVIDER } from '../../support/http.js';
import { InMemoryDeliveryUnitOfWork } from '../../support/in-memory-delivery.js';
import { newMessage } from '../../support/messages.js';

const NOW = new Date('2026-12-07T10:05:00.000Z');
const NOW_SECONDS = NOW.getTime() / 1000;

/** The headers of a callback with `rawBody`, signed now with `secret`. */
function signedHeaders(
  rawBody: string,
  secret = CALLBACK_SECRET,
): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-callback-timestamp': String(NOW_SECONDS),
    'x-callback-signature': hmacCallbackSignatures.sign(
      secret,
      NOW_SECONDS,
      rawBody,
    ),
  };
}

describe('POST /v1/providers/{provider}/callbacks', () => {
  it('signs over the raw body as sent, spacing included, and moves the sent message to delivered', async () => {
    const deliveries = new InMemoryDeliveryUnitOfWork();
    const message = newMessage('acct_1');

    message.startAttempt(
      NOW,
      SIGNED_PROVIDER,
    );

    message.markSent(
      NOW,
      'sms_primary_1',
    );

    deliveries.add(message);

    const rawBody = '{ "provider_message_id" : "sms_primary_1",\n  "status": "delivered" }';

    const response = await testApp({
      deliveries,
      callbackClock: new FakeClock(NOW),
    }).inject({
      method: 'POST',
      url: `/v1/providers/${SIGNED_PROVIDER}/callbacks`,
      headers: signedHeaders(rawBody),
      payload: rawBody,
    });

    expect(response.statusCode).toBe(204);
    expect(deliveries.find(message.id)?.snapshot.status).toBe('delivered');
  });

  it('refuses every callback of a provider without a secret with 401, before the body is validated', async () => {
    const rawBody = '{}';

    const response = await testApp({ callbackClock: new FakeClock(NOW) }).inject({
      method: 'POST',
      url: `/v1/providers/${UNSIGNED_PROVIDER}/callbacks`,
      headers: signedHeaders(rawBody),
      payload: rawBody,
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBeUndefined();
    expect(response.json()).toMatchObject({ code: 'invalid_signature' });
  });

  it('checks the signature of an empty body against the empty string', async () => {
    const response = await testApp({ callbackClock: new FakeClock(NOW) }).inject({
      method: 'POST',
      url: `/v1/providers/${SIGNED_PROVIDER}/callbacks`,
      headers: {
        'x-callback-timestamp': String(NOW_SECONDS),
        'x-callback-signature': hmacCallbackSignatures.sign(
          CALLBACK_SECRET,
          NOW_SECONDS,
          '',
        ),
      },
    });

    expect(response.statusCode).toBe(422);
  });
});
