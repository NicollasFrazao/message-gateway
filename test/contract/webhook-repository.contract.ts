import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { WebhookCursor, WebhookRepository } from '../../src/application/ports.js';
import { WEBHOOKS_PER_ACCOUNT_MAX, Webhook } from '../../src/domain/webhook.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface WebhookRepositoryFixture {
  webhooks: WebhookRepository;
  /** Makes an account the webhooks can belong to, and gives its id. */
  existingAccount: () => Promise<string>;
}

const CREATED_AT = new Date('2026-12-10T10:00:00.000Z');

/** `CREATED_AT` plus some seconds. */
function secondsLater(seconds: number): Date {
  return new Date(CREATED_AT.getTime() + seconds * 1000);
}

/** What a test webhook may set; the rest defaults to a webhook of every event created at {@link CREATED_AT}. */
interface WebhookShape {
  id?: string;
  events?: string[] | null;
  createdAt?: Date;
}

/** A webhook with a fresh id, so suites sharing one database never collide. */
function newWebhook(
  accountId: string,
  shape: WebhookShape = {},
): Webhook {
  return Webhook.create({
    id: shape.id ?? `wh-${randomUUID()}`,
    accountId,
    url: `https://example.com/hooks/${randomUUID()}`,
    events: shape.events ?? null,
    secret: `whsec_${randomUUID()}`,
    now: shape.createdAt ?? CREATED_AT,
    allowLocalhost: false,
  });
}

/** Creates the webhook, checks it was stored, and gives it back. */
async function store(
  webhooks: WebhookRepository,
  webhook: Webhook,
): Promise<Webhook> {
  expect(await webhooks.create(
    webhook,
    WEBHOOKS_PER_ACCOUNT_MAX,
  )).toBe('created');

  return webhook;
}

/** Creates `count` webhooks of the account, one after the other, and gives them in creation order. */
async function createMany(
  webhooks: WebhookRepository,
  accountId: string,
  count: number,
): Promise<Webhook[]> {
  const created: Webhook[] = [];

  for (let index = 0; index < count; index += 1) {
    const webhook = newWebhook(
      accountId,
      { createdAt: secondsLater(index) },
    );

    expect(await webhooks.create(
      webhook,
      WEBHOOKS_PER_ACCOUNT_MAX,
    )).toBe('created');

    created.push(webhook);
  }

  return created;
}

/** The behaviour every {@link WebhookRepository} shares; each adapter's test file runs every case. */
export const webhookRepositoryContract: readonly ContractCase<WebhookRepositoryFixture>[] = [
  {
    name: 'stores a new webhook and finds it with every field',
    check: async ({
      webhooks,
      existingAccount,
    }) => {
      const webhook = newWebhook(
        await existingAccount(),
        {
          events: [
            'message.failed',
            'message.delivered',
          ],
        },
      );

      expect(await webhooks.create(
        webhook,
        WEBHOOKS_PER_ACCOUNT_MAX,
      )).toBe('created');

      expect(await webhooks.findById(
        webhook.accountId,
        webhook.id,
      )).toEqual(webhook);
    },
  },
  {
    name: 'refuses a webhook past the limit, and a deleted webhook frees its slot',
    check: async ({
      webhooks,
      existingAccount,
    }) => {
      const accountId = await existingAccount();

      const first = await store(
        webhooks,
        newWebhook(accountId),
      );

      await createMany(
        webhooks,
        accountId,
        WEBHOOKS_PER_ACCOUNT_MAX - 1,
      );

      const extra = newWebhook(accountId);

      expect(await webhooks.create(
        extra,
        WEBHOOKS_PER_ACCOUNT_MAX,
      )).toBe('limit_reached');

      expect(await webhooks.findById(
        accountId,
        extra.id,
      )).toBeNull();

      expect(await webhooks.delete({
        accountId,
        id: first.id,
        expectedVersion: 1,
        now: secondsLater(60),
      })).toBe(true);

      expect(await webhooks.create(
        extra,
        WEBHOOKS_PER_ACCOUNT_MAX,
      )).toBe('created');
    },
  },
  {
    name: 'never passes the limit under concurrent creates',
    check: async ({
      webhooks,
      existingAccount,
    }) => {
      const accountId = await existingAccount();

      const results = await Promise.all(Array.from(
        { length: 15 },
        async () => webhooks.create(
          newWebhook(accountId),
          WEBHOOKS_PER_ACCOUNT_MAX,
        ),
      ));

      expect(results.filter((result) => result === 'created')).toHaveLength(WEBHOOKS_PER_ACCOUNT_MAX);
      expect(results.filter((result) => result === 'limit_reached')).toHaveLength(5);

      expect(await webhooks.list({
        accountId,
        limit: 100,
      })).toHaveLength(WEBHOOKS_PER_ACCOUNT_MAX);
    },
  },
  {
    name: 'counts the limit per account',
    check: async ({
      webhooks,
      existingAccount,
    }) => {
      await createMany(
        webhooks,
        await existingAccount(),
        WEBHOOKS_PER_ACCOUNT_MAX,
      );

      expect(await webhooks.create(
        newWebhook(await existingAccount()),
        WEBHOOKS_PER_ACCOUNT_MAX,
      )).toBe('created');
    },
  },
  {
    name: 'finds nothing for an unknown id or another account',
    check: async ({
      webhooks,
      existingAccount,
    }) => {
      const webhook = newWebhook(await existingAccount());

      await webhooks.create(
        webhook,
        WEBHOOKS_PER_ACCOUNT_MAX,
      );

      expect(await webhooks.findById(
        webhook.accountId,
        `wh-${randomUUID()}`,
      )).toBeNull();

      expect(await webhooks.findById(
        await existingAccount(),
        webhook.id,
      )).toBeNull();
    },
  },
  {
    name: 'lists the live webhooks of the account in (createdAt, id) order, page by page',
    check: async ({
      webhooks,
      existingAccount,
    }) => {
      const accountId = await existingAccount();

      const early = await store(
        webhooks,
        newWebhook(accountId),
      );

      const deleted = await store(
        webhooks,
        newWebhook(
          accountId,
          { createdAt: secondsLater(1) },
        ),
      );

      // Two webhooks created at the same time, stored out of id order: the id breaks the tie.
      const prefix = `wh-${randomUUID()}`;

      const tiedLast = await store(
        webhooks,
        newWebhook(
          accountId,
          {
            id: `${prefix}-b`,
            createdAt: secondsLater(5),
          },
        ),
      );

      const tiedFirst = await store(
        webhooks,
        newWebhook(
          accountId,
          {
            id: `${prefix}-a`,
            createdAt: secondsLater(5),
          },
        ),
      );

      await webhooks.delete({
        accountId,
        id: deleted.id,
        expectedVersion: 1,
        now: secondsLater(60),
      });

      await store(
        webhooks,
        newWebhook(await existingAccount()),
      );

      expect(await webhooks.list({
        accountId,
        limit: 2,
      })).toEqual([
        early,
        tiedFirst,
      ]);

      const cursor: WebhookCursor = {
        createdAt: tiedFirst.createdAt,
        id: tiedFirst.id,
      };

      expect(await webhooks.list({
        accountId,
        after: cursor,
        limit: 2,
      })).toEqual([tiedLast]);
    },
  },
  {
    name: 'updates a webhook at the expected version, rotated secret included',
    check: async ({
      webhooks,
      existingAccount,
    }) => {
      const webhook = newWebhook(await existingAccount());

      await webhooks.create(
        webhook,
        WEBHOOKS_PER_ACCOUNT_MAX,
      );

      const { webhook: changed } = webhook.withChanges(
        {
          url: 'https://example.org/new',
          events: ['message.sent'],
          enabled: false,
        },
        secondsLater(10),
        { allowLocalhost: false },
      );

      const rotated = changed.rotateSecret(
        'whsec_rotated',
        secondsLater(20),
      );

      expect(await webhooks.update(
        rotated,
        webhook.version,
      )).toBe(true);

      expect(await webhooks.findById(
        webhook.accountId,
        webhook.id,
      )).toEqual(rotated);
    },
  },
  {
    name: 'leaves a webhook alone when its version moved on',
    check: async ({
      webhooks,
      existingAccount,
    }) => {
      const webhook = newWebhook(await existingAccount());

      await webhooks.create(
        webhook,
        WEBHOOKS_PER_ACCOUNT_MAX,
      );

      const first = webhook.rotateSecret(
        'whsec_first',
        secondsLater(10),
      );

      await webhooks.update(
        first,
        webhook.version,
      );

      const stale = webhook.rotateSecret(
        'whsec_stale',
        secondsLater(20),
      );

      expect(await webhooks.update(
        stale,
        webhook.version,
      )).toBe(false);

      expect(await webhooks.delete({
        accountId: webhook.accountId,
        id: webhook.id,
        expectedVersion: webhook.version,
        now: secondsLater(30),
      })).toBe(false);

      expect(await webhooks.findById(
        webhook.accountId,
        webhook.id,
      )).toEqual(first);
    },
  },
  {
    name: 'neither updates nor deletes another account\'s webhook',
    check: async ({
      webhooks,
      existingAccount,
    }) => {
      const webhook = newWebhook(await existingAccount());
      const otherAccountId = await existingAccount();

      await webhooks.create(
        webhook,
        WEBHOOKS_PER_ACCOUNT_MAX,
      );

      const intruder = Webhook.restore({
        ...webhook.toSnapshot(),
        accountId: otherAccountId,
        version: 2,
      });

      expect(await webhooks.update(
        intruder,
        webhook.version,
      )).toBe(false);

      expect(await webhooks.delete({
        accountId: otherAccountId,
        id: webhook.id,
        expectedVersion: webhook.version,
        now: secondsLater(30),
      })).toBe(false);

      expect(await webhooks.findById(
        webhook.accountId,
        webhook.id,
      )).toEqual(webhook);
    },
  },
  {
    name: 'deletes a webhook at the expected version, and then neither finds, updates nor deletes it',
    check: async ({
      webhooks,
      existingAccount,
    }) => {
      const webhook = newWebhook(await existingAccount());

      await webhooks.create(
        webhook,
        WEBHOOKS_PER_ACCOUNT_MAX,
      );

      expect(await webhooks.delete({
        accountId: webhook.accountId,
        id: webhook.id,
        expectedVersion: webhook.version,
        now: secondsLater(30),
      })).toBe(true);

      expect(await webhooks.findById(
        webhook.accountId,
        webhook.id,
      )).toBeNull();

      expect(await webhooks.update(
        webhook.rotateSecret(
          'whsec_late',
          secondsLater(40),
        ),
        webhook.version,
      )).toBe(false);

      expect(await webhooks.delete({
        accountId: webhook.accountId,
        id: webhook.id,
        expectedVersion: webhook.version,
        now: secondsLater(50),
      })).toBe(false);

      expect(await webhooks.list({
        accountId: webhook.accountId,
        limit: 10,
      })).toEqual([]);
    },
  },
];
