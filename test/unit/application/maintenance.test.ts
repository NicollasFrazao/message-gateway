import { describe, expect, it } from 'vitest';
import type { MaintenanceReport } from '../../../src/application/maintenance.js';
import {
  maintenanceWarnings,
  monthsFrom,
  oldestRetainedMonth,
  runMaintenance,
} from '../../../src/application/maintenance.js';
import type {
  BatchedDeletion,
  DatabaseMaintenance,
  MonthlyPartitionOutcome,
  PartitionDropOutcome,
} from '../../../src/application/ports.js';
import { FakeClock } from '../../support/fakes.js';

/** A maintenance port that records what it is asked for and answers as told. */
class RecordingMaintenance implements DatabaseMaintenance {
  readonly calls: string[] = [];

  ensuredMonths: readonly string[] = [];

  droppedBefore = '';

  expiredBefore: Date | undefined;

  deliveredBefore: Date | undefined;

  constructor(private readonly answers: {
    blockedMonths?: readonly string[];
    retention?: PartitionDropOutcome[];
    isBusy?: boolean;
  } = {}) {}

  async runExclusively<Result>(work: () => Promise<Result>): Promise<Result | undefined> {
    this.calls.push('runExclusively');

    return this.answers.isBusy === true ? undefined : await work();
  }

  ensureMonthlyPartitions(months: readonly string[]): Promise<MonthlyPartitionOutcome[]> {
    this.calls.push('ensureMonthlyPartitions');
    this.ensuredMonths = months;

    return Promise.resolve(months.map((month) => ({
      table: 'messages',
      month,
      status: this.answers.blockedMonths?.includes(month) === true ? 'blocked' : 'created',
    })));
  }

  dropMonthlyPartitionsBefore(month: string): Promise<PartitionDropOutcome[]> {
    this.calls.push('dropMonthlyPartitionsBefore');
    this.droppedBefore = month;

    return Promise.resolve(this.answers.retention ?? []);
  }

  expireIdempotencyKeys(createdBefore: Date): Promise<BatchedDeletion> {
    this.calls.push('expireIdempotencyKeys');
    this.expiredBefore = createdBefore;

    return Promise.resolve({
      deleted: 3,
      batches: 1,
    });
  }

  deleteDeliveredWebhookDeliveries(deliveredBefore: Date): Promise<BatchedDeletion> {
    this.calls.push('deleteDeliveredWebhookDeliveries');
    this.deliveredBefore = deliveredBefore;

    return Promise.resolve({
      deleted: 7,
      batches: 2,
    });
  }
}

/** Runs maintenance and fails the test unless it ran. */
async function ranReport(
  maintenance: RecordingMaintenance,
  now: Date,
  retentionMonths = 6,
): Promise<MaintenanceReport> {
  const outcome = await runMaintenance({
    maintenance,
    clock: new FakeClock(now),
    retentionMonths,
  });

  if (outcome.status !== 'ran') {
    throw new Error('maintenance did not run');
  }

  return outcome;
}

describe('monthsFrom', () => {
  it('starts at the UTC month of now and lists consecutive months', () => {
    expect(monthsFrom(
      new Date('2026-12-08T12:00:00Z'),
      4,
    )).toEqual([
      '2026-12',
      '2027-01',
      '2027-02',
      '2027-03',
    ]);
  });

  it('reads the month in UTC, not in the local time zone', () => {
    expect(monthsFrom(
      new Date('2026-12-31T23:30:00-03:00'),
      1,
    )).toEqual(['2027-01']);

    expect(monthsFrom(
      new Date('2027-01-01T00:30:00+03:00'),
      1,
    )).toEqual(['2026-12']);
  });

  it('pads the year and the month', () => {
    expect(monthsFrom(
      new Date('0999-09-15T00:00:00Z'),
      2,
    )).toEqual([
      '0999-09',
      '0999-10',
    ]);
  });

  it('lists nothing for a count of 0', () => {
    expect(monthsFrom(
      new Date('2026-12-08T12:00:00Z'),
      0,
    )).toEqual([]);
  });

  it.each([
    -1,
    1.5,
    Number.NaN,
  ])('refuses a count of %s', (count) => {
    expect(() => monthsFrom(
      new Date('2026-12-08T12:00:00Z'),
      count,
    )).toThrow(RangeError);
  });
});

describe('oldestRetainedMonth', () => {
  it('keeps the current month and the ones before it, as many as the retention says', () => {
    expect(oldestRetainedMonth(
      new Date('2026-12-08T12:00:00Z'),
      6,
    )).toBe('2026-07');

    expect(oldestRetainedMonth(
      new Date('2026-03-01T00:00:00Z'),
      6,
    )).toBe('2025-10');

    expect(oldestRetainedMonth(
      new Date('2026-12-08T12:00:00Z'),
      1,
    )).toBe('2026-12');
  });

  it('reads the month in UTC', () => {
    expect(oldestRetainedMonth(
      new Date('2026-12-31T23:30:00-03:00'),
      1,
    )).toBe('2027-01');
  });

  it.each([
    0,
    -1,
    1.5,
  ])('refuses a retention of %s', (retentionMonths) => {
    expect(() => oldestRetainedMonth(
      new Date('2026-12-08T12:00:00Z'),
      retentionMonths,
    )).toThrow(RangeError);
  });
});

describe('runMaintenance', () => {
  it('ensures the months ahead, drops the months past the retention, expires the keys, then deletes old delivered webhook deliveries, under the lock', async () => {
    const maintenance = new RecordingMaintenance();

    const report = await ranReport(
      maintenance,
      new Date('2026-11-20T08:00:00Z'),
    );

    expect(maintenance.calls).toEqual([
      'runExclusively',
      'ensureMonthlyPartitions',
      'dropMonthlyPartitionsBefore',
      'expireIdempotencyKeys',
      'deleteDeliveredWebhookDeliveries',
    ]);

    expect(maintenance.ensuredMonths).toEqual([
      '2026-11',
      '2026-12',
      '2027-01',
      '2027-02',
    ]);

    expect(maintenance.droppedBefore).toBe('2026-06');
    expect(maintenance.expiredBefore).toEqual(new Date('2026-11-19T08:00:00Z'));
    expect(maintenance.deliveredBefore).toEqual(new Date('2026-10-21T08:00:00Z'));
    expect(report.partitions).toHaveLength(4);
    expect(report.blocked).toEqual([]);

    expect(report.idempotencyKeys).toEqual({
      deleted: 3,
      batches: 1,
    });

    expect(report.webhookDeliveries).toEqual({
      deleted: 7,
      batches: 2,
    });
  });

  it('drops before the month the configured retention keeps', async () => {
    const maintenance = new RecordingMaintenance();

    await ranReport(
      maintenance,
      new Date('2026-12-08T12:00:00Z'),
      12,
    );

    expect(maintenance.droppedBefore).toBe('2026-01');
  });

  it('reports the blocked months without failing', async () => {
    const report = await ranReport(
      new RecordingMaintenance({ blockedMonths: ['2027-01'] }),
      new Date('2026-12-08T12:00:00Z'),
    );

    expect(report.blocked).toEqual([
      {
        table: 'messages',
        month: '2027-01',
        status: 'blocked',
      },
    ]);

    expect(report.partitions.filter((outcome) => outcome.status === 'created')).toHaveLength(3);
  });

  it('reports the months kept past the retention', async () => {
    const retention: PartitionDropOutcome[] = [
      {
        table: 'message_events',
        month: '2026-04',
        status: 'dropped',
      },
      {
        table: 'message_events',
        month: '2026-05',
        status: 'referenced',
      },
      {
        table: 'messages',
        month: '2026-05',
        status: 'locked',
      },
    ];

    const report = await ranReport(
      new RecordingMaintenance({ retention }),
      new Date('2026-12-08T12:00:00Z'),
    );

    expect(report.retention).toEqual(retention);
    expect(report.kept).toEqual(retention.slice(1));
  });

  it('does nothing and answers busy when another instance holds the run', async () => {
    const maintenance = new RecordingMaintenance({ isBusy: true });

    const outcome = await runMaintenance({
      maintenance,
      clock: new FakeClock(new Date('2026-12-08T12:00:00Z')),
      retentionMonths: 6,
    });

    expect(outcome).toEqual({ status: 'busy' });
    expect(maintenance.calls).toEqual(['runExclusively']);
  });

  it('refuses a retention that is not a positive integer before touching the database', async () => {
    const maintenance = new RecordingMaintenance();

    await expect(runMaintenance({
      maintenance,
      clock: new FakeClock(new Date('2026-12-08T12:00:00Z')),
      retentionMonths: 0,
    })).rejects.toThrow(RangeError);

    expect(maintenance.calls).toEqual([]);
  });
});

describe('maintenanceWarnings', () => {
  it('names every blocked and kept month', async () => {
    const report = await ranReport(
      new RecordingMaintenance({
        blockedMonths: ['2027-01'],
        retention: [
          {
            table: 'message_events',
            month: '2026-04',
            status: 'dropped',
          },
          {
            table: 'message_events',
            month: '2026-05',
            status: 'referenced',
          },
          {
            table: 'messages',
            month: '2026-05',
            status: 'locked',
          },
        ],
      }),
      new Date('2026-12-08T12:00:00Z'),
    );

    expect(maintenanceWarnings(report)).toEqual([
      'partition messages 2027-01 not created: its default partition has rows of that month; move them, then run again',
      'partition message_events 2026-05 kept past the retention: outbox rows still reference the month',
      'partition messages 2026-05 kept past the retention: its table was busy; the next run tries again',
    ]);
  });

  it('has nothing to say about a busy run or a clean one', async () => {
    expect(maintenanceWarnings({ status: 'busy' })).toEqual([]);

    expect(maintenanceWarnings(await ranReport(
      new RecordingMaintenance(),
      new Date('2026-12-08T12:00:00Z'),
    ))).toEqual([]);
  });
});
