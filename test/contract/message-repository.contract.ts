import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { MessageListQuery, MessageRepository } from '../../src/application/ports.js';
import { ACCEPTED_AT, newMessage } from '../support/messages.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface MessageRepositoryFixture {
  messages: MessageRepository;
  /** Makes an account the messages can belong to, and gives its id. */
  existingAccount: () => Promise<string>;
}

/** Compares two texts, for a sort. */
function byText(
  left: string,
  right: string,
): number {
  return left.localeCompare(right);
}

/** The ids `list` answers for `query`, in its order. */
async function listedIds(
  messages: MessageRepository,
  query: MessageListQuery,
): Promise<string[]> {
  return (await messages.list(query)).map((message) => message.id);
}

/** Stores three messages of one account, one second apart from `ACCEPTED_AT`, and gives their ids, oldest first. */
async function threeMessages(
  messages: MessageRepository,
  accountId: string,
): Promise<string[]> {
  const stored = [
    newMessage(
      accountId,
      { acceptedAt: ACCEPTED_AT },
    ),
    newMessage(
      accountId,
      {
        acceptedAt: new Date(ACCEPTED_AT.getTime() + 1000),
        status: 'rejected',
      },
    ),
    newMessage(
      accountId,
      {
        acceptedAt: new Date(ACCEPTED_AT.getTime() + 2000),
        draft: {
          channel: 'email',
          recipient: 'jane@example.com',
          content: {
            subject: 'Hello',
            text: 'Hi Jane',
          },
        },
      },
    ),
  ];

  for (const message of stored) {
    await messages.insert(message);
  }

  return stored.map((message) => message.id);
}

/** The behaviour every {@link MessageRepository} shares; each adapter's test file runs every case. */
export const messageRepositoryContract: readonly ContractCase<MessageRepositoryFixture>[] = [
  {
    name: 'stores a queued message with its events and finds it with every field',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const message = newMessage(await existingAccount());

      await messages.insert(message);

      expect(await messages.findById(
        message.accountId,
        message.id,
      )).toEqual({
        id: message.id,
        accountId: message.accountId,
        batchId: null,
        channel: 'sms',
        recipient: '+5511987654321',
        content: {
          text: 'Your code is 1234',
          encoding: 'gsm7',
          segments: 1,
        },
        metadata: { orderId: 'A-1' },
        status: 'queued',
        attempts: 0,
        scheduledAt: null,
        expiresAt: null,
        createdAt: ACCEPTED_AT,
        webhookIds: null,
        events: [
          {
            type: 'accepted',
            at: ACCEPTED_AT,
            attempt: null,
            provider: null,
            reason: null,
          },
          {
            type: 'queued',
            at: ACCEPTED_AT,
            attempt: null,
            provider: null,
            reason: null,
          },
        ],
      });
    },
  },
  {
    name: 'keeps the content of each channel, the schedule and the rejection reason',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const accountId = await existingAccount();
      const scheduledAt = new Date('2026-12-08T09:30:00.000Z');

      const email = newMessage(
        accountId,
        {
          draft: {
            channel: 'email',
            recipient: 'Jane@Example.COM',
            content: {
              subject: 'Hello',
              text: 'Hi Jane',
            },
            scheduledAt,
          },
        },
      );

      const push = newMessage(
        accountId,
        {
          status: 'rejected',
          draft: {
            channel: 'push',
            recipient: 'd'.repeat(64),
            content: {
              title: 'Hi',
              body: 'There',
              data: {
                deepLink: 'app://orders/1',
                'Some-Key': 'v',
              },
            },
            metadata: {},
          },
        },
      );

      await messages.insert(email);
      await messages.insert(push);

      expect(await messages.findById(
        accountId,
        email.id,
      )).toMatchObject({
        recipient: 'Jane@example.com',
        content: {
          subject: 'Hello',
          text: 'Hi Jane',
          html: null,
        },
        scheduledAt,
      });

      const stored = await messages.findById(
        accountId,
        push.id,
      );

      expect(stored).toMatchObject({
        status: 'rejected',
        content: {
          title: 'Hi',
          body: 'There',
          data: {
            deepLink: 'app://orders/1',
            'Some-Key': 'v',
          },
        },
        metadata: {},
      });

      expect(stored?.events.at(-1)).toMatchObject({
        type: 'rejected',
        reason: 'opted_out',
      });
    },
  },
  {
    name: 'finds nothing for an unknown id or another account’s id',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const message = newMessage(await existingAccount());

      await messages.insert(message);

      expect(await messages.findById(
        message.accountId,
        `msg-${randomUUID()}`,
      )).toBeNull();

      expect(await messages.findById(
        await existingAccount(),
        message.id,
      )).toBeNull();
    },
  },
  {
    name: 'refuses a second message with the same id and creation time',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const message = newMessage(await existingAccount());

      await messages.insert(message);

      await expect(messages.insert(newMessage(
        message.accountId,
        { id: message.id },
      ))).rejects.toThrow();
    },
  },
  {
    name: 'lists the events of a message oldest first, by seq, a page at a time',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const message = newMessage(
        await existingAccount(),
        { status: 'rejected' },
      );

      await messages.insert(message);

      expect(await messages.listEvents(
        message.accountId,
        message.id,
        { limit: 10 },
      )).toEqual([
        {
          seq: 1,
          type: 'accepted',
          at: ACCEPTED_AT,
          attempt: null,
          provider: null,
          reason: null,
        },
        {
          seq: 2,
          type: 'rejected',
          at: ACCEPTED_AT,
          attempt: null,
          provider: null,
          reason: 'opted_out',
        },
      ]);

      expect((await messages.listEvents(
        message.accountId,
        message.id,
        { limit: 1 },
      ))?.map((event) => event.seq)).toEqual([1]);

      expect((await messages.listEvents(
        message.accountId,
        message.id,
        {
          after: 1,
          limit: 10,
        },
      ))?.map((event) => event.type)).toEqual(['rejected']);

      expect(await messages.listEvents(
        message.accountId,
        message.id,
        {
          after: 2,
          limit: 10,
        },
      )).toEqual([]);
    },
  },
  {
    name: 'lists no events, but null, for an unknown message or another account’s',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const message = newMessage(await existingAccount());

      await messages.insert(message);

      expect(await messages.listEvents(
        message.accountId,
        `msg-${randomUUID()}`,
        { limit: 10 },
      )).toBeNull();

      expect(await messages.listEvents(
        await existingAccount(),
        message.id,
        { limit: 10 },
      )).toBeNull();
    },
  },
  {
    name: 'lists the account’s messages newest first, without events, and resumes strictly before the cursor',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const accountId = await existingAccount();

      const [
        oldest = '',
        middle = '',
        newest = '',
      ] = await threeMessages(
        messages,
        accountId,
      );

      await messages.insert(newMessage(await existingAccount()));

      const all = await messages.list({
        accountId,
        limit: 10,
      });

      expect(all.map((message) => message.id)).toEqual([
        newest,
        middle,
        oldest,
      ]);

      expect(all[2]).toEqual({
        id: oldest,
        accountId,
        batchId: null,
        channel: 'sms',
        recipient: '+5511987654321',
        content: {
          text: 'Your code is 1234',
          encoding: 'gsm7',
          segments: 1,
        },
        metadata: { orderId: 'A-1' },
        status: 'queued',
        attempts: 0,
        scheduledAt: null,
        expiresAt: null,
        createdAt: ACCEPTED_AT,
        webhookIds: null,
      });

      expect(await listedIds(
        messages,
        {
          accountId,
          limit: 1,
        },
      )).toEqual([newest]);

      expect(await listedIds(
        messages,
        {
          accountId,
          before: {
            createdAt: new Date(ACCEPTED_AT.getTime() + 1000),
            id: middle,
          },
          limit: 10,
        },
      )).toEqual([oldest]);
    },
  },
  {
    name: 'breaks a tie on the creation time by id, descending',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const accountId = await existingAccount();
      const suffix = randomUUID();

      for (const id of [
        `msg-a-${suffix}`,
        `msg-c-${suffix}`,
        `msg-b-${suffix}`,
      ]) {
        await messages.insert(newMessage(
          accountId,
          { id },
        ));
      }

      expect(await listedIds(
        messages,
        {
          accountId,
          limit: 10,
        },
      )).toEqual([
        `msg-c-${suffix}`,
        `msg-b-${suffix}`,
        `msg-a-${suffix}`,
      ]);

      expect(await listedIds(
        messages,
        {
          accountId,
          before: {
            createdAt: ACCEPTED_AT,
            id: `msg-b-${suffix}`,
          },
          limit: 10,
        },
      )).toEqual([`msg-a-${suffix}`]);
    },
  },
  {
    name: 'narrows the list by status, channel, batch and creation time, from inclusive and to exclusive',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const accountId = await existingAccount();

      const [
        oldest = '',
        middle = '',
        newest = '',
      ] = await threeMessages(
        messages,
        accountId,
      );

      const query = {
        accountId,
        limit: 10,
      };

      expect(await listedIds(
        messages,
        {
          ...query,
          status: 'rejected',
        },
      )).toEqual([middle]);

      expect(await listedIds(
        messages,
        {
          ...query,
          channel: 'email',
        },
      )).toEqual([newest]);

      expect(await listedIds(
        messages,
        {
          ...query,
          batchId: 'batch-1',
        },
      )).toEqual([]);

      expect(await listedIds(
        messages,
        {
          ...query,
          createdFrom: new Date(ACCEPTED_AT.getTime() + 1000),
        },
      )).toEqual([
        newest,
        middle,
      ]);

      expect(await listedIds(
        messages,
        {
          ...query,
          createdTo: new Date(ACCEPTED_AT.getTime() + 1000),
        },
      )).toEqual([oldest]);

      expect(await listedIds(
        messages,
        {
          ...query,
          createdFrom: ACCEPTED_AT,
          createdTo: new Date(ACCEPTED_AT.getTime() + 2000),
          channel: 'sms',
          status: 'queued',
        },
      )).toEqual([oldest]);
    },
  },
  {
    name: 'stores the messages of a batch with their events in one call, and lists them by batch',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const accountId = await existingAccount();
      const batchId = `batch-${randomUUID()}`;

      const batch = [
        newMessage(accountId),
        newMessage(
          accountId,
          { status: 'rejected' },
        ),
      ];

      await messages.insertMany(
        [],
        batchId,
      );

      await messages.insertMany(
        batch,
        batchId,
      );

      const [first] = batch;

      expect(await messages.findById(
        accountId,
        first?.id ?? '',
      )).toMatchObject({
        batchId,
        status: 'queued',
        events: first?.events,
      });

      expect((await listedIds(
        messages,
        {
          accountId,
          batchId,
          limit: 10,
        },
      )).toSorted(byText)).toEqual(batch.map((message) => message.id).toSorted(byText));

      await expect(messages.insertMany(
        [newMessage(
          accountId,
          { id: first?.id ?? '' },
        )],
        null,
      )).rejects.toThrow();
    },
  },
  {
    name: 'keeps the expiry of a message, and null when it names none, through every insert and read',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const accountId = await existingAccount();
      const expiresAt = new Date(ACCEPTED_AT.getTime() + 90_000);

      const single = newMessage(
        accountId,
        { draft: { expiresAt } },
      );

      const unnamed = newMessage(accountId);

      const batch = [
        newMessage(
          accountId,
          { draft: { expiresAt } },
        ),
        newMessage(accountId),
      ];

      await messages.insert(single);
      await messages.insert(unnamed);

      await messages.insertMany(
        batch,
        `batch-${randomUUID()}`,
      );

      const stored = [
        single,
        unnamed,
        ...batch,
      ];

      for (const message of stored) {
        expect(await messages.findById(
          accountId,
          message.id,
        )).toMatchObject({ expiresAt: message.expiresAt });
      }

      const listed = await messages.list({
        accountId,
        limit: 10,
      });

      expect(stored.map((message) => listed.find((summary) => summary.id === message.id)?.expiresAt)).toEqual([
        expiresAt,
        null,
        expiresAt,
        null,
      ]);
    },
  },
  {
    name: 'keeps the webhook ids of a message, in order, and null when it names none',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const accountId = await existingAccount();

      const named = newMessage(
        accountId,
        {
          draft: {
            webhookIds: [
              'wh_b',
              'wh_a',
            ],
          },
        },
      );

      const unnamed = newMessage(accountId);

      await messages.insert(named);
      await messages.insert(unnamed);

      expect(await messages.findById(
        accountId,
        named.id,
      )).toMatchObject({
        webhookIds: [
          'wh_b',
          'wh_a',
        ],
      });

      expect(await messages.findById(
        accountId,
        unnamed.id,
      )).toMatchObject({ webhookIds: null });

      const listed = await messages.list({
        accountId,
        limit: 10,
      });

      expect(listed.find((message) => message.id === named.id)?.webhookIds).toEqual([
        'wh_b',
        'wh_a',
      ]);

      expect(listed.find((message) => message.id === unnamed.id)?.webhookIds).toBeNull();
    },
  },
  {
    name: 'keeps the webhook ids of each message of a batch, null and lists of different lengths mixed',
    check: async ({
      messages,
      existingAccount,
    }) => {
      const accountId = await existingAccount();
      const batchId = `batch-${randomUUID()}`;

      const tenIds = Array.from(
        { length: 10 },
        (
          _item,
          index,
        ) => `wh_${index}`,
      );

      const batch = [
        newMessage(
          accountId,
          { draft: { webhookIds: ['wh_only'] } },
        ),
        newMessage(accountId),
        newMessage(
          accountId,
          { draft: { webhookIds: tenIds } },
        ),
        newMessage(
          accountId,
          {
            draft: {
              webhookIds: [
                'wh "quoted", {braced}',
                'wh_z',
              ],
            },
          },
        ),
      ];

      await messages.insertMany(
        batch,
        batchId,
      );

      for (const message of batch) {
        expect(await messages.findById(
          accountId,
          message.id,
        )).toMatchObject({
          batchId,
          webhookIds: message.webhookIds,
        });
      }
    },
  },
];
