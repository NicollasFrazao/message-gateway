import type { Channel } from './channel.js';
import {
  parseEmailContent,
  parsePushContent,
  parseSmsContent,
  type ContentInputs,
  type EmailContent,
  type PushContent,
  type SmsContent,
} from './content.js';
import {
  IllegalTransitionError,
  InvalidExpiryError,
  InvalidMessageError,
} from './errors.js';
import {
  DeviceToken,
  EmailAddress,
  PhoneNumber,
  parseRecipient,
  type Recipient,
} from './recipient.js';
import { parseStringMap } from './string-map.js';

/** The content of a message, of whichever channel. */
type MessageContent = EmailContent | SmsContent | PushContent;

/** How large the metadata of a message may be. */
export const METADATA_LIMITS = {
  name: 'metadata',
  maxEntries: 16,
  maxKeyLength: 40,
  maxValueLength: 500,
} as const;

/** The longest message id or account id. */
export const IDENTIFIER_MAX_LENGTH = 128;

/**
 * The most webhooks a message may name.
 *
 * @remarks
 * Equal to `WEBHOOKS_PER_ACCOUNT_MAX` of `webhook.ts`, and not imported from it, since `webhook.ts`
 * imports this module and the import would be a cycle. Migration 014 repeats it in a CHECK.
 */
export const MESSAGE_WEBHOOK_IDS_MAX = 10;

/** The longest id a provider may give a message it accepted. */
export const PROVIDER_MESSAGE_ID_MAX_LENGTH = 256;

/**
 * Every status a message may be in, in the order a delivery goes through them.
 *
 * @remarks
 * A runtime list, so what is derived from the statuses (the webhook event types) cannot drift from them.
 */
export const MESSAGE_STATUSES = [
  'accepted',
  'queued',
  'sending',
  'sent',
  'delivered',
  'failed',
  'rejected',
] as const;

/**
 * Where a message is in its delivery.
 *
 * @remarks
 * `delivered`, `failed` and `rejected` are final: no transition leaves them.
 */
export type MessageStatus = typeof MESSAGE_STATUSES[number];

const MS_PER_SECOND = 1000;

/**
 * The moves the delivery state machine allows, from each status.
 *
 * @remarks
 * `sending → queued` is the retry: an attempt that failed in a way worth retrying puts the message
 * back in the queue. See ADR 0004.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<MessageStatus, readonly MessageStatus[]>> = {
  accepted: [
    'queued',
    'rejected',
  ],
  queued: [
    'sending',
    'failed',
  ],
  sending: [
    'sent',
    'queued',
    'failed',
  ],
  sent: [
    'delivered',
    'failed',
  ],
  delivered: [],
  failed: [],
  rejected: [],
};

/**
 * A recorded status change of a message.
 *
 * @remarks
 * `attempt` and `provider` are those of the latest attempt, and `null` before the first one.
 */
export interface MessageEvent {
  /** The status the message entered. */
  readonly type: MessageStatus;
  readonly at: Date;
  readonly attempt: number | null;
  readonly provider: string | null;
  /** Why, for a rejection, a failure or a retry; `null` otherwise. */
  readonly reason: string | null;
}

/** What every message carries, whatever its channel, as submitted. */
interface MessageEnvelopeInput {
  id: string;
  accountId: string;
  scheduledAt?: Date;
  /** When the message stops being worth sending; left out, only the global deadline applies. */
  expiresAt?: Date;
  metadata?: Readonly<Record<string, unknown>>;
  /** The webhooks that receive the message's events; left out, every webhook of the account does. */
  webhookIds?: readonly string[];
}

/** A message as submitted: the envelope, plus a recipient and content that match the channel. */
export type MessageDraft = {
  [ChannelName in Channel]: MessageEnvelopeInput & {
    channel: ChannelName;
    recipient: string;
    content: ContentInputs[ChannelName];
  };
}[Channel];

/** The validated parts of a message, which never change after it is created. */
interface MessageProperties {
  id: string;
  accountId: string;
  channel: Channel;
  recipient: Recipient;
  content: MessageContent;
  scheduledAt: Date | null;
  expiresAt: Date | null;
  metadata: Readonly<Record<string, string>>;
  webhookIds: readonly string[] | null;
}

/**
 * A stored message, as {@link Message.restore} rebuilds it: its validated parts and where it is in its
 * delivery, without its events.
 */
export interface MessageSnapshot {
  readonly id: string;
  readonly accountId: string;
  readonly channel: Channel;
  /** The normalised recipient, as stored. */
  readonly recipient: string;
  readonly content: MessageContent;
  readonly scheduledAt: Date | null;
  /** When the message stops being worth sending, or `null` when only the global deadline applies. */
  readonly expiresAt: Date | null;
  readonly metadata: Readonly<Record<string, string>>;
  /** The webhooks the message named, or `null` when it named none. */
  readonly webhookIds: readonly string[] | null;
  /** When the message was accepted, which is part of its key. */
  readonly acceptedAt: Date;
  readonly status: MessageStatus;
  readonly attempts: number;
  /** The provider of the latest attempt, or `null` before the first one. */
  readonly lastProvider: string | null;
  /** The id the provider gave the message when it accepted it, or `null` before. */
  readonly providerMessageId: string | null;
}

/** Where a message is in its delivery: what changes after it is created. */
interface DeliveryState {
  status: MessageStatus;
  attempts: number;
  provider: string | null;
  providerMessageId: string | null;
}

/**
 * Checks that an id has 1 to `maxLength` characters and no surrounding whitespace.
 *
 * @throws {@link InvalidMessageError} When it does not.
 */
function requireIdentifier(
  field: string,
  value: string,
  maxLength: number = IDENTIFIER_MAX_LENGTH,
): string {
  if (
    value.length === 0
    || value.length > maxLength
    || value.trim() !== value
  ) {
    throw new InvalidMessageError(`the ${field} has 1 to ${maxLength} characters and no surrounding whitespace`);
  }

  return value;
}

/**
 * Checks the webhook ids a draft names: 1 to {@link MESSAGE_WEBHOOK_IDS_MAX} of them, none repeated,
 * each a valid id. Left out, it is `null`.
 *
 * @throws {@link InvalidMessageError} When the list is empty, too long, repeats an id or holds an invalid one.
 */
function parseWebhookIds(ids: readonly string[] | undefined): readonly string[] | null {
  if (ids === undefined) {
    return null;
  }

  if (
    ids.length === 0
    || ids.length > MESSAGE_WEBHOOK_IDS_MAX
  ) {
    throw new InvalidMessageError(`webhookIds holds 1 to ${MESSAGE_WEBHOOK_IDS_MAX} ids`);
  }

  if (new Set(ids).size !== ids.length) {
    throw new InvalidMessageError('webhookIds does not repeat an id');
  }

  return Object.freeze(ids.map((id) => requireIdentifier(
    'webhook id',
    id,
  )));
}

/** What a message's deadline is computed from. */
export interface DeadlineSource {
  /** When the message is due: its schedule, or its acceptance without one. */
  readonly due: Date;
  /** The message's own expiry; `null` when it has none. */
  readonly expiresAt: Date | null;
  /** How long after it is due any message stops being worth sending. */
  readonly messageTtlSeconds: number;
}

/**
 * Computes when a message stops being worth sending: its own `expiresAt` or `messageTtlSeconds` after
 * it is due, whichever comes first.
 *
 * @remarks
 * A message without `expiresAt` has only the global deadline. Delivery fails a message as `expired`
 * past it, and the API shows it as the message's `expires_at`.
 */
export function effectiveDeadline(source: DeadlineSource): Date {
  const deadline = source.due.getTime() + source.messageTtlSeconds * MS_PER_SECOND;

  if (source.expiresAt === null) {
    return new Date(deadline);
  }

  return new Date(Math.min(
    deadline,
    source.expiresAt.getTime(),
  ));
}

/**
 * Checks the expiry a draft names: a valid date after the time the message is due, its schedule or
 * `now`. Left out, it is `null`.
 *
 * @throws {@link InvalidExpiryError} When the expiry is not a valid date, or is not after the due time.
 */
function parseExpiresAt(
  expiresAt: Date | undefined,
  due: Date,
): Date | null {
  if (expiresAt === undefined) {
    return null;
  }

  if (Number.isNaN(expiresAt.getTime())) {
    throw new InvalidExpiryError('expiresAt is not a valid date');
  }

  if (expiresAt.getTime() <= due.getTime()) {
    throw new InvalidExpiryError('expiresAt must be after the time the message is due, its scheduledAt or now');
  }

  return expiresAt;
}

/**
 * Parses the recipient and the content of a draft for its channel.
 *
 * @throws {@link InvalidRecipientError} When the recipient does not parse for the channel.
 * @throws {@link InvalidContentError} When the content does not fit the channel's rules.
 */
function parseDelivery(draft: MessageDraft): Pick<MessageProperties, 'recipient' | 'content'> {
  switch (draft.channel) {
    case 'email':
      return {
        recipient: EmailAddress.parse(draft.recipient),
        content: parseEmailContent(draft.content),
      };
    case 'sms':
      return {
        recipient: PhoneNumber.parse(draft.recipient),
        content: parseSmsContent(draft.content),
      };
    case 'push':
      return {
        recipient: DeviceToken.parse(draft.recipient),
        content: parsePushContent(draft.content),
      };
  }
}

/**
 * One piece of content for one recipient on one channel, and where it is in its delivery.
 *
 * @remarks
 * Created through {@link Message.create}, which validates every field, or rebuilt from the store
 * through {@link Message.restore}. The status changes only through the transition methods, each of
 * which refuses a move the state machine does not allow and records a {@link MessageEvent}.
 */
export class Message {
  readonly id: string;

  readonly accountId: string;

  readonly channel: Channel;

  readonly recipient: Recipient;

  readonly content: MessageContent;

  /** When the message should be sent, or `null` for as soon as possible. */
  readonly scheduledAt: Date | null;

  /** When the message stops being worth sending, or `null` when only the global deadline applies. */
  readonly expiresAt: Date | null;

  readonly metadata: Readonly<Record<string, string>>;

  /** The webhooks that receive the message's events, or `null` when every webhook of the account does. */
  readonly webhookIds: readonly string[] | null;

  /** When the message was accepted, which is when it was created. */
  readonly acceptedAt: Date;

  #status: MessageStatus = 'accepted';

  #attempts = 0;

  #provider: string | null = null;

  #providerMessageId: string | null = null;

  readonly #events: MessageEvent[] = [];

  // A restored message starts from its stored state and records nothing
  // until it moves: its earlier events are in the store already.
  private constructor(
    properties: MessageProperties,
    acceptedAt: Date,
    restored?: DeliveryState,
  ) {
    this.id = properties.id;
    this.accountId = properties.accountId;
    this.channel = properties.channel;
    this.recipient = properties.recipient;
    this.content = properties.content;
    this.scheduledAt = properties.scheduledAt;
    this.expiresAt = properties.expiresAt;
    this.metadata = properties.metadata;
    this.webhookIds = properties.webhookIds;
    this.acceptedAt = acceptedAt;

    if (restored === undefined) {
      this.#record(
        acceptedAt,
        null,
      );

      return;
    }

    this.#status = restored.status;
    this.#attempts = restored.attempts;
    this.#provider = restored.provider;
    this.#providerMessageId = restored.providerMessageId;
  }

  /**
   * Validates a draft and creates the message, `accepted` at `now`.
   *
   * @throws {@link InvalidMessageError} When the id, the account, the schedule, the expiry, the metadata or the webhook ids are invalid; an expiry is invalid unless it is after the schedule, or `now` without one.
   * @throws {@link InvalidRecipientError} When the recipient does not parse for the channel.
   * @throws {@link InvalidContentError} When the content does not fit the channel's rules.
   */
  static create(
    draft: MessageDraft,
    now: Date,
  ): Message {
    if (
      draft.scheduledAt !== undefined
      && Number.isNaN(draft.scheduledAt.getTime())
    ) {
      throw new InvalidMessageError('scheduledAt is not a valid date');
    }

    return new Message(
      {
        id: requireIdentifier(
          'message id',
          draft.id,
        ),
        accountId: requireIdentifier(
          'account id',
          draft.accountId,
        ),
        channel: draft.channel,
        ...parseDelivery(draft),
        scheduledAt: draft.scheduledAt ?? null,
        expiresAt: parseExpiresAt(
          draft.expiresAt,
          draft.scheduledAt ?? now,
        ),
        metadata: parseStringMap(
          draft.metadata ?? {},
          METADATA_LIMITS,
          (reason) => new InvalidMessageError(reason),
        ),
        webhookIds: parseWebhookIds(draft.webhookIds),
      },
      now,
    );
  }

  /**
   * Rebuilds a stored message with its status, attempts, last provider and provider message id, so its transitions keep
   * guarding the state machine.
   *
   * @remarks
   * The content, the expiry and the webhook ids are trusted as stored, since it was validated when the message was created; the
   * recipient is parsed again for its channel, which leaves a normalised one unchanged. A restored
   * message has no events until it moves: {@link Message.events} then holds only the new ones.
   *
   * @throws {@link InvalidMessageError} When the attempts are not a whole number of 0 or more.
   * @throws {@link InvalidRecipientError} When the recipient does not parse for the channel.
   */
  static restore(snapshot: MessageSnapshot): Message {
    if (
      !Number.isInteger(snapshot.attempts)
      || snapshot.attempts < 0
    ) {
      throw new InvalidMessageError('attempts is a whole number of 0 or more');
    }

    return new Message(
      {
        id: snapshot.id,
        accountId: snapshot.accountId,
        channel: snapshot.channel,
        recipient: parseRecipient(
          snapshot.channel,
          snapshot.recipient,
        ),
        content: snapshot.content,
        scheduledAt: snapshot.scheduledAt,
        expiresAt: snapshot.expiresAt,
        metadata: snapshot.metadata,
        webhookIds: snapshot.webhookIds === null ? null : Object.freeze([...snapshot.webhookIds]),
      },
      snapshot.acceptedAt,
      {
        status: snapshot.status,
        attempts: snapshot.attempts,
        provider: snapshot.lastProvider,
        providerMessageId: snapshot.providerMessageId,
      },
    );
  }

  /** The current status. */
  get status(): MessageStatus {
    return this.#status;
  }

  /** How many attempts were started. */
  get attempts(): number {
    return this.#attempts;
  }

  /** The provider of the latest attempt, or `null` before the first one. */
  get lastProvider(): string | null {
    return this.#provider;
  }

  /** The id the provider gave the message when it accepted it, or `null` until it is sent. */
  get providerMessageId(): string | null {
    return this.#providerMessageId;
  }

  /**
   * Every status change this instance recorded, oldest first: from `accepted` for a created message,
   * from the first move after the restore for a restored one.
   */
  get events(): readonly MessageEvent[] {
    return [...this.#events];
  }

  /**
   * Puts an accepted message, or one back from a failed attempt, in the delivery queue.
   *
   * @param at - When the message is queued.
   * @param reason - Why the latest attempt is retried; leave it out when enqueuing a new message.
   *
   * @throws {@link IllegalTransitionError} Unless the message is `accepted` or `sending`.
   */
  enqueue(
    at: Date,
    reason?: string,
  ): void {
    this.#transition(
      'queued',
      at,
      reason ?? null,
    );
  }

  /**
   * Refuses an accepted message before it is queued, such as for an opt-out or a channel with no route.
   *
   * @throws {@link IllegalTransitionError} Unless the message is `accepted`.
   */
  reject(
    at: Date,
    reason: string,
  ): void {
    this.#transition(
      'rejected',
      at,
      reason,
    );
  }

  /**
   * Starts a new attempt through `provider`.
   *
   * @throws {@link IllegalTransitionError} Unless the message is `queued`.
   */
  startAttempt(
    at: Date,
    provider: string,
  ): void {
    this.#ensureAllowed('sending');
    this.#attempts += 1;
    this.#provider = provider;

    this.#transition(
      'sending',
      at,
      null,
    );
  }

  /**
   * Records that the provider of the current attempt accepted the message, under the provider's own id.
   *
   * @param at - When the provider accepted the message.
   * @param providerMessageId - The provider's id of the message, which its status callbacks name it by.
   *
   * @throws {@link InvalidMessageError} When the id is not 1 to {@link PROVIDER_MESSAGE_ID_MAX_LENGTH} characters without surrounding whitespace; the message stays `sending`.
   * @throws {@link IllegalTransitionError} Unless the message is `sending`.
   */
  markSent(
    at: Date,
    providerMessageId: string,
  ): void {
    const id = requireIdentifier(
      'provider message id',
      providerMessageId,
      PROVIDER_MESSAGE_ID_MAX_LENGTH,
    );

    this.#ensureAllowed('sent');
    this.#providerMessageId = id;

    this.#transition(
      'sent',
      at,
      null,
    );
  }

  /**
   * Records that the provider reported the message delivered to the recipient.
   *
   * @throws {@link IllegalTransitionError} Unless the message is `sent`.
   */
  markDelivered(at: Date): void {
    this.#transition(
      'delivered',
      at,
      null,
    );
  }

  /**
   * Gives the message up: a permanent provider error, attempts exhausted, or its deadline passed.
   *
   * @throws {@link IllegalTransitionError} Unless the message is `queued`, `sending` or `sent`.
   */
  fail(
    at: Date,
    reason: string,
  ): void {
    this.#transition(
      'failed',
      at,
      reason,
    );
  }

  /**
   * Refuses a move the state machine does not allow from the current status.
   *
   * @throws {@link IllegalTransitionError} When the move is not allowed.
   */
  #ensureAllowed(to: MessageStatus): void {
    if (!ALLOWED_TRANSITIONS[this.#status].includes(to)) {
      throw new IllegalTransitionError(
        this.#status,
        to,
      );
    }
  }

  /**
   * Moves to `to` and records the event.
   *
   * @throws {@link IllegalTransitionError} When the move is not allowed.
   */
  #transition(
    to: MessageStatus,
    at: Date,
    reason: string | null,
  ): void {
    this.#ensureAllowed(to);
    this.#status = to;

    this.#record(
      at,
      reason,
    );
  }

  #record(
    at: Date,
    reason: string | null,
  ): void {
    this.#events.push(Object.freeze({
      type: this.#status,
      at,
      attempt: this.#attempts === 0 ? null : this.#attempts,
      provider: this.#provider,
      reason,
    }));
  }
}
