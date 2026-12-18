import { describe, expect, it } from 'vitest';
import {
  dispatchWebhookDeliveries,
  WEBHOOK_DELIVERY_SKIPPED_DISABLED,
  type WebhookDispatchDependencies,
} from '../../../src/application/dispatch-webhook-deliveries.js';
import type {
  ClaimedWebhookDelivery,
  WebhookDispatchReader,
  WebhookDispatchTarget,
  WebhookRequest,
  WebhookSender,
  WebhookSendResult,
  WebhookSignatures,
} from '../../../src/application/ports.js';
import { Webhook } from '../../../src/domain/webhook.js';
import { hmacWebhookSignatures } from '../../../src/infrastructure/hmac-webhook-signatures.js';
import { verify } from '../../../src/webhook-verify.js';
import { deliveredPayload } from '../../contract/webhook-delivery-queue.contract.js';
import { FakeClock, RecordingMetrics } from '../../support/fakes.js';

const START = new Date('2026-12-16T10:00:00.000Z');
const SECRET = 'whsec_current';
const OLD_SECRET = 'whsec_previous';

/** A sender that answers each request with the next scripted result, or a thrown error, and keeps the requests. */
class ScriptedSender implements WebhookSender {
  readonly requests: WebhookRequest[] = [];

  readonly #script: (WebhookSendResult | Error)[];

  readonly #clock: FakeClock;

  readonly #latencyMs: number;

  constructor(
    script: (WebhookSendResult | Error)[],
    clock: FakeClock,
    latencyMs = 0,
  ) {
    this.#script = script;
    this.#clock = clock;
    this.#latencyMs = latencyMs;
  }

  send(request: WebhookRequest): Promise<WebhookSendResult> {
    this.requests.push(request);
    this.#clock.advance(this.#latencyMs);

    const next = this.#script.shift() ?? new Error('nothing scripted');

    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
}

/** A reader over a fixed list of webhooks, counting its reads. */
class FixedReader implements WebhookDispatchReader {
  reads: (readonly string[])[] = [];

  readonly #targets: WebhookDispatchTarget[];

  constructor(targets: WebhookDispatchTarget[]) {
    this.#targets = targets;
  }

  findManyIncludingDeleted(ids: readonly string[]): Promise<WebhookDispatchTarget[]> {
    this.reads.push(ids);

    return Promise.resolve(this.#targets.filter((target) => ids.includes(target.webhook.id)));
  }
}

/** A live webhook `id` at an https URL, enabled unless told otherwise. */
function webhook(
  id: string,
  enabled = true,
): Webhook {
  return Webhook.create({
    id,
    accountId: 'acct-1',
    url: `https://${id}.example.com/hooks`,
    events: null,
    enabled,
    secret: SECRET,
    now: new Date('2026-12-01T00:00:00.000Z'),
    allowLocalhost: false,
  });
}

/** A claimed delivery of event `eventId` to `webhookId`, written at `createdAt`, with `attempts` before it. */
function claimed(
  webhookId: string,
  overrides: Partial<ClaimedWebhookDelivery> = {},
): ClaimedWebhookDelivery {
  const eventId = overrides.eventId ?? 'evt-1';

  return {
    id: `whd-${webhookId}-${eventId}`,
    webhookId,
    accountId: 'acct-1',
    eventId,
    eventType: 'message.delivered',
    payload: deliveredPayload(
      eventId,
      'msg-1',
    ),
    attempts: 0,
    createdAt: START,
    attemptLimit: null,
    deadlineAt: null,
    leaseExpiresAt: new Date(START.getTime() + 60_000),
    ...overrides,
  };
}

/** A response with `statusCode`, `retryAfter` and a duration of 12 ms. */
function response(
  statusCode: number,
  retryAfter: string | null = null,
): WebhookSendResult {
  return {
    kind: 'response',
    statusCode,
    retryAfter,
    durationMs: 12,
  };
}

/** The dependencies of a case, with what it checks kept. */
interface Harness {
  readonly dependencies: WebhookDispatchDependencies;
  readonly clock: FakeClock;
  readonly sender: ScriptedSender;
  readonly reader: FixedReader;
  readonly metrics: RecordingMetrics;
  readonly failures: {
    delivery: ClaimedWebhookDelivery;
    error: unknown;
  }[];
}

/** Builds the dependencies of a case over `targets`, the sender answering with `script`. */
function harness(
  targets: WebhookDispatchTarget[],
  script: (WebhookSendResult | Error)[],
  signatures: WebhookSignatures = hmacWebhookSignatures,
): Harness {
  const clock = new FakeClock(START);

  const sender = new ScriptedSender(
    script,
    clock,
  );

  const reader = new FixedReader(targets);
  const metrics = new RecordingMetrics();
  const failures: Harness['failures'] = [];

  return {
    clock,
    sender,
    reader,
    metrics,
    failures,
    dependencies: {
      webhooks: reader,
      sender,
      signatures,
      clock,
      metrics,
      retryPolicy: {
        baseDelayMs: 1000,
        maxDelayMs: 3_600_000,
        maxAttempts: 10,
      },
      random: () => 0.5,
      disabledRetryDelayMs: 60_000,
      failureRetryDelayMs: 5000,
      onDeliveryFailed: (
        delivery,
        error,
      ) => {
        failures.push({
          delivery,
          error,
        });
      },
    },
  };
}

/** The live target of `hook`. */
function live(hook: Webhook): WebhookDispatchTarget {
  return {
    webhook: hook,
    deleted: false,
  };
}

describe('dispatchWebhookDeliveries', () => {
  it('posts the payload with the shared headers and settles a 2xx as delivered with its attempt', async () => {
    const hook = webhook('wh-a');

    const test = harness(
      [live(hook)],
      [response(204)],
    );

    const delivery = claimed(
      'wh-a',
      { attempts: 2 },
    );

    const verdicts = await dispatchWebhookDeliveries(
      test.dependencies,
      [delivery],
    );

    expect(verdicts).toEqual([
      {
        kind: 'settle',
        status: 'delivered',
        lastStatusCode: 204,
        reason: null,
        attempt: {
          at: START,
          statusCode: 204,
          reason: null,
          durationMs: 12,
        },
      },
    ]);

    const [request] = test.sender.requests;

    expect(request?.url).toBe('https://wh-a.example.com/hooks');
    expect(request?.body).toBe(JSON.stringify(delivery.payload));
    expect(JSON.parse(request?.body ?? '')).toEqual(delivery.payload);

    const {
      'X-Webhook-Signature': signature,
      ...others
    } = request?.headers ?? {};

    expect(others).toEqual({
      'Content-Type': 'application/json',
      'X-Webhook-Id': 'evt-1',
      'X-Webhook-Event': 'message.delivered',
      'X-Webhook-Attempt': '3',
    });

    expect(signature).toMatch(/^t=1797415200,v1=[0-9a-f]{64}$/);

    expect(verify(
      SECRET,
      request?.body ?? '',
      request?.headers['X-Webhook-Signature'] ?? '',
      { nowSeconds: 1_797_415_200 },
    )).toBe(true);
  });

  it('reads the webhooks of a batch once, and gives every webhook of an event the same X-Webhook-Id', async () => {
    const test = harness(
      [
        live(webhook('wh-a')),
        live(webhook('wh-b')),
      ],
      [
        response(200),
        response(200),
        response(200),
      ],
    );

    await dispatchWebhookDeliveries(
      test.dependencies,
      [
        claimed('wh-a'),
        claimed('wh-b'),
        claimed(
          'wh-a',
          { eventId: 'evt-2' },
        ),
      ],
    );

    expect(test.reader.reads).toEqual([
      [
        'wh-a',
        'wh-b',
      ],
    ]);

    expect(test.sender.requests.map((request) => request.headers['X-Webhook-Id'])).toEqual([
      'evt-1',
      'evt-1',
      'evt-2',
    ]);
  });

  it('retries a 503 after backoff, then delivers it on the next attempt with the same X-Webhook-Id', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [
        response(503),
        response(200),
      ],
    );

    const [first] = await dispatchWebhookDeliveries(
      test.dependencies,
      [claimed('wh-a')],
    );

    expect(first).toEqual({
      kind: 'retry_later',
      at: new Date(START.getTime() + 500),
      lastStatusCode: 503,
      reason: 'http_503',
      attempt: {
        at: START,
        statusCode: 503,
        reason: 'http_503',
        durationMs: 12,
      },
    });

    test.clock.advance(500);

    const [second] = await dispatchWebhookDeliveries(
      test.dependencies,
      [
        claimed(
          'wh-a',
          { attempts: 1 },
        ),
      ],
    );

    expect(second).toMatchObject({
      kind: 'settle',
      status: 'delivered',
      lastStatusCode: 200,
    });

    expect(test.sender.requests.map((request) => [
      request.headers['X-Webhook-Id'],
      request.headers['X-Webhook-Attempt'],
    ])).toEqual([
      [
        'evt-1',
        '1',
      ],
      [
        'evt-1',
        '2',
      ],
    ]);
  });

  it('gives up a 400 at once as failed, with its attempt', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [response(400)],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [claimed('wh-a')],
    )).toEqual([
      {
        kind: 'settle',
        status: 'failed',
        lastStatusCode: 400,
        reason: 'http_400',
        attempt: {
          at: START,
          statusCode: 400,
          reason: 'http_400',
          durationMs: 12,
        },
      },
    ]);
  });

  it('fails a blocked address at once, with no status code', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [
        {
          kind: 'blocked_address',
          durationMs: 3,
        },
      ],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [claimed('wh-a')],
    )).toEqual([
      {
        kind: 'settle',
        status: 'failed',
        lastStatusCode: null,
        reason: 'blocked_address',
        attempt: {
          at: START,
          statusCode: null,
          reason: 'blocked_address',
          durationMs: 3,
        },
      },
    ]);
  });

  it('honours Retry-After in seconds, measured from when the response arrived', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [
        response(
          429,
          '30',
        ),
      ],
    );

    const sender = new ScriptedSender(
      [
        response(
          429,
          '30',
        ),
      ],
      test.clock,
      250,
    );

    const [verdict] = await dispatchWebhookDeliveries(
      {
        ...test.dependencies,
        sender,
      },
      [claimed('wh-a')],
    );

    expect(verdict).toMatchObject({
      kind: 'retry_later',
      at: new Date(START.getTime() + 250 + 30_000),
      attempt: { at: START },
    });
  });

  it('honours Retry-After as an HTTP date', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [
        response(
          503,
          'Wed, 16 Dec 2026 11:00:00 GMT',
        ),
      ],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [claimed('wh-a')],
    )).toMatchObject([
      {
        kind: 'retry_later',
        at: new Date('2026-12-16T11:00:00.000Z'),
      },
    ]);
  });

  it('fails as expired when Retry-After asks past the 24-hour deadline from created_at', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [
        response(
          503,
          'Thu, 17 Dec 2026 10:00:00 GMT',
        ),
      ],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [claimed('wh-a')],
    )).toMatchObject([
      {
        kind: 'settle',
        status: 'failed',
        lastStatusCode: 503,
        reason: 'expired',
        attempt: { reason: 'http_503' },
      },
    ]);
  });

  it('stops at the maximum attempts as attempts_exhausted, keeping the last status code', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [response(500)],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [
        claimed(
          'wh-a',
          { attempts: 9 },
        ),
      ],
    )).toMatchObject([
      {
        kind: 'settle',
        status: 'failed',
        lastStatusCode: 500,
        reason: 'attempts_exhausted',
        attempt: { reason: 'http_500' },
      },
    ]);

    expect(test.sender.requests[0]?.headers['X-Webhook-Attempt']).toBe('10');
  });

  it('fails a delivery claimed at its deadline as expired without posting it', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [],
    );

    test.clock.advance(86_400_000);

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [claimed('wh-a')],
    )).toEqual([
      {
        kind: 'settle',
        status: 'failed',
        lastStatusCode: null,
        reason: 'expired',
      },
    ]);

    expect(test.sender.requests).toEqual([]);
  });

  it('gives a delivery with its own attempt limit one more post, and fails a 503 of it as attempts_exhausted', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [response(503)],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [
        claimed(
          'wh-a',
          {
            attempts: 10,
            attemptLimit: 11,
          },
        ),
      ],
    )).toMatchObject([
      {
        kind: 'settle',
        status: 'failed',
        lastStatusCode: 503,
        reason: 'attempts_exhausted',
        attempt: { reason: 'http_503' },
      },
    ]);

    expect(test.sender.requests).toHaveLength(1);
    expect(test.sender.requests[0]?.headers['X-Webhook-Attempt']).toBe('11');
  });

  it('retries past the dispatcher\'s maximum attempts while the delivery\'s own attempt limit allows it', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [response(503)],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [
        claimed(
          'wh-a',
          {
            attempts: 10,
            attemptLimit: 12,
          },
        ),
      ],
    )).toMatchObject([
      {
        kind: 'retry_later',
        lastStatusCode: 503,
        reason: 'http_503',
      },
    ]);
  });

  it('posts a delivery written two days ago whose own deadline is still ahead, and retries it under that deadline', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [response(503)],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [
        claimed(
          'wh-a',
          {
            createdAt: new Date(START.getTime() - 2 * 86_400_000),
            deadlineAt: new Date(START.getTime() + 86_400_000),
          },
        ),
      ],
    )).toMatchObject([
      {
        kind: 'retry_later',
        lastStatusCode: 503,
        reason: 'http_503',
      },
    ]);

    expect(test.sender.requests).toHaveLength(1);
  });

  it('fails a delivery claimed past its own deadline as expired without posting it, though created_at plus 24 hours is ahead', async () => {
    const test = harness(
      [live(webhook('wh-a'))],
      [],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [
        claimed(
          'wh-a',
          { deadlineAt: START },
        ),
      ],
    )).toEqual([
      {
        kind: 'settle',
        status: 'failed',
        lastStatusCode: null,
        reason: 'expired',
      },
    ]);

    expect(test.sender.requests).toEqual([]);
  });

  it('cancels a deleted webhook\'s delivery without an attempt, and one whose webhook is gone', async () => {
    const test = harness(
      [
        {
          webhook: webhook('wh-a'),
          deleted: true,
        },
      ],
      [],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [
        claimed('wh-a'),
        claimed('wh-missing'),
      ],
    )).toEqual([
      {
        kind: 'settle',
        status: 'cancelled',
        lastStatusCode: null,
        reason: 'webhook_deleted',
      },
      {
        kind: 'settle',
        status: 'cancelled',
        lastStatusCode: null,
        reason: 'webhook_deleted',
      },
    ]);

    expect(test.sender.requests).toEqual([]);
  });

  it('skips a disabled webhook\'s delivery: released after the named delay and counted', async () => {
    const test = harness(
      [live(webhook(
        'wh-a',
        false,
      ))],
      [],
    );

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [
        claimed('wh-a'),
        claimed(
          'wh-a',
          { eventId: 'evt-2' },
        ),
      ],
    )).toEqual([
      {
        kind: 'release',
        at: new Date(START.getTime() + 60_000),
      },
      {
        kind: 'release',
        at: new Date(START.getTime() + 60_000),
      },
    ]);

    expect(test.metrics.count(WEBHOOK_DELIVERY_SKIPPED_DISABLED)).toBe(2);
    expect(test.sender.requests).toEqual([]);
  });

  it('signs with both secrets during a rotation, each verifying, and with one after it', async () => {
    const rotated = Webhook.create({
      id: 'wh-a',
      accountId: 'acct-1',
      url: 'https://wh-a.example.com/hooks',
      events: null,
      secret: OLD_SECRET,
      now: new Date('2026-12-01T00:00:00.000Z'),
      allowLocalhost: false,
    }).rotateSecret(
      SECRET,
      new Date('2026-12-16T09:00:00.000Z'),
    );

    const test = harness(
      [live(rotated)],
      [
        response(200),
        response(200),
      ],
    );

    await dispatchWebhookDeliveries(
      test.dependencies,
      [claimed('wh-a')],
    );

    test.clock.advance(86_400_000 - 3_600_000);

    await dispatchWebhookDeliveries(
      test.dependencies,
      [
        claimed(
          'wh-a',
          { createdAt: test.clock.now() },
        ),
      ],
    );

    const [
      during,
      after,
    ] = test.sender.requests.map((request) => ({
      body: request.body,
      header: request.headers['X-Webhook-Signature'] ?? '',
      nowSeconds: Number(/^t=(\d+)/.exec(request.headers['X-Webhook-Signature'] ?? '')?.[1]),
    }));

    expect(during?.header.match(/v1=/g)).toHaveLength(2);

    for (const secret of [
      SECRET,
      OLD_SECRET,
    ]) {
      expect(verify(
        secret,
        during?.body ?? '',
        during?.header ?? '',
        { nowSeconds: during?.nowSeconds ?? 0 },
      )).toBe(true);
    }

    expect(after?.header.match(/v1=/g)).toHaveLength(1);

    expect(verify(
      SECRET,
      after?.body ?? '',
      after?.header ?? '',
      { nowSeconds: after?.nowSeconds ?? 0 },
    )).toBe(true);

    expect(verify(
      OLD_SECRET,
      after?.body ?? '',
      after?.header ?? '',
      { nowSeconds: after?.nowSeconds ?? 0 },
    )).toBe(false);
  });

  it('releases a delivery that throws on its own after the failure delay, reporting it, and keeps the others\' verdicts', async () => {
    const error = new Error('sender broke');

    const test = harness(
      [
        live(webhook('wh-a')),
        live(webhook('wh-b')),
      ],
      [
        error,
        response(200),
      ],
    );

    const failing = claimed('wh-a');

    expect(await dispatchWebhookDeliveries(
      test.dependencies,
      [
        failing,
        claimed('wh-b'),
      ],
    )).toMatchObject([
      {
        kind: 'release',
        at: new Date(START.getTime() + 5000),
      },
      {
        kind: 'settle',
        status: 'delivered',
      },
    ]);

    expect(test.failures).toEqual([
      {
        delivery: failing,
        error,
      },
    ]);
  });

  it('posts the deliveries of a batch at once', async () => {
    const test = harness(
      [
        live(webhook('wh-a')),
        live(webhook('wh-b')),
      ],
      [],
    );

    let inFlight = 0;
    let most = 0;
    const releases: (() => void)[] = [];

    const sender: WebhookSender = {
      send: async () => {
        inFlight += 1;

        most = Math.max(
          most,
          inFlight,
        );

        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });

        inFlight -= 1;

        return response(200);
      },
    };

    const run = dispatchWebhookDeliveries(
      {
        ...test.dependencies,
        sender,
      },
      [
        claimed('wh-a'),
        claimed('wh-b'),
      ],
    );

    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    for (const release of releases) {
      release();
    }

    await run;

    expect(most).toBe(2);
  });

  it('throws when the webhooks cannot be read, so the queue releases the batch', async () => {
    const test = harness(
      [],
      [],
    );

    await expect(dispatchWebhookDeliveries(
      {
        ...test.dependencies,
        webhooks: { findManyIncludingDeleted: () => Promise.reject(new Error('db down')) },
      },
      [claimed('wh-a')],
    )).rejects.toThrow('db down');
  });
});
