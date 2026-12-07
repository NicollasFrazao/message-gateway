import { messageFingerprint } from '../domain/fingerprint.js';
import { parseIdempotencyKey } from '../domain/idempotency-key.js';
import { Message, type MessageDraft } from '../domain/message.js';
import { ApplicationError, IdempotencyKeyInFlightError, IdempotencyKeyReusedError } from './errors.js';
import type {
  Clock,
  IdGenerator,
  MessageRepository,
  PreparedResponse,
  StoredMessage,
  SubmissionScope,
  SubmissionUnitOfWork,
} from './ports.js';

/** Why a message to an opted-out recipient is rejected, as its `rejected` event records it. */
const OPTED_OUT_REASON = 'opted_out';

/** A draft as a client submits it: everything but the ids, which are the server's. */
export type MessageSubmission = MessageDraft extends infer Draft
  ? (Draft extends MessageDraft ? Omit<Draft, 'id' | 'accountId'> : never)
  : never;

/** What submitting a message needs. */
export interface SubmitMessageDependencies {
  unitOfWork: SubmissionUnitOfWork;
  clock: Clock;
  ids: IdGenerator;
}

/** A submission, under an idempotency key. */
export interface SubmitMessageInput {
  accountId: string;
  /** The key as the client sent it. */
  idempotencyKey: string;
  submission: MessageSubmission;
  /**
   * Serializes the response to the new message, inside the transaction, so the stored response and
   * the one sent are the same bytes.
   */
  respond: (message: StoredMessage) => PreparedResponse;
}

/** The response to a submission, and whether it is the stored response of an earlier one. */
export interface SubmissionResult {
  response: PreparedResponse;
  replayed: boolean;
}

/** The read model of a message that was just created and has not been stored yet. */
function storedMessageOf(message: Message): StoredMessage {
  return {
    id: message.id,
    accountId: message.accountId,
    channel: message.channel,
    recipient: message.recipient.value,
    content: message.content,
    metadata: message.metadata,
    status: message.status,
    attempts: message.attempts,
    scheduledAt: message.scheduledAt,
    createdAt: message.acceptedAt,
    events: message.events,
  };
}

/**
 * Rejects the message when its recipient opted out, queues it otherwise, and stores it with its
 * outbox entry when it is queued.
 */
async function decideAndStore(
  scope: SubmissionScope,
  message: Message,
): Promise<void> {
  const now = message.acceptedAt;

  if (await scope.optOuts.isOptedOut(
    message.accountId,
    message.channel,
    message.recipient.value,
  )) {
    message.reject(
      now,
      OPTED_OUT_REASON,
    );
  } else {
    message.enqueue(now);
  }

  await scope.messages.insert(message);

  if (message.status === 'queued') {
    await scope.outbox.add({
      messageId: message.id,
      messageCreatedAt: message.acceptedAt,
      partitionKey: message.accountId,
      availableAt: message.scheduledAt ?? now,
    });
  }
}

/**
 * Accepts a message under an idempotency key: stores it, queues its delivery, and keeps the response.
 *
 * @remarks
 * Everything that needs no database runs first: the key, the message rules and the fingerprint. Then
 * one transaction takes the key (without waiting), looks for an earlier request under it, decides
 * between `queued` and `rejected` (an opted-out recipient), and writes the message with its events,
 * its outbox entry when queued, and the key with the response `respond` serialized, so a retry after
 * the commit gets the same bytes and a crash before it leaves nothing behind. See ADR 0005.
 *
 * @throws {@link InvalidIdempotencyKeyError} when the key is empty or longer than 255 characters.
 * @throws {@link InvalidMessageError}, {@link InvalidRecipientError} or {@link InvalidContentError} when the message breaks a rule.
 * @throws {@link IdempotencyKeyInFlightError} when another request holds the key.
 * @throws {@link IdempotencyKeyReusedError} when the key was used for a request that asked for something else.
 */
export async function submitMessage(
  dependencies: SubmitMessageDependencies,
  input: SubmitMessageInput,
): Promise<SubmissionResult> {
  const key = parseIdempotencyKey(input.idempotencyKey);
  const now = dependencies.clock.now();

  const message = Message.create(
    {
      ...input.submission,
      id: dependencies.ids.next(),
      accountId: input.accountId,
    },
    now,
  );

  const fingerprint = messageFingerprint(message);

  return dependencies.unitOfWork.run(async (scope) => {
    if (!await scope.idempotency.tryLock(
      input.accountId,
      key,
    )) {
      throw new IdempotencyKeyInFlightError();
    }

    const earlier = await scope.idempotency.find(
      input.accountId,
      key,
    );

    if (earlier !== null) {
      if (earlier.fingerprint !== fingerprint) {
        throw new IdempotencyKeyReusedError();
      }

      return {
        response: earlier.response,
        replayed: true,
      };
    }

    await decideAndStore(
      scope,
      message,
    );

    const response = input.respond(storedMessageOf(message));

    await scope.idempotency.save({
      accountId: input.accountId,
      key,
      fingerprint,
      response,
      createdAt: now,
    });

    return {
      response,
      replayed: false,
    };
  });
}

/**
 * The account's message with this id.
 *
 * @throws {@link ApplicationError} `not_found` when the account has none, including when another account does.
 */
export async function getMessage(
  messages: MessageRepository,
  accountId: string,
  id: string,
): Promise<StoredMessage> {
  const message = await messages.findById(
    accountId,
    id,
  );

  if (message === null) {
    throw new ApplicationError(
      'not_found',
      'the message does not exist',
    );
  }

  return message;
}

/** The message use cases, bound to their dependencies. */
export interface MessageUseCases {
  /** {@inheritDoc submitMessage} */
  submit(input: SubmitMessageInput): Promise<SubmissionResult>;

  /** {@inheritDoc getMessage} */
  get(
    accountId: string,
    id: string,
  ): Promise<StoredMessage>;
}

/** What the message use cases need, as a composition root hands it out. */
export interface MessageUseCaseDependencies extends SubmitMessageDependencies {
  /** The repository reads go through, outside any transaction. */
  messages: MessageRepository;
}

/** The message use cases over one unit of work, repository, clock and id source. */
export function messageUseCases(dependencies: MessageUseCaseDependencies): MessageUseCases {
  return {
    submit: (input) => submitMessage(
      dependencies,
      input,
    ),
    get: (
      accountId,
      id,
    ) => getMessage(
      dependencies.messages,
      accountId,
      id,
    ),
  };
}
