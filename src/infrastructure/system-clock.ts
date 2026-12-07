import type { Clock } from '../application/ports.js';

/** The clock of the machine the process runs on. */
export const systemClock: Clock = {
  /** {@inheritDoc Clock.now} */
  now: () => new Date(),
};
