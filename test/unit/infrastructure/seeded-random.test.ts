import { describe, expect, it } from 'vitest';
import { seededRandom } from '../../../src/infrastructure/providers/seeded-random.js';

/** Takes the next `count` numbers of `random`. */
function take(
  random: () => number,
  count: number,
): number[] {
  return Array.from(
    { length: count },
    () => random(),
  );
}

describe('seededRandom', () => {
  it('gives the same sequence for the same seed', () => {
    expect(take(
      seededRandom(42),
      100,
    )).toEqual(take(
      seededRandom(42),
      100,
    ));
  });

  it('gives another sequence for another seed', () => {
    expect(take(
      seededRandom(42),
      10,
    )).not.toEqual(take(
      seededRandom(43),
      10,
    ));
  });

  it('draws numbers in [0, 1), spread evenly', () => {
    const draws = take(
      seededRandom(7),
      100_000,
    );

    const lowHalf = draws.filter((draw) => draw < 0.5).length / draws.length;

    const mean = draws.reduce(
      (
        sum,
        draw,
      ) => sum + draw,
      0,
    ) / draws.length;

    expect(draws.every((draw) => draw >= 0 && draw < 1)).toBe(true);
    expect(Math.abs(lowHalf - 0.5)).toBeLessThan(0.01);
    expect(Math.abs(mean - 0.5)).toBeLessThan(0.01);
  });

  it('reads the seed as a 32-bit unsigned integer', () => {
    expect(take(
      seededRandom(2 ** 32 + 5),
      10,
    )).toEqual(take(
      seededRandom(5),
      10,
    ));
  });
});
