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
  InvalidMessageError,
} from './errors.js';
import {
  DeviceToken,
  EmailAddress,
  PhoneNumber,
  type Recipient,
} from './recipient.js';
import { parseStringMap } from './string-map.js';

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
 * Where a message is in its delivery.
 *
 * @remarks
 * `delivered`, `failed` and `rejected` are final: no transition leaves them.
 */
export type MessageStatus =
  | 'accepted'
  | 'queued'
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'rejected';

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
  metadata?: Readonly<Record<string, unknown>>;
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
  content: EmailContent | SmsContent | PushContent;
  scheduledAt: Date | null;
  metadata: Readonly<Record<string, string>>;
}

/**
 * Checks that an id has 1 to {@link IDENTIFIER_MAX_LENGTH} characters and no surrounding whitespace.
 *
 * @throws {@link InvalidMessageError} When it does not.
 */
function requireIdentifier(
  field: string,
  value: string,
): string {
  if (
    value.length === 0
    || value.length > IDENTIFIER_MAX_LENGTH
    || value.trim() !== value
  ) {
    throw new InvalidMessageError(`the ${field} has 1 to ${IDENTIFIER_MAX_LENGTH} characters and no surrounding whitespace`);
  }

  return value;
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
 * Created only through {@link Message.create}, which validates every field. The status changes only
 * through the transition methods, each of which refuses a move the state machine does not allow
 * and records a {@link MessageEvent}.
 */
export class Message {
  readonly id: string;

  readonly accountId: string;

  readonly channel: Channel;

  readonly recipient: Recipient;

  readonly content: EmailContent | SmsContent | PushContent;

  /** When the message should be sent, or `null` for as soon as possible. */
  readonly scheduledAt: Date | null;

  readonly metadata: Readonly<Record<string, string>>;

  /** When the message was accepted, which is when it was created. */
  readonly acceptedAt: Date;

  #status: MessageStatus = 'accepted';

  #attempts = 0;

  #provider: string | null = null;

  readonly #events: MessageEvent[] = [];

  private constructor(
    properties: MessageProperties,
    acceptedAt: Date,
  ) {
    this.id = properties.id;
    this.accountId = properties.accountId;
    this.channel = properties.channel;
    this.recipient = properties.recipient;
    this.content = properties.content;
    this.scheduledAt = properties.scheduledAt;
    this.metadata = properties.metadata;
    this.acceptedAt = acceptedAt;

    this.#record(
      acceptedAt,
      null,
    );
  }

  /**
   * Validates a draft and creates the message, `accepted` at `now`.
   *
   * @throws {@link InvalidMessageError} When the id, the account, the schedule or the metadata is invalid.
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
        metadata: parseStringMap(
          draft.metadata ?? {},
          METADATA_LIMITS,
          (reason) => new InvalidMessageError(reason),
        ),
      },
      now,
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

  /** Every status change, oldest first, starting with `accepted`. */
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
   * Records that the provider of the current attempt accepted the message.
   *
   * @throws {@link IllegalTransitionError} Unless the message is `sending`.
   */
  markSent(at: Date): void {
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
