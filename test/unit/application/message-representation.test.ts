import { describe, expect, it } from 'vitest';
import {
  messageRepresentation,
  representationSourceOf,
  webhookPayload,
} from '../../../src/application/message-representation.js';
import { newMessage } from '../../support/messages.js';

const SCHEDULED_AT = new Date('2026-12-08T12:30:00.000Z');

/** A day, as the default `MESSAGE_TTL_SECONDS`. */
const DAY_SECONDS = 86_400;

describe('messageRepresentation', () => {
  it('gives the dates as ISO strings and copies the named webhooks', () => {
    const webhookIds = ['wh-1'];

    const message = newMessage(
      'acct_1',
      {
        draft: {
          scheduledAt: SCHEDULED_AT,
          webhookIds,
        },
      },
    );

    const representation = messageRepresentation(
      representationSourceOf(message),
      DAY_SECONDS,
    );

    expect(representation).toEqual({
      id: message.id,
      status: 'queued',
      channel: 'sms',
      recipient: '+5511987654321',
      content: message.content,
      metadata: { orderId: 'A-1' },
      scheduledAt: '2026-12-08T12:30:00.000Z',
      expiresAt: '2026-12-09T12:30:00.000Z',
      attempts: 0,
      createdAt: '2026-12-07T10:00:00.000Z',
      webhookIds: ['wh-1'],
    });

    expect(representation.webhookIds).not.toBe(message.webhookIds);
  });

  it('gives null for no schedule and no named webhook', () => {
    expect(messageRepresentation(
      representationSourceOf(newMessage('acct_1')),
      DAY_SECONDS,
    )).toMatchObject({
      scheduledAt: null,
      webhookIds: null,
    });
  });

  it.each([
    [
      'the global deadline, counted from acceptance, without an expiry',
      {},
      '2026-12-08T10:00:00.000Z',
    ],
    [
      'the expiry, when it comes before the global deadline',
      { expiresAt: new Date('2026-12-07T11:00:00.000Z') },
      '2026-12-07T11:00:00.000Z',
    ],
    [
      'the global deadline, when it comes before the expiry',
      { expiresAt: new Date('2026-12-20T00:00:00.000Z') },
      '2026-12-08T10:00:00.000Z',
    ],
    [
      'the global deadline counted from the schedule, when it comes before the expiry',
      {
        scheduledAt: SCHEDULED_AT,
        expiresAt: new Date('2026-12-20T00:00:00.000Z'),
      },
      '2026-12-09T12:30:00.000Z',
    ],
  ])('gives as expiresAt %s', (
    _case,
    draft,
    expected,
  ) => {
    expect(messageRepresentation(
      representationSourceOf(newMessage(
        'acct_1',
        { draft },
      )),
      DAY_SECONDS,
    ).expiresAt).toBe(expected);
  });
});

describe('webhookPayload', () => {
  it('wraps the snake_case message with the event id, type and time, keeping the free-form keys', () => {
    const message = newMessage(
      'acct_1',
      { draft: { webhookIds: ['wh-1'] } },
    );

    expect(webhookPayload({
      eventId: 'evt-1',
      eventType: 'message.queued',
      at: new Date('2026-12-07T10:00:01.000Z'),
      message: representationSourceOf(message),
    })).toEqual({
      id: 'evt-1',
      event: 'message.queued',
      created_at: '2026-12-07T10:00:01.000Z',
      data: {
        message: {
          id: message.id,
          status: 'queued',
          channel: 'sms',
          recipient: '+5511987654321',
          content: message.content,
          metadata: { orderId: 'A-1' },
          scheduled_at: null,
          attempts: 0,
          created_at: '2026-12-07T10:00:00.000Z',
          webhook_ids: ['wh-1'],
        },
      },
    });
  });
});
