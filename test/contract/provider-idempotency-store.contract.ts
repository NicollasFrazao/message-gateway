import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { ProviderIdempotencyStore, ProviderSendClaim, ProviderSendKey } from '../../src/infrastructure/provider-idempotency-store.js';
import type { ContractCase } from './contract-case.js';

/** What the contract needs from each adapter's test file. */
export interface ProviderIdempotencyStoreFixture {
  store: ProviderIdempotencyStore;
}

const LEASE_MS = 30_000;
const CLAIMED_AT = new Date('2026-12-18T10:00:00.000Z');

/** A moment `ms` milliseconds after {@link CLAIMED_AT}. */
function later(ms: number): Date {
  return new Date(CLAIMED_AT.getTime() + ms);
}

/** A send of `provider` under a key no other case uses. */
function freshKey(provider = 'ses'): ProviderSendKey {
  return {
    provider,
    idempotencyKey: `msg-${randomUUID()}:1`,
  };
}

/** Claims `key` at `now` for {@link LEASE_MS}. */
async function claimAt(
  store: ProviderIdempotencyStore,
  key: ProviderSendKey,
  now = CLAIMED_AT,
): Promise<ProviderSendClaim> {
  return store.claim(
    key,
    {
      now,
      leaseMs: LEASE_MS,
    },
  );
}

/** The fence of a claim the caller expects to have won. */
function claimedAtOf(claim: ProviderSendClaim): Date {
  expect(claim.kind).toBe('claimed');

  return claim.kind === 'claimed' ? claim.claimedAt : new Date(Number.NaN);
}

/** The behaviour every {@link ProviderIdempotencyStore} shares; each adapter's test file runs every case. */
export const providerIdempotencyStoreContract: readonly ContractCase<ProviderIdempotencyStoreFixture>[] = [
  {
    name: 'claims a free key, and reports the claim in flight to the next claimer until it expires',
    check: async ({ store }) => {
      const key = freshKey();

      expect(await claimAt(
        store,
        key,
      )).toEqual({
        kind: 'claimed',
        claimedAt: CLAIMED_AT,
      });

      expect(await claimAt(
        store,
        key,
        later(LEASE_MS - 1),
      )).toEqual({
        kind: 'in_flight',
        claimExpiresAt: later(LEASE_MS),
      });
    },
  },
  {
    name: 'replays a settled send to every later claim, long after the lease',
    check: async ({ store }) => {
      const accepted = freshKey();
      const refused = freshKey();

      expect(await store.settle(
        accepted,
        claimedAtOf(await claimAt(
          store,
          accepted,
        )),
        {
          kind: 'accepted',
          providerMessageId: 'ses-0001',
        },
      )).toBe(true);

      expect(await store.settle(
        refused,
        claimedAtOf(await claimAt(
          store,
          refused,
        )),
        {
          kind: 'permanent_error',
          reason: 'MessageRejected',
        },
      )).toBe(true);

      expect(await claimAt(
        store,
        accepted,
        later(LEASE_MS * 10),
      )).toEqual({
        kind: 'settled',
        outcome: {
          kind: 'accepted',
          providerMessageId: 'ses-0001',
        },
      });

      expect(await claimAt(
        store,
        refused,
      )).toEqual({
        kind: 'settled',
        outcome: {
          kind: 'permanent_error',
          reason: 'MessageRejected',
        },
      });
    },
  },
  {
    name: 'settles and releases a send only once',
    check: async ({ store }) => {
      const key = freshKey();

      const claimedAt = claimedAtOf(await claimAt(
        store,
        key,
      ));

      await store.settle(
        key,
        claimedAt,
        {
          kind: 'accepted',
          providerMessageId: 'ses-0002',
        },
      );

      expect(await store.settle(
        key,
        claimedAt,
        {
          kind: 'permanent_error',
          reason: 'MessageRejected',
        },
      )).toBe(false);

      expect(await store.release(
        key,
        claimedAt,
      )).toBe(false);

      expect(await claimAt(
        store,
        key,
      )).toMatchObject({ outcome: { providerMessageId: 'ses-0002' } });
    },
  },
  {
    name: 'gives a released send to the next claim at once',
    check: async ({ store }) => {
      const key = freshKey();

      const claimedAt = claimedAtOf(await claimAt(
        store,
        key,
      ));

      expect(await store.release(
        key,
        claimedAt,
      )).toBe(true);

      expect(await store.release(
        key,
        claimedAt,
      )).toBe(false);

      expect(await store.settle(
        key,
        claimedAt,
        {
          kind: 'accepted',
          providerMessageId: 'ses-0003',
        },
      )).toBe(false);

      expect(await claimAt(
        store,
        key,
        later(1),
      )).toEqual({
        kind: 'claimed',
        claimedAt: later(1),
      });
    },
  },
  {
    name: 'lets the next claimer take over an expired claim, and fences the first holder out',
    check: async ({ store }) => {
      const key = freshKey();

      const first = claimedAtOf(await claimAt(
        store,
        key,
      ));

      const second = claimedAtOf(await claimAt(
        store,
        key,
        later(LEASE_MS),
      ));

      expect(second).toEqual(later(LEASE_MS));

      expect(await store.settle(
        key,
        first,
        {
          kind: 'accepted',
          providerMessageId: 'ses-late',
        },
      )).toBe(false);

      expect(await store.release(
        key,
        first,
      )).toBe(false);

      expect(await claimAt(
        store,
        key,
        later(LEASE_MS + 1),
      )).toEqual({
        kind: 'in_flight',
        claimExpiresAt: later(LEASE_MS * 2),
      });

      expect(await store.settle(
        key,
        second,
        {
          kind: 'accepted',
          providerMessageId: 'ses-0004',
        },
      )).toBe(true);

      expect(await claimAt(
        store,
        key,
        later(LEASE_MS * 3),
      )).toMatchObject({ outcome: { providerMessageId: 'ses-0004' } });
    },
  },
  {
    name: 'keeps the same key apart per provider',
    check: async ({ store }) => {
      const ses = freshKey('ses');

      const sns: ProviderSendKey = {
        provider: 'sns',
        idempotencyKey: ses.idempotencyKey,
      };

      const sesClaimedAt = claimedAtOf(await claimAt(
        store,
        ses,
      ));

      const snsClaimedAt = claimedAtOf(await claimAt(
        store,
        sns,
      ));

      await store.settle(
        ses,
        sesClaimedAt,
        {
          kind: 'accepted',
          providerMessageId: 'ses-0005',
        },
      );

      expect(await claimAt(
        store,
        sns,
        later(1),
      )).toEqual({
        kind: 'in_flight',
        claimExpiresAt: later(LEASE_MS),
      });

      expect(await store.release(
        sns,
        snsClaimedAt,
      )).toBe(true);

      expect(await claimAt(
        store,
        ses,
      )).toMatchObject({ kind: 'settled' });
    },
  },
  {
    name: 'gives a free key to exactly one of several concurrent claims',
    check: async ({ store }) => {
      const key = freshKey();

      const claims = await Promise.all([
        1,
        2,
        3,
        4,
        5,
      ].map((offset) => claimAt(
        store,
        key,
        later(offset),
      )));

      const winners = claims.filter((claim) => claim.kind === 'claimed');

      expect(winners).toHaveLength(1);

      expect(claims.filter((claim) => claim.kind === 'in_flight')).toHaveLength(4);
    },
  },
];
