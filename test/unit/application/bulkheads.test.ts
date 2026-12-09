import { describe, expect, it } from 'vitest';
import { Bulkheads } from '../../../src/application/bulkheads.js';

describe('Bulkheads', () => {
  it('gives a provider as many slots as its limit, then none until one is released', () => {
    const bulkheads = new Bulkheads(new Map([
      [
        'slow',
        2,
      ],
    ]));

    const first = bulkheads.tryAcquire('slow');
    const second = bulkheads.tryAcquire('slow');

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(bulkheads.tryAcquire('slow')).toBeNull();
    expect(bulkheads.inFlight('slow')).toBe(2);

    first?.release();

    expect(bulkheads.inFlight('slow')).toBe(1);
    expect(bulkheads.tryAcquire('slow')).not.toBeNull();
    expect(bulkheads.inFlight('slow')).toBe(2);
  });

  it('gives a slot back once, however often it is released', () => {
    const bulkheads = new Bulkheads(new Map([
      [
        'slow',
        2,
      ],
    ]));

    const slot = bulkheads.tryAcquire('slow');

    bulkheads.tryAcquire('slow');

    slot?.release();
    slot?.release();

    expect(bulkheads.inFlight('slow')).toBe(1);
  });

  it('keeps the providers apart: one at its limit does not take the slots of another', () => {
    const bulkheads = new Bulkheads(new Map([
      [
        'slow',
        1,
      ],
      [
        'fast',
        1,
      ],
    ]));

    bulkheads.tryAcquire('slow');

    expect(bulkheads.tryAcquire('slow')).toBeNull();
    expect(bulkheads.tryAcquire('fast')).not.toBeNull();
  });

  it('does not bound a provider without a limit', () => {
    const bulkheads = new Bulkheads(new Map());

    for (let count = 0; count < 100; count += 1) {
      expect(bulkheads.tryAcquire('unlimited')).not.toBeNull();
    }

    expect(bulkheads.inFlight('unlimited')).toBe(100);
  });
});
