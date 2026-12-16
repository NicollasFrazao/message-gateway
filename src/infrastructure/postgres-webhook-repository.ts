import type pg from 'pg';
import type {
  WebhookCreation,
  WebhookDeletion,
  WebhookDispatchReader,
  WebhookDispatchTarget,
  WebhookListQuery,
  WebhookRepository,
} from '../application/ports.js';
import { Webhook, type WebhookEventType } from '../domain/webhook.js';
import type { Queryable } from './database.js';
import { runInTransaction } from './transaction.js';

/** A row of `webhooks`, as `pg` returns it. */
export interface WebhookRow {
  id: string;
  account_id: string;
  url: string;
  events: WebhookEventType[] | null;
  enabled: boolean;
  secret: string;
  previous_secret: string | null;
  previous_secret_expires_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

/** The columns of `webhooks` that {@link toWebhook} reads, in the order the insert writes them. */
export const WEBHOOK_COLUMNS = `id, account_id, url, events, enabled, secret, previous_secret,
  previous_secret_expires_at, version, created_at, updated_at`;

/**
 * Serialises the creates of one account until the transaction ends.
 *
 * @remarks
 * A transaction lock, never a session one: behind PgBouncer in transaction mode, the next
 * transaction of the session may run on another server connection, which would never release a
 * session lock taken here. The key is a hash of the account id, namespaced so it does not collide
 * with the locks of other features.
 */
const LOCK_ACCOUNT = "SELECT pg_advisory_xact_lock(hashtextextended('webhooks:' || $1::text, 0))";

const COUNT_LIVE = 'SELECT count(*)::int AS live FROM webhooks WHERE account_id = $1 AND deleted_at IS NULL';

/** Moves a live webhook at the expected version to deleted, and to its next version. */
const DELETE = `
  UPDATE webhooks
     SET deleted_at = $3, updated_at = $3, version = version + 1
   WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL AND version = $4`;

/** Calls off every delivery the webhook is still owed; one that was settled stays as it is. */
const CANCEL_PENDING_DELIVERIES = `
  UPDATE webhook_deliveries
     SET status = 'cancelled', reason = $3, updated_at = $2
   WHERE webhook_id = $1 AND status = 'pending'`;

/** The reason a delivery is cancelled with when its webhook is deleted. */
const WEBHOOK_DELETED_REASON = 'webhook_deleted';

const INSERT = `INSERT INTO webhooks (${WEBHOOK_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;

/**
 * Maps a row to the webhook it holds, validated again through the domain.
 *
 * @throws Whatever {@link Webhook.restore} throws when the stored webhook no longer parses.
 */
export function toWebhook(row: WebhookRow): Webhook {
  return Webhook.restore({
    id: row.id,
    accountId: row.account_id,
    url: row.url,
    events: row.events,
    enabled: row.enabled,
    secret: row.secret,
    previousSecret: row.previous_secret,
    previousSecretExpiresAt: row.previous_secret_expires_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

/** Webhooks in the `webhooks` table, deleted ones kept but never found. */
export class PostgresWebhookRepository implements WebhookRepository {
  readonly #pool: pg.Pool;

  /**
   * Creates a repository that reads and writes through `pool`.
   *
   * @param pool - The pool; `create` runs its own transaction on a client of it.
   */
  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /** {@inheritDoc WebhookRepository.create} */
  create(
    webhook: Webhook,
    max: number,
  ): Promise<WebhookCreation> {
    return runInTransaction(
      this.#pool,
      async (client) => {
        await client.query(
          LOCK_ACCOUNT,
          [webhook.accountId],
        );

        const { rows: [count] } = await client.query<{ live: number }>(
          COUNT_LIVE,
          [webhook.accountId],
        );

        if ((count?.live ?? 0) >= max) {
          return 'limit_reached';
        }

        await client.query(
          INSERT,
          [
            webhook.id,
            webhook.accountId,
            webhook.url,
            webhook.events,
            webhook.enabled,
            webhook.secret,
            webhook.previousSecret,
            webhook.previousSecretExpiresAt,
            webhook.version,
            webhook.createdAt,
            webhook.updatedAt,
          ],
        );

        return 'created';
      },
    );
  }

  /** {@inheritDoc WebhookRepository.findById} */
  async findById(
    accountId: string,
    id: string,
  ): Promise<Webhook | null> {
    const { rows: [row] } = await this.#pool.query<WebhookRow>(
      `SELECT ${WEBHOOK_COLUMNS} FROM webhooks WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL`,
      [
        id,
        accountId,
      ],
    );

    return row === undefined ? null : toWebhook(row);
  }

  /** {@inheritDoc WebhookRepository.list} */
  async list(query: WebhookListQuery): Promise<Webhook[]> {
    // A missing cursor is a NULL parameter that turns its condition off, so one statement serves both.
    const { rows } = await this.#pool.query<WebhookRow>(
      `SELECT ${WEBHOOK_COLUMNS} FROM webhooks
       WHERE account_id = $1
         AND deleted_at IS NULL
         AND ($2::timestamptz IS NULL OR (created_at, id) > ($2, $3::text))
       ORDER BY created_at, id
       LIMIT $4`,
      [
        query.accountId,
        query.after?.createdAt ?? null,
        query.after?.id ?? null,
        query.limit,
      ],
    );

    return rows.map(toWebhook);
  }

  /** {@inheritDoc WebhookRepository.update} */
  async update(
    webhook: Webhook,
    expectedVersion: number,
  ): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      `UPDATE webhooks
          SET url = $3, events = $4, enabled = $5, secret = $6, previous_secret = $7,
              previous_secret_expires_at = $8, version = $9, updated_at = $10
        WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL AND version = $11`,
      [
        webhook.id,
        webhook.accountId,
        webhook.url,
        webhook.events,
        webhook.enabled,
        webhook.secret,
        webhook.previousSecret,
        webhook.previousSecretExpiresAt,
        webhook.version,
        webhook.updatedAt,
        expectedVersion,
      ],
    );

    return rowCount !== null && rowCount > 0;
  }

  /**
   * {@inheritDoc WebhookRepository.delete}
   *
   * @remarks
   * One transaction: the soft delete, then the cancel of the webhook's `pending` deliveries. The delete
   * waits for the fan-outs that read the webhook `FOR SHARE`, so the cancel also sees the deliveries
   * they wrote, and a fan-out that starts later no longer finds the webhook.
   */
  delete(deletion: WebhookDeletion): Promise<boolean> {
    return runInTransaction(
      this.#pool,
      async (client) => {
        const { rowCount } = await client.query(
          DELETE,
          [
            deletion.id,
            deletion.accountId,
            deletion.now,
            deletion.expectedVersion,
          ],
        );

        if ((rowCount ?? 0) === 0) {
          return false;
        }

        await client.query(
          CANCEL_PENDING_DELIVERIES,
          [
            deletion.id,
            deletion.now,
            WEBHOOK_DELETED_REASON,
          ],
        );

        return true;
      },
    );
  }
}

/** A row of `webhooks` with whether it was deleted, as {@link PostgresWebhookDispatchReader} reads it. */
interface DispatchRow extends WebhookRow {
  deleted: boolean;
}

/** The webhooks with these ids, deleted ones included, in one statement. */
const FIND_MANY_INCLUDING_DELETED = `
  SELECT ${WEBHOOK_COLUMNS}, deleted_at IS NOT NULL AS deleted
    FROM webhooks
   WHERE id = ANY($1::text[])`;

/** The webhooks of `webhooks` as the dispatcher reads them, across accounts and deleted ones included. */
export class PostgresWebhookDispatchReader implements WebhookDispatchReader {
  readonly #client: Queryable;

  /**
   * Creates a reader that reads through `client`.
   *
   * @param client - The pool, or a client; each read is one autocommitted statement.
   */
  constructor(client: Queryable) {
    this.#client = client;
  }

  /** {@inheritDoc WebhookDispatchReader.findManyIncludingDeleted} */
  async findManyIncludingDeleted(ids: readonly string[]): Promise<WebhookDispatchTarget[]> {
    if (ids.length === 0) {
      return [];
    }

    const { rows } = await this.#client.query<DispatchRow>(
      FIND_MANY_INCLUDING_DELETED,
      [[...ids]],
    );

    return rows.map((row) => ({
      webhook: toWebhook(row),
      deleted: row.deleted,
    }));
  }
}
