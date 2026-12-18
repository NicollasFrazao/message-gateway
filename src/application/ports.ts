import type { Account, RateLimit } from '../domain/account.js';
import type { Channel } from '../domain/channel.js';
import type { CircuitBreaker } from '../domain/circuit-breaker.js';
import type { EmailContent, PushContent, SmsContent } from '../domain/content.js';
import type { BatchCounts, BatchItemResult, MessageBatch } from '../domain/message-batch.js';
import type { Message, MessageEvent, MessageStatus } from '../domain/message.js';
import type { OptOut } from '../domain/opt-out.js';
import type { ProviderResult } from '../domain/retry-policy.js';
import type { RoutePlan } from '../domain/routing.js';
import type { Webhook, WebhookEventType } from '../domain/webhook.js';

/** Where accounts are stored. */
export interface AccountRepository {
  /**
   * Stores a new account.
   *
   * @throws Whatever the store throws when an account with the same id exists.
   */
  create(account: Account): Promise<void>;

  /** Finds the account with this id, or `null` when there is none. */
  findById(id: string): Promise<Account | null>;
}

/** An API key as stored: never the key itself, only its hash and the prefix shown to people. */
export interface ApiKeyRecord {
  readonly id: string;
  readonly accountId: string;
  /** The SHA-256 of the whole key, 32 bytes. */
  readonly keyHash: Uint8Array;
  /** The first characters of the key, enough to tell keys apart in a list. */
  readonly keyPrefix: string;
  readonly createdAt: Date;
}

/** An API key that has not been revoked, as authentication needs it. */
export interface ActiveApiKey {
  readonly id: string;
  readonly accountId: string;
  /** The rate limit of the account the key belongs to, read in the same lookup. */
  readonly rateLimit: RateLimit;
}

/** Where API keys are stored. */
export interface ApiKeyRepository {
  /**
   * Stores a new key.
   *
   * @throws Whatever the store throws when the hash is already stored or the account does not exist.
   */
  create(key: ApiKeyRecord): Promise<void>;

  /** Finds the key with this hash, and its account's rate limit, when it exists and is not revoked, or `null`. */
  findActiveByHash(keyHash: Uint8Array): Promise<ActiveApiKey | null>;

  /** Revokes the key at `at`; revoking a revoked or unknown key changes nothing. */
  revoke(
    id: string,
    at: Date,
  ): Promise<void>;
}

/** The current time, so use cases never read the system clock themselves. */
export interface Clock {
  now(): Date;
}

/**
 * The signatures of provider status callbacks: an HMAC-SHA256 of `${timestamp}.${rawBody}` under the
 * provider's secret, written `sha256=<hex>`.
 *
 * @remarks
 * Signing the timestamp with the body lets the receiver refuse an old callback replayed later
 * (ADR 0014). The application cannot import `node:crypto`, so the hashing is an adapter's.
 */
export interface CallbackSignatures {
  /**
   * Returns the signature of a callback, as `sha256=<64 lower-case hex digits>`.
   *
   * @param secret - The provider's callback secret.
   * @param timestamp - When the callback was sent, in Unix seconds.
   * @param rawBody - The body exactly as sent.
   */
  sign(
    secret: string,
    timestamp: number,
    rawBody: string,
  ): string;

  /**
   * Tells whether `signature` is the signature of the callback, compared in constant time.
   *
   * @param secret - The provider's callback secret.
   * @param timestamp - When the callback was sent, in Unix seconds.
   * @param rawBody - The body exactly as received.
   * @param signature - The signature the callback came with.
   */
  verify(
    secret: string,
    timestamp: number,
    rawBody: string,
    signature: string,
  ): boolean;
}

/**
 * The signatures of webhook deliveries, in the format of sqs-webhook-dispatcher:
 * `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`, one `v1` per valid secret.
 *
 * @remarks
 * The HMAC is the one of {@link CallbackSignatures}; only the framing differs, so a receiver of the
 * dispatcher's events verifies the gateway's with the same code and a rotation can carry two
 * signatures in one header (ADR 0016). The receiver's side is `src/webhook-verify.ts`.
 */
export interface WebhookSignatures {
  /**
   * Returns the `X-Webhook-Signature` header of a delivery, one `v1` entry per secret, in the order
   * given.
   *
   * @param secrets - The webhook's valid secrets, current first (`Webhook.secretsAt`).
   * @param rawBody - The body exactly as sent.
   * @param nowSeconds - When the delivery is signed, in Unix seconds.
   *
   * @throws {@link RangeError} When `secrets` is empty.
   */
  sign(
    secrets: readonly string[],
    rawBody: string,
    nowSeconds: number,
  ): string;
}

/** New unique ids for stored records. */
export interface IdGenerator {
  /** Returns a new id, never returned before. */
  next(): string;
}

/** The randomness and the hashing behind API keys, which the application cannot import itself. */
export interface KeyGenerator {
  /** Returns a new secret from a cryptographically secure source, as base64url text without padding. */
  randomSecret(): string;

  /** Computes the SHA-256 of the UTF-8 bytes of `text`, 32 bytes. */
  sha256(text: string): Uint8Array;
}

/** Where a page of opt-outs resumes: just after the opt-out created at `createdAt` with this id. */
export interface OptOutCursor {
  readonly createdAt: Date;
  readonly id: string;
}

/** Which opt-outs of an account to list, in (`createdAt`, `id`) order. */
export interface OptOutListQuery {
  readonly accountId: string;
  /** Only this channel's opt-outs; every channel when left out. */
  readonly channel?: Channel;
  /** Only the opt-outs after this one; from the first when left out. */
  readonly after?: OptOutCursor;
  /** The most opt-outs returned. */
  readonly limit: number;
}

/** An opt-out as {@link OptOutRepository.insertOrGet} found it, and whether this call stored it. */
export interface StoredOptOut {
  readonly optOut: OptOut;
  /** `true` when this call stored it, `false` when the account had already opted the recipient out. */
  readonly created: boolean;
}

/**
 * Where opt-outs are stored.
 *
 * @remarks
 * Every read and the delete take the account id, so an account never reaches another account's
 * opt-outs, even with a valid id.
 */
export interface OptOutRepository {
  /**
   * Stores the opt-out, or finds the one the account already has for the same channel and recipient.
   *
   * @throws Whatever the store throws when the account does not exist.
   */
  insertOrGet(optOut: OptOut): Promise<StoredOptOut>;

  /** Finds the account's opt-out with this id, or `null` when it has none. */
  findById(
    accountId: string,
    id: string,
  ): Promise<OptOut | null>;

  /** Lists at most `limit` opt-outs of the account, in (`createdAt`, `id`) order. */
  list(query: OptOutListQuery): Promise<OptOut[]>;

  /** Deletes the account's opt-out with this id; `false` when it has none. */
  delete(
    accountId: string,
    id: string,
  ): Promise<boolean>;

  /** Tells whether the account has opted out the normalised `recipient` on `channel`. */
  isOptedOut(
    accountId: string,
    channel: Channel,
    recipient: string,
  ): Promise<boolean>;

  /** Finds those of the `candidates` the account has opted out, in one read; each at most once, in no set order. */
  findOptedOut(
    accountId: string,
    candidates: readonly OptOutCandidate[],
  ): Promise<OptOutCandidate[]>;
}

/** Where a page of webhooks resumes: just after the webhook created at `createdAt` with this id. */
export interface WebhookCursor {
  readonly createdAt: Date;
  readonly id: string;
}

/** Which webhooks of an account to list, in (`createdAt`, `id`) order. */
export interface WebhookListQuery {
  readonly accountId: string;
  /** Only the webhooks after this one; from the first when left out. */
  readonly after?: WebhookCursor;
  /** The most webhooks returned. */
  readonly limit: number;
}

/** What {@link WebhookRepository.delete} removes, and the version it must still be at. */
export interface WebhookDeletion {
  readonly accountId: string;
  readonly id: string;
  /** The version the webhook must have for the delete to happen. */
  readonly expectedVersion: number;
  /** When the webhook is deleted. */
  readonly now: Date;
}

/** Whether {@link WebhookRepository.create} stored the webhook, or the account already had the most it may. */
export type WebhookCreation = 'created' | 'limit_reached';

/**
 * Where webhooks are stored.
 *
 * @remarks
 * Every read and write takes the account id, so an account never reaches another account's webhooks,
 * even with a valid id. A deleted webhook is kept, but no method finds it again. Writes are fenced by
 * `version`: one that finds another version changes nothing and answers `false`.
 */
export interface WebhookRepository {
  /**
   * Stores a new webhook unless its account already has `max` live ones.
   *
   * @remarks
   * The count and the insert are serialised per account, so concurrent creates never pass `max`.
   *
   * @param webhook - The webhook to store.
   * @param max - The most live webhooks the account may have.
   *
   * @throws Whatever the store throws when the account does not exist or the id is taken.
   */
  create(
    webhook: Webhook,
    max: number,
  ): Promise<WebhookCreation>;

  /** Finds the account's live webhook with this id, or `null` when it has none. */
  findById(
    accountId: string,
    id: string,
  ): Promise<Webhook | null>;

  /** Lists at most `limit` live webhooks of the account, in (`createdAt`, `id`) order. */
  list(query: WebhookListQuery): Promise<Webhook[]>;

  /**
   * Writes every mutable field of `webhook` over the stored one, if that one is still live and at
   * `expectedVersion`.
   *
   * @param webhook - The webhook as it is to be stored, with its new version.
   * @param expectedVersion - The version the stored webhook must have.
   *
   * @returns `false` when the webhook is gone, deleted, of another account or at another version.
   */
  update(
    webhook: Webhook,
    expectedVersion: number,
  ): Promise<boolean>;

  /**
   * Deletes the account's webhook, if it is still live and at the expected version, moves it to the
   * next version, and cancels its `pending` deliveries with the reason `webhook_deleted`, all at once.
   *
   * @remarks
   * A delivery a status event wrote for the webhook before the delete is cancelled by it; an event
   * after the delete no longer finds the webhook among the live ones.
   *
   * @returns `false` when the webhook is gone, already deleted, of another account or at another version.
   */
  delete(deletion: WebhookDeletion): Promise<boolean>;
}

/** A webhook as the dispatcher reads it: live or deleted. */
export interface WebhookDispatchTarget {
  readonly webhook: Webhook;
  /** Whether the webhook was deleted; its deliveries are then cancelled rather than sent. */
  readonly deleted: boolean;
}

/**
 * Reads the webhooks the dispatcher's claimed deliveries name, deleted ones included.
 *
 * @remarks
 * A port of its own rather than a method of {@link WebhookRepository}: the repository serves the API,
 * scoped to one account and never finding a deleted webhook, while the dispatcher reads across
 * accounts and must tell a deleted webhook from a live one.
 */
export interface WebhookDispatchReader {
  /**
   * Returns the webhooks with these ids, deleted ones included, in one read; nothing is read for an
   * empty list. An id that matches no webhook is left out.
   *
   * @throws Whatever the store throws when it cannot be read.
   */
  findManyIncludingDeleted(ids: readonly string[]): Promise<WebhookDispatchTarget[]>;
}

/** A channel and a normalised recipient, which an opt-out may cover. */
export interface OptOutCandidate {
  readonly channel: Channel;
  readonly recipient: string;
}

/**
 * A message as stored, without its events: the read model of a list.
 *
 * @remarks
 * Plain data rather than a {@link Message}: reading a message never runs its rules again, and the
 * status is that of the store, whatever the worker did since.
 */
export interface MessageSummary {
  readonly id: string;
  readonly accountId: string;
  /** The batch the message was submitted in; `null` for a single submission. */
  readonly batchId: string | null;
  readonly channel: Channel;
  /** The normalised recipient: an e-mail address, an E.164 phone number or a device token. */
  readonly recipient: string;
  readonly content: EmailContent | SmsContent | PushContent;
  readonly metadata: Readonly<Record<string, string>>;
  readonly status: MessageStatus;
  readonly attempts: number;
  readonly scheduledAt: Date | null;
  /** When the message stops being worth sending, or `null` when only the global deadline applies. */
  readonly expiresAt: Date | null;
  /** When the message was accepted. */
  readonly createdAt: Date;
  /** The webhooks the message named, or `null` when it named none and every webhook of the account receives its events. */
  readonly webhookIds: readonly string[] | null;
}

/** A message as stored, with its events: the read model the API answers a single message with. */
export interface StoredMessage extends MessageSummary {
  /** Every status change, oldest first. */
  readonly events: readonly MessageEvent[];
}

/** A recorded status change, with its place in the message's history. */
export interface StoredMessageEvent extends MessageEvent {
  /** The position of the event in the history, from 1; the events of a message are in `seq` order. */
  readonly seq: number;
}

/** Which events of a message to list, in `seq` order. */
export interface MessageEventListQuery {
  /** Only the events after the one with this `seq`; from the first when left out. */
  readonly after?: number;
  /** The most events returned. */
  readonly limit: number;
}

/** Where a page of messages resumes: just before the message created at `createdAt` with this id. */
export interface MessageCursor {
  readonly createdAt: Date;
  readonly id: string;
}

/** Which messages of an account to list, newest first, in (`createdAt`, `id`) descending order. */
export interface MessageListQuery {
  readonly accountId: string;
  /** Only the messages in this status; every status when left out. */
  readonly status?: MessageStatus;
  /** Only this channel's messages; every channel when left out. */
  readonly channel?: Channel;
  /** Only the messages of this batch; every message when left out. */
  readonly batchId?: string;
  /** Only the messages created at or after this time. */
  readonly createdFrom?: Date;
  /** Only the messages created strictly before this time. */
  readonly createdTo?: Date;
  /** Only the messages before this one in the order; from the newest when left out. */
  readonly before?: MessageCursor;
  /** The most messages returned. */
  readonly limit: number;
}

/**
 * Where messages are stored.
 *
 * @remarks
 * Every read takes the account id, so an account never reaches another account's messages, even
 * with a valid id.
 */
export interface MessageRepository {
  /**
   * Stores a new message and every event it has recorded.
   *
   * @throws Whatever the store throws when a message with the same id and creation time exists, or the account does not.
   */
  insert(message: Message): Promise<void>;

  /**
   * Stores new messages of one batch and every event they recorded, with one write per table.
   *
   * @param messages - The new messages; none writes nothing.
   * @param batchId - The batch the messages were submitted in, or `null` for none.
   *
   * @throws Whatever the store throws when one of the messages exists, or an account does not.
   */
  insertMany(
    messages: readonly Message[],
    batchId: string | null,
  ): Promise<void>;

  /** Finds the account's message with this id, with its events, or `null` when it has none. */
  findById(
    accountId: string,
    id: string,
  ): Promise<StoredMessage | null>;

  /**
   * Lists at most `query.limit` events of the account's message, oldest first by `seq`, or `null` when the
   * account has no message with this id.
   */
  listEvents(
    accountId: string,
    messageId: string,
    query: MessageEventListQuery,
  ): Promise<StoredMessageEvent[] | null>;

  /** Lists at most `limit` messages of the account, newest first, in (`createdAt`, `id`) descending order. */
  list(query: MessageListQuery): Promise<MessageSummary[]>;
}

/** A response the HTTP layer serialized, kept so a retry gets the same bytes. */
export interface PreparedResponse {
  readonly status: number;
  /** Header names in lower case, such as `location`. */
  readonly headers: Readonly<Record<string, string>>;
  /** The body, exactly as sent. */
  readonly body: string;
}

/**
 * What an idempotency key stands for: a single message (the keys batch items carry too) or a whole
 * batch. The same key may be used once in each.
 */
export type IdempotencyNamespace = 'message' | 'batch';

/** An idempotency key, in its namespace. */
export interface IdempotencyKeyReference {
  readonly namespace: IdempotencyNamespace;
  readonly key: string;
}

/** The first request made under an idempotency key, and the response it got. */
export interface IdempotencyRecord {
  readonly accountId: string;
  readonly namespace: IdempotencyNamespace;
  readonly key: string;
  /** The id of what the request created, the message or the batch; `null` for a key stored before ids were. */
  readonly resourceId: string | null;
  /** What the request asked for; see `messageFingerprint` and `batchFingerprint`. */
  readonly fingerprint: string;
  readonly response: PreparedResponse;
  readonly createdAt: Date;
}

/**
 * Where idempotency keys and their responses are stored.
 *
 * @remarks
 * Keys are per account: two accounts may use the same key for unrelated requests.
 */
export interface IdempotencyStore {
  /**
   * Takes the message key for the rest of the current transaction, without waiting.
   *
   * @returns `true` when this transaction holds it now, `false` when another transaction does.
   */
  tryLock(
    accountId: string,
    key: string,
  ): Promise<boolean>;

  /**
   * Takes every key for the rest of the current transaction, without waiting.
   *
   * @returns `true` when this transaction holds them all now, `false` when another transaction holds one.
   */
  tryLockMany(
    accountId: string,
    keys: readonly IdempotencyKeyReference[],
  ): Promise<boolean>;

  /** Finds the record stored under the account's message key, or `null` when there is none. */
  find(
    accountId: string,
    key: string,
  ): Promise<IdempotencyRecord | null>;

  /** Finds the records stored under those of the account's keys that have one, in one read, in no set order. */
  findMany(
    accountId: string,
    keys: readonly IdempotencyKeyReference[],
  ): Promise<IdempotencyRecord[]>;

  /**
   * Stores the record.
   *
   * @throws Whatever the store throws when the account already has the key, or the account does not exist.
   */
  save(record: IdempotencyRecord): Promise<void>;

  /**
   * Stores the records with one write.
   *
   * @throws Whatever the store throws when one of the keys is stored already, or an account does not exist.
   */
  saveMany(records: readonly IdempotencyRecord[]): Promise<void>;
}

/** The delivery work of a queued message, as the outbox stores it. */
export interface OutboxEntry {
  readonly messageId: string;
  /** The creation time of the message, which is part of its key. */
  readonly messageCreatedAt: Date;
  /** What the drain spreads and orders work by; the account id. */
  readonly partitionKey: string;
  /** When the work becomes due: the schedule, or the submission time. */
  readonly availableAt: Date;
}

/** The outbox, as the submission writes it; the worker reads it through a port of its own. */
export interface Outbox {
  /**
   * Adds the delivery work of a message.
   *
   * @throws Whatever the store throws when the message has work already, or does not exist.
   */
  add(entry: OutboxEntry): Promise<void>;

  /**
   * Adds the delivery work of many messages with one write.
   *
   * @throws Whatever the store throws when one of the messages has work already, or does not exist.
   */
  addMany(entries: readonly OutboxEntry[]): Promise<void>;
}

/** A batch as stored: the read model the API answers a batch with. */
export interface StoredMessageBatch {
  readonly id: string;
  readonly accountId: string;
  readonly createdAt: Date;
  readonly itemCount: number;
  readonly counts: BatchCounts;
  /** One result per item, in the order of the request. */
  readonly results: readonly BatchItemResult[];
}

/**
 * Where message batches are stored.
 *
 * @remarks
 * Every read takes the account id, so an account never reaches another account's batch.
 */
export interface MessageBatchRepository {
  /**
   * Stores a new batch.
   *
   * @throws Whatever the store throws when a batch with the same id and creation time exists, or the account does not.
   */
  insert(batch: MessageBatch): Promise<void>;

  /** Finds the account's batch with this id, or `null` when it has none. */
  findById(
    accountId: string,
    id: string,
  ): Promise<StoredMessageBatch | null>;
}

/**
 * A message as a webhook delivery carries it: the API's representation of a message, without its
 * events, in snake_case.
 *
 * @remarks
 * Equal to the body of `GET /v1/messages/{id}` without `events`. `metadata` and push `data` are the
 * client's free-form maps and keep their keys as the client wrote them.
 */
export interface WebhookMessage {
  readonly id: string;
  readonly status: MessageStatus;
  readonly channel: Channel;
  readonly recipient: string;
  readonly content: MessageSummary['content'];
  readonly metadata: Readonly<Record<string, string>>;
  readonly scheduled_at: string | null;
  readonly attempts: number;
  readonly created_at: string;
  readonly webhook_ids: string[] | null;
}

/** The body a webhook delivery posts, in snake_case: which event, when it happened, and the message. */
export interface WebhookPayload {
  /** The event id, the same for every webhook that receives the event. */
  readonly id: string;
  readonly event: WebhookEventType;
  /** When the status changed, as an ISO 8601 string. */
  readonly created_at: string;
  readonly data: { readonly message: WebhookMessage };
}

/** Where a webhook delivery stands: owed, done, given up, or called off by the webhook's delete. */
export type WebhookDeliveryStatus = 'pending' | 'delivered' | 'failed' | 'cancelled';

/** A delivery a status event owes one webhook; it is stored `pending`, with no attempt yet. */
export interface NewWebhookDelivery {
  readonly id: string;
  readonly accountId: string;
  readonly webhookId: string;
  /** The id of the status event, the same for every webhook that receives it. */
  readonly eventId: string;
  readonly eventType: WebhookEventType;
  readonly messageId: string;
  /** The creation time of the message, which is part of its key. */
  readonly messageCreatedAt: Date;
  readonly payload: WebhookPayload;
  /** When the delivery becomes due. */
  readonly availableAt: Date;
  readonly createdAt: Date;
}

/** Reads, inside a transaction, the webhooks a status event may be delivered to. */
export interface LiveWebhookReader {
  /**
   * Returns every live webhook of these accounts, disabled ones included, deleted ones left out, in one
   * read; nothing is read for an empty list.
   *
   * @remarks
   * The webhooks read stay locked against a concurrent delete until the transaction ends, so a delete
   * that follows sees the deliveries this transaction writes for them.
   */
  liveOf(accountIds: readonly string[]): Promise<Webhook[]>;
}

/** Writes, inside a transaction, the deliveries the status events owe their webhooks. */
export interface WebhookDeliveryWriter {
  /**
   * Stores every delivery with one write, whatever their number; nothing is written for an empty list.
   *
   * @throws Whatever the store throws when a delivery id is taken or a webhook does not exist.
   */
  addMany(deliveries: readonly NewWebhookDelivery[]): Promise<void>;
}

/** The repositories a submission uses, all bound to one transaction. */
export interface SubmissionScope {
  readonly messages: MessageRepository;
  readonly idempotency: IdempotencyStore;
  readonly outbox: Outbox;
  readonly optOuts: OptOutRepository;
  readonly batches: MessageBatchRepository;
  /** The live webhooks of the accounts, for the receivers of the events the submission records. */
  readonly webhooks: LiveWebhookReader;
  /** The deliveries the events the submission records owe their webhooks. */
  readonly webhookDeliveries: WebhookDeliveryWriter;
}

/**
 * Runs the work of a submission in one transaction.
 *
 * @remarks
 * The first transaction port. `work` receives repositories bound to the transaction and must use only
 * them; everything it writes commits when it resolves, and nothing does when it throws. See
 * architecture.md, "Transactions".
 */
export interface SubmissionUnitOfWork {
  /**
   * Runs `work` in a new transaction and commits it.
   *
   * @throws Whatever `work` throws, after rolling the transaction back, or whatever the store throws on commit.
   */
  run<Result>(work: (scope: SubmissionScope) => Promise<Result>): Promise<Result>;
}

/** The key of a stored message: its id and its creation time, as the outbox names it. */
export interface MessageKey {
  readonly messageId: string;
  readonly messageCreatedAt: Date;
}

/** How a provider names a message it accepted: its own name, and the id it gave the message. */
export interface ProviderMessageKey {
  /** The provider of the accepted attempt, as the route plans name it. */
  readonly provider: string;
  readonly providerMessageId: string;
}

/**
 * What a delivery reads and writes, bound to one transaction.
 *
 * @remarks
 * A message is loaded locked until the transaction ends, so two deliveries of the same message never
 * change it at once.
 */
export interface DeliveryScope {
  /**
   * Loads the message with this key, rebuilt with its status, attempts and last provider, or `null`
   * when there is none.
   *
   * @throws Whatever {@link Message.restore} throws when the stored message no longer parses.
   */
  load(key: MessageKey): Promise<Message | null>;

  /**
   * Loads, locked like {@link DeliveryScope.load}, the messages with these keys, giving one result per
   * key in the order of `keys`: the message, or `null` when there is none.
   *
   * @remarks
   * The messages of a claimed batch, in one read. The rows are locked in the order of their keys,
   * whatever the order of `keys`, so two deliveries that load overlapping batches wait for each other
   * instead of deadlocking (ADR 0015).
   *
   * @throws Whatever {@link Message.restore} throws when a stored message no longer parses.
   */
  loadMany(keys: readonly MessageKey[]): Promise<(Message | null)[]>;

  /**
   * Loads, locked like {@link DeliveryScope.load}, the message whose last provider and provider
   * message id are these, or `null` when there is none.
   *
   * @remarks
   * A provider's status callback names a message this way. Should two messages match, the newest one
   * is loaded.
   *
   * @throws Whatever {@link Message.restore} throws when the stored message no longer parses.
   */
  loadByProviderMessage(key: ProviderMessageKey): Promise<Message | null>;

  /**
   * Saves the status, the attempts and the last provider of a loaded message, and appends the events
   * it recorded since it was loaded or last saved.
   *
   * @throws Whatever the store throws when the message does not exist.
   */
  save(message: Message): Promise<void>;

  /**
   * Saves loaded messages as {@link DeliveryScope.save} does, all at once.
   *
   * @remarks
   * The writes of a claimed batch: one statement for the messages and one for their new events,
   * whatever their number; nothing is written for an empty list, nor for events when none is new.
   * Each message's new events are numbered after its own last stored one.
   *
   * @throws Whatever the store throws.
   */
  saveMany(messages: readonly Message[]): Promise<void>;

  /** The live webhooks of the accounts, for the receivers of the events the delivery records. */
  readonly webhooks: LiveWebhookReader;

  /** The deliveries the events the delivery records owe their webhooks. */
  readonly webhookDeliveries: WebhookDeliveryWriter;
}

/**
 * Runs the work of a delivery step in one transaction.
 *
 * @remarks
 * The second transaction port, after {@link SubmissionUnitOfWork}, with the same rules: `work` uses
 * only the scope it is given; everything it saves commits when it resolves, and nothing does when it
 * throws. A delivery commits before the queue hears its verdict, and never holds a transaction open
 * while a provider is called.
 */
export interface DeliveryUnitOfWork {
  /**
   * Runs `work` in a new transaction and commits it.
   *
   * @throws Whatever `work` throws, after rolling the transaction back, or whatever the store throws on commit.
   */
  run<Result>(work: (scope: DeliveryScope) => Promise<Result>): Promise<Result>;
}

/** What a {@link RateLimiter} decided about one consume. */
export interface RateLimitDecision {
  /** Whether the bucket held `cost` tokens and gave them up. */
  readonly allowed: boolean;
  /** The whole tokens left in the bucket after this call. */
  readonly remaining: number;
  /** Seconds, rounded up, until the bucket is full again; 0 when it is full. */
  readonly resetSeconds: number;
  /**
   * Seconds, rounded up, until a consume of the same cost could be allowed: 0 when this one was, at
   * least 1 when it was not.
   *
   * @remarks
   * A cost above the burst is never allowed; it then counts until the bucket is full, the most it
   * ever holds.
   */
  readonly retryAfterSeconds: number;
}

/**
 * Token buckets, one per key, shared by every process that consumes from them.
 *
 * @remarks
 * A bucket holds at most `policy.burst` tokens and refills at `policy.perSecond` tokens a second; a
 * key never seen before starts full. The policy is read on each call, so a changed account limit
 * applies to its next consume.
 */
export interface RateLimiter {
  /**
   * Takes `cost` tokens from the bucket of `key` when it holds that many, and nothing otherwise.
   *
   * @param key - Whose bucket, such as an account id.
   * @param cost - The tokens this call needs, a positive integer.
   * @param policy - The size and the refill rate of the bucket.
   *
   * @throws {@link RateLimiterUnavailableError} When the store behind the buckets cannot answer.
   */
  consume(
    key: string,
    cost: number,
    policy: RateLimit,
  ): Promise<RateLimitDecision>;
}

/**
 * Counters an operator reads to see what the service did, such as how often a dependency failed.
 *
 * @remarks
 * Fire and forget: counting never fails nor waits, so it is safe on the request path.
 */
export interface Metrics {
  /** Adds one to the counter `name`, which starts at 0. */
  increment(name: string): void;
}

/** How far behind the outbox is, at one moment. */
export interface QueueSnapshot {
  /** The outbox rows that are due: their available time has come, and the drain has not taken them. */
  readonly pending: number;
  /** Seconds since the oldest due row became due, fractions included; 0 when none is due. */
  readonly oldestPendingAgeSeconds: number;
}

/**
 * Reads how much delivery work waits in the outbox, so the API can push back when the drain falls behind.
 *
 * @remarks
 * A snapshot may be up to about a second old: adapters reuse one for a short while, so a burst of
 * submissions costs one read of the store.
 */
export interface QueueStats {
  /**
   * Returns the current snapshot, or one taken a moment ago.
   *
   * @throws Whatever the store throws when it cannot be read.
   */
  snapshot(): Promise<QueueSnapshot>;
}

/** Waits that a test can drive by hand, so the code that polls or waits for a deadline never sleeps in a test. */
export interface Timer {
  /**
   * Resolves once `ms` milliseconds have passed, or at once when `signal` aborts, whichever comes
   * first. It never rejects.
   */
  wait(
    ms: number,
    signal?: AbortSignal,
  ): Promise<void>;
}

/** The delivery work of one outbox row, held by the consumer that claimed it until its lease expires. */
export interface ClaimedDelivery {
  readonly messageId: string;
  /** The creation time of the message, which is part of its key. */
  readonly messageCreatedAt: Date;
  /** The account id, as the outbox stores it. */
  readonly partitionKey: string;
  /** The deliveries counted before this one: each `retry_later` adds one, `release` does not. */
  readonly attempts: number;
  /** When the lease ends and another consumer may claim the row, on the queue's clock. */
  readonly leaseExpiresAt: Date;
}

/**
 * What a handler decided about a delivery it was given.
 *
 * @remarks
 * `ack` removes the row: the work is done, whatever its outcome. `retry_later` makes the row due at
 * `at` and counts a delivery. `release` ends the claim without counting one, for work the handler did
 * not start: the row is due at `at` when given, as when its provider's bulkhead is full (ADR 0008),
 * and stays due as it was otherwise.
 */
export type DeliveryVerdict =
  | { readonly kind: 'ack' }
  | {
    readonly kind: 'retry_later';
    readonly at: Date;
  }
  | {
    readonly kind: 'release';
    readonly at?: Date;
  };

/** Handles one claimed delivery and says what becomes of its row. */
export type DeliveryHandler = (delivery: ClaimedDelivery) => Promise<DeliveryVerdict>;

/**
 * Handles the deliveries of one claimed batch and says what becomes of each row, in the order the
 * deliveries were given.
 *
 * @remarks
 * A throw, or a result whose length differs from the batch's, retries every row of the batch.
 */
export type DeliveryBatchHandler = (deliveries: readonly ClaimedDelivery[]) => Promise<readonly DeliveryVerdict[]>;

/**
 * Something that went wrong while consuming, which the loop survived.
 *
 * @remarks
 * `lost_lease`: the row's claim was no longer this consumer's when its verdict arrived (the lease
 * expired and another consumer claimed it, or the row is gone), so the verdict changed nothing; it is
 * reported row by row, so the other rows of a batch still apply. `handler_failed`: the batch handler
 * threw or gave a result of the wrong length, and the row was retried as `retry_later` would (released
 * after the failure delay, on the webhook deliveries); it is reported once for each row of the batch.
 * `store_failed`: claiming or applying a verdict failed; the lease expiring makes the row due again.
 * `Claim` is the work the incident names: a {@link ClaimedDelivery} of the outbox by default, a
 * {@link ClaimedWebhookDelivery} for the webhook deliveries.
 */
export type QueueIncident<Claim = ClaimedDelivery> =
  | {
    readonly kind: 'lost_lease';
    readonly delivery: Claim;
  }
  | {
    readonly kind: 'handler_failed';
    readonly delivery: Claim;
    readonly error: unknown;
  }
  | {
    readonly kind: 'store_failed';
    readonly error: unknown;
  };

/** How {@link MessageQueue.consume} and {@link WebhookDeliveryQueue.consume} run, for the claimed work `Claim`. */
export interface ConsumeOptions<Claim = ClaimedDelivery> {
  /** The most deliveries in flight at once, over every batch being handled, a positive integer. */
  readonly concurrency: number;
  /** Stops the loop: nothing is claimed after it aborts. */
  readonly signal: AbortSignal;
  /** How long, after `signal` aborts, the batches still running may take before their rows are released. */
  readonly shutdownDeadlineMs: number;
  /** Told about each {@link QueueIncident}, such as to log it; it must not throw. */
  readonly onIncident?: (incident: QueueIncident<Claim>) => void;
}

/**
 * What one {@link MessageQueue.consume} or {@link WebhookDeliveryQueue.consume} did, counted when it returns.
 *
 * @remarks
 * `acked` counts the verdicts that end the work of a row: `ack` on the outbox, `settle` on the webhook
 * deliveries.
 */
export interface ConsumeSummary {
  readonly acked: number;
  readonly retried: number;
  readonly released: number;
  /** The verdicts that arrived after the claim was lost, and changed nothing. */
  readonly lostLeases: number;
}

/**
 * The outbox as the worker drains it: claims due rows under a lease and applies each handler's verdict.
 *
 * @remarks
 * Delivery is at least once (ADR 0007): a row whose lease expires before its verdict arrives is
 * claimed again, so a handler may see the same message twice and must be idempotent. Every verdict is
 * fenced by the claim it answers: one that arrives after the claim was lost changes nothing.
 */
export interface MessageQueue {
  /**
   * Claims due rows and hands each claim's rows to `handler` as one batch, until `options.signal` aborts.
   *
   * @remarks
   * The verdicts of a batch are settled together, each fenced by its own row's claim. A handler that
   * throws, or that returns a result of the wrong length, has every row of its batch retried, and the
   * loop keeps running. On abort, it stops claiming, waits up to `shutdownDeadlineMs` for the batches
   * still running, then releases every row of those that have not finished; their late verdicts are
   * ignored.
   *
   * @param handler - What to do with the deliveries of each claimed batch.
   * @param options - The concurrency, the stop signal and the shutdown deadline.
   *
   * @returns What was done, once the loop has stopped and the unfinished rows are released.
   */
  consume(
    handler: DeliveryBatchHandler,
    options: ConsumeOptions,
  ): Promise<ConsumeSummary>;

  /**
   * Returns how far behind the queue is, as {@link QueueStats.snapshot} does.
   *
   * @throws Whatever the store throws when it cannot be read.
   */
  stats(): Promise<QueueSnapshot>;
}

/**
 * What ensuring one month's partition of one table did.
 *
 * @remarks
 * `blocked` means the table's default partition already holds rows of that month, so the partition
 * cannot be created until they are moved; nothing was changed, and the rows stay readable where they are.
 */
export type MonthlyPartitionStatus = 'created' | 'exists' | 'blocked';

/** The outcome of ensuring the partition of one table for one month. */
export interface MonthlyPartitionOutcome {
  /** The partitioned table, such as `messages`. */
  readonly table: string;
  /** The UTC month, as `YYYY-MM`. */
  readonly month: string;
  readonly status: MonthlyPartitionStatus;
}

/**
 * What dropping one month's partition of one table did.
 *
 * @remarks
 * `referenced` means rows elsewhere, such as `outbox` rows of messages not yet delivered, still point
 * at the month, so it is kept until they are gone. `locked` means the table's lock was not granted in
 * time, so the month is kept for the next run instead of making the queries behind it wait.
 */
export type PartitionDropStatus = 'dropped' | 'referenced' | 'locked';

/** The outcome of dropping the partition of one table for one month. */
export interface PartitionDropOutcome {
  /** The partitioned table, such as `messages`. */
  readonly table: string;
  /** The UTC month, as `YYYY-MM`. */
  readonly month: string;
  readonly status: PartitionDropStatus;
}

/** How many rows a batched cleanup deleted, and in how many statements. */
export interface BatchedDeletion {
  readonly deleted: number;
  /** The `DELETE` statements run, the last one being the first to find fewer rows than a batch holds. */
  readonly batches: number;
}

/** The housekeeping the database needs over time, which no request does on its own. */
export interface DatabaseMaintenance {
  /**
   * Runs `work` unless another instance is running maintenance on the same database, and says which.
   *
   * @remarks
   * Instances share nothing but the database, so the database decides: the first to ask runs, and the
   * others skip at once instead of waiting.
   *
   * @returns The result of `work`, or `undefined` when another instance holds the run.
   *
   * @throws Whatever `work` throws, or the store throws when it cannot be reached.
   */
  runExclusively<Result>(work: () => Promise<Result>): Promise<Result | undefined>;

  /**
   * Drops the monthly partitions of every table partitioned by month whose month is before `month`,
   * given as UTC `YYYY-MM`, the oldest month first.
   *
   * @remarks
   * Whole partitions go, never rows one by one, and default partitions are never dropped. A month
   * that is `referenced` or `locked` is kept and reported rather than failing the call.
   *
   * @returns One outcome per partition found before `month`.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  dropMonthlyPartitionsBefore(month: string): Promise<PartitionDropOutcome[]>;

  /**
   * Deletes the idempotency keys stored before `createdBefore`, a batch at a time until none is left.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  expireIdempotencyKeys(createdBefore: Date): Promise<BatchedDeletion>;

  /**
   * Deletes the webhook deliveries delivered before `deliveredBefore`, with their attempts, a batch at
   * a time until none is left.
   *
   * @remarks
   * Only delivered deliveries go: pending, failed and cancelled ones are kept whatever their age.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  deleteDeliveredWebhookDeliveries(deliveredBefore: Date): Promise<BatchedDeletion>;

  /**
   * Makes sure every table partitioned by month has a partition for each of `months`, given as UTC `YYYY-MM`.
   *
   * @remarks
   * Idempotent: a partition that exists is left alone. A month whose rows already sit in a default
   * partition is reported as `blocked` rather than failing the call.
   *
   * @returns One outcome per table and month, months in the order given.
   *
   * @throws Whatever the store throws when it cannot be reached.
   */
  ensureMonthlyPartitions(months: readonly string[]): Promise<MonthlyPartitionOutcome[]>;
}

/** What a provider is asked to deliver: one attempt at one message. */
export interface ProviderRequest {
  readonly messageId: string;
  /**
   * The key the provider deduplicates by: the same key never sends twice and gets the first result
   * again.
   */
  readonly idempotencyKey: string;
  readonly channel: Channel;
  /** The normalised recipient: an e-mail address, an E.164 phone number or a device token. */
  readonly recipient: string;
  readonly content: EmailContent | SmsContent | PushContent;
}

/**
 * What a provider answered to a send: one of the domain's {@link ProviderResult}s, or a refusal
 * because the provider's own rate limit was reached.
 *
 * @remarks
 * `rate_limited` means nothing was attempted: the message was not sent and no attempt should be
 * counted against it. `retryAt` is the earliest time the provider expects to take a call again.
 */
export type ProviderResponse =
  | ProviderResult
  | {
    readonly kind: 'rate_limited';
    readonly retryAt: Date;
  };

/**
 * A provider that delivers messages of one channel, such as an e-mail service.
 *
 * @remarks
 * Every provider is idempotent by {@link ProviderRequest.idempotencyKey}: a key it has accepted or
 * refused for good is answered with that first result and never sent again, even when the calls
 * overlap. A `transient_error`, a `timeout` or a `rate_limited` answer is not kept, so a retry with
 * the same key is a real new attempt (ADR 0003).
 */
export interface Provider {
  /** The name the route plans refer to the provider by. */
  readonly name: string;
  /** The only channel the provider delivers. */
  readonly channel: Channel;

  /**
   * Sends one message, or answers the result already given to its idempotency key.
   *
   * @throws Whatever the provider's transport throws when it cannot be reached.
   */
  send(request: ProviderRequest): Promise<ProviderResponse>;
}

/**
 * How a call to a provider bears on its breaker: it answered (`success`), or it failed in a way that
 * says the provider is unwell (`failure`).
 */
export type BreakerOutcome = 'success' | 'failure';

/**
 * The circuit breaker of every provider, shared by every worker that reads and records them.
 *
 * @remarks
 * Every breaker has the same settings, given to the store when it is built. A provider whose breaker
 * was never recorded is closed. Time is the caller's, passed in, never the store's: the breaker's
 * arithmetic is the domain's {@link CircuitBreaker}, and a fake clock drives it in the tests.
 */
export interface BreakerStore {
  /**
   * Reads the breaker of every provider of `plan`.
   *
   * @returns One breaker per provider of the plan, closed for a provider never recorded.
   *
   * @throws {@link BreakerStoreUnavailableError} When the store behind the breakers cannot answer.
   */
  read(plan: RoutePlan): Promise<ReadonlyMap<string, CircuitBreaker>>;

  /**
   * Records the outcome of a call to `provider` at `now`, read and written back in one atomic step,
   * so two workers recording at once never lose one of the outcomes.
   *
   * @throws {@link BreakerStoreUnavailableError} When the store behind the breakers cannot answer.
   */
  record(
    provider: string,
    outcome: BreakerOutcome,
    now: Date,
  ): Promise<void>;
}

/**
 * What a {@link WebhookDestinationGuard} says of a URL: its host may be called (`allowed`), it is or
 * resolves to a private or reserved address (`blocked`), or it resolves to nothing (`unresolvable`).
 */
export type WebhookDestinationVerdict = 'allowed' | 'blocked' | 'unresolvable';

/**
 * Tells whether a webhook URL may be called, by the addresses its host resolves to.
 *
 * @remarks
 * A webhook URL is written by a client, and the gateway calls it from inside its own network: a host
 * that is or resolves to a private, loopback, link-local or otherwise reserved address would let a
 * client reach what only the gateway can (server-side request forgery). The guard is asked before a
 * URL is stored; since what a name resolves to may change, the {@link WebhookSender} checks the same
 * ranges again on every delivery, at connect time.
 */
export interface WebhookDestinationGuard {
  /**
   * Resolves the host of `url` and returns its verdict.
   *
   * @param url - A webhook URL, already accepted by the domain's URL rules.
   *
   * @returns `blocked` when any address of the host is private or reserved, `unresolvable` when the
   * host resolves to no address, `allowed` otherwise.
   */
  check(url: string): Promise<WebhookDestinationVerdict>;
}

/** One webhook delivery as it goes on the wire: a `POST` of `body` to `url` with `headers`. */
export interface WebhookRequest {
  /** The webhook's URL, already accepted by the domain's URL rules and the destination guard. */
  readonly url: string;
  /** The headers to send as given, `X-Webhook-Signature` among them; the length is the sender's. */
  readonly headers: Readonly<Record<string, string>>;
  /** The body exactly as signed. */
  readonly body: string;
}

/**
 * How one webhook request ended, with how long it took: the receiver answered (`response`, any status,
 * a 3xx included), no answer came in time (`timeout`), the connection failed (`connection_error`),
 * or the host is or resolved to a private or reserved address and nothing was connected to
 * (`blocked_address`).
 */
export type WebhookSendResult =
  | {
    readonly kind: 'response';
    readonly statusCode: number;
    /** The `Retry-After` header as received, unparsed; `null` when absent. */
    readonly retryAfter: string | null;
    readonly durationMs: number;
  }
  | {
    readonly kind: 'timeout';
    readonly durationMs: number;
  }
  | {
    readonly kind: 'connection_error';
    /** What failed, such as `ECONNREFUSED` or `ENOTFOUND`. */
    readonly reason: string;
    readonly durationMs: number;
  }
  | {
    readonly kind: 'blocked_address';
    readonly durationMs: number;
  };

/**
 * Sends webhook deliveries over the network.
 *
 * @remarks
 * The sender only reports what happened; whether an outcome is a success, a retry or a failure is
 * the application's decision. It checks the address it connects to against the destination guard's
 * blocklist, so a name that resolves elsewhere after the guard's check still cannot reach the
 * gateway's network (ADR 0016).
 */
export interface WebhookSender {
  /**
   * Sends one webhook request and returns how it ended; it never throws for a network outcome.
   *
   * @param request - What to send, and where.
   */
  send(request: WebhookRequest): Promise<WebhookSendResult>;
}

/** The delivery work of one `pending` webhook delivery, held by the dispatcher that claimed it until its lease expires. */
export interface ClaimedWebhookDelivery {
  readonly id: string;
  readonly webhookId: string;
  readonly accountId: string;
  /** The id of the status event, the same for every webhook that receives it. */
  readonly eventId: string;
  readonly eventType: WebhookEventType;
  readonly payload: WebhookPayload;
  /** The attempts recorded before this one: each `retry_later`, and each `settle` with an attempt, adds one. */
  readonly attempts: number;
  /** When the delivery was written, from which its deadline is measured unless it has its own. */
  readonly createdAt: Date;
  /** The highest attempt number allowed, set by a manual attempt, or `null` for the dispatcher's own limit. */
  readonly attemptLimit: number | null;
  /** The last moment a retry may be due, set by a manual attempt, or `null` for `createdAt` plus 24 hours. */
  readonly deadlineAt: Date | null;
  /** When the lease ends and another dispatcher may claim the row, on the queue's clock. */
  readonly leaseExpiresAt: Date;
}

/** One post of a webhook delivery, as `webhook_delivery_attempts` records it. */
export interface WebhookAttemptRecord {
  /** When the post started. */
  readonly at: Date;
  /** The HTTP status the receiver answered with, or `null` when none arrived. */
  readonly statusCode: number | null;
  /** Why the attempt did not succeed, or `null` when it did. */
  readonly reason: string | null;
  /** How long the post took, in whole milliseconds. */
  readonly durationMs: number;
}

/**
 * What a handler decided about a webhook delivery it was given.
 *
 * @remarks
 * `settle` ends the delivery as `delivered`, `failed` or `cancelled`, with the last status code and
 * reason, and records `attempt` when one was made. `retry_later` records the attempt that failed and
 * makes the row due at `at`. `release` ends the claim without recording anything: the row is due at
 * `at` when given, and stays due as it was otherwise. The number of a recorded attempt is the row's
 * attempts plus one.
 */
export type WebhookDeliveryVerdict =
  | {
    readonly kind: 'settle';
    readonly status: Exclude<WebhookDeliveryStatus, 'pending'>;
    readonly lastStatusCode: number | null;
    readonly reason: string | null;
    readonly attempt?: WebhookAttemptRecord;
  }
  | {
    readonly kind: 'retry_later';
    readonly at: Date;
    readonly lastStatusCode: number | null;
    readonly reason: string | null;
    readonly attempt: WebhookAttemptRecord;
  }
  | {
    readonly kind: 'release';
    readonly at?: Date;
  };

/**
 * Handles the webhook deliveries of one claimed batch and says what becomes of each row, in the order
 * the deliveries were given.
 *
 * @remarks
 * A throw, or a result whose length differs from the batch's, releases every row of the batch to be
 * due again after the queue's failure delay, recording no attempt.
 */
export type WebhookDeliveryBatchHandler = (
  deliveries: readonly ClaimedWebhookDelivery[],
) => Promise<readonly WebhookDeliveryVerdict[]>;

/**
 * The `pending` webhook deliveries as the dispatcher drains them: claims due rows under a lease and
 * applies each handler's verdict.
 *
 * @remarks
 * At least once, as the outbox's drain (ADR 0007): a row whose lease expires before its verdict
 * arrives is claimed again, so a receiver may get the same event twice. Every verdict is fenced by the
 * claim it answers and by the row still being `pending`: one that arrives after the claim was lost, or
 * after a webhook delete cancelled the row, changes nothing and records no attempt.
 */
export interface WebhookDeliveryQueue {
  /**
   * Claims due deliveries and hands each claim's rows to `handler` as one batch, until `options.signal` aborts.
   *
   * @remarks
   * Runs as {@link MessageQueue.consume} does: on abort, it stops claiming, waits up to
   * `shutdownDeadlineMs` for the batches still running, then releases every row of those that have
   * not finished.
   *
   * @param handler - What to do with the deliveries of each claimed batch.
   * @param options - The concurrency, the stop signal and the shutdown deadline.
   *
   * @returns What was done, once the loop has stopped and the unfinished rows are released.
   */
  consume(
    handler: WebhookDeliveryBatchHandler,
    options: ConsumeOptions<ClaimedWebhookDelivery>,
  ): Promise<ConsumeSummary>;
}

/** Where a page of webhook deliveries resumes: just before the delivery created at `createdAt` with this id. */
export interface WebhookDeliveryCursor {
  readonly createdAt: Date;
  readonly id: string;
}

/** Which deliveries of one webhook to list, newest first by (`createdAt`, `id`). */
export interface WebhookDeliveryListQuery {
  readonly accountId: string;
  readonly webhookId: string;
  /** Only the deliveries in this status; every status when left out. */
  readonly status?: WebhookDeliveryStatus;
  /** Only the deliveries of this event type; every type when left out. */
  readonly event?: WebhookEventType;
  /** The most deliveries returned. */
  readonly limit: number;
  /** Only the deliveries older than this one; from the newest when left out. */
  readonly before?: WebhookDeliveryCursor;
}

/** A webhook delivery as the API lists it: where it stands, without its payload or its attempts. */
export interface WebhookDeliverySummary {
  readonly id: string;
  readonly webhookId: string;
  /** The id of the status event, the same for every webhook that receives it. */
  readonly eventId: string;
  readonly eventType: WebhookEventType;
  readonly status: WebhookDeliveryStatus;
  /** The posts recorded so far. */
  readonly attempts: number;
  /** The HTTP status of the last answered post, or `null` when none was answered or none was made. */
  readonly lastStatusCode: number | null;
  /** Why the delivery last failed or was cancelled, or `null`. */
  readonly reason: string | null;
  /** When the delivery is, or was last, due. */
  readonly availableAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** One recorded post of a webhook delivery, with its number from 1, as the API shows it. */
export interface WebhookAttemptView extends WebhookAttemptRecord {
  /** The number of the attempt, from 1, without gaps. */
  readonly attempt: number;
}

/** A webhook delivery as the API reads it alone: its summary and every recorded attempt, in attempt order. */
export interface WebhookDeliveryDetail extends WebhookDeliverySummary {
  readonly attemptHistory: readonly WebhookAttemptView[];
}

/** One delivery of one webhook of one account. */
export interface WebhookDeliveryKey {
  readonly accountId: string;
  readonly webhookId: string;
  readonly id: string;
}

/** The delivery a manual attempt makes due again, when, and the attempt limit and deadline it renews. */
export interface WebhookDeliveryRequeue extends WebhookDeliveryKey {
  /** When the delivery becomes due and is updated. */
  readonly now: Date;
  /** The highest attempt number the delivery may reach, as `manualAttemptRenewal` gives it. */
  readonly attemptLimit: number;
  /** The last moment a retry may be due, as `manualAttemptRenewal` gives it. */
  readonly deadline: Date;
}

/**
 * Where the API reads the deliveries of a webhook and makes a failed one due again.
 *
 * @remarks
 * Every method takes the account and the webhook, so an account never reaches another account's
 * deliveries, nor a webhook another webhook's, even with a valid id. Apart from {@link
 * WebhookDeliveryRepository.requeue}, it does not check that the webhook is live: the caller does.
 * A port of its own rather than part of {@link WebhookDeliveryQueue}, which drains across accounts.
 */
export interface WebhookDeliveryRepository {
  /** Lists at most `limit` deliveries of the webhook, newest first by (`createdAt`, `id`). */
  list(query: WebhookDeliveryListQuery): Promise<WebhookDeliverySummary[]>;

  /** Finds the delivery of the webhook with this id, with its attempts, or `null` when it has none. */
  findById(key: WebhookDeliveryKey): Promise<WebhookDeliveryDetail | null>;

  /**
   * Makes a `failed` delivery `pending` and due at `now`, with its own attempt limit and deadline,
   * keeping its last status code and reason, and gives it back with its attempts.
   *
   * @remarks
   * The status and the webhook are checked in the same write that changes the row, so two requeues
   * of one delivery never both succeed.
   *
   * @returns `null` when the delivery is not `failed`, is of another account or webhook, does not
   * exist, or its webhook was deleted.
   */
  requeue(requeue: WebhookDeliveryRequeue): Promise<WebhookDeliveryDetail | null>;
}
