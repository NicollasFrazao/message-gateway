import { describe, expect, it } from 'vitest';
import { InvalidWebhookError, InvalidWebhookUrlError } from '../../../src/domain/errors.js';
import { MESSAGE_STATUSES } from '../../../src/domain/message.js';
import {
  SECRET_ROTATION_OVERLAP_MS,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_URL_MAX_LENGTH,
  Webhook,
  normalizeWebhookEvents,
  parseWebhookUrl,
  type WebhookInput,
} from '../../../src/domain/webhook.js';
import { FakeClock } from '../../support/fakes.js';

const PRODUCTION = { allowLocalhost: false };
const DEVELOPMENT = { allowLocalhost: true };
const NOW = new Date('2026-12-10T10:00:00.000Z');
const ONE_MINUTE_MS = 60_000;

/** A valid webhook input, with `overrides` applied. */
function input(overrides: Partial<WebhookInput> = {}): WebhookInput {
  return {
    id: 'wh-1',
    accountId: 'acct-1',
    url: 'https://example.com/hooks',
    events: null,
    secret: 'whsec_first',
    now: NOW,
    allowLocalhost: false,
    ...overrides,
  };
}

describe('WEBHOOK_EVENT_TYPES', () => {
  it('has one event type per message status', () => {
    expect(WEBHOOK_EVENT_TYPES).toEqual(MESSAGE_STATUSES.map((status) => `message.${status}`));
  });
});

describe('parseWebhookUrl', () => {
  it('returns an https URL normalised', () => {
    expect(parseWebhookUrl(
      'HTTPS://Example.COM:443/hooks?a=1',
      PRODUCTION,
    )).toBe('https://example.com/hooks?a=1');
  });

  it.each([
    'http://example.com/hooks',
    'ftp://example.com/hooks',
    'http://localhost:3000/hooks',
    'http://127.0.0.1/hooks',
  ])('refuses %s in production', (url) => {
    expect(() => parseWebhookUrl(
      url,
      PRODUCTION,
    )).toThrow(InvalidWebhookUrlError);
  });

  it('allows http://localhost only when localhost is allowed', () => {
    expect(parseWebhookUrl(
      'http://localhost:3000/hooks',
      DEVELOPMENT,
    )).toBe('http://localhost:3000/hooks');
  });

  it.each([
    'http://example.com/hooks',
    'http://127.0.0.1/hooks',
    'http://localhost.example.com/hooks',
  ])('refuses %s even when localhost is allowed', (url) => {
    expect(() => parseWebhookUrl(
      url,
      DEVELOPMENT,
    )).toThrow(InvalidWebhookUrlError);
  });

  it.each([
    [
      'a relative URL',
      '/hooks',
    ],
    [
      'something that is not a URL',
      'not a url',
    ],
    [
      'a user name',
      'https://user@example.com/hooks',
    ],
    [
      'a user name and password',
      'https://user:secret@example.com/hooks',
    ],
    [
      'a fragment',
      'https://example.com/hooks#part',
    ],
    [
      'an empty fragment',
      'https://example.com/hooks#',
    ],
  ])('refuses %s', (
    _case,
    url,
  ) => {
    expect(() => parseWebhookUrl(
      url,
      PRODUCTION,
    )).toThrow(InvalidWebhookUrlError);
  });

  it('accepts a URL of the longest length and refuses one character more', () => {
    const base = 'https://example.com/';
    const longest = base + 'a'.repeat(WEBHOOK_URL_MAX_LENGTH - base.length);

    expect(parseWebhookUrl(
      longest,
      PRODUCTION,
    )).toBe(longest);

    expect(() => parseWebhookUrl(
      `${longest}a`,
      PRODUCTION,
    )).toThrow(InvalidWebhookUrlError);
  });

  it('refuses a URL that only grows past the limit once normalised', () => {
    const base = 'https://example.com/';
    // Each é is one character as written and six once percent-encoded.
    const raw = `${base}${'é'.repeat(400)}`;

    expect(raw.length).toBeLessThan(WEBHOOK_URL_MAX_LENGTH);

    expect(() => parseWebhookUrl(
      raw,
      PRODUCTION,
    )).toThrow(InvalidWebhookUrlError);
  });
});

describe('normalizeWebhookEvents', () => {
  it('keeps null, meaning every event type', () => {
    expect(normalizeWebhookEvents(null)).toBeNull();
  });

  it('removes duplicates and sorts', () => {
    expect(normalizeWebhookEvents([
      'message.sent',
      'message.delivered',
      'message.sent',
    ])).toEqual([
      'message.delivered',
      'message.sent',
    ]);
  });

  it('refuses an empty list', () => {
    expect(() => normalizeWebhookEvents([])).toThrow(InvalidWebhookError);
  });

  it('refuses an unknown event type', () => {
    expect(() => normalizeWebhookEvents([
      'message.sent',
      'message.opened',
    ])).toThrow(/unknown event type message.opened/);
  });
});

describe('Webhook.create', () => {
  it('creates an enabled webhook at version 1 with its URL and events normalised', () => {
    const webhook = Webhook.create(input({
      url: 'https://EXAMPLE.com/hooks',
      events: [
        'message.failed',
        'message.delivered',
      ],
    }));

    expect(webhook).toMatchObject({
      id: 'wh-1',
      accountId: 'acct-1',
      url: 'https://example.com/hooks',
      events: [
        'message.delivered',
        'message.failed',
      ],
      enabled: true,
      secret: 'whsec_first',
      previousSecret: null,
      previousSecretExpiresAt: null,
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
  });

  it('creates a disabled webhook when asked', () => {
    expect(Webhook.create(input({ enabled: false })).enabled).toBe(false);
  });

  it('takes http://localhost only when localhost is allowed', () => {
    expect(() => Webhook.create(input({ url: 'http://localhost/hooks' }))).toThrow(InvalidWebhookUrlError);

    expect(Webhook.create(input({
      url: 'http://localhost/hooks',
      allowLocalhost: true,
    })).url).toBe('http://localhost/hooks');
  });

  it.each([
    [
      'an empty id',
      { id: '' },
    ],
    [
      'an id of 129 characters',
      { id: 'w'.repeat(129) },
    ],
    [
      'an account id with surrounding whitespace',
      { accountId: ' acct-1' },
    ],
    [
      'an empty secret',
      { secret: '' },
    ],
    [
      'an invalid date',
      { now: new Date(Number.NaN) },
    ],
    [
      'an empty events list',
      { events: [] },
    ],
  ])('refuses %s', (
    _case,
    overrides,
  ) => {
    expect(() => Webhook.create(input(overrides))).toThrow(InvalidWebhookError);
  });
});

describe('Webhook.restore', () => {
  const stored = Webhook.create(input()).rotateSecret(
    'whsec_second',
    NOW,
  );

  it('rebuilds a stored webhook as it was', () => {
    expect(Webhook.restore(stored.toSnapshot())).toEqual(stored);
  });

  it('keeps a stored http://localhost URL', () => {
    expect(Webhook.restore({
      ...stored.toSnapshot(),
      url: 'http://localhost/hooks',
    }).url).toBe('http://localhost/hooks');
  });

  it.each([
    [
      'a previous secret without its expiry',
      { previousSecretExpiresAt: null },
    ],
    [
      'an expiry without a previous secret',
      { previousSecret: null },
    ],
    [
      'version 0',
      { version: 0 },
    ],
    [
      'a fractional version',
      { version: 1.5 },
    ],
    [
      'an empty url',
      { url: '' },
    ],
    [
      'a url longer than the limit',
      { url: `https://example.com/${'a'.repeat(WEBHOOK_URL_MAX_LENGTH)}` },
    ],
    [
      'an invalid updatedAt',
      { updatedAt: new Date(Number.NaN) },
    ],
  ])('refuses %s', (
    _case,
    overrides,
  ) => {
    expect(() => Webhook.restore({
      ...stored.toSnapshot(),
      ...overrides,
    })).toThrow(InvalidWebhookError);
  });
});

describe('Webhook.withChanges', () => {
  const webhook = Webhook.create(input({ events: ['message.sent'] }));
  const later = new Date(NOW.getTime() + ONE_MINUTE_MS);

  it('applies the changes with the next version and the time of the change', () => {
    const result = webhook.withChanges(
      {
        url: 'https://example.org/new',
        events: null,
        enabled: false,
      },
      later,
      PRODUCTION,
    );

    expect(result.changed).toBe(true);

    expect(result.webhook).toMatchObject({
      url: 'https://example.org/new',
      events: null,
      enabled: false,
      secret: 'whsec_first',
      version: 2,
      createdAt: NOW,
      updatedAt: later,
    });
  });

  it.each([
    [
      'no field',
      {},
    ],
    [
      'the same values',
      {
        url: 'https://EXAMPLE.com/hooks',
        events: [
          'message.sent',
          'message.sent',
        ],
        enabled: true,
      },
    ],
  ])('returns the same webhook when %s changes', (
    _case,
    changes,
  ) => {
    expect(webhook.withChanges(
      changes,
      later,
      PRODUCTION,
    )).toEqual({
      webhook,
      changed: false,
    });
  });

  it('sees a change from every event type to a list, and between lists', () => {
    const everyEvent = Webhook.create(input());

    expect(everyEvent.withChanges(
      { events: ['message.sent'] },
      later,
      PRODUCTION,
    ).changed).toBe(true);

    expect(webhook.withChanges(
      { events: ['message.failed'] },
      later,
      PRODUCTION,
    ).changed).toBe(true);

    expect(webhook.withChanges(
      {
        events: [
          'message.sent',
          'message.failed',
        ],
      },
      later,
      PRODUCTION,
    ).changed).toBe(true);
  });

  it('checks a new URL with the rules it is given', () => {
    expect(() => webhook.withChanges(
      { url: 'http://localhost/hooks' },
      later,
      PRODUCTION,
    )).toThrow(InvalidWebhookUrlError);

    expect(webhook.withChanges(
      { url: 'http://localhost/hooks' },
      later,
      DEVELOPMENT,
    ).webhook.url).toBe('http://localhost/hooks');
  });
});

describe('secret rotation', () => {
  it('keeps the replaced secret valid for 24 hours, and only the new one after', () => {
    const clock = new FakeClock(NOW);

    const rotated = Webhook.create(input()).rotateSecret(
      'whsec_second',
      clock.now(),
    );

    expect(rotated).toMatchObject({
      secret: 'whsec_second',
      previousSecret: 'whsec_first',
      previousSecretExpiresAt: new Date(NOW.getTime() + SECRET_ROTATION_OVERLAP_MS),
      version: 2,
      updatedAt: NOW,
    });

    expect(SECRET_ROTATION_OVERLAP_MS).toBe(24 * 60 * ONE_MINUTE_MS);

    expect(rotated.secretsAt(clock.now())).toEqual([
      'whsec_second',
      'whsec_first',
    ]);

    clock.advance(SECRET_ROTATION_OVERLAP_MS - ONE_MINUTE_MS);

    expect(rotated.secretsAt(clock.now())).toEqual([
      'whsec_second',
      'whsec_first',
    ]);

    clock.advance(ONE_MINUTE_MS);

    expect(rotated.secretsAt(clock.now())).toEqual(['whsec_second']);
  });

  it('drops the oldest secret on a second rotation, even within the overlap', () => {
    const clock = new FakeClock(NOW);

    const once = Webhook.create(input()).rotateSecret(
      'whsec_second',
      clock.now(),
    );

    clock.advance(ONE_MINUTE_MS);

    const twice = once.rotateSecret(
      'whsec_third',
      clock.now(),
    );

    expect(twice).toMatchObject({
      secret: 'whsec_third',
      previousSecret: 'whsec_second',
      previousSecretExpiresAt: new Date(clock.now().getTime() + SECRET_ROTATION_OVERLAP_MS),
      version: 3,
    });

    expect(twice.secretsAt(clock.now())).toEqual([
      'whsec_third',
      'whsec_second',
    ]);
  });

  it('gives only the secret of a webhook never rotated', () => {
    expect(Webhook.create(input()).secretsAt(NOW)).toEqual(['whsec_first']);
  });

  it('refuses an empty new secret', () => {
    expect(() => Webhook.create(input()).rotateSecret(
      '',
      NOW,
    )).toThrow(InvalidWebhookError);
  });
});
