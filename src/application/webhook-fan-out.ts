import type { Message, MessageEvent } from '../domain/message.js';
import type { Webhook, WebhookEventType } from '../domain/webhook.js';
import { representationSourceOf, webhookPayload } from './message-representation.js';
import type { IdGenerator, LiveWebhookReader, Metrics, NewWebhookDelivery, WebhookDeliveryWriter } from './ports.js';

/** Why a webhook a message named receives none of its event: it was deleted, or it is disabled. */
type WebhookSkipReason = 'deleted' | 'disabled';

/** A webhook a message named that does not receive one of its events, and why. */
export interface WebhookSkip {
  readonly webhookId: string;
  readonly messageId: string;
  readonly eventType: WebhookEventType;
  readonly reason: WebhookSkipReason;
}

/** The webhooks that receive one event of a message, and the named ones that are skipped. */
export interface WebhookReceivers {
  readonly receivers: Webhook[];
  readonly skipped: WebhookSkip[];
}

/** Whether `webhook` is subscribed to `eventType`: its `events` are every type, or list it. */
function isSubscribed(
  webhook: Webhook,
  eventType: WebhookEventType,
): boolean {
  return webhook.events === null || webhook.events.includes(eventType);
}

/** The receivers of an event among the webhooks a message names, in the order it names them. */
function namedReceivers(
  message: Message,
  eventType: WebhookEventType,
  webhookIds: readonly string[],
  live: readonly Webhook[],
): WebhookReceivers {
  const receivers: Webhook[] = [];
  const skipped: WebhookSkip[] = [];

  for (const webhookId of webhookIds) {
    const webhook = live.find((candidate) => candidate.id === webhookId);

    if (webhook?.enabled !== true) {
      skipped.push({
        webhookId,
        messageId: message.id,
        eventType,
        reason: webhook === undefined ? 'deleted' : 'disabled',
      });
    } else if (isSubscribed(
      webhook,
      eventType,
    )) {
      receivers.push(webhook);
    }
  }

  return {
    receivers,
    skipped,
  };
}

/**
 * Chooses the webhooks that receive one status event of a message, as they stand at the event (ADR
 * 0017).
 *
 * @remarks
 * When the message names webhooks, only those are considered, in its order: a named webhook no longer
 * among the live ones of its account is skipped as `deleted`, a disabled one as `disabled`, and one not
 * subscribed to the event type is left out without being skipped. When it names none, the receivers are
 * every enabled webhook of its account subscribed to the type, and nothing is skipped. Webhooks of other
 * accounts are never receivers, so one read can serve the messages of many accounts.
 *
 * @param message - The message whose status changed.
 * @param eventType - Which status change it is, such as `message.sent`.
 * @param accountWebhooks - The live webhooks of the message's account, disabled ones included; those of other accounts are ignored.
 */
export function webhookReceivers(
  message: Message,
  eventType: WebhookEventType,
  accountWebhooks: readonly Webhook[],
): WebhookReceivers {
  const live = accountWebhooks.filter((webhook) => webhook.accountId === message.accountId);

  if (message.webhookIds !== null) {
    return namedReceivers(
      message,
      eventType,
      message.webhookIds,
      live,
    );
  }

  return {
    receivers: live.filter((webhook) => webhook.enabled
      && isSubscribed(
        webhook,
        eventType,
      )),
    skipped: [],
  };
}

/** The metric counted once per webhook a message named that is skipped at one of its events. */
const WEBHOOK_SKIPPED_METRIC = 'webhook_skipped';

/** What writing the deliveries of status events needs, besides the transaction's scope. */
export interface WebhookFanOutDependencies {
  /** The source of the event ids and the delivery ids. */
  readonly ids: IdGenerator;
  /** Where each skipped webhook is counted, as `webhook_skipped`. */
  readonly metrics: Metrics;
  /** Told about each webhook a message named that is skipped at one of its events, such as to log it; it must not throw. */
  readonly onWebhookSkipped: (skip: WebhookSkip) => void;
}

/** The part of a transaction's scope the deliveries of status events are read and written through. */
export interface WebhookFanOutScope {
  readonly webhooks: LiveWebhookReader;
  readonly webhookDeliveries: WebhookDeliveryWriter;
}

/** One status event of a message and the webhooks that receive it. */
interface ReceivedEvent {
  readonly message: Message;
  readonly event: MessageEvent;
  readonly receivers: readonly Webhook[];
}

/** Builds the deliveries one event owes its receivers, all under one new event id, created at `now`. */
function deliveriesOf(
  dependencies: WebhookFanOutDependencies,
  received: ReceivedEvent,
  now: Date,
): NewWebhookDelivery[] {
  const {
    message,
    event,
    receivers,
  } = received;

  if (receivers.length === 0) {
    return [];
  }

  const eventId = dependencies.ids.next();
  const eventType: WebhookEventType = `message.${event.type}`;

  const payload = webhookPayload({
    eventId,
    eventType,
    at: event.at,
    message: representationSourceOf(message),
  });

  return receivers.map((webhook) => ({
    id: dependencies.ids.next(),
    accountId: message.accountId,
    webhookId: webhook.id,
    eventId,
    eventType,
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
    payload,
    availableAt: now,
    createdAt: now,
  }));
}

/**
 * Writes, in the transaction of `scope`, the deliveries the new status events of `messages` owe their
 * webhooks: one per event and receiver.
 *
 * @remarks
 * Called after the messages and their events are written, in the same transaction, so an event and its
 * deliveries commit or roll back together (ADR 0017). Each message's new events are those it recorded
 * since it was created or restored. The receivers of each event are chosen by {@link webhookReceivers}
 * among the live webhooks of the messages' accounts, read once for all of them; each event gets one id,
 * shared by its deliveries, and the deliveries are written with one write. So the statements stay two,
 * a read and a write, whatever the number of messages, events and receivers (ADR 0015), and none when
 * no message has a new event. Every named webhook that is skipped is counted as `webhook_skipped` and
 * handed to `onWebhookSkipped`. The payload carries each message as it stands in the transaction.
 *
 * @param dependencies - The ids, the metrics and where skips are reported.
 * @param scope - The transaction's live webhooks and deliveries.
 * @param messages - The messages whose new events are delivered.
 * @param now - When the deliveries are created, and become due.
 *
 * @throws Whatever the store throws.
 */
export async function writeWebhookDeliveries(
  dependencies: WebhookFanOutDependencies,
  scope: WebhookFanOutScope,
  messages: readonly Message[],
  now: Date,
): Promise<void> {
  const moved = messages.filter((message) => message.events.length > 0);

  if (moved.length === 0) {
    return;
  }

  const live = await scope.webhooks.liveOf([...new Set(moved.map((message) => message.accountId))]);
  const deliveries: NewWebhookDelivery[] = [];

  for (const message of moved) {
    for (const event of message.events) {
      const {
        receivers,
        skipped,
      } = webhookReceivers(
        message,
        `message.${event.type}`,
        live,
      );

      for (const skip of skipped) {
        dependencies.metrics.increment(WEBHOOK_SKIPPED_METRIC);
        dependencies.onWebhookSkipped(skip);
      }

      deliveries.push(...deliveriesOf(
        dependencies,
        {
          message,
          event,
          receivers,
        },
        now,
      ));
    }
  }

  await scope.webhookDeliveries.addMany(deliveries);
}
