import type { NewWebhookDelivery, WebhookAttemptRecord, WebhookDeliveryStatus, WebhookDeliveryWriter } from '../../src/application/ports.js';

/** The claim a dispatcher holds on a delivery: the end of its lease and its fencing token. */
interface WebhookDeliveryClaim {
  readonly lockedUntil: Date;
  readonly claimToken: string;
}

/** A delivery as the table stores it: the new row, and where it stands. */
export interface StoredWebhookDelivery extends NewWebhookDelivery {
  /** When the delivery is due; a requeue moves it. */
  availableAt: Date;
  status: WebhookDeliveryStatus;
  attempts: number;
  reason: string | null;
  lastStatusCode: number | null;
  /** The highest attempt number allowed, or `null` for the dispatcher's own limit. */
  attemptLimit: number | null;
  /** The delivery's own deadline, or `null` for `createdAt` plus 24 hours. */
  deadlineAt: Date | null;
  /** When the row last changed; a settle and a requeue move it. */
  updatedAt: Date;
  /** The current claim, absent when the row is not claimed. */
  claim?: WebhookDeliveryClaim;
}

/** An attempt as `webhook_delivery_attempts` stores it. */
export interface StoredWebhookAttempt extends WebhookAttemptRecord {
  readonly deliveryId: string;
  /** The number of the attempt, from 1. */
  readonly attempt: number;
}

/** Webhook deliveries in an array, in the order they were written, as `webhook_deliveries` keeps them. */
export class InMemoryWebhookDeliveries implements WebhookDeliveryWriter {
  /** Every stored delivery. */
  readonly rows: StoredWebhookDelivery[] = [];

  /** Every recorded attempt, in the order it was recorded. */
  readonly attempts: StoredWebhookAttempt[] = [];

  /** {@inheritDoc WebhookDeliveryWriter.addMany} */
  addMany(deliveries: readonly NewWebhookDelivery[]): Promise<void> {
    const ids = new Set(this.rows.map((row) => row.id));

    for (const delivery of deliveries) {
      if (ids.has(delivery.id)) {
        return Promise.reject(new Error(`duplicate webhook delivery id ${delivery.id}`));
      }

      ids.add(delivery.id);
    }

    this.rows.push(...deliveries.map((delivery) => ({
      ...delivery,
      status: 'pending' as const,
      attempts: 0,
      reason: null,
      lastStatusCode: null,
      attemptLimit: null,
      deadlineAt: null,
      updatedAt: delivery.createdAt,
    })));

    return Promise.resolve();
  }

  /** Cancels the `pending` deliveries of a webhook, as its delete does, leaving their claims as they are. */
  cancelPendingOf(webhookId: string): void {
    for (const row of this.rows) {
      if (
        row.webhookId === webhookId
        && row.status === 'pending'
      ) {
        row.status = 'cancelled';
        row.reason = 'webhook_deleted';
      }
    }
  }
}
