import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { webhookPayload, representationSourceOf } from '../../src/application/message-representation.js';
import type {
  LiveWebhookReader,
  NewWebhookDelivery,
  WebhookDeliveryStatus,
  WebhookDeliveryWriter,
  WebhookPayload,
  WebhookRepository,
} from '../../src/application/ports.js';
import type { Message } from '../../src/domain/message.js';
import { Webhook, WEBHOOKS_PER_ACCOUNT_MAX } from '../../src/domain/webhook.js';

const CREATED_AT = new Date('2026-12-01T00:00:00.000Z');
const EVENT_AT = new Date('2026-12-07T10:00:01.000Z');

/** A committed delivery, as a contract reads it back outside any run. */
export interface CommittedWebhookDelivery {
  readonly id: string;
  readonly webhookId: string;
  readonly eventId: string;
  readonly status: WebhookDeliveryStatus;
  readonly attempts: number;
  readonly payload: WebhookPayload;
}

/** What the webhook cases need from a fixture, besides the run under test. */
export interface WebhookScopeFixture {
  /** Stores, deletes and changes webhooks outside any run. */
  webhooks: WebhookRepository;
  /** The committed deliveries of the message, in id order. */
  deliveries: (messageId: string) => Promise<CommittedWebhookDelivery[]>;
  /** Makes an account webhooks can belong to, and gives its id. */
  existingAccount: () => Promise<string>;
  /** How many statements wrote deliveries so far; left out by a store without statements. */
  deliveryStatements?: () => number;
}

/** The reader and the writer of one scope. */
interface WebhookScope {
  readonly webhooks: LiveWebhookReader;
  readonly webhookDeliveries: WebhookDeliveryWriter;
}

/** Stores a webhook of every event type for `accountId`, enabled unless told otherwise, and gives it back. */
export async function storeWebhook(
  webhooks: WebhookRepository,
  accountId: string,
  enabled = true,
): Promise<Webhook> {
  const webhook = Webhook.create({
    id: `wh-${randomUUID()}`,
    accountId,
    url: `https://example.com/hooks/${randomUUID()}`,
    events: null,
    enabled,
    secret: `whsec_${randomUUID()}`,
    now: CREATED_AT,
    allowLocalhost: false,
  });

  expect(await webhooks.create(
    webhook,
    WEBHOOKS_PER_ACCOUNT_MAX,
  )).toBe('created');

  return webhook;
}

/** Deletes a stored webhook at its first version. */
async function deleteWebhook(
  webhooks: WebhookRepository,
  webhook: Webhook,
): Promise<void> {
  expect(await webhooks.delete({
    accountId: webhook.accountId,
    id: webhook.id,
    expectedVersion: webhook.version,
    now: CREATED_AT,
  })).toBe(true);
}

/** A delivery of the `message.queued` event of `message` to `webhook`, with a fresh id. */
function newDelivery(
  message: Message,
  webhook: Webhook,
  eventId: string,
): NewWebhookDelivery {
  return {
    id: `whd-${randomUUID()}`,
    accountId: message.accountId,
    webhookId: webhook.id,
    eventId,
    eventType: 'message.queued',
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
    payload: webhookPayload({
      eventId,
      eventType: 'message.queued',
      at: EVENT_AT,
      message: representationSourceOf(message),
    }),
    availableAt: EVENT_AT,
    createdAt: EVENT_AT,
  };
}

/**
 * Checks that the scope's reader returns the live webhooks of the accounts it is given, disabled ones
 * included, and nothing for no account.
 */
export async function checkLiveOf(
  fixture: WebhookScopeFixture,
  run: <Result>(work: (scope: WebhookScope) => Promise<Result>) => Promise<Result>,
): Promise<void> {
  const accountId = await fixture.existingAccount();
  const secondAccountId = await fixture.existingAccount();
  const otherAccountId = await fixture.existingAccount();

  const enabled = await storeWebhook(
    fixture.webhooks,
    accountId,
  );

  const disabled = await storeWebhook(
    fixture.webhooks,
    accountId,
    false,
  );

  const deleted = await storeWebhook(
    fixture.webhooks,
    accountId,
  );

  const second = await storeWebhook(
    fixture.webhooks,
    secondAccountId,
  );

  await storeWebhook(
    fixture.webhooks,
    otherAccountId,
  );

  await deleteWebhook(
    fixture.webhooks,
    deleted,
  );

  const [
    live,
    none,
  ] = await run(async (scope) => [
    await scope.webhooks.liveOf([
      accountId,
      secondAccountId,
    ]),
    await scope.webhooks.liveOf([]),
  ]);

  const byId = (
    left: string,
    right: string,
  ): number => left.localeCompare(right);

  expect(live.map((webhook) => webhook.id).toSorted(byId)).toEqual([
    enabled.id,
    disabled.id,
    second.id,
  ].toSorted(byId));

  expect(live.find((webhook) => webhook.id === disabled.id)).toMatchObject({
    enabled: false,
    url: disabled.url,
    secret: disabled.secret,
  });

  expect(none).toEqual([]);
}

/** Checks that what the writer stored in one call, and committed, reads back as pending rows. */
export async function checkCommittedDeliveries(
  fixture: WebhookScopeFixture,
  message: Message,
  written: readonly NewWebhookDelivery[],
): Promise<void> {
  const stored = await fixture.deliveries(message.id);

  expect(stored).toEqual(written
    .map((delivery) => ({
      id: delivery.id,
      webhookId: delivery.webhookId,
      eventId: delivery.eventId,
      status: 'pending',
      attempts: 0,
      payload: delivery.payload,
    }))
    .toSorted((
      left,
      right,
    ) => (left.id < right.id ? -1 : 1)));
}

/**
 * Writes `deliveries` through the scope with one call, plus an empty call, and checks that it took one
 * statement when the store counts them.
 */
export async function writeInOneStatement(
  fixture: WebhookScopeFixture,
  scope: WebhookScope,
  deliveries: readonly NewWebhookDelivery[],
): Promise<void> {
  const before = fixture.deliveryStatements?.();

  await scope.webhookDeliveries.addMany(deliveries);
  await scope.webhookDeliveries.addMany([]);

  if (before !== undefined) {
    expect(fixture.deliveryStatements?.()).toBe(before + 1);
  }
}

/** Builds one delivery of an event to each webhook, all with the same event id. */
export function deliveriesTo(
  message: Message,
  webhooks: readonly Webhook[],
): NewWebhookDelivery[] {
  const eventId = `evt-${randomUUID()}`;

  return webhooks.map((webhook) => newDelivery(
    message,
    webhook,
    eventId,
  ));
}
