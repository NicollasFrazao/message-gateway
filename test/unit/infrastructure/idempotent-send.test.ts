import { describe, expect, it, vi } from 'vitest';
import type { ProviderResponse } from '../../../src/application/ports.js';
import type { ProviderSendKey } from '../../../src/infrastructure/provider-idempotency-store.js';
import { IdempotentSend } from '../../../src/infrastructure/providers/idempotent-send.js';
import { deferred, FakeClock } from '../../support/fakes.js';
import { InMemoryProviderIdempotencyStore } from '../../../src/infrastructure/in-memory-provider-idempotency-store.js';

const KEY = 'msg-1:1';
const CLAIM_TTL_MS = 15_000;

const ACCEPTED: ProviderResponse = {
  kind: 'accepted',
  providerMessageId: 'ses-1',
};

/** A helper over a fresh in-memory store and a fake clock, and the store errors it reported. */
function setup(store = new InMemoryProviderIdempotencyStore()): {
  sends: IdempotentSend;
  store: InMemoryProviderIdempotencyStore;
  clock: FakeClock;
  storeErrors: [unknown, ProviderSendKey][];
} {
  const clock = new FakeClock();
  const storeErrors: [unknown, ProviderSendKey][] = [];

  return {
    sends: new IdempotentSend({
      store,
      provider: 'ses_primary',
      clock,
      claimTtlMs: CLAIM_TTL_MS,
      onStoreError: (
        error,
        key,
      ) => {
        storeErrors.push([
          error,
          key,
        ]);
      },
    }),
    store,
    clock,
    storeErrors,
  };
}

describe('IdempotentSend', () => {
  it.each<[string, ProviderResponse]>([
    [
      'accepted',
      ACCEPTED,
    ],
    [
      'permanent_error',
      {
        kind: 'permanent_error',
        reason: 'ses_message_rejected',
      },
    ],
  ])('settles %s, and replays it for the same key without calling again', async (
    _kind,
    answer,
  ) => {
    const { sends } = setup();
    const call = vi.fn(() => Promise.resolve(answer));

    await expect(sends.send(
      KEY,
      call,
    )).resolves.toEqual(answer);

    await expect(sends.send(
      KEY,
      call,
    )).resolves.toEqual(answer);

    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each<[string, ProviderResponse]>([
    [
      'transient_error',
      {
        kind: 'transient_error',
        reason: 'ses_server_error',
      },
    ],
    [
      'timeout',
      { kind: 'timeout' },
    ],
    [
      'rate_limited',
      {
        kind: 'rate_limited',
        retryAt: new Date('2026-12-06T10:00:01.000Z'),
      },
    ],
  ])('releases %s, so the same key calls again', async (
    _kind,
    answer,
  ) => {
    const { sends } = setup();

    const call = vi.fn<() => Promise<ProviderResponse>>()
      .mockResolvedValueOnce(answer)
      .mockResolvedValueOnce(ACCEPTED);

    await expect(sends.send(
      KEY,
      call,
    )).resolves.toEqual(answer);

    await expect(sends.send(
      KEY,
      call,
    )).resolves.toEqual(ACCEPTED);

    expect(call).toHaveBeenCalledTimes(2);
  });

  it('answers send_in_progress without calling while another worker holds the claim', async () => {
    const store = new InMemoryProviderIdempotencyStore();
    const held = deferred<ProviderResponse>();
    const first = setup(store);
    const second = setup(store);
    const call = vi.fn(() => Promise.resolve(ACCEPTED));

    const pending = first.sends.send(
      KEY,
      () => held.promise,
    );

    await expect(second.sends.send(
      KEY,
      call,
    )).resolves.toEqual({
      kind: 'transient_error',
      reason: 'send_in_progress',
    });

    held.resolve(ACCEPTED);

    await expect(pending).resolves.toEqual(ACCEPTED);

    await expect(second.sends.send(
      KEY,
      call,
    )).resolves.toEqual(ACCEPTED);

    expect(call).not.toHaveBeenCalled();
  });

  it('takes over a claim past its expiry and calls', async () => {
    const store = new InMemoryProviderIdempotencyStore();
    const crashed = setup(store);

    const {
      sends,
      clock,
    } = setup(store);

    // A claim whose worker never answers, as one that crashed mid-call.
    void crashed.sends.send(
      KEY,
      () => new Promise<ProviderResponse>(() => undefined),
    );

    clock.advance(CLAIM_TTL_MS);

    await expect(sends.send(
      KEY,
      () => Promise.resolve(ACCEPTED),
    )).resolves.toEqual(ACCEPTED);
  });

  it('joins a send in flight in the same process instead of answering send_in_progress', async () => {
    const { sends } = setup();
    const answer = deferred<ProviderResponse>();
    const call = vi.fn(() => answer.promise);

    const first = sends.send(
      KEY,
      call,
    );

    const second = sends.send(
      KEY,
      call,
    );

    answer.resolve(ACCEPTED);

    await expect(Promise.all([
      first,
      second,
    ])).resolves.toEqual([
      ACCEPTED,
      ACCEPTED,
    ]);

    expect(call).toHaveBeenCalledTimes(1);
  });

  it('releases the claim of a call that throws, and rethrows its error', async () => {
    const { sends } = setup();
    const refused = new Error('connect ECONNREFUSED');

    await expect(sends.send(
      KEY,
      () => Promise.reject(refused),
    )).rejects.toBe(refused);

    await expect(sends.send(
      KEY,
      () => Promise.resolve(ACCEPTED),
    )).resolves.toEqual(ACCEPTED);
  });

  it('rethrows a claim that throws, without calling', async () => {
    const store = new InMemoryProviderIdempotencyStore();
    const down = new Error('database down');
    const call = vi.fn(() => Promise.resolve(ACCEPTED));

    vi.spyOn(
      store,
      'claim',
    ).mockRejectedValue(down);

    await expect(setup(store).sends.send(
      KEY,
      call,
    )).rejects.toBe(down);

    expect(call).not.toHaveBeenCalled();
  });

  it('returns the answer when the settle throws, and reports the store error', async () => {
    const store = new InMemoryProviderIdempotencyStore();
    const down = new Error('database down');

    const {
      sends,
      storeErrors,
    } = setup(store);

    vi.spyOn(
      store,
      'settle',
    ).mockRejectedValue(down);

    await expect(sends.send(
      KEY,
      () => Promise.resolve(ACCEPTED),
    )).resolves.toEqual(ACCEPTED);

    expect(storeErrors).toEqual([
      [
        down,
        {
          provider: 'ses_primary',
          idempotencyKey: KEY,
        },
      ],
    ]);
  });

  it('rethrows the call error when the release after it throws too, and reports the store error', async () => {
    const store = new InMemoryProviderIdempotencyStore();
    const down = new Error('database down');
    const refused = new Error('connect ECONNREFUSED');

    const {
      sends,
      storeErrors,
    } = setup(store);

    vi.spyOn(
      store,
      'release',
    ).mockRejectedValue(down);

    await expect(sends.send(
      KEY,
      () => Promise.reject(refused),
    )).rejects.toBe(refused);

    expect(storeErrors.map(([error]) => error)).toEqual([down]);
  });
});
