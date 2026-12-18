import type pg from 'pg';
import type {
  BatchedDeletion,
  DatabaseMaintenance,
  MonthlyPartitionOutcome,
  MonthlyPartitionStatus,
  PartitionDropOutcome,
  PartitionDropStatus,
} from '../application/ports.js';

/**
 * The tables partitioned by month (`007_partition_messages_by_month.sql`), parents before the tables
 * that reference them.
 */
const MONTHLY_PARTITIONED_TABLES = [
  'messages',
  'message_events',
] as const;

/** The partitioned tables in the order their partitions are dropped: referencing tables first. */
const REFERENCING_FIRST: readonly string[] = MONTHLY_PARTITIONED_TABLES.toReversed();

/** The answers `ensure_monthly_partition` gives. */
const STATUSES: readonly string[] = [
  'created',
  'exists',
  'blocked',
] satisfies MonthlyPartitionStatus[];

/** The name every instance takes the maintenance lock under, hashed to the advisory lock's key. */
const MAINTENANCE_LOCK_NAME = 'message-gateway:maintenance';

/**
 * How long, in milliseconds, a partition drop waits for its table's lock before giving the month up
 * until the next run, unless the constructor is told otherwise.
 *
 * @remarks
 * A `DETACH` takes an `ACCESS EXCLUSIVE` lock on the parent, and every query on the table queues
 * behind a waiting one, so the wait is kept short.
 */
const DEFAULT_PARTITION_DROP_LOCK_TIMEOUT_MS = 5000;

/** How many expired idempotency keys one `DELETE` removes, unless the constructor is told otherwise. */
const DEFAULT_IDEMPOTENCY_EXPIRY_BATCH_SIZE = 1000;

/** How many delivered webhook deliveries one `DELETE` removes, unless the constructor is told otherwise. */
const DEFAULT_WEBHOOK_DELIVERY_CLEANUP_BATCH_SIZE = 1000;

/**
 * Deletes one batch of the oldest deliveries delivered before `$1`, at most `$2`, with their attempts.
 *
 * @remarks
 * One statement, so a batch goes whole or not at all: the attempts are deleted in a sibling CTE, and
 * the foreign key of `webhook_delivery_attempts` is checked at the end of the statement, once they
 * are gone. The ids go as an array rather than an `IN` subquery, so both deletes probe their primary
 * keys instead of hashing a whole table. A delivered row is final, so no lock is taken: nothing else
 * writes it again.
 */
const DELETE_DELIVERED_WEBHOOK_DELIVERIES_SQL = `
  WITH doomed AS (
    SELECT id FROM webhook_deliveries
     WHERE status = 'delivered'
       AND updated_at < $1
     ORDER BY updated_at
     LIMIT $2
  ), attempts AS (
    DELETE FROM webhook_delivery_attempts
     WHERE delivery_id = ANY (ARRAY(SELECT id FROM doomed))
  )
  DELETE FROM webhook_deliveries
   WHERE id = ANY (ARRAY(SELECT id FROM doomed))`;

/** The SQLSTATE of `foreign_key_violation`: a `DETACH` whose rows are still referenced. */
const FOREIGN_KEY_VIOLATION = '23503';

/** The SQLSTATE of `lock_not_available`: the `lock_timeout` ran out. */
const LOCK_NOT_AVAILABLE = '55P03';

/** Whether `status` is one of the answers the port knows. */
function isStatus(status: string | undefined): status is MonthlyPartitionStatus {
  return status !== undefined && STATUSES.includes(status);
}

/** The drop status a failed `DETACH` or `DROP` stands for, or `undefined` when the error is not one the port reports. */
function dropStatusOf(error: unknown): PartitionDropStatus | undefined {
  const code = (error as { code?: unknown } | null)?.code;

  if (code === FOREIGN_KEY_VIOLATION) {
    return 'referenced';
  }

  if (code === LOCK_NOT_AVAILABLE) {
    return 'locked';
  }

  return undefined;
}

/**
 * Returns `value` when it is a positive integer.
 *
 * @throws {@link RangeError} When it is not, naming the option.
 */
function positiveInteger(
  name: string,
  value: number,
): number {
  if (
    !Number.isInteger(value)
    || value < 1
  ) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}`);
  }

  return value;
}

/**
 * Rolls the transaction back, and destroys the client instead of returning it to the pool when even
 * that fails, as a client in an unknown state must not run another statement.
 */
async function rollBack(client: pg.PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
    client.release();
  } catch (error) {
    client.release(error instanceof Error ? error : true);
  }
}

/** A monthly partition, as the catalog names it. */
interface MonthlyPartition {
  /** The parent's plain name, such as `messages`. */
  readonly table: string;
  /** The parent, quoted and qualified as needed, ready for DDL. */
  readonly parent: string;
  /** The partition, quoted and qualified as needed, ready for DDL. */
  readonly partition: string;
  /** The UTC month, as `YYYY-MM`. */
  readonly month: string;
}

/** What `PostgresDatabaseMaintenance` can be tuned with. */
export interface PostgresDatabaseMaintenanceOptions {
  /** How many expired idempotency keys one `DELETE` removes; a positive integer, 1000 when left out. */
  readonly idempotencyExpiryBatchSize?: number;
  /** How many delivered webhook deliveries one `DELETE` removes; a positive integer, 1000 when left out. */
  readonly webhookDeliveryCleanupBatchSize?: number;
  /** How long, in milliseconds, a partition drop waits for its table's lock; a positive integer, 5000 when left out. */
  readonly partitionDropLockTimeoutMs?: number;
}

/** The database's housekeeping, run through the SQL functions the migrations define and short DDL transactions. */
export class PostgresDatabaseMaintenance implements DatabaseMaintenance {
  readonly #pool: Pick<pg.Pool, 'query' | 'connect'>;

  readonly #idempotencyExpiryBatchSize: number;

  readonly #webhookDeliveryCleanupBatchSize: number;

  readonly #partitionDropLockTimeoutMs: number;

  /**
   * Creates the maintenance over `pool`.
   *
   * @param pool - Where the statements run. `runExclusively` holds one of its connections for the
   * whole run while the work runs on others, so it needs at least two.
   * @param options - The batch sizes of the idempotency key expiry and of the webhook delivery cleanup,
   * and the lock timeout of a partition drop.
   *
   * @throws {@link RangeError} When an option is not a positive integer.
   */
  constructor(
    pool: Pick<pg.Pool, 'query' | 'connect'>,
    options: PostgresDatabaseMaintenanceOptions = {},
  ) {
    this.#pool = pool;

    this.#idempotencyExpiryBatchSize = positiveInteger(
      'idempotencyExpiryBatchSize',
      options.idempotencyExpiryBatchSize ?? DEFAULT_IDEMPOTENCY_EXPIRY_BATCH_SIZE,
    );

    this.#webhookDeliveryCleanupBatchSize = positiveInteger(
      'webhookDeliveryCleanupBatchSize',
      options.webhookDeliveryCleanupBatchSize ?? DEFAULT_WEBHOOK_DELIVERY_CLEANUP_BATCH_SIZE,
    );

    this.#partitionDropLockTimeoutMs = positiveInteger(
      'partitionDropLockTimeoutMs',
      options.partitionDropLockTimeoutMs ?? DEFAULT_PARTITION_DROP_LOCK_TIMEOUT_MS,
    );
  }

  /**
   * {@inheritDoc DatabaseMaintenance.runExclusively}
   *
   * @remarks
   * The lock is `pg_try_advisory_xact_lock`, held by a transaction left open on its own connection
   * until `work` settles. Being transaction-scoped, it is released with the transaction even when the
   * process dies, and it stays compatible with PgBouncer in transaction mode, which pins the
   * connection while a transaction is open.
   */
  async runExclusively<Result>(work: () => Promise<Result>): Promise<Result | undefined> {
    const client = await this.#pool.connect();
    let result: Result;

    try {
      await client.query('BEGIN');

      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
        [MAINTENANCE_LOCK_NAME],
      );

      if (lock?.acquired !== true) {
        await rollBack(client);

        return undefined;
      }

      result = await work();

      await client.query('COMMIT');
    } catch (error) {
      await rollBack(client);

      throw error;
    }

    client.release();

    return result;
  }

  /**
   * {@inheritDoc DatabaseMaintenance.ensureMonthlyPartitions}
   *
   * @remarks
   * Calls `ensure_monthly_partition` once per table and month, one statement at a time, so each
   * partition is created in its own short transaction and holds the parent's lock only for that.
   *
   * @throws {@link Error} When the database answers with a status the port does not know.
   */
  async ensureMonthlyPartitions(months: readonly string[]): Promise<MonthlyPartitionOutcome[]> {
    const outcomes: MonthlyPartitionOutcome[] = [];

    for (const month of months) {
      for (const table of MONTHLY_PARTITIONED_TABLES) {
        const { rows: [row] } = await this.#pool.query<{ status: string }>(
          'SELECT ensure_monthly_partition($1::regclass, $2::date) AS status',
          [
            table,
            `${month}-01`,
          ],
        );

        const status = row?.status;

        if (!isStatus(status)) {
          throw new Error(`ensure_monthly_partition answered ${String(status)} for ${table} ${month}`);
        }

        outcomes.push({
          table,
          month,
          status,
        });
      }
    }

    return outcomes;
  }

  /**
   * {@inheritDoc DatabaseMaintenance.dropMonthlyPartitionsBefore}
   *
   * @remarks
   * Month by month, oldest first: a month with `outbox` rows is `referenced` and left whole. Otherwise
   * the `message_events` partition goes first, then the `messages` one it references, each detached
   * and dropped in its own transaction under a short `lock_timeout`; once one is kept, the rest of
   * its month is kept with the same status. Only partitions named `<table>_YYYY_MM` with a range bound
   * are considered, so a default partition is never touched.
   */
  async dropMonthlyPartitionsBefore(month: string): Promise<PartitionDropOutcome[]> {
    const outcomes: PartitionDropOutcome[] = [];

    for (const partitions of await this.#monthlyPartitionsBefore(month)) {
      let status: PartitionDropStatus = await this.#hasOutboxRows(partitions[0]?.month ?? month)
        ? 'referenced'
        : 'dropped';

      for (const partition of partitions) {
        if (status === 'dropped') {
          status = await this.#detachAndDrop(partition);
        }

        outcomes.push({
          table: partition.table,
          month: partition.month,
          status,
        });
      }
    }

    return outcomes;
  }

  /**
   * {@inheritDoc DatabaseMaintenance.expireIdempotencyKeys}
   *
   * @remarks
   * Each `DELETE` is its own short statement on the pool, picking the oldest keys through
   * `idempotency_keys_created_at`, so no run holds locks on many rows or one long transaction.
   */
  async expireIdempotencyKeys(createdBefore: Date): Promise<BatchedDeletion> {
    return await this.#deleteInBatches(
      `DELETE FROM idempotency_keys
        WHERE ctid IN (
          SELECT ctid FROM idempotency_keys
           WHERE created_at < $1
           ORDER BY created_at
           LIMIT $2
        )`,
      createdBefore,
      this.#idempotencyExpiryBatchSize,
    );
  }

  /**
   * {@inheritDoc DatabaseMaintenance.deleteDeliveredWebhookDeliveries}
   *
   * @remarks
   * A delivered row's `updated_at` is the moment it was delivered. Each batch is its own short
   * statement on the pool, picking the oldest delivered rows through
   * `webhook_deliveries_delivered_updated_at`, then deleting them and their attempts by primary key.
   */
  async deleteDeliveredWebhookDeliveries(deliveredBefore: Date): Promise<BatchedDeletion> {
    return await this.#deleteInBatches(
      DELETE_DELIVERED_WEBHOOK_DELIVERIES_SQL,
      deliveredBefore,
      this.#webhookDeliveryCleanupBatchSize,
    );
  }

  /**
   * Runs `sql`, a `DELETE` of at most `$2` rows older than `$1`, until a statement deletes fewer rows
   * than a batch holds.
   */
  async #deleteInBatches(
    sql: string,
    before: Date,
    batchSize: number,
  ): Promise<BatchedDeletion> {
    let deleted = 0;
    let batches = 0;
    let deletedInBatch: number;

    do {
      const result = await this.#pool.query(
        sql,
        [
          before,
          batchSize,
        ],
      );

      deletedInBatch = result.rowCount ?? 0;
      deleted += deletedInBatch;
      batches += 1;
    } while (deletedInBatch === batchSize);

    return {
      deleted,
      batches,
    };
  }

  /** The monthly partitions of months before `month`, grouped by month, oldest first, referencing tables first. */
  async #monthlyPartitionsBefore(month: string): Promise<MonthlyPartition[][]> {
    const { rows } = await this.#pool.query<MonthlyPartition>(
      `SELECT parent.relname AS table,
              parent.oid::regclass::text AS parent,
              child.oid::regclass::text AS partition,
              replace(right(child.relname, 7), '_', '-') AS month
         FROM pg_inherits
         JOIN pg_class parent ON parent.oid = pg_inherits.inhparent
         JOIN pg_class child ON child.oid = pg_inherits.inhrelid
        WHERE pg_inherits.inhparent = ANY ($1::regclass[])
          AND pg_get_expr(child.relpartbound, child.oid) <> 'DEFAULT'
          AND child.relname ~ ('^' || parent.relname || '_[0-9]{4}_[0-9]{2}$')
          AND replace(right(child.relname, 7), '_', '-') < $2
        ORDER BY month`,
      [
        MONTHLY_PARTITIONED_TABLES,
        month,
      ],
    );

    const byMonth = new Map<string, MonthlyPartition[]>();

    for (const row of rows) {
      byMonth.set(
        row.month,
        [
          ...byMonth.get(row.month) ?? [],
          row,
        ],
      );
    }

    return [...byMonth.values()].map((partitions) => partitions.toSorted((
      left,
      right,
    ) => REFERENCING_FIRST.indexOf(left.table) - REFERENCING_FIRST.indexOf(right.table)));
  }

  /** Whether any `outbox` row belongs to a message created in `month`, which keeps the month's partitions. */
  async #hasOutboxRows(month: string): Promise<boolean> {
    const { rows: [row] } = await this.#pool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM outbox
          WHERE message_created_at >= ($1 || '-01 00:00:00+00')::timestamptz
            AND message_created_at < ($1 || '-01 00:00:00+00')::timestamptz + interval '1 month'
       ) AS exists`,
      [month],
    );

    return row?.exists === true;
  }

  /**
   * Detaches and drops one partition in its own transaction, and says whether it went.
   *
   * @remarks
   * The names come from the catalog as `regclass` text, quoted by PostgreSQL itself, never from input.
   */
  async #detachAndDrop(partition: MonthlyPartition): Promise<PartitionDropStatus> {
    const client = await this.#pool.connect();

    try {
      await client.query('BEGIN');

      await client.query(
        "SELECT set_config('lock_timeout', $1, true)",
        [`${String(this.#partitionDropLockTimeoutMs)}ms`],
      );

      await client.query(`ALTER TABLE ${partition.parent} DETACH PARTITION ${partition.partition}`);
      await client.query(`DROP TABLE ${partition.partition}`);
      await client.query('COMMIT');
    } catch (error) {
      await rollBack(client);

      const status = dropStatusOf(error);

      if (status === undefined) {
        throw error;
      }

      return status;
    }

    client.release();

    return 'dropped';
  }
}
