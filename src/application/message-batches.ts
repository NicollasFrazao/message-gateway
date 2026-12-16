import { DomainError } from '../domain/errors.js';
import { batchFingerprint, messageFingerprint, type BatchFingerprintItem } from '../domain/fingerprint.js';
import { parseIdempotencyKey } from '../domain/idempotency-key.js';
import { MessageBatch, requireBatchSize, type BatchItemField, type BatchItemResult } from '../domain/message-batch.js';
import type { Message } from '../domain/message.js';
import { ApplicationError, IdempotencyKeyInFlightError, IdempotencyKeyReusedError, InvalidExpiresAtError, UnknownWebhookError } from './errors.js';
import { createSubmittedMessage, findUnknownWebhook, liveWebhooksOf, storedMessageOf, type MessageSubmission, type SubmissionResult, type SubmitMessageDependencies } from './messages.js';
import type {
  IdempotencyKeyReference,
  IdempotencyRecord,
  MessageBatchRepository,
  OutboxEntry,
  PreparedResponse,
  StoredMessage,
  StoredMessageBatch,
  SubmissionScope,
  WebhookRepository,
} from './ports.js';
import { writeWebhookDeliveries, type WebhookFanOutDependencies } from './webhook-fan-out.js';

/** Why a message to an opted-out recipient is rejected, as its `rejected` event records it. */
const OPTED_OUT_REASON = 'opted_out';

/** The part of an item each domain error is about; an error not listed is about the item as a whole. */
const FIELD_OF_ERROR: Readonly<Partial<Record<DomainError['code'], BatchItemField>>> = {
  invalid_recipient: 'recipient',
  invalid_content: 'content',
  invalid_idempotency_key: 'idempotencyKey',
};

/** One item of a batch, as a client submits it: a message and, when the client wants one, its own key. */
export interface BatchItem {
  readonly submission: MessageSubmission;
  /** A key in the same namespace as a single submission's: the same key and message replay it there too. */
  readonly idempotencyKey?: string;
}

/** A batch submission, under an idempotency key of its own. */
export interface SubmitBatchInput {
  accountId: string;
  /** The key of the whole batch, as the client sent it. */
  idempotencyKey: string;
  items: readonly BatchItem[];
  /** Serializes the response a single submission of a new message would get, stored under the item's key. */
  respondMessage: (message: StoredMessage) => PreparedResponse;
  /** Serializes the response to the batch, inside the transaction, so the stored and the sent bytes are the same. */
  respondBatch: (batch: StoredMessageBatch) => PreparedResponse;
}

/** An item that is a valid message, with its fingerprint and its key, if any. */
interface MessageItem {
  readonly message: Message;
  readonly fingerprint: string;
  readonly key: string | null;
}

/** An item after the checks that need no database: a valid message, or the result of an invalid one. */
type PreparedItem =
  | {
    readonly isValid: true;
    readonly item: MessageItem;
  }
  | {
    readonly isValid: false;
    readonly result: BatchItemResult;
  };

/** What a message key already stands for, from the store or from an earlier item of the batch. */
interface KnownKey {
  readonly fingerprint: string;
  readonly messageId: string | null;
}

/** Builds the result of an item a domain rule refused. */
function invalidResult(error: DomainError): BatchItemResult {
  return {
    outcome: 'invalid',
    code: error.code,
    detail: error.message,
    field: FIELD_OF_ERROR[error.code] ?? null,
  };
}

/** Builds the result of an item whose expiry is not after the time its message is due. */
function invalidExpiryResult(error: InvalidExpiresAtError): BatchItemResult {
  return {
    outcome: 'invalid',
    code: error.code,
    detail: error.message,
    field: 'expiresAt',
  };
}

/**
 * Validates an item: its key, then its message.
 *
 * @throws Whatever is neither a {@link DomainError} nor an {@link InvalidExpiresAtError}, which is a bug rather than an invalid item.
 */
function prepareItem(
  item: BatchItem,
  accountId: string,
  id: string,
  now: Date,
): PreparedItem {
  try {
    const key = item.idempotencyKey === undefined ? null : parseIdempotencyKey(item.idempotencyKey);

    const message = createSubmittedMessage(
      {
        ...item.submission,
        id,
        accountId,
      },
      now,
    );

    return {
      isValid: true,
      item: {
        message,
        fingerprint: messageFingerprint(message),
        key,
      },
    };
  } catch (error) {
    if (error instanceof InvalidExpiresAtError) {
      return {
        isValid: false,
        result: invalidExpiryResult(error),
      };
    }

    if (error instanceof DomainError) {
      return {
        isValid: false,
        result: invalidResult(error),
      };
    }

    throw error;
  }
}

/**
 * Turns each valid item that names a webhook the account has no enabled, live one for into an
 * invalid item, pointing at that id.
 *
 * @remarks
 * The account's webhooks are read once for the whole batch, and only when some valid item names an
 * id, before the transaction (ADR 0017).
 */
async function checkWebhooks(
  webhooks: WebhookRepository,
  accountId: string,
  prepared: readonly PreparedItem[],
): Promise<PreparedItem[]> {
  if (!prepared.some((entry) => entry.isValid && entry.item.message.webhookIds !== null)) {
    return [...prepared];
  }

  const liveWebhooks = await liveWebhooksOf(
    webhooks,
    accountId,
  );

  return prepared.map((entry): PreparedItem => {
    const ids = entry.isValid ? entry.item.message.webhookIds : null;

    const unknown = ids === null ? null : findUnknownWebhook(
      ids,
      liveWebhooks,
    );

    if (unknown === null) {
      return entry;
    }

    const error = new UnknownWebhookError(
      unknown.id,
      unknown.index,
    );

    return {
      isValid: false,
      result: {
        outcome: 'invalid',
        code: error.code,
        detail: error.message,
        field: `webhookIds/${unknown.index}`,
      },
    };
  });
}

/** Builds the result of an item whose key was used before: a replay for the same message, invalid for another. */
function resultOfKnownKey(
  known: KnownKey,
  fingerprint: string,
): BatchItemResult {
  if (known.fingerprint === fingerprint) {
    return {
      outcome: 'replayed',
      messageId: known.messageId,
    };
  }

  const error = new IdempotencyKeyReusedError();

  return {
    outcome: 'invalid',
    code: error.code,
    detail: error.message,
    field: 'idempotencyKey',
  };
}

/**
 * Decides, item by item and in order, which valid items are new messages, checking each key as a
 * single submission would: against the store, then against the earlier items of the batch.
 *
 * @returns The result of every item that is not new, by position, and the new messages.
 */
function resolveKeys(
  prepared: readonly PreparedItem[],
  stored: readonly IdempotencyRecord[],
): {
  settled: Map<number, BatchItemResult>;
  created: Map<number, MessageItem>;
} {
  const known = new Map<string, KnownKey>(stored.map((record) => [
    record.key,
    {
      fingerprint: record.fingerprint,
      messageId: record.resourceId,
    },
  ]));

  const settled = new Map<number, BatchItemResult>();
  const created = new Map<number, MessageItem>();

  for (const [
    index,
    entry,
  ] of prepared.entries()) {
    if (!entry.isValid) {
      settled.set(
        index,
        entry.result,
      );

      continue;
    }

    const { item } = entry;
    const earlier = item.key === null ? undefined : known.get(item.key);

    if (earlier === undefined) {
      created.set(
        index,
        item,
      );
    } else {
      settled.set(
        index,
        resultOfKnownKey(
          earlier,
          item.fingerprint,
        ),
      );
    }

    if (
      item.key !== null
      && earlier === undefined
    ) {
      known.set(
        item.key,
        {
          fingerprint: item.fingerprint,
          messageId: item.message.id,
        },
      );
    }
  }

  return {
    settled,
    created,
  };
}

/** Returns the text that tells a channel and recipient pair apart from every other. */
function candidateKey(
  channel: string,
  recipient: string,
): string {
  return JSON.stringify([
    channel,
    recipient,
  ]);
}

/** Rejects each new message whose recipient opted out and queues the others, with one opt-out read. */
async function decideAll(
  scope: SubmissionScope,
  accountId: string,
  messages: readonly Message[],
  now: Date,
): Promise<void> {
  const optedOut = new Set((await scope.optOuts.findOptedOut(
    accountId,
    messages.map((message) => ({
      channel: message.channel,
      recipient: message.recipient.value,
    })),
  )).map((candidate) => candidateKey(
    candidate.channel,
    candidate.recipient,
  )));

  for (const message of messages) {
    if (optedOut.has(candidateKey(
      message.channel,
      message.recipient.value,
    ))) {
      message.reject(
        now,
        OPTED_OUT_REASON,
      );
    } else {
      message.enqueue(now);
    }
  }
}

/** Builds the outbox entry of a queued message. */
function outboxEntryOf(message: Message): OutboxEntry {
  return {
    messageId: message.id,
    messageCreatedAt: message.acceptedAt,
    partitionKey: message.accountId,
    availableAt: message.scheduledAt ?? message.acceptedAt,
  };
}

/** Returns the items as the batch fingerprint reads them: as submitted, keys included. */
function fingerprintItems(items: readonly BatchItem[]): BatchFingerprintItem[] {
  return items.map((item) => ({
    submission: item.submission,
    ...(item.idempotencyKey === undefined ? {} : { idempotencyKey: item.idempotencyKey }),
  }));
}

/** Collects every distinct key the batch uses: its own, and those of its valid items. */
function keyReferences(
  batchKey: string,
  prepared: readonly PreparedItem[],
): IdempotencyKeyReference[] {
  const itemKeys = new Set(prepared.flatMap((entry) => (entry.isValid && entry.item.key !== null
    ? [entry.item.key]
    : [])));

  return [
    {
      namespace: 'batch',
      key: batchKey,
    },
    ...[...itemKeys].map((key): IdempotencyKeyReference => ({
      namespace: 'message',
      key,
    })),
  ];
}

/** What the transaction of a batch works from: everything decided before it started. */
interface BatchPlan {
  readonly input: SubmitBatchInput;
  readonly batchId: string;
  readonly batchKey: string;
  readonly fingerprint: string;
  readonly prepared: readonly PreparedItem[];
  readonly now: Date;
}

/**
 * Writes the new messages, their outbox entries and webhook deliveries, the batch and the keys, one write per table.
 *
 * @throws Whatever the store throws.
 */
async function storeBatch(
  dependencies: WebhookFanOutDependencies,
  scope: SubmissionScope,
  plan: BatchPlan,
  found: readonly IdempotencyRecord[],
): Promise<PreparedResponse> {
  const {
    input,
    batchId,
    now,
  } = plan;

  const {
    settled,
    created,
  } = resolveKeys(
    plan.prepared,
    found.filter((record) => record.namespace === 'message'),
  );

  const newItems = [...created.values()];
  const newMessages = newItems.map((item) => item.message);

  await decideAll(
    scope,
    input.accountId,
    newMessages,
    now,
  );

  await scope.messages.insertMany(
    newMessages,
    batchId,
  );

  await scope.outbox.addMany(newMessages.filter((message) => message.status === 'queued').map(outboxEntryOf));

  await writeWebhookDeliveries(
    dependencies,
    scope,
    newMessages,
    now,
  );

  for (const [
    index,
    item,
  ] of created) {
    settled.set(
      index,
      {
        outcome: item.message.status === 'queued' ? 'accepted' : 'rejected',
        messageId: item.message.id,
      },
    );
  }

  const batch = MessageBatch.create({
    id: batchId,
    accountId: input.accountId,
    createdAt: now,
    results: [...settled.entries()]
      .toSorted((
        [left],
        [right],
      ) => left - right)
      .map(([, result]) => result),
  });

  await scope.batches.insert(batch);

  const response = input.respondBatch(batch);

  await scope.idempotency.saveMany([
    ...newItems.flatMap((item): IdempotencyRecord[] => (item.key === null
      ? []
      : [
          {
            accountId: input.accountId,
            namespace: 'message',
            key: item.key,
            resourceId: item.message.id,
            fingerprint: item.fingerprint,
            response: input.respondMessage(storedMessageOf(
              item.message,
              batchId,
            )),
            createdAt: now,
          },
        ])),
    {
      accountId: input.accountId,
      namespace: 'batch',
      key: plan.batchKey,
      resourceId: batchId,
      fingerprint: plan.fingerprint,
      response,
      createdAt: now,
    },
  ]);

  return response;
}

/**
 * Accepts up to 1000 messages in one request, under the batch's idempotency key, each item with its
 * own outcome: accepted, rejected (an opted-out recipient), replayed (its key was used before for the
 * same message) or invalid.
 *
 * @remarks
 * An invalid item does not fail the batch: its result says why, and the other items go on. Its key is
 * checked as a single submission's: the same message under a key used before is a replay, another
 * message under it is invalid, and so is the second of two items of the batch that share a key for
 * different messages. One transaction takes every key at once (without waiting), then writes the new
 * messages, their events and outbox entries, the deliveries their events owe their webhooks (after one
 * read of the accounts' live webhooks), the batch and the keys, one multi-row write per table.
 * The batch key lives in a namespace of its own, so it never replays a single message. An item that
 * names a webhook the account has no enabled, live one for is invalid with `unknown_webhook`; the
 * account's webhooks are read once, before the transaction, and only when some item names one.
 *
 * @throws {@link InvalidIdempotencyKeyError} When the batch key is empty or longer than 255 characters.
 * @throws {@link InvalidMessageBatchError} When there are no items or more than 1000.
 * @throws {@link IdempotencyKeyInFlightError} When another request holds the batch key or the key of an item.
 * @throws {@link IdempotencyKeyReusedError} When the batch key was used for a batch that asked for something else.
 */
async function submitBatch(
  dependencies: SubmitMessageDependencies,
  input: SubmitBatchInput,
): Promise<SubmissionResult> {
  const batchKey = parseIdempotencyKey(input.idempotencyKey);
  const now = dependencies.clock.now();
  const batchId = dependencies.ids.next();

  const validated = input.items.map((item) => prepareItem(
    item,
    input.accountId,
    dependencies.ids.next(),
    now,
  ));

  // Checked before the transaction, so an empty or oversized batch never takes a lock nor reads a webhook.
  requireBatchSize(input.items.length);

  const prepared = await checkWebhooks(
    dependencies.webhooks,
    input.accountId,
    validated,
  );

  const plan: BatchPlan = {
    input,
    batchId,
    batchKey,
    fingerprint: batchFingerprint(fingerprintItems(input.items)),
    prepared,
    now,
  };

  return dependencies.unitOfWork.run(async (scope) => {
    const references = keyReferences(
      batchKey,
      prepared,
    );

    if (!await scope.idempotency.tryLockMany(
      input.accountId,
      references,
    )) {
      throw new IdempotencyKeyInFlightError();
    }

    const found = await scope.idempotency.findMany(
      input.accountId,
      references,
    );

    const earlier = found.find((record) => record.namespace === 'batch');

    if (earlier !== undefined) {
      if (earlier.fingerprint !== plan.fingerprint) {
        throw new IdempotencyKeyReusedError();
      }

      return {
        response: earlier.response,
        replayed: true,
      };
    }

    return {
      response: await storeBatch(
        dependencies,
        scope,
        plan,
        found,
      ),
      replayed: false,
    };
  });
}

/**
 * Returns the account's batch with this id.
 *
 * @throws {@link ApplicationError} `not_found` when the account has none, including when another account does.
 */
export async function getBatch(
  batches: MessageBatchRepository,
  accountId: string,
  id: string,
): Promise<StoredMessageBatch> {
  const batch = await batches.findById(
    accountId,
    id,
  );

  if (batch === null) {
    throw new ApplicationError(
      'not_found',
      'the batch does not exist',
    );
  }

  return batch;
}

/** The batch use cases, bound to their dependencies. */
export interface MessageBatchUseCases {
  /** {@inheritDoc submitBatch} */
  submit(input: SubmitBatchInput): Promise<SubmissionResult>;

  /** {@inheritDoc getBatch} */
  get(
    accountId: string,
    id: string,
  ): Promise<StoredMessageBatch>;
}

/** What the batch use cases need, as a composition root hands it out. */
export interface MessageBatchUseCaseDependencies extends SubmitMessageDependencies {
  /** The repository reads go through, outside any transaction. */
  batches: MessageBatchRepository;
}

/** Builds the batch use cases over one unit of work, repository, clock and id source. */
export function messageBatchUseCases(dependencies: MessageBatchUseCaseDependencies): MessageBatchUseCases {
  return {
    submit: (input) => submitBatch(
      dependencies,
      input,
    ),
    get: (
      accountId,
      id,
    ) => getBatch(
      dependencies.batches,
      accountId,
      id,
    ),
  };
}
