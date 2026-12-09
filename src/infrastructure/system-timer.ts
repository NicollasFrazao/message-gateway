import type { Timer } from '../application/ports.js';

/** The timer of the process: waits on `setTimeout`, cut short by an abort. */
export const systemTimer: Timer = {
  /** {@inheritDoc Timer.wait} */
  wait: (
    ms,
    signal,
  ) => new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();

      return;
    }

    const finish = (): void => {
      clearTimeout(timeout);

      signal?.removeEventListener(
        'abort',
        finish,
      );

      resolve();
    };

    const timeout = setTimeout(
      finish,
      ms,
    );

    signal?.addEventListener(
      'abort',
      finish,
      { once: true },
    );
  }),
};
