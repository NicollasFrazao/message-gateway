import { describe, expect, it } from 'vitest';
import { webhookReceivers } from '../../../src/application/webhook-fan-out.js';
import { Webhook } from '../../../src/domain/webhook.js';
import { newMessage } from '../../support/messages.js';

const ACCOUNT = 'acct_1';
const OTHER_ACCOUNT = 'acct_2';
const NOW = new Date('2026-12-10T10:00:00.000Z');

/** A live webhook of `accountId` with this id, its events and whether it is enabled. */
function webhook(
  id: string,
  events: string[] | null = null,
  enabled = true,
  accountId = ACCOUNT,
): Webhook {
  return Webhook.create({
    id,
    accountId,
    url: `https://hooks.example.com/${id}`,
    events,
    enabled,
    secret: `whsec_${id}`,
    now: NOW,
    allowLocalhost: false,
  });
}

const EVERY = webhook('wh-every');

const SENT_ONLY = webhook(
  'wh-sent',
  ['message.sent'],
);

const DISABLED = webhook(
  'wh-disabled',
  null,
  false,
);

const OTHERS = webhook(
  'wh-others',
  null,
  true,
  OTHER_ACCOUNT,
);

const LIVE = [
  EVERY,
  SENT_ONLY,
  DISABLED,
  OTHERS,
];

/** The ids of the receivers. */
function idsOf(webhooks: readonly Webhook[]): string[] {
  return webhooks.map((receiver) => receiver.id);
}

describe('webhookReceivers without named webhooks', () => {
  it('gives every enabled webhook of the account subscribed to the type, and skips nothing', () => {
    const message = newMessage(ACCOUNT);

    const queued = webhookReceivers(
      message,
      'message.queued',
      LIVE,
    );

    const sent = webhookReceivers(
      message,
      'message.sent',
      LIVE,
    );

    expect(idsOf(queued.receivers)).toEqual(['wh-every']);

    expect(idsOf(sent.receivers)).toEqual([
      'wh-every',
      'wh-sent',
    ]);

    expect(queued.skipped).toEqual([]);
    expect(sent.skipped).toEqual([]);
  });

  it('gives none for an account without webhooks', () => {
    expect(webhookReceivers(
      newMessage('acct_none'),
      'message.queued',
      LIVE,
    )).toEqual({
      receivers: [],
      skipped: [],
    });
  });
});

describe('webhookReceivers with named webhooks', () => {
  it('gives only the named webhooks, in the order the message names them', () => {
    const message = newMessage(
      ACCOUNT,
      {
        draft: {
          webhookIds: [
            'wh-sent',
            'wh-every',
          ],
        },
      },
    );

    expect(idsOf(webhookReceivers(
      message,
      'message.sent',
      LIVE,
    ).receivers)).toEqual([
      'wh-sent',
      'wh-every',
    ]);
  });

  it('leaves out a named webhook not subscribed to the type, without skipping it', () => {
    const message = newMessage(
      ACCOUNT,
      { draft: { webhookIds: ['wh-sent'] } },
    );

    expect(webhookReceivers(
      message,
      'message.queued',
      LIVE,
    )).toEqual({
      receivers: [],
      skipped: [],
    });
  });

  it('skips a named webhook deleted since, or of another account, as deleted, and a disabled one as disabled', () => {
    const message = newMessage(
      ACCOUNT,
      {
        draft: {
          webhookIds: [
            'wh-gone',
            'wh-disabled',
            'wh-others',
            'wh-every',
          ],
        },
      },
    );

    const {
      receivers,
      skipped,
    } = webhookReceivers(
      message,
      'message.delivered',
      LIVE,
    );

    expect(idsOf(receivers)).toEqual(['wh-every']);

    expect(skipped).toEqual([
      {
        webhookId: 'wh-gone',
        messageId: message.id,
        eventType: 'message.delivered',
        reason: 'deleted',
      },
      {
        webhookId: 'wh-disabled',
        messageId: message.id,
        eventType: 'message.delivered',
        reason: 'disabled',
      },
      {
        webhookId: 'wh-others',
        messageId: message.id,
        eventType: 'message.delivered',
        reason: 'deleted',
      },
    ]);
  });
});
