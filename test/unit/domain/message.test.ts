import { describe, expect, it } from 'vitest';
import {
  IllegalTransitionError,
  InvalidContentError,
  InvalidExpiryError,
  InvalidMessageError,
  InvalidRecipientError,
} from '../../../src/domain/errors.js';
import {
  IDENTIFIER_MAX_LENGTH,
  MESSAGE_WEBHOOK_IDS_MAX,
  METADATA_LIMITS,
  Message,
  PROVIDER_MESSAGE_ID_MAX_LENGTH,
  type MessageDraft,
  type MessageStatus,
} from '../../../src/domain/message.js';
import { DeviceToken, EmailAddress, PhoneNumber } from '../../../src/domain/recipient.js';
import { WEBHOOKS_PER_ACCOUNT_MAX } from '../../../src/domain/webhook.js';

const NOW = new Date('2026-12-06T10:00:00.000Z');

const later = (seconds: number): Date => new Date(NOW.getTime() + seconds * 1000);

const smsDraft: MessageDraft = {
  id: 'msg_1',
  accountId: 'acct_1',
  channel: 'sms',
  recipient: '+55 11 98765-4321',
  content: { text: 'Your code is 123456' },
};

/** Builds a message and walks it to `status` through legal moves. */
function messageIn(status: MessageStatus): Message {
  const message = Message.create(
    smsDraft,
    NOW,
  );

  const steps: Record<MessageStatus, (message: Message) => void> = {
    accepted: () => undefined,
    queued: (subject) => {
      subject.enqueue(later(1));
    },
    sending: (subject) => {
      subject.enqueue(later(1));

      subject.startAttempt(
        later(2),
        'sms-a',
      );
    },
    sent: (subject) => {
      steps.sending(subject);

      subject.markSent(
        later(3),
        'sms-a_1',
      );
    },
    delivered: (subject) => {
      steps.sent(subject);
      subject.markDelivered(later(4));
    },
    failed: (subject) => {
      subject.enqueue(later(1));

      subject.fail(
        later(2),
        'expired',
      );
    },
    rejected: (subject) => {
      subject.reject(
        later(1),
        'opt-out',
      );
    },
  };

  steps[status](message);

  return message;
}

describe('Message.create', () => {
  it('creates an accepted e-mail message with a normalised recipient', () => {
    const message = Message.create(
      {
        id: 'msg_1',
        accountId: 'acct_1',
        channel: 'email',
        recipient: 'Ana@Example.com',
        content: {
          subject: 'Hi',
          text: 'Hello',
        },
        scheduledAt: later(60),
        metadata: { campaign: 'welcome' },
      },
      NOW,
    );

    expect(message.status).toBe('accepted');
    expect(message.channel).toBe('email');
    expect(message.recipient).toBeInstanceOf(EmailAddress);
    expect(message.recipient.value).toBe('Ana@example.com');

    expect(message.content).toEqual({
      subject: 'Hi',
      text: 'Hello',
      html: null,
    });

    expect(message.scheduledAt).toEqual(later(60));
    expect(message.metadata).toEqual({ campaign: 'welcome' });
    expect(message.attempts).toBe(0);
    expect(message.lastProvider).toBeNull();

    expect(message.events).toEqual([
      {
        type: 'accepted',
        at: NOW,
        attempt: null,
        provider: null,
        reason: null,
      },
    ]);
  });

  it('creates SMS and push messages with their recipient types', () => {
    const sms = Message.create(
      smsDraft,
      NOW,
    );

    const push = Message.create(
      {
        id: 'msg_2',
        accountId: 'acct_1',
        channel: 'push',
        recipient: 'a'.repeat(64),
        content: {
          title: 'Hi',
          body: 'Hello',
        },
      },
      NOW,
    );

    expect(sms.recipient).toBeInstanceOf(PhoneNumber);
    expect(sms.recipient.value).toBe('+5511987654321');

    expect(sms.content).toMatchObject({
      encoding: 'gsm7',
      segments: 1,
    });

    expect(sms.scheduledAt).toBeNull();
    expect(sms.metadata).toEqual({});
    expect(push.recipient).toBeInstanceOf(DeviceToken);
  });

  it('refuses a recipient that does not fit the channel', () => {
    expect(() => Message.create(
      {
        ...smsDraft,
        recipient: 'ana@example.com',
      },
      NOW,
    )).toThrow(InvalidRecipientError);
  });

  it('refuses content that does not fit the channel', () => {
    expect(() => Message.create(
      {
        ...smsDraft,
        content: { text: '' },
      },
      NOW,
    )).toThrow(InvalidContentError);
  });

  it.each([
    [
      'an empty id',
      { id: '' },
    ],
    [
      'an id too long',
      { id: 'a'.repeat(IDENTIFIER_MAX_LENGTH + 1) },
    ],
    [
      'an id with surrounding whitespace',
      { id: ' msg_1' },
    ],
    [
      'an empty account id',
      { accountId: '' },
    ],
    [
      'an invalid schedule',
      { scheduledAt: new Date('not a date') },
    ],
    [
      'metadata that is not flat',
      { metadata: { nested: { deep: 'value' } } },
    ],
    [
      'metadata with a value too long',
      { metadata: { key: 'v'.repeat(METADATA_LIMITS.maxValueLength + 1) } },
    ],
  ])('refuses %s', (
    _case,
    override,
  ) => {
    expect(() => Message.create(
      {
        ...smsDraft,
        ...override,
      },
      NOW,
    )).toThrow(InvalidMessageError);
  });

  it('accepts an id of the maximum length', () => {
    expect(Message.create(
      {
        ...smsDraft,
        id: 'a'.repeat(IDENTIFIER_MAX_LENGTH),
      },
      NOW,
    ).id).toHaveLength(128);
  });
});

describe('Message.create with an expiry', () => {
  it('has no expiry when the draft names none', () => {
    expect(Message.create(
      smsDraft,
      NOW,
    ).expiresAt).toBeNull();
  });

  it('keeps an expiry after now, for a message without a schedule', () => {
    expect(Message.create(
      {
        ...smsDraft,
        expiresAt: later(1),
      },
      NOW,
    ).expiresAt).toEqual(later(1));
  });

  it('keeps an expiry after the schedule', () => {
    expect(Message.create(
      {
        ...smsDraft,
        scheduledAt: later(60),
        expiresAt: later(61),
      },
      NOW,
    ).expiresAt).toEqual(later(61));
  });

  it.each([
    [
      'now, without a schedule',
      { expiresAt: NOW },
    ],
    [
      'before now, without a schedule',
      { expiresAt: later(-1) },
    ],
    [
      'the schedule',
      {
        scheduledAt: later(60),
        expiresAt: later(60),
      },
    ],
    [
      'before the schedule, though after now',
      {
        scheduledAt: later(60),
        expiresAt: later(30),
      },
    ],
  ])('refuses an expiry at or before %s, naming expiresAt', (
    _case,
    override,
  ) => {
    expect(() => Message.create(
      {
        ...smsDraft,
        ...override,
      },
      NOW,
    )).toThrow(new InvalidExpiryError('expiresAt must be after the time the message is due, its scheduledAt or now'));
  });

  it('refuses an expiry that is not a valid date', () => {
    expect(() => Message.create(
      {
        ...smsDraft,
        expiresAt: new Date('not a date'),
      },
      NOW,
    )).toThrow(new InvalidExpiryError('expiresAt is not a valid date'));
  });
});

describe('Message.create with webhook ids', () => {
  const idsOf = (count: number): string[] => Array.from(
    { length: count },
    (
      _item,
      index,
    ) => `wh_${index}`,
  );

  const createWith = (webhookIds: readonly string[] | undefined): Message => Message.create(
    webhookIds === undefined ? smsDraft : {
      ...smsDraft,
      webhookIds,
    },
    NOW,
  );

  it('is null when the draft names no webhook', () => {
    expect(createWith(undefined).webhookIds).toBeNull();
  });

  it('keeps 1 to 10 ids, in the order given, frozen', () => {
    expect(createWith(['wh_1']).webhookIds).toEqual(['wh_1']);

    const message = createWith([
      'wh_b',
      'wh_a',
    ]);

    expect(message.webhookIds).toEqual([
      'wh_b',
      'wh_a',
    ]);

    expect(Object.isFrozen(message.webhookIds)).toBe(true);
    expect(createWith(idsOf(10)).webhookIds).toHaveLength(10);
  });

  it('does not share the array the draft gave', () => {
    const ids = ['wh_1'];
    const message = createWith(ids);

    ids.push('wh_2');

    expect(message.webhookIds).toEqual(['wh_1']);
  });

  it.each([
    [
      'an empty list',
      [],
    ],
    [
      '11 ids',
      idsOf(11),
    ],
    [
      'a repeated id',
      [
        'wh_1',
        'wh_2',
        'wh_1',
      ],
    ],
    [
      'an empty id',
      [''],
    ],
    [
      'an id with surrounding whitespace',
      [' wh_1'],
    ],
    [
      'an id over the maximum length',
      ['a'.repeat(IDENTIFIER_MAX_LENGTH + 1)],
    ],
  ])('refuses %s', (
    _case,
    webhookIds,
  ) => {
    expect(() => createWith(webhookIds)).toThrow(InvalidMessageError);
  });

  it('allows as many ids as an account may have webhooks', () => {
    expect(MESSAGE_WEBHOOK_IDS_MAX).toBe(WEBHOOKS_PER_ACCOUNT_MAX);
  });
});

describe('the delivery state machine', () => {
  it('walks the happy path and records every event', () => {
    const message = Message.create(
      smsDraft,
      NOW,
    );

    message.enqueue(later(1));

    message.startAttempt(
      later(2),
      'sms-a',
    );

    message.markSent(
      later(3),
      'sms-a_1',
    );

    message.markDelivered(later(4));

    expect(message.status).toBe('delivered');

    expect(message.events).toEqual([
      {
        type: 'accepted',
        at: NOW,
        attempt: null,
        provider: null,
        reason: null,
      },
      {
        type: 'queued',
        at: later(1),
        attempt: null,
        provider: null,
        reason: null,
      },
      {
        type: 'sending',
        at: later(2),
        attempt: 1,
        provider: 'sms-a',
        reason: null,
      },
      {
        type: 'sent',
        at: later(3),
        attempt: 1,
        provider: 'sms-a',
        reason: null,
      },
      {
        type: 'delivered',
        at: later(4),
        attempt: 1,
        provider: 'sms-a',
        reason: null,
      },
    ]);
  });

  it('puts a message back in the queue after a failed attempt, and counts the next one', () => {
    const message = messageIn('sending');

    message.enqueue(
      later(3),
      'timeout',
    );

    message.startAttempt(
      later(10),
      'sms-b',
    );

    expect(message.attempts).toBe(2);
    expect(message.lastProvider).toBe('sms-b');

    expect(message.events.slice(-2)).toEqual([
      {
        type: 'queued',
        at: later(3),
        attempt: 1,
        provider: 'sms-a',
        reason: 'timeout',
      },
      {
        type: 'sending',
        at: later(10),
        attempt: 2,
        provider: 'sms-b',
        reason: null,
      },
    ]);
  });

  it('rejects an accepted message with a reason', () => {
    const message = messageIn('rejected');

    expect(message.status).toBe('rejected');

    expect(message.events.at(-1)).toMatchObject({
      type: 'rejected',
      reason: 'opt-out',
    });
  });

  it.each([
    'queued',
    'sending',
    'sent',
  ] as const)('fails a message that is %s', (status) => {
    const message = messageIn(status);

    message.fail(
      later(9),
      'permanent_error',
    );

    expect(message.status).toBe('failed');

    expect(message.events.at(-1)).toMatchObject({
      type: 'failed',
      at: later(9),
      reason: 'permanent_error',
    });
  });

  it('hands out a copy of the events', () => {
    const message = Message.create(
      smsDraft,
      NOW,
    );

    (message.events as unknown[]).push('tampered');

    expect(message.events).toHaveLength(1);
  });

  /** The method that moves a message into each status; nothing moves a message back to `accepted`. */
  const moves: Record<Exclude<MessageStatus, 'accepted'>, (message: Message) => void> = {
    queued: (message) => {
      message.enqueue(later(9));
    },
    sending: (message) => {
      message.startAttempt(
        later(9),
        'sms-z',
      );
    },
    sent: (message) => {
      message.markSent(
        later(9),
        'sms-z_1',
      );
    },
    delivered: (message) => {
      message.markDelivered(later(9));
    },
    failed: (message) => {
      message.fail(
        later(9),
        'reason',
      );
    },
    rejected: (message) => {
      message.reject(
        later(9),
        'reason',
      );
    },
  };

  const allowed: Record<MessageStatus, readonly MessageStatus[]> = {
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

  const statuses = Object.keys(allowed) as MessageStatus[];

  const illegalMoves = statuses.flatMap((from) => statuses
    .filter((to): to is Exclude<MessageStatus, 'accepted'> => to !== 'accepted')
    .filter((to) => !allowed[from].includes(to))
    .map((to) => [
      from,
      to,
    ] as const));

  it.each(illegalMoves)('refuses to move from %s to %s, and changes nothing', (
    from,
    to,
  ) => {
    const message = messageIn(from);
    const before = message.events;
    const attempts = message.attempts;

    expect(() => {
      moves[to](message);
    }).toThrow(IllegalTransitionError);

    expect(() => {
      moves[to](message);
    }).toThrow(`a message cannot move from ${from} to ${to}`);

    expect(message.status).toBe(from);
    expect(message.events).toEqual(before);
    expect(message.attempts).toBe(attempts);
  });

  it('names both statuses and the code on the error', () => {
    const message = messageIn('delivered');

    expect(() => {
      message.fail(
        later(9),
        'late',
      );
    }).toThrow(expect.objectContaining({
      code: 'illegal_transition',
      from: 'delivered',
      to: 'failed',
    }));
  });
});

describe('Message.markSent', () => {
  it('stores the provider message id, which is null until then', () => {
    const message = messageIn('sending');

    expect(message.providerMessageId).toBeNull();

    message.markSent(
      later(3),
      'sms-a_42',
    );

    expect(message.status).toBe('sent');
    expect(message.providerMessageId).toBe('sms-a_42');
  });

  it('takes an id of the longest length', () => {
    const message = messageIn('sending');
    const longest = 'x'.repeat(PROVIDER_MESSAGE_ID_MAX_LENGTH);

    message.markSent(
      later(3),
      longest,
    );

    expect(message.providerMessageId).toBe(longest);
  });

  it.each([
    [
      'empty',
      '',
    ],
    [
      'too long',
      'x'.repeat(PROVIDER_MESSAGE_ID_MAX_LENGTH + 1),
    ],
    [
      'whitespace-padded',
      ' sms-a_1 ',
    ],
  ])('refuses an id that is %s, and leaves the message sending', (
    _case,
    providerMessageId,
  ) => {
    const message = messageIn('sending');
    const before = message.events;

    expect(() => {
      message.markSent(
        later(3),
        providerMessageId,
      );
    }).toThrow(InvalidMessageError);

    expect(message.status).toBe('sending');
    expect(message.providerMessageId).toBeNull();
    expect(message.events).toEqual(before);
  });

  it('keeps no id when the move is illegal', () => {
    const message = messageIn('queued');

    expect(() => {
      message.markSent(
        later(3),
        'sms-a_1',
      );
    }).toThrow(IllegalTransitionError);

    expect(message.providerMessageId).toBeNull();
  });
});

describe('Message.restore', () => {
  /** The stored form of an SMS that is `sending` its second attempt through `sms_backup`. */
  const snapshot = {
    id: 'msg_1',
    accountId: 'acct_1',
    channel: 'sms',
    recipient: '+5511987654321',
    content: Message.create(
      smsDraft,
      NOW,
    ).content,
    scheduledAt: later(60),
    expiresAt: null,
    metadata: { orderId: 'A-1' },
    acceptedAt: NOW,
    status: 'sending',
    attempts: 2,
    lastProvider: 'sms_backup',
    providerMessageId: null,
    webhookIds: null,
  } as const;

  it('rebuilds the message with its status, attempts and last provider, and no events', () => {
    const message = Message.restore(snapshot);

    expect(message).toMatchObject({
      id: 'msg_1',
      accountId: 'acct_1',
      channel: 'sms',
      scheduledAt: later(60),
      metadata: { orderId: 'A-1' },
      acceptedAt: NOW,
      status: 'sending',
      attempts: 2,
      lastProvider: 'sms_backup',
      events: [],
    });

    expect(message.recipient).toEqual(PhoneNumber.parse('+5511987654321'));
    expect(message.webhookIds).toBeNull();
  });

  it('keeps the stored expiry as it is, without checking it again', () => {
    expect(Message.restore({
      ...snapshot,
      expiresAt: later(30),
    }).expiresAt).toEqual(later(30));
  });

  it('keeps the stored webhook ids, in a frozen copy', () => {
    const webhookIds = [
      'wh_b',
      'wh_a',
    ];

    const message = Message.restore({
      ...snapshot,
      webhookIds,
    });

    webhookIds.push('wh_c');

    expect(message.webhookIds).toEqual([
      'wh_b',
      'wh_a',
    ]);

    expect(Object.isFrozen(message.webhookIds)).toBe(true);
  });

  it('keeps guarding the state machine, and records only the moves after the restore', () => {
    const message = Message.restore(snapshot);

    expect(() => {
      message.startAttempt(
        later(2),
        'sms_primary',
      );
    }).toThrow(IllegalTransitionError);

    message.markSent(
      later(3),
      'sms_backup_7',
    );

    expect(message.events).toEqual([
      {
        type: 'sent',
        at: later(3),
        attempt: 2,
        provider: 'sms_backup',
        reason: null,
      },
    ]);

    expect(() => {
      Message.restore({
        ...snapshot,
        status: 'failed',
      }).enqueue(later(4));
    }).toThrow(IllegalTransitionError);
  });

  it('keeps the provider message id of a sent message', () => {
    expect(Message.restore({
      ...snapshot,
      status: 'sent',
      providerMessageId: 'sms_backup_7',
    }).providerMessageId).toBe('sms_backup_7');
  });

  it.each([
    -1,
    1.5,
  ])('refuses %s attempts', (attempts) => {
    expect(() => Message.restore({
      ...snapshot,
      attempts,
    })).toThrow(InvalidMessageError);
  });

  it('refuses a recipient that does not parse for the channel', () => {
    expect(() => Message.restore({
      ...snapshot,
      recipient: 'not a phone',
    })).toThrow(InvalidRecipientError);
  });
});
