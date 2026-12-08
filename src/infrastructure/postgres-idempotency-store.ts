import type { IdempotencyKeyReference, IdempotencyNamespace, IdempotencyRecord, IdempotencyStore } from '../application/ports.js';
import type { Queryable } from './database.js';

/** A row of `idempotency_keys`, as `pg` returns it. */
interface IdempotencyRow {
  account_id: string;
  namespace: IdempotencyNamespace;
  key: string;
  resource_id: string | null;
  fingerprint: string;
  response_status: number;
  response_headers: Record<string, string>;
  response_body: string;
  created_at: Date;
}

/** The namespace of the keys {@link PostgresIdempotencyStore.tryLock} and `find` take. */
const MESSAGE_NAMESPACE: IdempotencyNamespace = 'message';

/**
 * The advisory lock id of an account's key in a namespace: a 64-bit hash of the account and the key.
 *
 * @remarks
 * The account is prefixed with its length, so no pair of account and key writes the same text as
 * another pair (`ab` + `c` and `a` + `bc` differ). The namespace is the seed of the hash (0 for
 * messages, 1 for batches), so a batch key and a message key that read alike get unrelated ids. A
 * hash collision between two keys only makes one of them wait for the other's retry.
 */
const LOCK_ID = `
  hashtextextended(
    length($1::text) || ':' || $1::text || keys.key,
    CASE keys.namespace WHEN 'message' THEN 0 ELSE 1 END
  )`;

/** Takes transaction-scoped advisory locks on every key at once, without waiting. */
const TRY_LOCK = `
  SELECT bool_and(pg_try_advisory_xact_lock(${LOCK_ID})) AS locked
    FROM unnest($2::text[], $3::text[]) AS keys(namespace, key)`;

const COLUMNS = 'account_id, namespace, key, resource_id, fingerprint, response_status, response_headers, response_body, created_at';

const FIND = `
  SELECT ${COLUMNS}
    FROM idempotency_keys
   WHERE account_id = $1
     AND (namespace, key) IN (SELECT * FROM unnest($2::text[], $3::text[]))`;

const SAVE = `
  INSERT INTO idempotency_keys (${COLUMNS})
  SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::integer[], $7::jsonb[], $8::text[], $9::timestamptz[])`;

/** Maps a row to its record. */
function toRecord(row: IdempotencyRow): IdempotencyRecord {
  return {
    accountId: row.account_id,
    namespace: row.namespace,
    key: row.key,
    resourceId: row.resource_id,
    fingerprint: row.fingerprint,
    response: {
      status: row.response_status,
      headers: row.response_headers,
      body: row.response_body,
    },
    createdAt: row.created_at,
  };
}

/** Idempotency keys in the `idempotency_keys` table, locked with PostgreSQL advisory locks. */
export class PostgresIdempotencyStore implements IdempotencyStore {
  readonly #pool: Queryable;

  /**
   * Creates a store that reads and writes through `pool`.
   *
   * @param pool - The client of the transaction the store works in; on a pool, a lock lasts one statement.
   */
  constructor(pool: Queryable) {
    this.#pool = pool;
  }

  /** {@inheritDoc IdempotencyStore.tryLock} */
  async tryLock(
    accountId: string,
    key: string,
  ): Promise<boolean> {
    return this.tryLockMany(
      accountId,
      [
        {
          namespace: MESSAGE_NAMESPACE,
          key,
        },
      ],
    );
  }

  /**
   * {@inheritDoc IdempotencyStore.tryLockMany}
   *
   * @remarks
   * One statement for every key. The locks it did take before finding one held stay held until the
   * transaction ends, which the caller does at once by failing the submission.
   */
  async tryLockMany(
    accountId: string,
    keys: readonly IdempotencyKeyReference[],
  ): Promise<boolean> {
    if (keys.length === 0) {
      return true;
    }

    const { rows: [row] } = await this.#pool.query<{ locked: boolean | null }>(
      TRY_LOCK,
      [
        accountId,
        keys.map((reference) => reference.namespace),
        keys.map((reference) => reference.key),
      ],
    );

    return row?.locked === true;
  }

  /** {@inheritDoc IdempotencyStore.find} */
  async find(
    accountId: string,
    key: string,
  ): Promise<IdempotencyRecord | null> {
    const [record] = await this.findMany(
      accountId,
      [
        {
          namespace: MESSAGE_NAMESPACE,
          key,
        },
      ],
    );

    return record ?? null;
  }

  /** {@inheritDoc IdempotencyStore.findMany} */
  async findMany(
    accountId: string,
    keys: readonly IdempotencyKeyReference[],
  ): Promise<IdempotencyRecord[]> {
    if (keys.length === 0) {
      return [];
    }

    const { rows } = await this.#pool.query<IdempotencyRow>(
      FIND,
      [
        accountId,
        keys.map((reference) => reference.namespace),
        keys.map((reference) => reference.key),
      ],
    );

    return rows.map(toRecord);
  }

  /** {@inheritDoc IdempotencyStore.save} */
  async save(record: IdempotencyRecord): Promise<void> {
    await this.saveMany([record]);
  }

  /** {@inheritDoc IdempotencyStore.saveMany} */
  async saveMany(records: readonly IdempotencyRecord[]): Promise<void> {
    if (records.length === 0) {
      return;
    }

    await this.#pool.query(
      SAVE,
      [
        records.map((record) => record.accountId),
        records.map((record) => record.namespace),
        records.map((record) => record.key),
        records.map((record) => record.resourceId),
        records.map((record) => record.fingerprint),
        records.map((record) => record.response.status),
        records.map((record) => JSON.stringify(record.response.headers)),
        records.map((record) => record.response.body),
        records.map((record) => record.createdAt),
      ],
    );
  }
}
