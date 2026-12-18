import type {
  BatchedDeletion,
  Clock,
  DatabaseMaintenance,
  MonthlyPartitionOutcome,
  PartitionDropOutcome,
} from './ports.js';

/** How many months after the current one get their partitions ahead of time. */
const MONTHS_AHEAD = 3;

/** The width of a zero-padded calendar month, `01` to `12`. */
const MONTH_DIGITS = 2;

/** The width of a zero-padded year, so years before 1000 still sort as text. */
const YEAR_DIGITS = 4;

/** How long an idempotency key is kept: a retry after that is a new request (ADR 0005). */
const IDEMPOTENCY_KEY_LIFETIME_MS = 86_400_000;

/** How long a delivered webhook delivery is kept, with its attempts, once it was delivered: 30 days. */
const DELIVERED_WEBHOOK_DELIVERY_RETENTION_MS = 2_592_000_000;

/** What a maintenance run did, and what it could not do. */
export interface MaintenanceReport {
  readonly status: 'ran';
  /** One outcome per partitioned table and month, the current month first. */
  readonly partitions: readonly MonthlyPartitionOutcome[];
  /** The outcomes that are `blocked`, which an operator has to look at. */
  readonly blocked: readonly MonthlyPartitionOutcome[];
  /** One outcome per partition older than the retention, the oldest month first. */
  readonly retention: readonly PartitionDropOutcome[];
  /** The retention outcomes that are not `dropped`: months kept past the retention, for now. */
  readonly kept: readonly PartitionDropOutcome[];
  readonly idempotencyKeys: BatchedDeletion;
  /** The webhook deliveries delivered more than 30 days ago, deleted with their attempts. */
  readonly webhookDeliveries: BatchedDeletion;
}

/** A maintenance run that did nothing, because another instance was running one. */
export interface MaintenanceBusy {
  readonly status: 'busy';
}

/** What `runMaintenance` needs. */
export interface MaintenanceDependencies {
  readonly maintenance: DatabaseMaintenance;
  /** What the current month and the age of an idempotency key or a delivered webhook delivery are read from. */
  readonly clock: Clock;
  /** How many months of messages are kept, the current month included; a positive integer. */
  readonly retentionMonths: number;
}

/** Formats the UTC month `offset` months after the one holding `now` as `YYYY-MM`. */
function monthAt(
  now: Date,
  offset: number,
): string {
  const first = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth() + offset,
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

  return `${yearText}-${monthText}`;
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

  const months: string[] = [];

  for (let offset = 0; offset < count; offset += 1) {
    months.push(monthAt(
      now,
      offset,
    ));
  }

  return months;
}

/**
 * Returns the oldest UTC month a retention of `retentionMonths` keeps, the month holding `now` being the newest.
 *
 * @param now - The moment whose UTC month is the newest kept.
 * @param retentionMonths - How many months are kept, the current one included.
 *
 * @returns The month as `YYYY-MM`.
 *
 * @throws {@link RangeError} When `retentionMonths` is not a positive integer.
 *
 * @example `oldestRetainedMonth(new Date('2026-12-08T12:00:00Z'), 6)` is `'2026-07'`.
 */
export function oldestRetainedMonth(
  now: Date,
  retentionMonths: number,
): string {
  if (
    !Number.isInteger(retentionMonths)
    || retentionMonths < 1
  ) {
    // The value is left out of the message: it comes from the environment, and the worker logs this error.
    throw new RangeError('retentionMonths must be a positive integer');
  }

  return monthAt(
    now,
    1 - retentionMonths,
  );
}

/**
 * Prepares the months ahead, drops the months past the retention, expires old idempotency keys and
 * deletes old delivered webhook deliveries, unless another instance is doing it at the same moment.
 *
 * @remarks
 * Safe to run any number of times, at any moment, from any number of instances: one runs and the
 * others answer `busy`. Partitions are ensured from the current UTC month through the three after it;
 * partitions of months before the `retentionMonths` most recent ones are dropped whole; idempotency
 * keys older than 24 hours are deleted; webhook deliveries delivered more than 30 days ago are deleted
 * with their attempts, while pending, failed and cancelled ones are kept whatever their age. A month
 * the database reports as blocked, referenced or locked is returned in `blocked` or `kept` instead of
 * failing the run, so one stuck month never keeps the rest of the work from being done.
 *
 * @throws {@link RangeError} When `retentionMonths` is not a positive integer.
 * @throws Whatever the maintenance port throws when the database cannot be reached.
 */
export async function runMaintenance(
  dependencies: MaintenanceDependencies,
): Promise<MaintenanceReport | MaintenanceBusy> {
  const now = dependencies.clock.now();

  const retainedFrom = oldestRetainedMonth(
    now,
    dependencies.retentionMonths,
  );

  const { maintenance } = dependencies;

  const report = await maintenance.runExclusively(async (): Promise<MaintenanceReport> => {
    const partitions = await maintenance.ensureMonthlyPartitions(monthsFrom(
      now,
      MONTHS_AHEAD + 1,
    ));

    const retention = await maintenance.dropMonthlyPartitionsBefore(retainedFrom);

    const keysCreatedBefore = new Date(now.getTime() - IDEMPOTENCY_KEY_LIFETIME_MS);
    const idempotencyKeys = await maintenance.expireIdempotencyKeys(keysCreatedBefore);

    const deliveredBefore = new Date(now.getTime() - DELIVERED_WEBHOOK_DELIVERY_RETENTION_MS);
    const webhookDeliveries = await maintenance.deleteDeliveredWebhookDeliveries(deliveredBefore);

    return {
      status: 'ran',
      partitions,
      blocked: partitions.filter((outcome) => outcome.status === 'blocked'),
      retention,
      kept: retention.filter((outcome) => outcome.status !== 'dropped'),
      idempotencyKeys,
      webhookDeliveries,
    };
  });

  return report ?? { status: 'busy' };
}

/**
 * Describes what an operator has to look at after a run, one line per month the run had to leave
 * alone, for the caller to log at `warn`.
 *
 * @returns The lines, none when the run was busy or everything went through.
 */
export function maintenanceWarnings(outcome: MaintenanceReport | MaintenanceBusy): string[] {
  if (outcome.status === 'busy') {
    return [];
  }

  return [
    ...outcome.blocked.map((partition) => `partition ${partition.table} ${partition.month} not created: its default partition has rows of that month; move them, then run again`),
    ...outcome.kept.map((partition) => `partition ${partition.table} ${partition.month} kept past the retention: ${partition.status === 'referenced'
      ? 'outbox rows still reference the month'
      : 'its table was busy; the next run tries again'}`),
  ];
}
