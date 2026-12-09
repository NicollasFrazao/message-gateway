/** 2^32, the size of the range of a 32-bit unsigned integer. */
const UINT32_RANGE = 4_294_967_296;
/** The increment of Mulberry32, a Weyl sequence constant. */
const MULBERRY32_INCREMENT = 0x6D_2B_79_F5;
const MULBERRY32_SHIFT_A = 15;
const MULBERRY32_SHIFT_B = 7;
const MULBERRY32_SHIFT_C = 14;
const MULBERRY32_MULTIPLIER = 61;

/**
 * Creates a source of numbers in [0, 1) that gives the same sequence for the same seed.
 *
 * @remarks
 * Mulberry32: tiny, fast and well spread for simulations, and not for anything secret. The seed is
 * read as a 32-bit unsigned integer, so seeds that differ by a multiple of 2^32 give the same sequence.
 *
 * @param seed - Where the sequence starts; an integer.
 */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;

  return () => {
    state = (state + MULBERRY32_INCREMENT) >>> 0;

    let mixed = Math.imul(
      state ^ (state >>> MULBERRY32_SHIFT_A),
      state | 1,
    );

    mixed ^= mixed + Math.imul(
      mixed ^ (mixed >>> MULBERRY32_SHIFT_B),
      mixed | MULBERRY32_MULTIPLIER,
    );

    return ((mixed ^ (mixed >>> MULBERRY32_SHIFT_C)) >>> 0) / UINT32_RANGE;
  };
}
