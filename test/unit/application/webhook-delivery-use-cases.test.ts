import { describe, expect, it } from 'vitest';
import { ApplicationError } from '../../../src/application/errors.js';
import type { WebhookDeliveryStatus } from '../../../src/application/ports.js';
import {
  attemptWebhookDelivery,
  getWebhookDelivery,
  listWebhookDeliveries,
  webhookDeliveryUseCases,
  type WebhookDeliveryDependencies,
} from '../../../src/application/webhook-deliveries.js';
import { Webhook, WEBHOOKS_PER_ACCOUNT_MAX } from '../../../src/domain/webhook.js';
import type { WebhookEventType } from '../../../src/domain/webhook.js';
import { deliveredPayload } from '../../contract/webhook-delivery-queue.contract.js';
import { FakeClock } from '../../support/fakes.js';
import { InMemoryWebhookRepository } from '../../support/in-memory-repositories.js';
import { InMemoryWebhookDeliveries } from '../../support/in-memory-webhook-deliveries.js';
import { InMemoryWebhookDeliveryRepository } from '../../support/in-memory-webhook-delivery-repository.js';

const ACCOUNT = 'acct_1';
const OTHER_ACCOUNT = 'acct_2';
const NOW = new Date('2026-12-12T08:00:00.000Z');
const CREATED_AT = new Date('2026-12-10T10:00:00.000Z');

async function storedWebhook(
  webhooks: InMemoryWebhookRepository,
  id: string,
  accountId = ACCOUNT,
): Promise<Webhook> {
  const webhook = Webhook.create({
    id,
    accountId,
    url: `https://hooks.example.com/${id}`,
    events: null,
    secret: 'whsec_test',
    now: CREATED_AT,
    allowLocalhost: false,
  });

  await webhooks.create(
    webhook,
    WEBHOOKS_PER_ACCOUNT_MAX,
  );

  return webhook;
}

interface DeliveryShape {
  id: string;
  webhookId?: string;
  accountId?: string;
  status?: WebhookDeliveryStatus;
  eventType?: WebhookEventType;
  attempts?: number;
  createdAt?: Date;
}

async function setup() {
  const webhooks = new InMemoryWebhookRepository();
  const store = new InMemoryWebhookDeliveries();
  const clock = new FakeClock(NOW);

  const dependencies: WebhookDeliveryDependencies = {
    webhooks,
    deliveries: new InMemoryWebhookDeliveryRepository(
      store,
      webhooks,
    ),
    clock,
  };

  const webhook = await storedWebhook(
    webhooks,
    'wh_1',
  );

  const sibling = await storedWebhook(
    webhooks,
    'wh_2',
  );

  const foreign = await storedWebhook(
    webhooks,
    'wh_foreign',
    OTHER_ACCOUNT,
  );

  function addDelivery(shape: DeliveryShape) {
    const createdAt = shape.createdAt ?? CREATED_AT;

    const row = {
      id: shape.id,
      accountId: shape.accountId ?? ACCOUNT,
      webhookId: shape.webhookId ?? webhook.id,
      eventId: `evt_${shape.id}`,
      eventType: shape.eventType ?? 'message.delivered',
      messageId: `msg_${shape.id}`,
      messageCreatedAt: createdAt,
      payload: deliveredPayload(
        `evt_${shape.id}`,
        `msg_${shape.id}`,
      ),
      availableAt: createdAt,
      createdAt,
      status: shape.status ?? 'failed',
      attempts: shape.attempts ?? 0,
      reason: shape.status === 'failed' || shape.status === undefined ? 'attempts_exhausted' : null,
      lastStatusCode: 503,
      attemptLimit: null,
      deadlineAt: null,
      updatedAt: createdAt,
    };

    store.rows.push(row);

    return row;
  }

  function addAttempt(
    deliveryId: string,
    attempt: number,
  ) {
    store.attempts.push({
      deliveryId,
      attempt,
      at: new Date(CREATED_AT.getTime() + attempt * 1000),
      statusCode: 503,
      reason: 'http_503',
      durationMs: 40 + attempt,
    });
  }

  async function deleteWebhook(id: string) {
    expect(await webhooks.delete({
      accountId: ACCOUNT,
      id,
      expectedVersion: 1,
      now: NOW,
    })).toBe(true);
  }

  return {
    dependencies,
    store,
    clock,
    webhook,
    sibling,
    foreign,
    addDelivery,
    addAttempt,
    deleteWebhook,
  };
}

/** The error a promise rejects with. */
async function rejection(promise: Promise<unknown>): Promise<ApplicationError> {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );

  expect(error).toBeInstanceOf(ApplicationError);

  return error as ApplicationError;
}

describe('listWebhookDeliveries', () => {
  it('lists newest first and gives the cursor of the next page only when one follows', async () => {
    const subject = await setup();

    for (let index = 1; index <= 3; index += 1) {
      subject.addDelivery({
        id: `whd_${index}`,
        createdAt: new Date(CREATED_AT.getTime() + index * 1000),
      });
    }

    const first = await listWebhookDeliveries(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        limit: 2,
      },
    );

    expect(first.deliveries.map((delivery) => delivery.id)).toEqual([
      'whd_3',
      'whd_2',
    ]);

    expect(first.next).toEqual({
      createdAt: new Date(CREATED_AT.getTime() + 2000),
      id: 'whd_2',
    });

    const second = await listWebhookDeliveries(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        limit: 2,
        ...(first.next === null ? {} : { before: first.next }),
      },
    );

    expect(second.deliveries.map((delivery) => delivery.id)).toEqual(['whd_1']);
    expect(second.next).toBeNull();
  });

  it('passes the status and event filters through', async () => {
    const subject = await setup();

    subject.addDelivery({ id: 'whd_failed' });

    subject.addDelivery({
      id: 'whd_delivered',
      status: 'delivered',
    });

    subject.addDelivery({
      id: 'whd_sent',
      status: 'delivered',
      eventType: 'message.sent',
    });

    const page = await listWebhookDeliveries(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        status: 'delivered',
        event: 'message.delivered',
        limit: 10,
      },
    );

    expect(page.deliveries.map((delivery) => delivery.id)).toEqual(['whd_delivered']);
  });

  it('is not_found for an unknown, another account\'s or a deleted webhook', async () => {
    const subject = await setup();

    await subject.deleteWebhook(subject.sibling.id);

    for (const webhookId of [
      'wh_unknown',
      subject.foreign.id,
      subject.sibling.id,
    ]) {
      const error = await rejection(listWebhookDeliveries(
        subject.dependencies,
        {
          accountId: ACCOUNT,
          webhookId,
          limit: 10,
        },
      ));

      expect(error.code).toBe('not_found');
    }
  });
});

describe('getWebhookDelivery', () => {
  it('returns the delivery with its attempts, oldest first', async () => {
    const subject = await setup();

    subject.addDelivery({
      id: 'whd_1',
      attempts: 2,
    });

    subject.addAttempt(
      'whd_1',
      2,
    );

    subject.addAttempt(
      'whd_1',
      1,
    );

    const delivery = await getWebhookDelivery(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        id: 'whd_1',
      },
    );

    expect(delivery.attempts).toBe(2);

    expect(delivery.attemptHistory.map((attempt) => attempt.attempt)).toEqual([
      1,
      2,
    ]);
  });

  it('answers the same not_found for an unknown delivery, another webhook\'s, another account\'s and a deleted webhook\'s', async () => {
    const subject = await setup();

    subject.addDelivery({ id: 'whd_1' });

    subject.addDelivery({
      id: 'whd_sibling',
      webhookId: subject.sibling.id,
    });

    subject.addDelivery({
      id: 'whd_foreign',
      accountId: OTHER_ACCOUNT,
      webhookId: subject.foreign.id,
    });

    const unknown = await rejection(getWebhookDelivery(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        id: 'whd_unknown',
      },
    ));

    const throughSibling = await rejection(getWebhookDelivery(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        id: 'whd_sibling',
      },
    ));

    const throughOtherAccount = await rejection(getWebhookDelivery(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.foreign.id,
        id: 'whd_foreign',
      },
    ));

    await subject.deleteWebhook(subject.webhook.id);

    const afterDelete = await rejection(getWebhookDelivery(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        id: 'whd_1',
      },
    ));

    for (const error of [
      throughSibling,
      throughOtherAccount,
      afterDelete,
    ]) {
      expect(error.code).toBe('not_found');
      expect(error.message).toBe(unknown.message);
    }
  });
});

describe('attemptWebhookDelivery', () => {
  it('makes a failed delivery pending and due now, with one more attempt and a deadline 24 hours away', async () => {
    const subject = await setup();

    const row = subject.addDelivery({
      id: 'whd_1',
      attempts: 6,
    });

    const delivery = await attemptWebhookDelivery(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        id: 'whd_1',
      },
    );

    expect(delivery).toMatchObject({
      id: 'whd_1',
      status: 'pending',
      attempts: 6,
      availableAt: NOW,
      updatedAt: NOW,
    });

    expect(row.attemptLimit).toBe(7);
    expect(row.deadlineAt).toEqual(new Date('2026-12-13T08:00:00.000Z'));
  });

  it.each([
    'pending',
    'delivered',
    'cancelled',
  ] as const)('is delivery_not_failed for a %s delivery, which it leaves as it was', async (status) => {
    const subject = await setup();

    const row = subject.addDelivery({
      id: 'whd_1',
      status,
    });

    const error = await rejection(attemptWebhookDelivery(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        id: 'whd_1',
      },
    ));

    expect(error.code).toBe('delivery_not_failed');
    expect(error.message).toBe(`only a failed delivery can be attempted again; this one is ${status}`);
    expect(row.status).toBe(status);
    expect(row.attemptLimit).toBeNull();
  });

  it('is not_found for an unknown delivery, another webhook\'s and a deleted webhook\'s', async () => {
    const subject = await setup();

    subject.addDelivery({ id: 'whd_1' });

    subject.addDelivery({
      id: 'whd_sibling',
      webhookId: subject.sibling.id,
    });

    for (const id of [
      'whd_unknown',
      'whd_sibling',
    ]) {
      const error = await rejection(attemptWebhookDelivery(
        subject.dependencies,
        {
          accountId: ACCOUNT,
          webhookId: subject.webhook.id,
          id,
        },
      ));

      expect(error.code).toBe('not_found');
    }

    await subject.deleteWebhook(subject.webhook.id);

    const error = await rejection(attemptWebhookDelivery(
      subject.dependencies,
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        id: 'whd_1',
      },
    ));

    expect(error.code).toBe('not_found');
    expect(subject.store.rows[0]?.status).toBe('failed');
  });

  it('is delivery_not_failed when a concurrent attempt requeued the delivery first', async () => {
    const subject = await setup();

    subject.addDelivery({ id: 'whd_1' });

    const key = {
      accountId: ACCOUNT,
      webhookId: subject.webhook.id,
      id: 'whd_1',
    };

    const results = await Promise.allSettled([
      attemptWebhookDelivery(
        subject.dependencies,
        key,
      ),
      attemptWebhookDelivery(
        subject.dependencies,
        key,
      ),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]?.reason as ApplicationError).code).toBe('delivery_not_failed');
  });

  it('is not_found when the delivery disappears between the requeue and the read that explains it', async () => {
    const subject = await setup();

    subject.addDelivery({ id: 'whd_1' });

    const { deliveries } = subject.dependencies;
    const findById = deliveries.findById.bind(deliveries);
    let reads = 0;

    const error = await rejection(attemptWebhookDelivery(
      {
        ...subject.dependencies,
        deliveries: {
          list: (query) => deliveries.list(query),
          findById: async (key) => {
            reads += 1;

            return reads === 1 ? findById(key) : null;
          },
          requeue: () => Promise.resolve(null),
        },
      },
      {
        accountId: ACCOUNT,
        webhookId: subject.webhook.id,
        id: 'whd_1',
      },
    ));

    expect(error.code).toBe('not_found');
  });
});

describe('webhookDeliveryUseCases', () => {
  it('binds list, get and attempt to the dependencies', async () => {
    const subject = await setup();

    subject.addDelivery({ id: 'whd_1' });

    const useCases = webhookDeliveryUseCases(subject.dependencies);

    const key = {
      accountId: ACCOUNT,
      webhookId: subject.webhook.id,
      id: 'whd_1',
    };

    const page = await useCases.list({
      accountId: ACCOUNT,
      webhookId: subject.webhook.id,
      limit: 10,
    });

    expect(page.deliveries.map((delivery) => delivery.id)).toEqual(['whd_1']);
    expect((await useCases.get(key)).status).toBe('failed');
    expect((await useCases.attempt(key)).status).toBe('pending');
  });
});
