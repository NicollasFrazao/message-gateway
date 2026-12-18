import { randomUUID } from 'node:crypto';
import type {
  ClaimedWebhookDelivery,
  Clock,
  ConsumeOptions,
  ConsumeSummary,
  Timer,
  WebhookDeliveryBatchHandler,
  WebhookDeliveryQueue,
  WebhookDeliveryVerdict,
} from '../../src/application/ports.js';
import type { ClaimRequest, LeasedDelivery, LeaseStore, LeaseTiming, SettleEntry } from '../../src/infrastructure/lease-consumer.js';
import { consumeLeases } from '../../src/infrastructure/lease-consumer.js';
import { WEBHOOK_DELIVERY_VERDICTS } from '../../src/infrastructure/postgres-webhook-delivery-queue.js';
import type { InMemoryWebhookDeliveries, StoredWebhookDelivery } from './in-memory-webhook-deliveries.js';

/** What an {@link InMemoryWebhookDeliveryQueue} runs on, besides the deliveries. */
export interface InMemoryWebhookDeliveryQueueOptions extends LeaseTiming {
  readonly clock: Clock;
  readonly timer: Timer;
}

/** Whether `row` is held by a claim whose lease has not ended at `nowMs`. */
function isLeased(
  row: StoredWebhookDelivery,
  nowMs: number,
): boolean {
  return row.claim !== undefined && row.claim.lockedUntil.getTime() > nowMs;
}

/**
 * The dispatcher's view of {@link InMemoryWebhookDeliveries}, with the consume loop
 * `PostgresWebhookDeliveryQueue` runs: claims, leases and fencing tokens kept on the rows, so several
 * queues on one store compete for its rows as dispatchers on one database do.
 */
export class InMemoryWebhookDeliveryQueue implements WebhookDeliveryQueue {
  readonly #deliveries: InMemoryWebhookDeliveries;

  readonly #options: InMemoryWebhookDeliveryQueueOptions;

  constructor(
    deliveries: InMemoryWebhookDeliveries,
    options: InMemoryWebhookDeliveryQueueOptions,
  ) {
    this.#deliveries = deliveries;
    this.#options = options;
  }

  /** {@inheritDoc WebhookDeliveryQueue.consume} */
  consume(
    handler: WebhookDeliveryBatchHandler,
    options: ConsumeOptions<ClaimedWebhookDelivery>,
  ): Promise<ConsumeSummary> {
    return consumeLeases(
      {
        store: this.#store(),
        verdicts: WEBHOOK_DELIVERY_VERDICTS,
        clock: this.#options.clock,
        timer: this.#options.timer,
        timing: this.#options,
      },
      handler,
      options,
    );
  }

  #store(): LeaseStore<ClaimedWebhookDelivery, WebhookDeliveryVerdict> {
    return {
      claim: (request) => Promise.resolve(this.#claim(request)),
      settle: (entries) => Promise.resolve(entries.map((entry) => this.#settleOne(entry))),
    };
  }

  #claim(request: ClaimRequest): LeasedDelivery<ClaimedWebhookDelivery>[] {
    const nowMs = request.now.getTime();

    const due = this.#deliveries.rows
      .filter((row) => row.status === 'pending'
        && row.availableAt.getTime() <= nowMs
        && !isLeased(
          row,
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

    return due.map((row) => {
      const claimToken = randomUUID();

      row.claim = {
        lockedUntil: request.leaseExpiresAt,
        claimToken,
      };

      return {
        delivery: {
          id: row.id,
          webhookId: row.webhookId,
          accountId: row.accountId,
          eventId: row.eventId,
          eventType: row.eventType,
          payload: row.payload,
          attempts: row.attempts,
          createdAt: row.createdAt,
          attemptLimit: row.attemptLimit,
          deadlineAt: row.deadlineAt,
          leaseExpiresAt: request.leaseExpiresAt,
        },
        claimToken,
      };
    });
  }

  /** Applies `entry`'s verdict while its claim is held and its row `pending`, and gives whether it was. */
  #settleOne({
    leased,
    verdict,
  }: SettleEntry<ClaimedWebhookDelivery, WebhookDeliveryVerdict>): boolean {
    const row = this.#deliveries.rows.find((candidate) => candidate.id === leased.delivery.id
      && candidate.status === 'pending'
      && candidate.claim?.claimToken === leased.claimToken);

    if (row === undefined) {
      return false;
    }

    delete row.claim;
    row.updatedAt = this.#options.clock.now();

    if (verdict.kind === 'release') {
      row.availableAt = verdict.at ?? row.availableAt;

      return true;
    }

    if (verdict.kind === 'settle') {
      row.status = verdict.status;
    } else {
      row.availableAt = verdict.at;
    }

    row.lastStatusCode = verdict.lastStatusCode;
    row.reason = verdict.reason;

    if (verdict.attempt !== undefined) {
      row.attempts += 1;

      this.#deliveries.attempts.push({
        ...verdict.attempt,
        deliveryId: row.id,
        attempt: row.attempts,
      });
    }

    return true;
  }
}
