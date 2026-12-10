import type { NewWebhookDelivery, WebhookDeliveryStatus, WebhookDeliveryWriter } from '../../src/application/ports.js';

/** A delivery as the table stores it: the new row, and where it stands. */
export interface StoredWebhookDelivery extends NewWebhookDelivery {
  status: WebhookDeliveryStatus;
  attempts: number;
  reason: string | null;
}

/** Webhook deliveries in an array, in the order they were written, as `webhook_deliveries` keeps them. */
export class InMemoryWebhookDeliveries implements WebhookDeliveryWriter {
  /** Every stored delivery. */
  readonly rows: StoredWebhookDelivery[] = [];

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
    })));

    return Promise.resolve();
  }
}
