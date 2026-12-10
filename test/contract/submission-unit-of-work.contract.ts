import { expect } from 'vitest';
import type {
  IdempotencyStore,
  MessageRepository,
  OptOutRepository,
  OutboxEntry,
  SubmissionScope,
  SubmissionUnitOfWork,
} from '../../src/application/ports.js';
import { OptOut } from '../../src/domain/opt-out.js';
import { ACCEPTED_AT, newMessage, preparedResponse } from '../support/messages.js';
import type { ContractCase } from './contract-case.js';
import {
  checkCommittedDeliveries,
  checkLiveOf,
  deliveriesTo,
  storeWebhook,
  type WebhookScopeFixture,
  writeInOneStatement,
} from './webhook-scope.js';

/** What the contract needs from each adapter's test file. */
export interface SubmissionUnitOfWorkFixture extends WebhookScopeFixture {
  unitOfWork: SubmissionUnitOfWork;
  /** Reads what committed, outside any transaction. */
  messages: MessageRepository;
  /** Reads what committed, outside any transaction. */
  idempotency: IdempotencyStore;
  /** Writes opt-outs outside any transaction. */
  optOuts: OptOutRepository;
  /** The committed outbox entries of a message. */
  entriesOf: (messageId: string) => Promise<OutboxEntry[]>;
}

/** Writes a queued message, its outbox entry and an idempotency key through the scope; gives the message id. */
async function writeEverything(
  scope: SubmissionScope,
  accountId: string,
  key: string,
): Promise<string> {
  const message = newMessage(accountId);

  await scope.messages.insert(message);

  await scope.outbox.add({
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
    partitionKey: accountId,
    availableAt: ACCEPTED_AT,
  });

  await scope.idempotency.save({
    accountId,
    namespace: 'message',
    key,
    resourceId: message.id,
    fingerprint: '0123456789abcdef0123456789abcdef',
    response: preparedResponse(message.id),
    createdAt: ACCEPTED_AT,
  });

  return message.id;
}

/** A gate a test opens when it chooses, to hold a transaction open meanwhile. */
function gate(): {
  opened: Promise<void>;
  open: () => void;
} {
  let open = (): void => undefined;

  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });

  return {
    opened,
    open,
  };
}

/** The behaviour every {@link SubmissionUnitOfWork} shares; each adapter's test file runs every case. */
export const submissionUnitOfWorkContract: readonly ContractCase<SubmissionUnitOfWorkFixture>[] = [
  {
    name: 'commits every write when the work resolves, and gives back its result',
    check: async (fixture) => {
      const accountId = await fixture.existingAccount();

      const messageId = await fixture.unitOfWork.run((scope) => writeEverything(
        scope,
        accountId,
        'committed',
      ));

      expect(await fixture.messages.findById(
        accountId,
        messageId,
      )).toMatchObject({ status: 'queued' });

      expect(await fixture.entriesOf(messageId)).toHaveLength(1);

      expect(await fixture.idempotency.find(
        accountId,
        'committed',
      )).toMatchObject({ response: preparedResponse(messageId) });
    },
  },
  {
    name: 'writes nothing when the work throws, and throws the same error',
    check: async (fixture) => {
      const accountId = await fixture.existingAccount();
      const failure = new Error('the response could not be serialized');
      let messageId = '';

      await expect(fixture.unitOfWork.run(async (scope) => {
        messageId = await writeEverything(
          scope,
          accountId,
          'rolled-back',
        );

        throw failure;
      })).rejects.toBe(failure);

      expect(await fixture.messages.findById(
        accountId,
        messageId,
      )).toBeNull();

      expect(await fixture.entriesOf(messageId)).toEqual([]);

      expect(await fixture.idempotency.find(
        accountId,
        'rolled-back',
      )).toBeNull();
    },
  },
  {
    name: 'shows the work its own writes and the opt-outs committed before it',
    check: async (fixture) => {
      const accountId = await fixture.existingAccount();

      await fixture.optOuts.insertOrGet(OptOut.create({
        id: `opt-${accountId}`,
        accountId,
        channel: 'sms',
        recipient: '+5511987654321',
        createdAt: ACCEPTED_AT,
      }));

      const seen = await fixture.unitOfWork.run(async (scope) => {
        const messageId = await writeEverything(
          scope,
          accountId,
          'visible',
        );

        // One after another: a transaction's client runs one statement at a time.
        return [
          await scope.messages.findById(
            accountId,
            messageId,
          ),
          await scope.idempotency.find(
            accountId,
            'visible',
          ),
          await scope.optOuts.isOptedOut(
            accountId,
            'sms',
            '+5511987654321',
          ),
        ];
      });

      expect(seen.map((value) => value !== null && value !== false)).toEqual([
        true,
        true,
        true,
      ]);
    },
  },
  {
    name: 'holds an idempotency key until the transaction ends, for that account and key only',
    check: async (fixture) => {
      const accountId = await fixture.existingAccount();
      const otherAccountId = await fixture.existingAccount();
      const locked = gate();
      const finish = gate();

      const holder = fixture.unitOfWork.run(async (scope) => {
        const taken = await scope.idempotency.tryLock(
          accountId,
          'held',
        );

        const takenAgain = await scope.idempotency.tryLock(
          accountId,
          'held',
        );

        locked.open();
        await finish.opened;

        return [
          taken,
          takenAgain,
        ];
      });

      await locked.opened;

      const whileHeld = await fixture.unitOfWork.run(async (scope) => [
        await scope.idempotency.tryLock(
          accountId,
          'held',
        ),
        await scope.idempotency.tryLock(
          accountId,
          'other',
        ),
        await scope.idempotency.tryLock(
          otherAccountId,
          'held',
        ),
        // The account and the key written together give the same text as the held pair would without the length prefix.
        await scope.idempotency.tryLock(
          `${accountId}he`,
          'ld',
        ),
      ]);

      finish.open();

      expect(await holder).toEqual([
        true,
        true,
      ]);

      expect(whileHeld).toEqual([
        false,
        true,
        true,
        true,
      ]);

      expect(await fixture.unitOfWork.run((scope) => scope.idempotency.tryLock(
        accountId,
        'held',
      ))).toBe(true);
    },
  },
  {
    name: 'reads the live webhooks of the accounts, disabled ones included, deleted ones and other accounts left out',
    check: async (fixture) => {
      await checkLiveOf(
        fixture,
        async (work) => fixture.unitOfWork.run(work),
      );
    },
  },
  {
    name: 'writes many webhook deliveries with one statement, committed with the message',
    check: async (fixture) => {
      const accountId = await fixture.existingAccount();
      const message = newMessage(accountId);

      const webhooks = [
        await storeWebhook(
          fixture.webhooks,
          accountId,
        ),
        await storeWebhook(
          fixture.webhooks,
          accountId,
        ),
        await storeWebhook(
          fixture.webhooks,
          accountId,
        ),
      ];

      const deliveries = deliveriesTo(
        message,
        webhooks,
      );

      await fixture.unitOfWork.run(async (scope) => {
        await scope.messages.insert(message);

        await writeInOneStatement(
          fixture,
          scope,
          deliveries,
        );
      });

      await checkCommittedDeliveries(
        fixture,
        message,
        deliveries,
      );
    },
  },
  {
    name: 'leaves no webhook delivery when the work throws',
    check: async (fixture) => {
      const accountId = await fixture.existingAccount();
      const message = newMessage(accountId);
      const failure = new Error('the event could not be recorded');

      const webhook = await storeWebhook(
        fixture.webhooks,
        accountId,
      );

      await expect(fixture.unitOfWork.run(async (scope) => {
        await scope.messages.insert(message);

        await scope.webhookDeliveries.addMany(deliveriesTo(
          message,
          [webhook],
        ));

        throw failure;
      })).rejects.toBe(failure);

      expect(await fixture.messages.findById(
        accountId,
        message.id,
      )).toBeNull();

      expect(await fixture.deliveries(message.id)).toEqual([]);
    },
  },
];
