import type { LiveWebhookReader, NewWebhookDelivery, WebhookDeliveryWriter } from '../application/ports.js';
import type { Webhook } from '../domain/webhook.js';
import type { Queryable } from './database.js';
import { toWebhook, WEBHOOK_COLUMNS, type WebhookRow } from './postgres-webhook-repository.js';

/**
 * The live webhooks of the accounts, locked `FOR SHARE` until the transaction ends. The rows are
 * locked in id order, so two transactions that read overlapping accounts never deadlock on them, and
 * a delete of one of them waits for the transaction to commit.
 */
const LIVE_OF_SQL = `
  SELECT ${WEBHOOK_COLUMNS}
    FROM webhooks
   WHERE account_id = ANY($1::text[]) AND deleted_at IS NULL
   ORDER BY id
     FOR SHARE`;

/** The deliveries, in one statement: one row of the arrays per delivery; every one starts `pending`. */
const INSERT_MANY_SQL = `
  INSERT INTO webhook_deliveries (id, account_id, webhook_id, event_id, event_type, message_id,
                                  message_created_at, payload, available_at, created_at, updated_at)
  SELECT delivery.*, delivery.created_at
    FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[],
                $7::timestamptz[], $8::jsonb[], $9::timestamptz[], $10::timestamptz[])
           AS delivery(id, account_id, webhook_id, event_id, event_type, message_id,
                       message_created_at, payload, available_at, created_at)`;

/** The live webhooks of `webhooks`, read through a transaction's client. */
export class PostgresLiveWebhookReader implements LiveWebhookReader {
  readonly #client: Queryable;

  /**
   * Creates a reader that reads through `client`.
   *
   * @param client - The client of the transaction the webhooks stay locked in.
   */
  constructor(client: Queryable) {
    this.#client = client;
  }

  /** {@inheritDoc LiveWebhookReader.liveOf} */
  async liveOf(accountIds: readonly string[]): Promise<Webhook[]> {
    if (accountIds.length === 0) {
      return [];
    }

    const { rows } = await this.#client.query<WebhookRow>(
      LIVE_OF_SQL,
      [[...accountIds]],
    );

    return rows.map(toWebhook);
  }
}

/** The `webhook_deliveries` table, written through a transaction's client. */
export class PostgresWebhookDeliveryWriter implements WebhookDeliveryWriter {
  readonly #client: Queryable;

  /**
   * Creates a writer that writes through `client`.
   *
   * @param client - The client of the transaction the deliveries are written in.
   */
  constructor(client: Queryable) {
    this.#client = client;
  }

  /** {@inheritDoc WebhookDeliveryWriter.addMany} */
  async addMany(deliveries: readonly NewWebhookDelivery[]): Promise<void> {
    if (deliveries.length === 0) {
      return;
    }

    await this.#client.query(
      INSERT_MANY_SQL,
      [
        deliveries.map((delivery) => delivery.id),
        deliveries.map((delivery) => delivery.accountId),
        deliveries.map((delivery) => delivery.webhookId),
        deliveries.map((delivery) => delivery.eventId),
        deliveries.map((delivery) => delivery.eventType),
        deliveries.map((delivery) => delivery.messageId),
        deliveries.map((delivery) => delivery.messageCreatedAt),
        // pg would send an array of objects as a Postgres array literal of their text, which jsonb[] cannot parse.
        deliveries.map((delivery) => JSON.stringify(delivery.payload)),
        deliveries.map((delivery) => delivery.availableAt),
        deliveries.map((delivery) => delivery.createdAt),
      ],
    );
  }
}
