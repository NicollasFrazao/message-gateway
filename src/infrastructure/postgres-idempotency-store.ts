import type { IdempotencyRecord, IdempotencyStore } from '../application/ports.js';
import type { Queryable } from './database.js';

/** A row of `idempotency_keys`, as `pg` returns it. */
interface IdempotencyRow {
  account_id: string;
  key: string;
  fingerprint: string;
  response_status: number;
  response_headers: Record<string, string>;
  response_body: string;
  created_at: Date;
}

/**
 * Takes a transaction-scoped advisory lock on the account's key, without waiting.
 *
 * @remarks
 * The lock id is a 64-bit hash of the account and the key. The account is prefixed with its length,
 * so no pair of account and key writes the same text as another pair (`ab` + `c` and `a` + `bc`
 * differ). A hash collision between two keys only makes one of them wait for the other's retry.
 */
const TRY_LOCK = `
  SELECT pg_try_advisory_xact_lock(hashtextextended(length($1::text) || ':' || $1::text || $2::text, 0)) AS locked`;

/** Idempotency keys in the `idempotency_keys` table, locked with PostgreSQL advisory locks. */
export class PostgresIdempotencyStore implements IdempotencyStore {
  readonly #pool: Queryable;

  /** @param pool - The client of the transaction the store works in; on a pool, a lock lasts one statement. */
  constructor(pool: Queryable) {
    this.#pool = pool;
  }

  /** {@inheritDoc IdempotencyStore.tryLock} */
  async tryLock(
    accountId: string,
    key: string,
  ): Promise<boolean> {
    const { rows: [row] } = await this.#pool.query<{ locked: boolean }>(
      TRY_LOCK,
      [
        accountId,
        key,
      ],
    );

    return row?.locked === true;
  }

  /** {@inheritDoc IdempotencyStore.find} */
  async find(
    accountId: string,
    key: string,
  ): Promise<IdempotencyRecord | null> {
    const { rows: [row] } = await this.#pool.query<IdempotencyRow>(
      `SELECT account_id, key, fingerprint, response_status, response_headers, response_body, created_at
         FROM idempotency_keys
        WHERE account_id = $1 AND key = $2`,
      [
        accountId,
        key,
      ],
    );

    if (row === undefined) {
      return null;
    }

    return {
      accountId: row.account_id,
      key: row.key,
      fingerprint: row.fingerprint,
      response: {
        status: row.response_status,
        headers: row.response_headers,
        body: row.response_body,
      },
      createdAt: row.created_at,
    };
  }

  /** {@inheritDoc IdempotencyStore.save} */
  async save(record: IdempotencyRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO idempotency_keys (account_id, key, fingerprint, response_status, response_headers, response_body, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        record.accountId,
        record.key,
        record.fingerprint,
        record.response.status,
        JSON.stringify(record.response.headers),
        record.response.body,
        record.createdAt,
      ],
    );
  }
}
