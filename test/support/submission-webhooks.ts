import type { SubmissionUnitOfWork } from '../../src/application/ports.js';
import { Webhook } from '../../src/domain/webhook.js';
import { InMemoryWebhookRepository } from './in-memory-repositories.js';

const CREATED_AT = new Date('2026-12-01T00:00:00.000Z');

/** The webhooks a submission test names, and whether each read of them ran inside a transaction. */
export interface WatchedWebhooks {
  repository: InMemoryWebhookRepository;
  /** One entry per read of the account's webhooks: `true` when a transaction was running. */
  reads: boolean[];
  /**
   * Stores a webhook of `accountId`, enabled unless told otherwise, and deleted when told so.
   *
   * @param id - The id of the webhook.
   * @param accountId - The account it belongs to.
   * @param state - Whether it is disabled or deleted; neither when left out.
   */
  add: (
    id: string,
    accountId: string,
    state?: 'disabled' | 'deleted',
  ) => Promise<void>;
}

/**
 * Builds an in-memory webhook repository whose reads record whether `unitOfWork` was running a
 * transaction at the time, so a test can tell a read happened before the transaction or not at all.
 */
export function watchedWebhooks(unitOfWork: SubmissionUnitOfWork): WatchedWebhooks {
  const repository = new InMemoryWebhookRepository();
  const reads: boolean[] = [];
  let isInTransaction = false;

  const run = unitOfWork.run.bind(unitOfWork);

  unitOfWork.run = async (work) => {
    isInTransaction = true;

    try {
      return await run(work);
    } finally {
      isInTransaction = false;
    }
  };

  const list = repository.list.bind(repository);

  repository.list = (query) => {
    reads.push(isInTransaction);

    return list(query);
  };

  return {
    repository,
    reads,
    add: async (
      id,
      accountId,
      state,
    ) => {
      await repository.create(
        Webhook.create({
          id,
          accountId,
          url: `https://hooks.example.com/${id}`,
          events: null,
          enabled: state !== 'disabled',
          secret: `whsec_${id}`,
          now: CREATED_AT,
          allowLocalhost: false,
        }),
        10,
      );

      if (state === 'deleted') {
        await repository.delete({
          accountId,
          id,
          expectedVersion: 1,
          now: CREATED_AT,
        });
      }
    },
  };
}
