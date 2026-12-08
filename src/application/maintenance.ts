import type { Clock, DatabaseMaintenance, MonthlyPartitionOutcome } from './ports.js';

/** How many months after the current one get their partitions ahead of time. */
const MONTHS_AHEAD = 3;

/** The width of a zero-padded calendar month, `01` to `12`. */
const MONTH_DIGITS = 2;

/** The width of a zero-padded year, so years before 1000 still sort as text. */
const YEAR_DIGITS = 4;

/** What a maintenance run did, and what it could not do. */
export interface MaintenanceReport {
  /** One outcome per partitioned table and month, the current month first. */
  readonly partitions: readonly MonthlyPartitionOutcome[];
  /** The outcomes that are `blocked`, which an operator has to look at. */
  readonly blocked: readonly MonthlyPartitionOutcome[];
}

/** What `runMaintenance` needs. */
export interface MaintenanceDependencies {
  readonly maintenance: DatabaseMaintenance;
  /** What the current month is read from. */
  readonly clock: Clock;
}

/**
 * Lists `count` consecutive UTC months, starting with the month that holds `now`.
 *
 * @param now - The moment whose UTC month comes first.
 * @param count - How many months to list; 0 lists none.
 *
 * @returns The months as `YYYY-MM`, in calendar order.
 *
 * @throws {@link RangeError} When `count` is negative or not an integer.
 *
 * @example `monthsFrom(new Date('2026-12-31T23:00:00Z'), 3)` is `['2026-12', '2027-01', '2027-02']`.
 */
export function monthsFrom(
  now: Date,
  count: number,
): string[] {
  if (
    !Number.isInteger(count)
    || count < 0
  ) {
    throw new RangeError(`count must be a non-negative integer, got ${String(count)}`);
  }

  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();

  const months: string[] = [];

  for (let offset = 0; offset < count; offset += 1) {
    const first = new Date(Date.UTC(
      year,
      month + offset,
      1,
    ));

    const yearText = String(first.getUTCFullYear()).padStart(
      YEAR_DIGITS,
      '0',
    );

    const monthText = String(first.getUTCMonth() + 1).padStart(
      MONTH_DIGITS,
      '0',
    );

    months.push(`${yearText}-${monthText}`);
  }

  return months;
}

/**
 * Ensures the monthly partitions from the current UTC month through the three after it.
 *
 * @remarks
 * Safe to run any number of times, at any moment: partitions that exist are left alone. A month the
 * database reports as blocked is returned in `blocked` instead of failing the run, so one stuck month
 * never keeps the others from being prepared.
 *
 * @throws Whatever the maintenance port throws when the database cannot be reached.
 */
export async function runMaintenance(dependencies: MaintenanceDependencies): Promise<MaintenanceReport> {
  const months = monthsFrom(
    dependencies.clock.now(),
    MONTHS_AHEAD + 1,
  );

  const partitions = await dependencies.maintenance.ensureMonthlyPartitions(months);

  return {
    partitions,
    blocked: partitions.filter((outcome) => outcome.status === 'blocked'),
  };
}
