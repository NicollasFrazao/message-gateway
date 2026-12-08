import type {
  DatabaseMaintenance,
  MonthlyPartitionOutcome,
  MonthlyPartitionStatus,
} from '../application/ports.js';
import type { Queryable } from './database.js';

/**
 * The tables partitioned by month (`007_partition_messages_by_month.sql`), parents before the tables
 * that reference them.
 */
const MONTHLY_PARTITIONED_TABLES = [
  'messages',
  'message_events',
] as const;

/** The answers `ensure_monthly_partition` gives. */
const STATUSES: readonly string[] = [
  'created',
  'exists',
  'blocked',
] satisfies MonthlyPartitionStatus[];

/** Whether `status` is one of the answers the port knows. */
function isStatus(status: string | undefined): status is MonthlyPartitionStatus {
  return status !== undefined && STATUSES.includes(status);
}

/** The database's housekeeping, run through the SQL functions the migrations define. */
export class PostgresDatabaseMaintenance implements DatabaseMaintenance {
  readonly #db: Queryable;

  /**
   * Creates the maintenance over `db`.
   *
   * @param db - Where the statements run; each call is its own transaction on the pool.
   */
  constructor(db: Queryable) {
    this.#db = db;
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
        const { rows: [row] } = await this.#db.query<{ status: string }>(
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
}
