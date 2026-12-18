import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type {
  WebhookAttemptView,
  WebhookDeliveryRepository,
  WebhookDeliveryStatus,
  WebhookDeliverySummary,
  WebhookPayload,
  WebhookRepository,
} from '../../src/application/ports.js';
import type { WebhookEventType } from '../../src/domain/webhook.js';
import type { ContractCase } from './contract-case.js';
import { deliveredPayload } from './webhook-delivery-queue.contract.js';
import { storeWebhook } from './webhook-scope.js';

/** A delivery as a case stores it: the summary the API reads, and what the row needs besides. */
interface SeededWebhookDelivery extends WebhookDeliverySummary {
  readonly accountId: string;
  readonly messageId: string;
  readonly payload: WebhookPayload;
}

/** The attempt limit and the deadline a delivery holds of its own, `null` when it has none. */
interface StoredRenewal {
  readonly attemptLimit: number | null;
  readonly deadlineAt: Date | null;
}

/** What the contract needs from each adapter's test file. */
export interface WebhookDeliveryRepositoryFixture {
  repository: WebhookDeliveryRepository;
  /** Stores and deletes the webhooks the deliveries belong to, on the same store. */
  webhooks: WebhookRepository;
  /** Makes an account webhooks can belong to, and gives its id. */
  existingAccount: () => Promise<string>;
  /** Stores a delivery exactly as given. */
  addDelivery: (delivery: SeededWebhookDelivery) => Promise<void>;
  /** Records an attempt of a stored delivery. */
  addAttempt: (
    deliveryId: string,
    attempt: WebhookAttemptView,
  ) => Promise<void>;
  /** Reads the attempt limit and the deadline a stored delivery holds. */
  renewalOf: (deliveryId: string) => Promise<StoredRenewal>;
}

const CREATED_AT = new Date('2026-12-10T10:00:00.000Z');
const REQUEUED_AT = new Date('2026-12-12T08:00:00.000Z');
const DEADLINE = new Date('2026-12-13T08:00:00.000Z');

/** `CREATED_AT` plus some seconds. */
function secondsLater(seconds: number): Date {
  return new Date(CREATED_AT.getTime() + seconds * 1000);
}

/** What a case may set on a delivery; the rest defaults to a `failed` `message.delivered` delivery. */
interface DeliveryShape {
  id?: string;
  status?: WebhookDeliveryStatus;
  eventType?: WebhookEventType;
  createdAt?: Date;
}

/** Where a case's deliveries belong: an account and one of its webhooks. */
interface Owner {
  readonly accountId: string;
  readonly webhookId: string;
}

/** Stores a delivery of `owner` with a fresh id unless given one, and gives it back. */
async function seed(
  fixture: WebhookDeliveryRepositoryFixture,
  owner: Owner,
  shape: DeliveryShape = {},
): Promise<SeededWebhookDelivery> {
  const eventId = `evt-${randomUUID()}`;
  const messageId = `msg-${randomUUID()}`;
  const createdAt = shape.createdAt ?? CREATED_AT;

  const delivery: SeededWebhookDelivery = {
    id: shape.id ?? `whd-${randomUUID()}`,
    accountId: owner.accountId,
    webhookId: owner.webhookId,
    eventId,
    eventType: shape.eventType ?? 'message.delivered',
    status: shape.status ?? 'failed',
    attempts: 2,
    lastStatusCode: 503,
    reason: 'http_503',
    availableAt: secondsLater(60),
    createdAt,
    updatedAt: secondsLater(120),
    messageId,
    payload: deliveredPayload(
      eventId,
      messageId,
    ),
  };

  await fixture.addDelivery(delivery);

  return delivery;
}

/** A new account with one live webhook. */
async function newOwner(fixture: WebhookDeliveryRepositoryFixture): Promise<Owner> {
  const accountId = await fixture.existingAccount();

  const webhook = await storeWebhook(
    fixture.webhooks,
    accountId,
  );

  return {
    accountId,
    webhookId: webhook.id,
  };
}

/** The summary of a seeded delivery, as the repository answers it. */
function summaryOf(delivery: SeededWebhookDelivery): WebhookDeliverySummary {
  return {
    id: delivery.id,
    webhookId: delivery.webhookId,
    eventId: delivery.eventId,
    eventType: delivery.eventType,
    status: delivery.status,
    attempts: delivery.attempts,
    lastStatusCode: delivery.lastStatusCode,
    reason: delivery.reason,
    availableAt: delivery.availableAt,
    createdAt: delivery.createdAt,
    updatedAt: delivery.updatedAt,
  };
}

/** The ids of a list, in its order. */
function idsOf(summaries: readonly WebhookDeliverySummary[]): string[] {
  return summaries.map((summary) => summary.id);
}

/** An attempt numbered `attempt`, answered with `statusCode`. */
function attemptView(
  attempt: number,
  statusCode: number,
): WebhookAttemptView {
  return {
    attempt,
    at: secondsLater(attempt * 10),
    statusCode,
    reason: statusCode < 300 ? null : `http_${String(statusCode)}`,
    durationMs: 40 + attempt,
  };
}

/** Requeues the delivery of `owner` with the contract's renewal. */
function requeue(
  fixture: WebhookDeliveryRepositoryFixture,
  owner: Owner,
  id: string,
): ReturnType<WebhookDeliveryRepository['requeue']> {
  return fixture.repository.requeue({
    accountId: owner.accountId,
    webhookId: owner.webhookId,
    id,
    now: REQUEUED_AT,
    attemptLimit: 3,
    deadline: DEADLINE,
  });
}

/** The behaviour every {@link WebhookDeliveryRepository} shares; each adapter's test file runs every case. */
export const webhookDeliveryRepositoryContract: readonly ContractCase<WebhookDeliveryRepositoryFixture>[] = [
  {
    name: 'list returns the deliveries newest first by (createdAt, id), up to the limit',
    check: async (fixture) => {
      const owner = await newOwner(fixture);
      const tie = `whd-${randomUUID()}`;

      const oldest = await seed(
        fixture,
        owner,
        { createdAt: secondsLater(0) },
      );

      const tiedLow = await seed(
        fixture,
        owner,
        {
          id: `${tie}-a`,
          createdAt: secondsLater(5),
        },
      );

      const tiedHigh = await seed(
        fixture,
        owner,
        {
          id: `${tie}-b`,
          createdAt: secondsLater(5),
        },
      );

      const newest = await seed(
        fixture,
        owner,
        { createdAt: secondsLater(9) },
      );

      const all = await fixture.repository.list({
        ...owner,
        limit: 10,
      });

      expect(all).toEqual([
        newest,
        tiedHigh,
        tiedLow,
        oldest,
      ].map(summaryOf));

      expect(idsOf(await fixture.repository.list({
        ...owner,
        limit: 2,
      }))).toEqual([
        newest.id,
        tiedHigh.id,
      ]);
    },
  },
  {
    name: 'list filters by status and by event type, alone or together',
    check: async (fixture) => {
      const owner = await newOwner(fixture);

      const failedDelivered = await seed(
        fixture,
        owner,
        {
          status: 'failed',
          eventType: 'message.delivered',
          createdAt: secondsLater(1),
        },
      );

      const failedQueued = await seed(
        fixture,
        owner,
        {
          status: 'failed',
          eventType: 'message.queued',
          createdAt: secondsLater(2),
        },
      );

      const deliveredQueued = await seed(
        fixture,
        owner,
        {
          status: 'delivered',
          eventType: 'message.queued',
          createdAt: secondsLater(3),
        },
      );

      expect(idsOf(await fixture.repository.list({
        ...owner,
        status: 'failed',
        limit: 10,
      }))).toEqual([
        failedQueued.id,
        failedDelivered.id,
      ]);

      expect(idsOf(await fixture.repository.list({
        ...owner,
        event: 'message.queued',
        limit: 10,
      }))).toEqual([
        deliveredQueued.id,
        failedQueued.id,
      ]);

      expect(idsOf(await fixture.repository.list({
        ...owner,
        status: 'failed',
        event: 'message.queued',
        limit: 10,
      }))).toEqual([failedQueued.id]);

      expect(await fixture.repository.list({
        ...owner,
        status: 'cancelled',
        limit: 10,
      })).toEqual([]);
    },
  },
  {
    name: 'list pages by the (createdAt, id) cursor without overlap or gap, ties included',
    check: async (fixture) => {
      const owner = await newOwner(fixture);
      const tie = `whd-${randomUUID()}`;
      const seeded: SeededWebhookDelivery[] = [];

      const createdSeconds = [
        1,
        2,
        2,
        2,
        3,
      ];

      for (let index = 0; index < createdSeconds.length; index += 1) {
        seeded.push(await seed(
          fixture,
          owner,
          {
            id: `${tie}-${String(index)}`,
            createdAt: secondsLater(createdSeconds[index] ?? 0),
          },
        ));
      }

      const paged: string[] = [];
      let before: WebhookDeliverySummary | undefined;

      for (let page = 0; page < 4; page += 1) {
        const cursor = before === undefined
          ? undefined
          : {
              createdAt: before.createdAt,
              id: before.id,
            };

        const summaries = await fixture.repository.list({
          ...owner,
          limit: 2,
          ...(cursor === undefined ? {} : { before: cursor }),
        });

        paged.push(...idsOf(summaries));
        before = summaries.at(-1);

        if (before === undefined) {
          break;
        }
      }

      expect(paged).toEqual(seeded
        .toReversed()
        .map((delivery) => delivery.id));
    },
  },
  {
    name: 'list and findById never return a delivery of another webhook or another account',
    check: async (fixture) => {
      const owner = await newOwner(fixture);
      const other = await newOwner(fixture);

      const sibling = await storeWebhook(
        fixture.webhooks,
        owner.accountId,
      );

      const own = await seed(
        fixture,
        owner,
      );

      const ofSibling = await seed(
        fixture,
        {
          accountId: owner.accountId,
          webhookId: sibling.id,
        },
      );

      await seed(
        fixture,
        other,
      );

      expect(idsOf(await fixture.repository.list({
        ...owner,
        limit: 10,
      }))).toEqual([own.id]);

      expect(await fixture.repository.list({
        accountId: other.accountId,
        webhookId: owner.webhookId,
        limit: 10,
      })).toEqual([]);

      expect(await fixture.repository.findById({
        ...owner,
        id: ofSibling.id,
      })).toBeNull();

      expect(await fixture.repository.findById({
        accountId: other.accountId,
        webhookId: owner.webhookId,
        id: own.id,
      })).toBeNull();

      expect(await fixture.repository.findById({
        ...owner,
        id: `whd-${randomUUID()}`,
      })).toBeNull();
    },
  },
  {
    name: 'findById returns the delivery with its attempts in attempt order, and none when it has none',
    check: async (fixture) => {
      const owner = await newOwner(fixture);

      const delivery = await seed(
        fixture,
        owner,
      );

      const untried = await seed(
        fixture,
        owner,
        { status: 'pending' },
      );

      // Recorded out of order, so the order of the history is the read's.
      await fixture.addAttempt(
        delivery.id,
        attemptView(
          2,
          503,
        ),
      );

      await fixture.addAttempt(
        delivery.id,
        attemptView(
          1,
          500,
        ),
      );

      expect(await fixture.repository.findById({
        ...owner,
        id: delivery.id,
      })).toEqual({
        ...summaryOf(delivery),
        attemptHistory: [
          attemptView(
            1,
            500,
          ),
          attemptView(
            2,
            503,
          ),
        ],
      });

      expect(await fixture.repository.findById({
        ...owner,
        id: untried.id,
      })).toEqual({
        ...summaryOf(untried),
        attemptHistory: [],
      });
    },
  },
  {
    name: 'requeue makes a failed delivery pending and due now, with its renewal, keeping its last status code and reason',
    check: async (fixture) => {
      const owner = await newOwner(fixture);

      const delivery = await seed(
        fixture,
        owner,
      );

      await fixture.addAttempt(
        delivery.id,
        attemptView(
          1,
          503,
        ),
      );

      const expected = {
        ...summaryOf(delivery),
        status: 'pending',
        availableAt: REQUEUED_AT,
        updatedAt: REQUEUED_AT,
        attemptHistory: [
          attemptView(
            1,
            503,
          ),
        ],
      };

      expect(await requeue(
        fixture,
        owner,
        delivery.id,
      )).toEqual(expected);

      expect(await fixture.repository.findById({
        ...owner,
        id: delivery.id,
      })).toEqual(expected);

      expect(await fixture.renewalOf(delivery.id)).toEqual({
        attemptLimit: 3,
        deadlineAt: DEADLINE,
      });

      expect(await requeue(
        fixture,
        owner,
        delivery.id,
      )).toBeNull();
    },
  },
  {
    name: 'requeue answers null and changes nothing for a delivery that is not failed',
    check: async (fixture) => {
      const owner = await newOwner(fixture);

      for (const status of [
        'pending',
        'delivered',
        'cancelled',
      ] as const) {
        const delivery = await seed(
          fixture,
          owner,
          { status },
        );

        expect(await requeue(
          fixture,
          owner,
          delivery.id,
        )).toBeNull();

        expect(await fixture.repository.findById({
          ...owner,
          id: delivery.id,
        })).toEqual({
          ...summaryOf(delivery),
          attemptHistory: [],
        });

        expect(await fixture.renewalOf(delivery.id)).toEqual({
          attemptLimit: null,
          deadlineAt: null,
        });
      }
    },
  },
  {
    name: 'requeue answers null for another account, another webhook, an unknown id or a deleted webhook',
    check: async (fixture) => {
      const owner = await newOwner(fixture);
      const other = await newOwner(fixture);

      const sibling = await storeWebhook(
        fixture.webhooks,
        owner.accountId,
      );

      const delivery = await seed(
        fixture,
        owner,
      );

      expect(await requeue(
        fixture,
        {
          accountId: other.accountId,
          webhookId: owner.webhookId,
        },
        delivery.id,
      )).toBeNull();

      expect(await requeue(
        fixture,
        {
          accountId: owner.accountId,
          webhookId: sibling.id,
        },
        delivery.id,
      )).toBeNull();

      expect(await requeue(
        fixture,
        owner,
        `whd-${randomUUID()}`,
      )).toBeNull();

      const webhook = await fixture.webhooks.findById(
        owner.accountId,
        owner.webhookId,
      );

      expect(await fixture.webhooks.delete({
        accountId: owner.accountId,
        id: owner.webhookId,
        expectedVersion: webhook?.version ?? 0,
        now: REQUEUED_AT,
      })).toBe(true);

      expect(await requeue(
        fixture,
        owner,
        delivery.id,
      )).toBeNull();

      expect(await fixture.repository.findById({
        ...owner,
        id: delivery.id,
      })).toEqual({
        ...summaryOf(delivery),
        attemptHistory: [],
      });
    },
  },
];
