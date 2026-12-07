import { describe, expect, it } from 'vitest';
import { ApplicationError } from '../../../src/application/errors.js';
import { createOptOut, deleteOptOut, getOptOut, listOptOuts, optOutUseCases } from '../../../src/application/opt-outs.js';
import { InvalidRecipientError } from '../../../src/domain/errors.js';
import { FakeClock, sequentialIds } from '../../support/fakes.js';
import { InMemoryOptOutRepository } from '../../support/in-memory-repositories.js';

function setup() {
  const optOuts = new InMemoryOptOutRepository();
  const clock = new FakeClock(new Date('2026-12-07T10:00:00.000Z'));

  return {
    optOuts,
    clock,
    dependencies: {
      optOuts,
      clock,
      ids: sequentialIds('opt'),
    },
  };
}

describe('createOptOut', () => {
  it('stores a new opt-out with a normalised recipient, at the clock time', async () => {
    const { dependencies } = setup();

    const stored = await createOptOut(
      dependencies,
      {
        accountId: 'acct_1',
        channel: 'sms',
        recipient: '+55 11 98765-4321',
      },
    );

    expect(stored.created).toBe(true);

    expect(stored.optOut).toMatchObject({
      id: 'opt-1',
      recipient: '+5511987654321',
      createdAt: new Date('2026-12-07T10:00:00.000Z'),
    });
  });

  it('returns the stored opt-out, unchanged, for another spelling of the same recipient', async () => {
    const {
      dependencies,
      clock,
    } = setup();

    const first = await createOptOut(
      dependencies,
      {
        accountId: 'acct_1',
        channel: 'sms',
        recipient: '+5511987654321',
      },
    );

    clock.advance(60_000);

    const second = await createOptOut(
      dependencies,
      {
        accountId: 'acct_1',
        channel: 'sms',
        recipient: '+55 (11) 98765-4321',
      },
    );

    expect(second).toEqual({
      optOut: first.optOut,
      created: false,
    });
  });

  it('refuses a recipient that does not parse, storing nothing', async () => {
    const {
      dependencies,
      optOuts,
    } = setup();

    await expect(createOptOut(
      dependencies,
      {
        accountId: 'acct_1',
        channel: 'email',
        recipient: 'not an address',
      },
    )).rejects.toThrow(InvalidRecipientError);

    expect(optOuts.optOuts).toHaveLength(0);
  });
});

describe('getOptOut and deleteOptOut', () => {
  it('finds and deletes the account’s opt-out, then answers not_found', async () => {
    const {
      dependencies,
      optOuts,
    } = setup();

    const { optOut } = await createOptOut(
      dependencies,
      {
        accountId: 'acct_1',
        channel: 'email',
        recipient: 'jane@example.com',
      },
    );

    expect(await getOptOut(
      optOuts,
      'acct_1',
      optOut.id,
    )).toBe(optOut);

    await deleteOptOut(
      optOuts,
      'acct_1',
      optOut.id,
    );

    await expect(getOptOut(
      optOuts,
      'acct_1',
      optOut.id,
    )).rejects.toMatchObject({ code: 'not_found' });

    await expect(deleteOptOut(
      optOuts,
      'acct_1',
      optOut.id,
    )).rejects.toThrow(ApplicationError);
  });

  it('answers not_found for another account’s opt-out', async () => {
    const {
      dependencies,
      optOuts,
    } = setup();

    const { optOut } = await createOptOut(
      dependencies,
      {
        accountId: 'acct_1',
        channel: 'email',
        recipient: 'jane@example.com',
      },
    );

    await expect(getOptOut(
      optOuts,
      'acct_2',
      optOut.id,
    )).rejects.toMatchObject({ code: 'not_found' });

    await expect(deleteOptOut(
      optOuts,
      'acct_2',
      optOut.id,
    )).rejects.toMatchObject({ code: 'not_found' });

    expect(optOuts.optOuts).toHaveLength(1);
  });
});

describe('listOptOuts', () => {
  it('pages through every opt-out, with a next cursor on every page but the last', async () => {
    const {
      dependencies,
      optOuts,
      clock,
    } = setup();

    for (const index of [
      1,
      2,
      3,
    ]) {
      await createOptOut(
        dependencies,
        {
          accountId: 'acct_1',
          channel: 'email',
          recipient: `user${index}@example.com`,
        },
      );

      clock.advance(1000);
    }

    const first = await listOptOuts(
      optOuts,
      {
        accountId: 'acct_1',
        limit: 2,
      },
    );

    expect(first.optOuts.map((optOut) => optOut.id)).toEqual([
      'opt-1',
      'opt-2',
    ]);

    expect(first.next).toEqual({
      createdAt: new Date('2026-12-07T10:00:01.000Z'),
      id: 'opt-2',
    });

    const second = await listOptOuts(
      optOuts,
      {
        accountId: 'acct_1',
        limit: 2,
        ...(first.next === null ? {} : { after: first.next }),
      },
    );

    expect(second.optOuts.map((optOut) => optOut.id)).toEqual(['opt-3']);
    expect(second.next).toBeNull();
  });

  it('has no next cursor when the page is exactly full', async () => {
    const {
      dependencies,
      optOuts,
    } = setup();

    await createOptOut(
      dependencies,
      {
        accountId: 'acct_1',
        channel: 'email',
        recipient: 'jane@example.com',
      },
    );

    expect((await listOptOuts(
      optOuts,
      {
        accountId: 'acct_1',
        limit: 1,
      },
    )).next).toBeNull();
  });
});

describe('optOutUseCases', () => {
  it('binds the four use cases to one repository', async () => {
    const { dependencies } = setup();
    const useCases = optOutUseCases(dependencies);

    const { optOut } = await useCases.create({
      accountId: 'acct_1',
      channel: 'push',
      recipient: 't'.repeat(32),
    });

    expect(await useCases.get(
      'acct_1',
      optOut.id,
    )).toBe(optOut);

    expect((await useCases.list({
      accountId: 'acct_1',
      limit: 10,
    })).optOuts).toEqual([optOut]);

    await useCases.delete(
      'acct_1',
      optOut.id,
    );

    expect((await useCases.list({
      accountId: 'acct_1',
      limit: 10,
    })).optOuts).toEqual([]);
  });
});
