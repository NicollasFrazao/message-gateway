import type { Message } from '../domain/message.js';
import type { WebhookEventType } from '../domain/webhook.js';
import type { MessageSummary, WebhookMessage, WebhookPayload } from './ports.js';

/** The fields of a message its representation is built from, as a stored summary holds them. */
export type MessageRepresentationSource = Pick<
  MessageSummary,
  | 'id'
  | 'status'
  | 'channel'
  | 'recipient'
  | 'content'
  | 'metadata'
  | 'scheduledAt'
  | 'attempts'
  | 'createdAt'
  | 'webhookIds'
>;

/**
 * The API's representation of a message without its events, in camelCase, with its dates as ISO 8601
 * strings: what the HTTP layer turns into snake_case on the wire.
 */
export interface MessageRepresentation {
  readonly id: string;
  readonly status: MessageSummary['status'];
  readonly channel: MessageSummary['channel'];
  readonly recipient: string;
  readonly content: MessageSummary['content'];
  readonly metadata: Readonly<Record<string, string>>;
  readonly scheduledAt: string | null;
  readonly attempts: number;
  readonly createdAt: string;
  readonly webhookIds: string[] | null;
}

/** What a webhook payload is built from: the event and the message as it stands. */
export interface WebhookPayloadInput {
  /** The id of the event, the same for every webhook that receives it. */
  readonly eventId: string;
  readonly eventType: WebhookEventType;
  /** When the status changed. */
  readonly at: Date;
  readonly message: MessageRepresentationSource;
}

/** Builds the representation of a message, without its events, that the API answers with. */
export function messageRepresentation(source: MessageRepresentationSource): MessageRepresentation {
  return {
    id: source.id,
    status: source.status,
    channel: source.channel,
    recipient: source.recipient,
    content: source.content,
    metadata: source.metadata,
    scheduledAt: source.scheduledAt?.toISOString() ?? null,
    attempts: source.attempts,
    createdAt: source.createdAt.toISOString(),
    webhookIds: source.webhookIds === null ? null : [...source.webhookIds],
  };
}

/** Projects a domain message on the fields its representation is built from, as the store would give them back. */
export function representationSourceOf(message: Message): MessageRepresentationSource {
  return {
    id: message.id,
    status: message.status,
    channel: message.channel,
    recipient: message.recipient.value,
    content: message.content,
    metadata: message.metadata,
    scheduledAt: message.scheduledAt,
    attempts: message.attempts,
    createdAt: message.acceptedAt,
    webhookIds: message.webhookIds,
  };
}

/**
 * Builds the body a webhook delivery posts for one status event: `{ id, event, created_at, data: {
 * message } }`, the message in the API's snake_case representation without its events.
 *
 * @remarks
 * Only the three camelCase keys of the representation are renamed. The content's keys are single
 * words, and `metadata` and push `data` are the client's free-form maps, which the API answers with
 * the keys the client wrote, as `GET /v1/messages/{id}` does.
 */
export function webhookPayload(input: WebhookPayloadInput): WebhookPayload {
  const {
    scheduledAt,
    createdAt,
    webhookIds,
    ...rest
  } = messageRepresentation(input.message);

  const message: WebhookMessage = {
    ...rest,
    scheduled_at: scheduledAt,
    created_at: createdAt,
    webhook_ids: webhookIds,
  };

  return {
    id: input.eventId,
    event: input.eventType,
    created_at: input.at.toISOString(),
    data: { message },
  };
}
