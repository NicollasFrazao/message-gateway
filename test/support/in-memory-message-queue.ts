import { randomUUID } from 'node:crypto';
import type {
  Clock,
  ConsumeOptions,
  ConsumeSummary,
  DeliveryHandler,
  MessageQueue,
  OutboxEntry,
  QueueSnapshot,
  Timer,
} from '../../src/application/ports.js';
import type { ClaimRequest, LeasedDelivery, LeaseStore, LeaseTiming } from '../../src/infrastructure/lease-consumer.js';
import { consumeLeases } from '../../src/infrastructure/lease-consumer.js';
import type { InMemoryOutbox, OutboxDrainState } from './in-memory-submission.js';

const MS_PER_SECOND = 1000;

/** What an {@link InMemoryMessageQueue} runs on, besides the outbox. */
export interface InMemoryMessageQueueOptions extends LeaseTiming {
  readonly clock: Clock;
  readonly timer: Timer;
}

/**
 * The drain's view of an {@link InMemoryOutbox}, with the consume loop `PostgresMessageQueue` runs:
 * claims, leases and fencing tokens kept in `outbox.drainState`, so several queues on one outbox
 * compete for its entries as consumers on one database do.
 */
export class InMemoryMessageQueue implements MessageQueue {
  readonly #outbox: InMemoryOutbox;

  readonly #options: InMemoryMessageQueueOptions;

  constructor(
    outbox: InMemoryOutbox,
    options: InMemoryMessageQueueOptions,
  ) {
    this.#outbox = outbox;
    this.#options = options;
  }

  /** {@inheritDoc MessageQueue.consume} */
  consume(
    handler: DeliveryHandler,
    options: ConsumeOptions,
  ): Promise<ConsumeSummary> {
    return consumeLeases(
      {
        store: this.#store(),
        clock: this.#options.clock,
        timer: this.#options.timer,
        timing: this.#options,
      },
      handler,
      options,
    );
  }

  /** {@inheritDoc MessageQueue.stats} */
  stats(): Promise<QueueSnapshot> {
    const nowMs = this.#options.clock.now().getTime();

    const due = this.#outbox.entries.filter((entry) => entry.availableAt.getTime() <= nowMs
      && !isLeased(
        this.#stateOf(entry),
        nowMs,
      ));

    const oldestMs = Math.min(...due.map((entry) => entry.availableAt.getTime()));

    return Promise.resolve({
      pending: due.length,
      oldestPendingAgeSeconds: due.length === 0 ? 0 : (nowMs - oldestMs) / MS_PER_SECOND,
    });
  }

  #stateOf(entry: OutboxEntry): OutboxDrainState {
    let state = this.#outbox.drainState.get(entry);

    if (state === undefined) {
      state = { attempts: 0 };

      this.#outbox.drainState.set(
        entry,
        state,
      );
    }

    return state;
  }

  /** The entry `leased` names, while its claim is still the one `leased` holds. */
  #claimedEntry(leased: LeasedDelivery): OutboxEntry | undefined {
    return this.#outbox.entries.find((entry) => entry.messageId === leased.delivery.messageId
      && entry.messageCreatedAt.getTime() === leased.delivery.messageCreatedAt.getTime()
      && this.#stateOf(entry).claim?.claimToken === leased.claimToken);
  }

  #claim(request: ClaimRequest): LeasedDelivery[] {
    const nowMs = request.now.getTime();

    const due = this.#outbox.entries
      .filter((entry) => entry.availableAt.getTime() <= nowMs
        && !isLeased(
          this.#stateOf(entry),
          nowMs,
        ))
      .sort((
        left,
        right,
      ) => left.availableAt.getTime() - right.availableAt.getTime())
      .slice(
        0,
        request.limit,
      );

    return due.map((entry) => {
      const state = this.#stateOf(entry);
      const claimToken = randomUUID();

      state.claim = {
        lockedUntil: request.leaseExpiresAt,
        claimToken,
      };

      return {
        delivery: {
          messageId: entry.messageId,
          messageCreatedAt: entry.messageCreatedAt,
          partitionKey: entry.partitionKey,
          attempts: state.attempts,
          leaseExpiresAt: request.leaseExpiresAt,
        },
        claimToken,
      };
    });
  }

  #store(): LeaseStore {
    const { entries } = this.#outbox;

    return {
      claim: (request) => Promise.resolve(this.#claim(request)),
      ack: (leased) => {
        const entry = this.#claimedEntry(leased);

        if (entry !== undefined) {
          entries.splice(
            entries.indexOf(entry),
            1,
          );
        }

        return Promise.resolve(entry !== undefined);
      },
      retryLater: (
        leased,
        at,
      ) => {
        const entry = this.#claimedEntry(leased);

        if (entry !== undefined) {
          const retried = {
            ...entry,
            availableAt: at,
          };

          entries.splice(
            entries.indexOf(entry),
            1,
            retried,
          );

          this.#outbox.drainState.set(
            retried,
            { attempts: this.#stateOf(entry).attempts + 1 },
          );
        }

        return Promise.resolve(entry !== undefined);
      },
      release: (
        leased,
        at,
      ) => {
        const entry = this.#claimedEntry(leased);

        if (entry !== undefined) {
          const state = this.#stateOf(entry);

          delete state.claim;

          if (at !== undefined) {
            const released = {
              ...entry,
              availableAt: at,
            };

            entries.splice(
              entries.indexOf(entry),
              1,
              released,
            );

            this.#outbox.drainState.set(
              released,
              state,
            );
          }
        }

        return Promise.resolve(entry !== undefined);
      },
    };
  }
}

/** Whether `state` holds a claim whose lease has not ended at `nowMs`. */
function isLeased(
  state: OutboxDrainState,
  nowMs: number,
): boolean {
  return state.claim !== undefined && state.claim.lockedUntil.getTime() > nowMs;
}
