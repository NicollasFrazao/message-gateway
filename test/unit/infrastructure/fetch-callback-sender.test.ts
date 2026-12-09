import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { hmacCallbackSignatures } from '../../../src/infrastructure/hmac-callback-signatures.js';
import { FetchCallbackSender } from '../../../src/infrastructure/providers/fetch-callback-sender.js';
import { FakeClock } from '../../support/fakes.js';

const SECRET = 'sms-primary-callback-secret-of-32-chars';

/** A request the local server received. */
interface Received {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

let server: Server | undefined;

/** Closes the local server, if one is open, dropping the connections fetch keeps alive. */
async function closeServer(): Promise<void> {
  const open = server;

  server = undefined;

  if (open === undefined) {
    return;
  }

  open.closeAllConnections();

  await new Promise((resolve) => {
    open.close(resolve);
  });
}

afterEach(closeServer);

/** Starts a local server on an ephemeral port that answers every request with `status`; gives its base URL. */
async function listen(
  status: number,
  received: Received[],
): Promise<string> {
  const started = createServer((
    request,
    response,
  ) => {
    let body = '';

    request.setEncoding('utf8');

    request.on(
      'data',
      (chunk: string) => {
        body += chunk;
      },
    );

    request.on(
      'end',
      () => {
        received.push({
          method: request.method,
          url: request.url,
          headers: request.headers,
          body,
        });

        response.statusCode = status;
        response.end(status === 204 ? undefined : 'nope');
      },
    );
  });

  server = started;

  await new Promise<void>((resolve) => {
    started.listen(
      0,
      '127.0.0.1',
      resolve,
    );
  });

  return `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
}

describe('FetchCallbackSender', () => {
  it('posts the signed report to the provider\'s callback route, with a signature that verifies', async () => {
    const received: Received[] = [];
    const errors: Error[] = [];
    const clock = new FakeClock(new Date('2026-12-09T10:00:00.750Z'));

    const sender = new FetchCallbackSender({
      baseUrl: await listen(
        204,
        received,
      ),
      signatures: hmacCallbackSignatures,
      clock,
      onError: (error) => errors.push(error),
    });

    await sender.send({
      provider: 'sms_primary',
      secret: SECRET,
      providerMessageId: 'sms_primary_7',
      status: 'failed',
      reason: 'simulated_delivery_failure',
    });

    expect(errors).toEqual([]);
    expect(received).toHaveLength(1);

    const [request] = received;
    const timestamp = Math.floor(clock.now().getTime() / 1000);

    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('/v1/providers/sms_primary/callbacks');
    expect(request?.headers['content-type']).toBe('application/json');
    expect(request?.headers['x-callback-timestamp']).toBe(String(timestamp));

    expect(JSON.parse(request?.body ?? '')).toEqual({
      provider_message_id: 'sms_primary_7',
      status: 'failed',
      reason: 'simulated_delivery_failure',
    });

    expect(hmacCallbackSignatures.verify(
      SECRET,
      timestamp,
      request?.body ?? '',
      String(request?.headers['x-callback-signature']),
    )).toBe(true);

    expect(hmacCallbackSignatures.verify(
      'another-secret-of-at-least-32-characters',
      timestamp,
      request?.body ?? '',
      String(request?.headers['x-callback-signature']),
    )).toBe(false);
  });

  it('leaves the reason out of a delivered report', async () => {
    const received: Received[] = [];

    const sender = new FetchCallbackSender({
      baseUrl: await listen(
        204,
        received,
      ),
      signatures: hmacCallbackSignatures,
      clock: new FakeClock(),
      onError: () => undefined,
    });

    await sender.send({
      provider: 'sms_primary',
      secret: SECRET,
      providerMessageId: 'sms_primary_1',
      status: 'delivered',
    });

    expect(JSON.parse(received[0]?.body ?? '')).toEqual({
      provider_message_id: 'sms_primary_1',
      status: 'delivered',
    });
  });

  it('reports a non-2xx answer to onError, without rejecting', async () => {
    const errors: Error[] = [];

    const baseUrl = await listen(
      401,
      [],
    );

    const sender = new FetchCallbackSender({
      baseUrl,
      signatures: hmacCallbackSignatures,
      clock: new FakeClock(),
      onError: (error) => errors.push(error),
    });

    await expect(sender.send({
      provider: 'sms_primary',
      secret: SECRET,
      providerMessageId: 'sms_primary_1',
      status: 'delivered',
    })).resolves.toBeUndefined();

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe(`callback to ${baseUrl}/v1/providers/sms_primary/callbacks answered 401: nope`);
  });

  it('reports a network error to onError, without rejecting', async () => {
    const errors: Error[] = [];

    const baseUrl = await listen(
      204,
      [],
    );

    await closeServer();

    const sender = new FetchCallbackSender({
      baseUrl,
      signatures: hmacCallbackSignatures,
      clock: new FakeClock(),
      onError: (error) => errors.push(error),
    });

    await expect(sender.send({
      provider: 'sms_primary',
      secret: SECRET,
      providerMessageId: 'sms_primary_1',
      status: 'delivered',
    })).resolves.toBeUndefined();

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe(`callback to ${baseUrl}/v1/providers/sms_primary/callbacks failed`);
    expect(errors[0]?.cause).toBeInstanceOf(Error);
  });
});
