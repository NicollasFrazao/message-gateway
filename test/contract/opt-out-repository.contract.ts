import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { OptOutRepository } from '../../src/application/ports.js';
import type { Channel } from '../../src/domain/channel.js';
import { OptOut } from '../../src/domain/opt-out.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface OptOutRepositoryFixture {
  optOuts: OptOutRepository;
  /** Makes an account the opt-outs can belong to, and gives its id. */
  existingAccount: () => Promise<string>;
}

const CREATED_AT = new Date('2026-12-07T10:00:00.000Z');

/** What a test opt-out may set; the rest defaults to an e-mail opt-out created at {@link CREATED_AT}. */
interface OptOutShape {
  id?: string;
  channel?: Channel;
  recipient?: string;
  createdAt?: Date;
}

/** An opt-out with a fresh id, so suites sharing one database never collide. */
function newOptOut(
  accountId: string,
  shape: OptOutShape = {},
): OptOut {
  return OptOut.create({
    id: shape.id ?? `opt-${randomUUID()}`,
    accountId,
    channel: shape.channel ?? 'email',
    recipient: shape.recipient ?? `${randomUUID()}@example.com`,
    createdAt: shape.createdAt ?? CREATED_AT,
  });
}

/** `CREATED_AT` plus some seconds. */
function secondsLater(seconds: number): Date {
  return new Date(CREATED_AT.getTime() + seconds * 1000);
}

/** The behaviour every {@link OptOutRepository} shares; each adapter's test file runs every case. */
export const optOutRepositoryContract: readonly ContractCase<OptOutRepositoryFixture>[] = [
  {
    name: 'stores a new opt-out and finds it with every field',
    check: async ({
      optOuts,
      existingAccount,
    }) => {
      const optOut = newOptOut(await existingAccount());

      expect(await optOuts.insertOrGet(optOut)).toEqual({
        optOut,
        created: true,
      });

      expect(await optOuts.findById(
        optOut.accountId,
        optOut.id,
      )).toEqual(optOut);
    },
  },
  {
    name: 'returns the stored opt-out for the same account, channel and recipient',
    check: async ({
      optOuts,
      existingAccount,
    }) => {
      const accountId = await existingAccount();
      const first = newOptOut(accountId);

      await optOuts.insertOrGet(first);

      const again = await optOuts.insertOrGet(newOptOut(
        accountId,
        {
          recipient: first.recipient,
          createdAt: secondsLater(5),
        },
      ));

      expect(again).toEqual({
        optOut: first,
        created: false,
      });
    },
  },
  {
    name: 'keeps the same recipient apart on another channel and in another account',
    check: async ({
      optOuts,
      existingAccount,
    }) => {
      const accountId = await existingAccount();

      const sms = newOptOut(
        accountId,
        {
          channel: 'sms',
          recipient: '+5511987654321',
        },
      );

      await optOuts.insertOrGet(sms);

      const results = await Promise.all([
        optOuts.insertOrGet(newOptOut(
          accountId,
          {
            channel: 'push',
            recipient: 'p'.repeat(32),
          },
        )),
        optOuts.insertOrGet(newOptOut(
          await existingAccount(),
          {
            channel: 'sms',
            recipient: '+5511987654321',
          },
        )),
      ]);

      expect(results.map((result) => result.created)).toEqual([
        true,
        true,
      ]);
    },
  },
  {
    name: 'finds nothing for an unknown id or another account’s id',
    check: async ({
      optOuts,
      existingAccount,
    }) => {
      const optOut = newOptOut(await existingAccount());

      await optOuts.insertOrGet(optOut);

      expect(await optOuts.findById(
        optOut.accountId,
        `opt-${randomUUID()}`,
      )).toBeNull();

      expect(await optOuts.findById(
        await existingAccount(),
        optOut.id,
      )).toBeNull();
    },
  },
  {
    name: 'lists the account’s opt-outs in (created_at, id) order, after a cursor, up to a limit',
    check: async ({
      optOuts,
      existingAccount,
    }) => {
      const accountId = await existingAccount();
      const suffix = randomUUID();

      // Inserted out of order; two share a creation time, so the id breaks the tie.
      const third = newOptOut(
        accountId,
        {
          id: `opt-c-${suffix}`,
          createdAt: secondsLater(2),
        },
      );

      const second = newOptOut(
        accountId,
        {
          id: `opt-b-${suffix}`,
          createdAt: secondsLater(1),
        },
      );

      const first = newOptOut(
        accountId,
        {
          id: `opt-a-${suffix}`,
          createdAt: secondsLater(1),
        },
      );

      for (const optOut of [
        third,
        second,
        first,
      ]) {
        await optOuts.insertOrGet(optOut);
      }

      await optOuts.insertOrGet(newOptOut(await existingAccount()));

      expect(await optOuts.list({
        accountId,
        limit: 10,
      })).toEqual([
        first,
        second,
        third,
      ]);

      expect(await optOuts.list({
        accountId,
        limit: 1,
        after: {
          createdAt: first.createdAt,
          id: first.id,
        },
      })).toEqual([second]);
    },
  },
  {
    name: 'lists only one channel when asked to',
    check: async ({
      optOuts,
      existingAccount,
    }) => {
      const accountId = await existingAccount();

      const sms = newOptOut(
        accountId,
        {
          channel: 'sms',
          recipient: '+14155550100',
        },
      );

      await optOuts.insertOrGet(newOptOut(accountId));
      await optOuts.insertOrGet(sms);

      expect(await optOuts.list({
        accountId,
        channel: 'sms',
        limit: 10,
      })).toEqual([sms]);
    },
  },
  {
    name: 'deletes only the account’s own opt-out, once',
    check: async ({
      optOuts,
      existingAccount,
    }) => {
      const optOut = newOptOut(await existingAccount());

      await optOuts.insertOrGet(optOut);

      expect(await optOuts.delete(
        await existingAccount(),
        optOut.id,
      )).toBe(false);

      expect(await optOuts.delete(
        optOut.accountId,
        optOut.id,
      )).toBe(true);

      expect(await optOuts.delete(
        optOut.accountId,
        optOut.id,
      )).toBe(false);

      expect(await optOuts.findById(
        optOut.accountId,
        optOut.id,
      )).toBeNull();
    },
  },
  {
    name: 'tells whether a normalised recipient is opted out, per account and channel',
    check: async ({
      optOuts,
      existingAccount,
    }) => {
      const optOut = newOptOut(await existingAccount());

      await optOuts.insertOrGet(optOut);

      const answers = await Promise.all([
        optOuts.isOptedOut(
          optOut.accountId,
          'email',
          optOut.recipient,
        ),
        optOuts.isOptedOut(
          optOut.accountId,
          'sms',
          optOut.recipient,
        ),
        optOuts.isOptedOut(
          await existingAccount(),
          'email',
          optOut.recipient,
        ),
      ]);

      expect(answers).toEqual([
        true,
        false,
        false,
      ]);

      await optOuts.delete(
        optOut.accountId,
        optOut.id,
      );

      expect(await optOuts.isOptedOut(
        optOut.accountId,
        'email',
        optOut.recipient,
      )).toBe(false);
    },
  },
  {
    name: 'finds which of many channel and recipient pairs the account opted out, in one call',
    check: async ({
      optOuts,
      existingAccount,
    }) => {
      const accountId = await existingAccount();
      const optOut = newOptOut(accountId);

      await optOuts.insertOrGet(optOut);

      expect(await optOuts.findOptedOut(
        accountId,
        [],
      )).toEqual([]);

      expect(await optOuts.findOptedOut(
        accountId,
        [
          {
            channel: 'email',
            recipient: optOut.recipient,
          },
          {
            channel: 'sms',
            recipient: optOut.recipient,
          },
          {
            channel: 'email',
            recipient: 'other@example.com',
          },
        ],
      )).toEqual([
        {
          channel: 'email',
          recipient: optOut.recipient,
        },
      ]);

      expect(await optOuts.findOptedOut(
        await existingAccount(),
        [
          {
            channel: 'email',
            recipient: optOut.recipient,
          },
        ],
      )).toEqual([]);
    },
  },
];
