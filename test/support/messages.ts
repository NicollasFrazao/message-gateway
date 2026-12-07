import { randomUUID } from 'node:crypto';
import type { PreparedResponse } from '../../src/application/ports.js';
import { Message, type MessageDraft } from '../../src/domain/message.js';

/** When test messages are accepted, unless a test says otherwise. */
export const ACCEPTED_AT = new Date('2026-12-07T10:00:00.000Z');

/** What a test message may set; the rest is a queued SMS with a fresh id. */
interface MessageShape {
  id?: string;
  acceptedAt?: Date;
  draft?: Partial<MessageDraft>;
  /** `queued` (the default), `rejected` for an opt-out, or `accepted` as created. */
  status?: 'accepted' | 'queued' | 'rejected';
}

/** A message of `accountId` with a fresh id, moved to the status the shape asks for. */
export function newMessage(
  accountId: string,
  shape: MessageShape = {},
): Message {
  const acceptedAt = shape.acceptedAt ?? ACCEPTED_AT;

  const message = Message.create(
    {
      id: shape.id ?? `msg-${randomUUID()}`,
      accountId,
      channel: 'sms',
      recipient: '+55 11 98765-4321',
      content: { text: 'Your code is 1234' },
      metadata: { orderId: 'A-1' },
      ...shape.draft,
    } as MessageDraft,
    acceptedAt,
  );

  if (shape.status === 'rejected') {
    message.reject(
      acceptedAt,
      'opted_out',
    );
  } else if (shape.status !== 'accepted') {
    message.enqueue(acceptedAt);
  }

  return message;
}

/** A prepared response with a body whose bytes a store must keep exactly. */
export function preparedResponse(id = 'msg-1'): PreparedResponse {
  return {
    status: 201,
    headers: { location: `/v1/messages/${id}` },
    body: `{"id":"${id}","note":"çà ☃ \\u00e9",  "spaced" : true}`,
  };
}
