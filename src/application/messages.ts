import { messageFingerprint } from '../domain/fingerprint.js';
import { parseIdempotencyKey } from '../domain/idempotency-key.js';
import { Message, type MessageDraft } from '../domain/message.js';
import { WEBHOOKS_PER_ACCOUNT_MAX, type Webhook } from '../domain/webhook.js';
import { InvalidExpiryError } from '../domain/errors.js';
import { ApplicationError, IdempotencyKeyInFlightError, IdempotencyKeyReusedError, InvalidExpiresAtError, UnknownWebhookError } from './errors.js';
import type {
  Clock,
  IdGenerator,
  MessageCursor,
  MessageEventListQuery,
  MessageListQuery,
  MessageRepository,
  MessageSummary,
  PreparedResponse,
  StoredMessage,
  StoredMessageEvent,
  SubmissionScope,
  SubmissionUnitOfWork,
  WebhookRepository,
} from './ports.js';
import { writeWebhookDeliveries, type WebhookFanOutDependencies } from './webhook-fan-out.js';

/** Why a message to an opted-out recipient is rejected, as its `rejected` event records it. */
const OPTED_OUT_REASON = 'opted_out';

/** A draft as a client submits it: everything but the ids, which are the server's. */
export type MessageSubmission = MessageDraft extends infer Draft
  ? (Draft extends MessageDraft ? Omit<Draft, 'id' | 'accountId'> : never)
  : never;

/**
 * What submitting a message needs.
 *
 * @remarks
 * `ids` also names the status events and the webhook deliveries they owe, and `metrics` and
 * `onWebhookSkipped` hear of each named webhook that is skipped.
 */
export interface SubmitMessageDependencies extends WebhookFanOutDependencies {
  unitOfWork: SubmissionUnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  /** Where the webhooks a submission names are looked up, outside the transaction. */
  webhooks: WebhookRepository;
}

/** The first webhook id a submission names that is not an enabled, live webhook of the account. */
export interface UnknownWebhook {
  readonly id: string;
  /** Its position in the submission's list. */
  readonly index: number;
}

/**
 * Returns the first of `ids` that is not among the enabled webhooks of `liveWebhooks`, or `null`
 * when every one is.
 *
 * @param ids - The webhook ids a submission names, in its order.
 * @param liveWebhooks - The account's webhooks that are not deleted, disabled ones included.
 */
export function findUnknownWebhook(
  ids: readonly string[],
  liveWebhooks: readonly Webhook[],
): UnknownWebhook | null {
  const enabled = new Set(liveWebhooks
    .filter((webhook) => webhook.enabled)
    .map((webhook) => webhook.id));

  for (const [
    index,
    id,
  ] of ids.entries()) {
    if (!enabled.has(id)) {
      return {
        id,
        index,
      };
    }
  }

  return null;
}

/**
 * Reads every live webhook of the account in one query.
 *
 * @remarks
 * An account has at most {@link WEBHOOKS_PER_ACCOUNT_MAX} live webhooks, so one page holds them all.
 */
export function liveWebhooksOf(
  webhooks: WebhookRepository,
  accountId: string,
): Promise<Webhook[]> {
  return webhooks.list({
    accountId,
    limit: WEBHOOKS_PER_ACCOUNT_MAX,
  });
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

/**
 * Builds the read model of a message that was just created and has not been stored yet.
 *
 * @param message - The message, as created.
 * @param batchId - The batch it is submitted in, or `null` for a single submission.
 */
export function storedMessageOf(
  message: Message,
  batchId: string | null,
): StoredMessage {
  return {
    id: message.id,
    accountId: message.accountId,
    batchId,
    channel: message.channel,
    recipient: message.recipient.value,
    content: message.content,
    metadata: message.metadata,
    status: message.status,
    attempts: message.attempts,
    scheduledAt: message.scheduledAt,
    expiresAt: message.expiresAt,
    createdAt: message.acceptedAt,
    webhookIds: message.webhookIds,
    events: message.events,
  };
}

/**
 * Creates the message a submission asks for, as {@link Message.create} does, with its expiry refused
 * as a validation error of the request.
 *
 * @throws {@link InvalidExpiresAtError} When the expiry is not after the time the message is due.
 * @throws {@link InvalidMessageError} When the id, the account, the schedule, the metadata or the webhook ids are invalid.
 * @throws {@link InvalidRecipientError} When the recipient does not parse for the channel.
 * @throws {@link InvalidContentError} When the content does not fit the channel's rules.
 */
export function createSubmittedMessage(
  draft: MessageDraft,
  now: Date,
): Message {
  try {
    return Message.create(
      draft,
      now,
    );
  } catch (error) {
    if (error instanceof InvalidExpiryError) {
      throw new InvalidExpiresAtError(error.message);
    }

    throw error;
  }
}

/**
 * Rejects the message when its recipient opted out, queues it otherwise, and stores it with its
 * outbox entry when it is queued and the deliveries its events owe its webhooks.
 */
async function decideAndStore(
  dependencies: WebhookFanOutDependencies,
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

  await writeWebhookDeliveries(
    dependencies,
    scope,
    [message],
    now,
  );
}

/**
 * Accepts a message under an idempotency key: stores it, queues its delivery, and keeps the response.
 *
 * @remarks
 * Everything that needs no database runs first: the key, the message rules and the fingerprint. Then
 * one transaction takes the key (without waiting), looks for an earlier request under it, decides
 * between `queued` and `rejected` (an opted-out recipient), and writes the message with its events,
 * its outbox entry when queued, the deliveries its `accepted` and `queued` or `rejected` events owe its
 * webhooks, and the key with the response `respond` serialized, so a retry after the commit gets the
 * same bytes and a crash before it leaves nothing behind. See ADR 0005 and ADR 0017.
 *
 * When the message names webhooks, the account's webhooks are read once, before the transaction, and
 * each named id must be one of its enabled ones (ADR 0017). Because this runs before the idempotency
 * lookup, a replay after a named webhook was disabled or deleted is refused too. A message that names
 * none reads no webhook.
 *
 * @throws {@link InvalidIdempotencyKeyError} When the key is empty or longer than 255 characters.
 * @throws {@link InvalidMessageError} When the id, the account, the schedule or the metadata is invalid.
 * @throws {@link InvalidExpiresAtError} When the expiry is not after the time the message is due.
 * @throws {@link InvalidRecipientError} When the recipient does not parse for the channel.
 * @throws {@link InvalidContentError} When the content does not fit the channel's rules.
 * @throws {@link UnknownWebhookError} When a named webhook is not an enabled, live webhook of the account.
 * @throws {@link IdempotencyKeyInFlightError} When another request holds the key.
 * @throws {@link IdempotencyKeyReusedError} When the key was used for a request that asked for something else.
 */
export async function submitMessage(
  dependencies: SubmitMessageDependencies,
  input: SubmitMessageInput,
): Promise<SubmissionResult> {
  const key = parseIdempotencyKey(input.idempotencyKey);
  const now = dependencies.clock.now();

  const message = createSubmittedMessage(
    {
      ...input.submission,
      id: dependencies.ids.next(),
      accountId: input.accountId,
    },
    now,
  );

  const fingerprint = messageFingerprint(message);

  if (message.webhookIds !== null) {
    const unknown = findUnknownWebhook(
      message.webhookIds,
      await liveWebhooksOf(
        dependencies.webhooks,
        input.accountId,
      ),
    );

    if (unknown !== null) {
      throw new UnknownWebhookError(
        unknown.id,
        unknown.index,
      );
    }
  }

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
      dependencies,
      scope,
      message,
    );

    const response = input.respond(storedMessageOf(
      message,
      null,
    ));

    await scope.idempotency.save({
      accountId: input.accountId,
      namespace: 'message',
      key,
      resourceId: message.id,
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
 * Returns the account's message with this id.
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
    throw messageNotFound();
  }

  return message;
}

/** Builds the error of a message the account does not have. */
function messageNotFound(): ApplicationError {
  return new ApplicationError(
    'not_found',
    'the message does not exist',
  );
}

/** A page of a message's events and where the next one starts. */
export interface MessageEventPage {
  events: StoredMessageEvent[];
  /** The `seq` of the last event of the page when more follow, or `null` when this is the last page. */
  next: number | null;
}

/** A page of messages and where the next one starts. */
export interface MessagePage {
  messages: MessageSummary[];
  /** Where the next page starts, or `null` when this is the last one. */
  next: MessageCursor | null;
}

/** Keeps the first `limit` items found, and the last of them when one more was found, so a page follows. */
function pageOf<Item>(
  found: Item[],
  limit: number,
): {
  items: Item[];
  last: Item | undefined;
} {
  const items = found.slice(
    0,
    limit,
  );

  return {
    items,
    last: found.length > limit ? items.at(-1) : undefined,
  };
}

/**
 * Lists a page of the events of the account's message, oldest first.
 *
 * @remarks
 * One more event than the page holds is read, as for every list, so `next` is `null` exactly when
 * nothing follows.
 *
 * @throws {@link ApplicationError} `not_found` when the account has no such message, including when another account does.
 */
export async function listMessageEvents(
  messages: MessageRepository,
  accountId: string,
  messageId: string,
  query: MessageEventListQuery,
): Promise<MessageEventPage> {
  const found = await messages.listEvents(
    accountId,
    messageId,
    {
      ...query,
      limit: query.limit + 1,
    },
  );

  if (found === null) {
    throw messageNotFound();
  }

  const {
    items,
    last,
  } = pageOf(
    found,
    query.limit,
  );

  return {
    events: items,
    next: last?.seq ?? null,
  };
}

/**
 * Lists a page of the account's messages, newest first, narrowed by the query's filters.
 *
 * @remarks
 * One more message than the page holds is read, as for every list, so `next` is `null` exactly when
 * nothing follows.
 */
export async function listMessages(
  messages: MessageRepository,
  query: MessageListQuery,
): Promise<MessagePage> {
  const found = await messages.list({
    ...query,
    limit: query.limit + 1,
  });

  const {
    items,
    last,
  } = pageOf(
    found,
    query.limit,
  );

  return {
    messages: items,
    next: last === undefined
      ? null
      : {
          createdAt: last.createdAt,
          id: last.id,
        },
  };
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

  /** {@inheritDoc listMessageEvents} */
  listEvents(
    accountId: string,
    messageId: string,
    query: MessageEventListQuery,
  ): Promise<MessageEventPage>;

  /** {@inheritDoc listMessages} */
  list(query: MessageListQuery): Promise<MessagePage>;
}

/** What the message use cases need, as a composition root hands it out. */
export interface MessageUseCaseDependencies extends SubmitMessageDependencies {
  /** The repository reads go through, outside any transaction. */
  messages: MessageRepository;
}

/** Builds the message use cases over one unit of work, repository, clock and id source. */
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
    listEvents: (
      accountId,
      messageId,
      query,
    ) => listMessageEvents(
      dependencies.messages,
      accountId,
      messageId,
      query,
    ),
    list: (query) => listMessages(
      dependencies.messages,
      query,
    ),
  };
}
