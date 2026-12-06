import { createHash } from 'node:crypto';
import type { Clock, IdGenerator, KeyGenerator } from '../../src/application/ports.js';

/** A clock that stands still until a test moves it. */
export class FakeClock implements Clock {
  #now: number;

  constructor(start = new Date('2026-12-06T10:00:00.000Z')) {
    this.#now = start.getTime();
  }

  /** The time the clock was set to. */
  now(): Date {
    return new Date(this.#now);
  }

  /** Moves the clock forward. */
  advance(milliseconds: number): void {
    this.#now += milliseconds;
  }
}

/** Ids `<prefix>-1`, `<prefix>-2`, … in order. */
export function sequentialIds(prefix = 'id'): IdGenerator {
  let count = 0;

  return {
    next: () => {
      count += 1;

      return `${prefix}-${count}`;
    },
  };
}

/** Secrets of 43 base64url characters that differ by a counter, hashed with real SHA-256. */
export function predictableKeys(): KeyGenerator {
  let count = 0;

  return {
    randomSecret: () => {
      count += 1;

      return String(count).padStart(
        43,
        'A',
      );
    },
    sha256: (text) => createHash('sha256').update(text).digest(),
  };
}

/** A well-formed API key that no repository holds. */
export const UNKNOWN_API_KEY = `mgw_${'Z'.repeat(43)}`;
