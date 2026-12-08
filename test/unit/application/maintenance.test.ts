import { describe, expect, it } from 'vitest';
import { monthsFrom, runMaintenance } from '../../../src/application/maintenance.js';
import type { DatabaseMaintenance, MonthlyPartitionOutcome } from '../../../src/application/ports.js';
import { FakeClock } from '../../support/fakes.js';

/** A maintenance port that records the months it is asked for and answers `blocked` for the ones named. */
class RecordingMaintenance implements DatabaseMaintenance {
  readonly calls: (readonly string[])[] = [];

  constructor(private readonly blockedMonths: readonly string[] = []) {}

  ensureMonthlyPartitions(months: readonly string[]): Promise<MonthlyPartitionOutcome[]> {
    this.calls.push(months);

    return Promise.resolve(months.map((month) => ({
      table: 'messages',
      month,
      status: this.blockedMonths.includes(month) ? 'blocked' : 'created',
    })));
  }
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

describe('runMaintenance', () => {
  it('ensures the partitions of the current month and the three after it', async () => {
    const maintenance = new RecordingMaintenance();

    const report = await runMaintenance({
      maintenance,
      clock: new FakeClock(new Date('2026-11-20T08:00:00Z')),
    });

    expect(maintenance.calls).toEqual([
      [
        '2026-11',
        '2026-12',
        '2027-01',
        '2027-02',
      ],
    ]);

    expect(report.partitions).toHaveLength(4);
    expect(report.blocked).toEqual([]);
  });

  it('reports the blocked months without failing', async () => {
    const report = await runMaintenance({
      maintenance: new RecordingMaintenance(['2027-01']),
      clock: new FakeClock(new Date('2026-12-08T12:00:00Z')),
    });

    expect(report.blocked).toEqual([
      {
        table: 'messages',
        month: '2027-01',
        status: 'blocked',
      },
    ]);

    expect(report.partitions.filter((outcome) => outcome.status === 'created')).toHaveLength(3);
  });
});
