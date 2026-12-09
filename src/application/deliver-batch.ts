import type { ClaimedDelivery, Clock, DeliveryBatchHandler, DeliveryHandler, DeliveryVerdict } from './ports.js';

/** What {@link deliverEach} runs with, besides the handler of one delivery. */
export interface DeliverEachOptions {
  /** What the retry of a delivery that threw is timed on. */
  readonly clock: Clock;
  /** How long after a delivery threw its row is due again. */
  readonly failureRetryDelayMs: number;
  /** Told about each delivery that threw, such as to log it; it must not throw. */
  readonly onDeliveryFailed: (
    delivery: ClaimedDelivery,
    error: unknown,
  ) => void;
}

/**
 * Returns a batch handler that runs `handler` for every delivery of a claimed batch at once and gives
 * their verdicts in the batch's order.
 *
 * @remarks
 * A delivery that throws gets `retry_later` after `failureRetryDelayMs`, and is reported, while the
 * others keep their own verdicts: one failure never retries the whole batch, as a throwing batch
 * handler would.
 *
 * @param handler - What to do with one delivery.
 * @param options - The clock, the retry delay of a delivery that threw, and where it is reported.
 */
export function deliverEach(
  handler: DeliveryHandler,
  options: DeliverEachOptions,
): DeliveryBatchHandler {
  const deliverOne = async (delivery: ClaimedDelivery): Promise<DeliveryVerdict> => {
    try {
      return await handler(delivery);
    } catch (error) {
      options.onDeliveryFailed(
        delivery,
        error,
      );

      return {
        kind: 'retry_later',
        at: new Date(options.clock.now().getTime() + options.failureRetryDelayMs),
      };
    }
  };

  return async (deliveries) => Promise.all(deliveries.map(deliverOne));
}
