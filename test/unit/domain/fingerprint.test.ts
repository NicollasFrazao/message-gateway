import { describe, expect, it } from 'vitest';
import { batchFingerprint, messageFingerprint } from '../../../src/domain/fingerprint.js';
import { Message, type MessageDraft } from '../../../src/domain/message.js';

const NOW = new Date('2026-12-06T10:00:00.000Z');

const smsDraft: MessageDraft = {
  id: 'msg_1',
  accountId: 'acct_1',
  channel: 'sms',
  recipient: '+5511987654321',
  content: { text: 'Your code is 123456' },
  scheduledAt: new Date('2026-12-06T12:00:00.000Z'),
  metadata: {
    campaign: 'otp',
    locale: 'pt-BR',
  },
};

const pushDraft: MessageDraft = {
  id: 'msg_2',
  accountId: 'acct_1',
  channel: 'push',
  recipient: 'a'.repeat(64),
  content: {
    title: 'Hi',
    body: 'Hello',
    data: {
      screen: 'inbox',
      id: '42',
    },
  },
};

/** The push draft's fingerprint, computed before expires_at was accepted. */
const PUSH_FINGERPRINT = 'f03fcb6855cbbe17eaff786990dd6630';

const fingerprintOf = (draft: MessageDraft): string => messageFingerprint(Message.create(
  draft,
  NOW,
));

describe('messageFingerprint', () => {
  it('is 32 hexadecimal digits, and the same every time', () => {
    const fingerprint = fingerprintOf(smsDraft);

    expect(fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(fingerprintOf(smsDraft)).toBe(fingerprint);
  });

  it('ignores the message id and the account', () => {
    expect(fingerprintOf({
      ...smsDraft,
      id: 'msg_9',
      accountId: 'acct_9',
    })).toBe(fingerprintOf(smsDraft));
  });

  it('is equal for metadata and data written in another key order', () => {
    expect(fingerprintOf({
      ...smsDraft,
      metadata: {
        locale: 'pt-BR',
        campaign: 'otp',
      },
    })).toBe(fingerprintOf(smsDraft));

    expect(fingerprintOf({
      ...pushDraft,
      content: {
        title: 'Hi',
        body: 'Hello',
        data: {
          id: '42',
          screen: 'inbox',
        },
      },
    })).toBe(fingerprintOf(pushDraft));
  });

  it('is equal for a phone number written with separators', () => {
    expect(fingerprintOf({
      ...smsDraft,
      recipient: '+55 (11) 98765-4321',
    })).toBe(fingerprintOf(smsDraft));
  });

  it('is equal for an e-mail domain in another case', () => {
    const email: MessageDraft = {
      id: 'msg_3',
      accountId: 'acct_1',
      channel: 'email',
      recipient: 'ana@example.com',
      content: {
        subject: 'Hi',
        text: 'Hello',
      },
    };

    expect(fingerprintOf({
      ...email,
      recipient: ' ana@EXAMPLE.com ',
    })).toBe(fingerprintOf(email));

    expect(fingerprintOf({
      ...email,
      content: {
        subject: 'Hi',
        text: 'Hello',
        html: '<p>Hello</p>',
      },
    }))
      .not.toBe(fingerprintOf(email));
  });

  it.each([
    [
      'another recipient',
      { recipient: '+5511987654322' },
    ],
    [
      'another text',
      { content: { text: 'Your code is 654321' } },
    ],
    [
      'another schedule',
      { scheduledAt: new Date('2026-12-06T12:00:00.001Z') },
    ],
    [
      'no schedule',
      { scheduledAt: undefined },
    ],
    [
      'another metadata value',
      {
        metadata: {
          campaign: 'otp',
          locale: 'en-US',
        },
      },
    ],
    [
      'one metadata key fewer',
      { metadata: { campaign: 'otp' } },
    ],
  ])('differs for %s', (
    _case,
    override,
  ) => {
    const {
      scheduledAt,
      ...rest
    } = {
      ...smsDraft,
      ...override,
    };

    const draft: MessageDraft = scheduledAt === undefined ? rest : {
      ...rest,
      scheduledAt,
    };

    expect(fingerprintOf(draft)).not.toBe(fingerprintOf(smsDraft));
  });

  it('differs for another push body', () => {
    expect(fingerprintOf(pushDraft)).not.toBe(fingerprintOf({
      ...pushDraft,
      content: {
        title: 'Hi',
        body: 'Hello!',
      },
    }));
  });

  it('does not run fields together', () => {
    const first = fingerprintOf({
      ...smsDraft,
      metadata: { ab: 'c' },
    });

    const second = fingerprintOf({
      ...smsDraft,
      metadata: { aa: 'bc' },
    });

    expect(first).not.toBe(second);
  });

  it('hashes a message without webhook ids as it did before they existed', () => {
    // Computed before webhook ids were added: keys stored then must keep matching.
    expect(fingerprintOf(smsDraft)).toBe('d35c0383de5e9ec00051d127f65419f6');
  });

  it('differs when webhook ids are named, and with their order', () => {
    const named = fingerprintOf({
      ...smsDraft,
      webhookIds: [
        'wh_a',
        'wh_b',
      ],
    });

    const reordered = fingerprintOf({
      ...smsDraft,
      webhookIds: [
        'wh_b',
        'wh_a',
      ],
    });

    expect(named).not.toBe(fingerprintOf(smsDraft));
    expect(reordered).not.toBe(named);

    expect(fingerprintOf({
      ...smsDraft,
      webhookIds: [
        'wh_a',
        'wh_b',
      ],
    })).toBe(named);
  });

  it('hashes a message without an expiry as it did before expiries existed', () => {
    // Computed before expires_at was accepted: keys stored then must keep matching.
    expect(fingerprintOf(smsDraft)).toBe('d35c0383de5e9ec00051d127f65419f6');
    expect(fingerprintOf(pushDraft)).toBe(PUSH_FINGERPRINT);
  });

  it('differs when an expiry is named, and with its value', () => {
    const expiring = fingerprintOf({
      ...smsDraft,
      expiresAt: new Date('2026-12-06T13:00:00.000Z'),
    });

    expect(expiring).not.toBe(fingerprintOf(smsDraft));

    expect(fingerprintOf({
      ...smsDraft,
      expiresAt: new Date('2026-12-06T14:00:00.000Z'),
    })).not.toBe(expiring);

    expect(fingerprintOf({
      ...smsDraft,
      expiresAt: new Date('2026-12-06T10:00:00.000-03:00'),
    })).toBe(expiring);
  });
});

describe('batchFingerprint', () => {
  const SCHEDULED_AT = new Date('2026-12-08T10:00:00.000Z');

  const SMS_ITEM = {
    submission: {
      channel: 'sms' as const,
      recipient: '+5511987654321',
      content: { text: 'Hi' },
      scheduledAt: SCHEDULED_AT,
      metadata: {
        a: '1',
        b: '2',
      },
    },
    idempotencyKey: 'item-1',
  };

  const PUSH_ITEM = {
    submission: {
      channel: 'push' as const,
      recipient: 'd'.repeat(64),
      content: {
        title: 'T',
        body: 'B',
      },
    },
  };

  const ITEMS = [
    SMS_ITEM,
    PUSH_ITEM,
  ];

  it('is the same for the same items, whatever the order of their keys', () => {
    const reordered = [
      {
        idempotencyKey: 'item-1',
        submission: {
          metadata: {
            b: '2',
            a: '1',
          },
          scheduledAt: new Date(SCHEDULED_AT),
          content: { text: 'Hi' },
          recipient: '+5511987654321',
          channel: 'sms' as const,
        },
      },
      PUSH_ITEM,
    ];

    expect(batchFingerprint(reordered)).toBe(batchFingerprint(ITEMS));
    expect(batchFingerprint(ITEMS)).toMatch(/^[0-9a-f]{32}$/u);
  });

  it('changes with the order of the items, an item key or a schedule', () => {
    const fingerprint = batchFingerprint(ITEMS);

    expect(batchFingerprint(ITEMS.toReversed())).not.toBe(fingerprint);

    expect(batchFingerprint([
      {
        ...SMS_ITEM,
        idempotencyKey: 'item-2',
      },
      PUSH_ITEM,
    ])).not.toBe(fingerprint);

    expect(batchFingerprint([
      {
        ...SMS_ITEM,
        submission: {
          ...SMS_ITEM.submission,
          scheduledAt: new Date('2026-12-08T10:00:00.001Z'),
        },
      },
      PUSH_ITEM,
    ])).not.toBe(fingerprint);
  });
});
