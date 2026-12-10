import { describe, expect, it } from 'vitest';
import type { WebhookDestinationVerdict, WebhookRepository } from '../../../src/application/ports.js';
import {
  createWebhook,
  deleteWebhook,
  getWebhook,
  listWebhooks,
  rotateWebhookSecret,
  updateWebhook,
  webhookUseCases,
  type WebhookDependencies,
} from '../../../src/application/webhooks.js';
import { InvalidWebhookError, InvalidWebhookUrlError } from '../../../src/domain/errors.js';
import { fakeDestinationGuard, FakeClock, predictableKeys, sequentialIds } from '../../support/fakes.js';
import { InMemoryWebhookRepository } from '../../support/in-memory-repositories.js';

const ACCOUNT = 'acct_1';
const OTHER_ACCOUNT = 'acct_2';
const URL_A = 'https://hooks.example.com/a';

function setup(
  verdicts: Record<string, WebhookDestinationVerdict> = {},
  webhooks: WebhookRepository = new InMemoryWebhookRepository(),
) {
  const clock = new FakeClock(new Date('2026-12-10T10:00:00.000Z'));

  const dependencies: WebhookDependencies = {
    webhooks,
    guard: fakeDestinationGuard(verdicts),
    clock,
    ids: sequentialIds('wh'),
    keys: predictableKeys(),
    urlRules: { allowLocalhost: false },
  };

  return {
    clock,
    dependencies,
    useCases: webhookUseCases(dependencies),
  };
}

async function created(
  dependencies: WebhookDependencies,
  accountId = ACCOUNT,
) {
  return createWebhook(
    dependencies,
    {
      accountId,
      url: URL_A,
      events: null,
    },
  );
}

/** A repository whose writes always lose the race, as if another request changed the webhook first. */
function racingRepository(onLost: 'deleted' | 'changed'): InMemoryWebhookRepository {
  const repository = new InMemoryWebhookRepository();
  let lost = false;

  repository.update = () => {
    lost = true;

    return Promise.resolve(false);
  };

  repository.delete = () => {
    lost = true;

    return Promise.resolve(false);
  };

  const findById = repository.findById.bind(repository);

  repository.findById = async (
    accountId,
    id,
  ) => (lost && onLost === 'deleted'
    ? null
    : findById(
        accountId,
        id,
      ));

  return repository;
}

describe('createWebhook', () => {
  it('stores a webhook at version 1 and answers it with a new prefixed secret', async () => {
    const { dependencies } = setup();

    const revealed = await createWebhook(
      dependencies,
      {
        accountId: ACCOUNT,
        url: 'https://Hooks.Example.com/a',
        events: [
          'message.failed',
          'message.delivered',
        ],
      },
    );

    expect(revealed.secret).toMatch(/^whsec_/u);
    expect(revealed.webhook.secret).toBe(revealed.secret);

    expect(revealed.webhook).toMatchObject({
      id: 'wh-1',
      url: 'https://hooks.example.com/a',
      events: [
        'message.delivered',
        'message.failed',
      ],
      enabled: true,
      version: 1,
    });

    await expect(getWebhook(
      dependencies.webhooks,
      ACCOUNT,
      'wh-1',
    )).resolves.toBe(revealed.webhook);
  });

  it('keeps enabled false when asked', async () => {
    const { dependencies } = setup();

    const revealed = await createWebhook(
      dependencies,
      {
        accountId: ACCOUNT,
        url: URL_A,
        events: null,
        enabled: false,
      },
    );

    expect(revealed.webhook.enabled).toBe(false);
  });

  it.each([
    'blocked',
    'unresolvable',
  ] as const)('refuses a url the guard finds %s with webhook_url_not_allowed, storing nothing', async (verdict) => {
    const { dependencies } = setup({ 'hooks.example.com': verdict });

    await expect(created(dependencies)).rejects.toMatchObject({ code: 'webhook_url_not_allowed' });

    await expect(listWebhooks(
      dependencies.webhooks,
      {
        accountId: ACCOUNT,
        limit: 10,
      },
    )).resolves.toMatchObject({ webhooks: [] });
  });

  it('refuses a url the domain rules refuse before asking the guard', async () => {
    const { dependencies } = setup();

    await expect(createWebhook(
      dependencies,
      {
        accountId: ACCOUNT,
        url: 'http://hooks.example.com/a',
        events: null,
      },
    )).rejects.toBeInstanceOf(InvalidWebhookUrlError);
  });

  it('refuses the eleventh webhook of an account with webhook_limit_reached, but not another account\'s first', async () => {
    const { dependencies } = setup();

    for (let index = 0; index < 10; index += 1) {
      await created(dependencies);
    }

    await expect(created(dependencies)).rejects.toMatchObject({ code: 'webhook_limit_reached' });

    await expect(created(
      dependencies,
      OTHER_ACCOUNT,
    )).resolves.toBeDefined();
  });
});

describe('getWebhook', () => {
  it('answers not_found for an unknown id and for another account\'s webhook', async () => {
    const { dependencies } = setup();
    const { webhook } = await created(dependencies);

    await expect(getWebhook(
      dependencies.webhooks,
      ACCOUNT,
      'missing',
    )).rejects.toMatchObject({ code: 'not_found' });

    await expect(getWebhook(
      dependencies.webhooks,
      OTHER_ACCOUNT,
      webhook.id,
    )).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('listWebhooks', () => {
  it('pages through the account\'s webhooks, oldest first, with a cursor only when more follow', async () => {
    const {
      dependencies,
      clock,
    } = setup();

    for (let index = 0; index < 3; index += 1) {
      await created(dependencies);
      clock.advance(1000);
    }

    await created(
      dependencies,
      OTHER_ACCOUNT,
    );

    const first = await listWebhooks(
      dependencies.webhooks,
      {
        accountId: ACCOUNT,
        limit: 2,
      },
    );

    expect(first.webhooks.map((webhook) => webhook.id)).toEqual([
      'wh-1',
      'wh-2',
    ]);

    expect(first.next).not.toBeNull();

    const second = await listWebhooks(
      dependencies.webhooks,
      {
        accountId: ACCOUNT,
        limit: 2,
        ...(first.next === null ? {} : { after: first.next }),
      },
    );

    expect(second.webhooks.map((webhook) => webhook.id)).toEqual(['wh-3']);
    expect(second.next).toBeNull();
  });
});

describe('updateWebhook', () => {
  it('changes the fields asked for at the expected version and moves to the next one', async () => {
    const {
      dependencies,
      clock,
    } = setup();

    const { webhook } = await created(dependencies);
    clock.advance(1000);

    const updated = await updateWebhook(
      dependencies,
      {
        accountId: ACCOUNT,
        id: webhook.id,
        changes: {
          enabled: false,
          events: ['message.delivered'],
        },
        expected: [1],
      },
    );

    expect(updated).toMatchObject({
      enabled: false,
      events: ['message.delivered'],
      version: 2,
      updatedAt: new Date('2026-12-10T10:00:01.000Z'),
    });

    await expect(getWebhook(
      dependencies.webhooks,
      ACCOUNT,
      webhook.id,
    )).resolves.toBe(updated);
  });

  it('writes nothing and keeps the version when nothing differs', async () => {
    const { dependencies } = setup();
    const { webhook } = await created(dependencies);

    const updated = await updateWebhook(
      dependencies,
      {
        accountId: ACCOUNT,
        id: webhook.id,
        changes: { url: URL_A },
        expected: 'any',
      },
    );

    expect(updated).toBe(webhook);
  });

  it('answers precondition_failed when the webhook has another version, or no version matches', async () => {
    const { dependencies } = setup();
    const { webhook } = await created(dependencies);

    for (const expected of [
      [2],
      [],
    ]) {
      await expect(updateWebhook(
        dependencies,
        {
          accountId: ACCOUNT,
          id: webhook.id,
          changes: { enabled: false },
          expected,
        },
      )).rejects.toMatchObject({ code: 'precondition_failed' });
    }
  });

  it('answers not_found for another account\'s webhook', async () => {
    const { dependencies } = setup();
    const { webhook } = await created(dependencies);

    await expect(updateWebhook(
      dependencies,
      {
        accountId: OTHER_ACCOUNT,
        id: webhook.id,
        changes: { enabled: false },
        expected: 'any',
      },
    )).rejects.toMatchObject({ code: 'not_found' });
  });

  it('asks the guard about a new url and refuses a blocked one', async () => {
    const { dependencies } = setup({ 'internal.example.com': 'blocked' });
    const { webhook } = await created(dependencies);

    await expect(updateWebhook(
      dependencies,
      {
        accountId: ACCOUNT,
        id: webhook.id,
        changes: { url: 'https://internal.example.com/hook' },
        expected: 'any',
      },
    )).rejects.toMatchObject({ code: 'webhook_url_not_allowed' });

    await expect(getWebhook(
      dependencies.webhooks,
      ACCOUNT,
      webhook.id,
    )).resolves.toMatchObject({
      url: URL_A,
      version: 1,
    });
  });

  it('refuses invalid events with the domain error', async () => {
    const { dependencies } = setup();
    const { webhook } = await created(dependencies);

    await expect(updateWebhook(
      dependencies,
      {
        accountId: ACCOUNT,
        id: webhook.id,
        changes: { events: ['message.exploded'] },
        expected: 'any',
      },
    )).rejects.toBeInstanceOf(InvalidWebhookError);
  });

  it.each([
    [
      'deleted',
      'not_found',
    ],
    [
      'changed',
      'precondition_failed',
    ],
  ] as const)('answers a write lost to a webhook %s meanwhile with %s', async (
    onLost,
    code,
  ) => {
    const { dependencies } = setup(
      {},
      racingRepository(onLost),
    );

    const { webhook } = await created(dependencies);

    await expect(updateWebhook(
      dependencies,
      {
        accountId: ACCOUNT,
        id: webhook.id,
        changes: { enabled: false },
        expected: 'any',
      },
    )).rejects.toMatchObject({ code });
  });
});

describe('deleteWebhook', () => {
  it('deletes the webhook, which is then not found and frees its slot', async () => {
    const { useCases } = setup();

    const { webhook } = await useCases.create({
      accountId: ACCOUNT,
      url: URL_A,
      events: null,
    });

    await useCases.delete({
      accountId: ACCOUNT,
      id: webhook.id,
      expected: [1],
    });

    await expect(useCases.get(
      ACCOUNT,
      webhook.id,
    )).rejects.toMatchObject({ code: 'not_found' });

    await expect(useCases.list({
      accountId: ACCOUNT,
      limit: 10,
    })).resolves.toMatchObject({ webhooks: [] });
  });

  it('answers precondition_failed at another version, and not_found for another account', async () => {
    const { dependencies } = setup();
    const { webhook } = await created(dependencies);

    await expect(deleteWebhook(
      dependencies,
      {
        accountId: ACCOUNT,
        id: webhook.id,
        expected: [5],
      },
    )).rejects.toMatchObject({ code: 'precondition_failed' });

    await expect(deleteWebhook(
      dependencies,
      {
        accountId: OTHER_ACCOUNT,
        id: webhook.id,
        expected: 'any',
      },
    )).rejects.toMatchObject({ code: 'not_found' });
  });

  it('answers not_found when the webhook was deleted meanwhile', async () => {
    const { dependencies } = setup(
      {},
      racingRepository('deleted'),
    );

    const { webhook } = await created(dependencies);

    await expect(deleteWebhook(
      dependencies,
      {
        accountId: ACCOUNT,
        id: webhook.id,
        expected: 'any',
      },
    )).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('rotateWebhookSecret', () => {
  it('answers a new secret and keeps the old one valid for 24 hours', async () => {
    const {
      dependencies,
      clock,
    } = setup();

    const first = await created(dependencies);

    const rotated = await rotateWebhookSecret(
      dependencies,
      {
        accountId: ACCOUNT,
        id: first.webhook.id,
        expected: 'any',
      },
    );

    expect(rotated.secret).toMatch(/^whsec_/u);
    expect(rotated.secret).not.toBe(first.secret);

    expect(rotated.webhook).toMatchObject({
      version: 2,
      previousSecretExpiresAt: new Date('2026-12-11T10:00:00.000Z'),
    });

    expect(rotated.webhook.secretsAt(clock.now())).toEqual([
      rotated.secret,
      first.secret,
    ]);
  });

  it('answers precondition_failed at another version, and when the write is lost', async () => {
    const { dependencies } = setup();
    const { webhook } = await created(dependencies);

    await expect(rotateWebhookSecret(
      dependencies,
      {
        accountId: ACCOUNT,
        id: webhook.id,
        expected: [2],
      },
    )).rejects.toMatchObject({ code: 'precondition_failed' });

    const racing = setup(
      {},
      racingRepository('changed'),
    );

    const raced = await created(racing.dependencies);

    await expect(racing.useCases.rotateSecret({
      accountId: ACCOUNT,
      id: raced.webhook.id,
      expected: 'any',
    })).rejects.toMatchObject({ code: 'precondition_failed' });
  });

  it('answers not_found for another account\'s webhook', async () => {
    const { useCases } = setup();

    const { webhook } = await useCases.create({
      accountId: ACCOUNT,
      url: URL_A,
      events: null,
    });

    await expect(useCases.update({
      accountId: OTHER_ACCOUNT,
      id: webhook.id,
      changes: {},
      expected: 'any',
    })).rejects.toMatchObject({ code: 'not_found' });

    await expect(useCases.rotateSecret({
      accountId: OTHER_ACCOUNT,
      id: webhook.id,
      expected: 'any',
    })).rejects.toMatchObject({ code: 'not_found' });
  });
});
