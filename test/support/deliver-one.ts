import { deliverMessages, type DeliveryDependencies } from '../../src/application/deliver-message.js';
import type { ClaimedDelivery, DeliveryVerdict } from '../../src/application/ports.js';

/** How long after a delivery failed on its own its row is due again, in the tests' dependencies. */
export const FAILURE_RETRY_DELAY_MS = 5000;

/**
 * Delivers one claimed message as a batch of one, and rejects with the error the batch reported for
 * it, if any, as a test of one delivery reads best.
 *
 * @remarks
 * The verdict of a delivery that failed on its own, `retry_later` after `failureRetryDelayMs`, is what
 * `deliver-message-batch.test.ts` checks; the other tests check the error.
 */
export async function deliverOne(
  dependencies: DeliveryDependencies,
  delivery: ClaimedDelivery,
): Promise<DeliveryVerdict> {
  const failures: unknown[] = [];

  const [verdict] = await deliverMessages(
    {
      ...dependencies,
      onDeliveryFailed: (
        failedDelivery,
        error,
      ) => {
        failures.push(error);

        dependencies.onDeliveryFailed(
          failedDelivery,
          error,
        );
      },
    },
    [delivery],
  );

  if (failures.length > 0) {
    throw failures[0];
  }

  if (verdict === undefined) {
    throw new Error('a batch of one gave no verdict');
  }

  return verdict;
}
