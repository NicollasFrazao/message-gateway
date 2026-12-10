import type { Message } from '../domain/message.js';
import type { Webhook, WebhookEventType } from '../domain/webhook.js';

/** Why a webhook a message named receives none of its event: it was deleted, or it is disabled. */
type WebhookSkipReason = 'deleted' | 'disabled';

/** A webhook a message named that does not receive one of its events, and why. */
interface WebhookSkip {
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
