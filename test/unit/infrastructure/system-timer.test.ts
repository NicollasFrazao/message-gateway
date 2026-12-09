import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemTimer } from '../../../src/infrastructure/system-timer.js';

describe('systemTimer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves once the time has passed, and not before', async () => {
    let done = false;

    const waiting = systemTimer.wait(1000).then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(done).toBe(true);
  });

  it('resolves at once when the signal aborts, and clears its timeout', async () => {
    const controller = new AbortController();

    const waiting = systemTimer.wait(
      60_000,
      controller.signal,
    );

    controller.abort();

    await expect(waiting).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves at once when the signal has already aborted', async () => {
    await expect(systemTimer.wait(
      60_000,
      AbortSignal.abort(),
    )).resolves.toBeUndefined();

    expect(vi.getTimerCount()).toBe(0);
  });
});
