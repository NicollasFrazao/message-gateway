import type {
  ProviderClaimWindow,
  ProviderIdempotencyStore,
  ProviderSendClaim,
  ProviderSendKey,
  ProviderSendOutcome,
} from '../../src/infrastructure/provider-idempotency-store.js';

/** A send as the map keeps it, the in-memory row of `provider_idempotency_keys`. */
interface StoredSend {
  claimedAt: Date;
  claimExpiresAt: Date;
  outcome: ProviderSendOutcome | null;
}

/**
 * The rows of `PostgresProviderIdempotencyStore`, in a map.
 *
 * @remarks
 * Each operation reads and writes the map without awaiting in between, so concurrent claims in one
 * process are ordered as the primary key orders them in PostgreSQL. One instance given to two
 * workers shares its sends between them.
 */
export class InMemoryProviderIdempotencyStore implements ProviderIdempotencyStore {
  readonly #sends = new Map<string, StoredSend>();

  /** {@inheritDoc ProviderIdempotencyStore.claim} */
  claim(
    key: ProviderSendKey,
    window: ProviderClaimWindow,
  ): Promise<ProviderSendClaim> {
    const id = idOf(key);
    const stored = this.#sends.get(id);

    if (stored?.outcome) {
      return Promise.resolve({
        kind: 'settled',
        outcome: stored.outcome,
      });
    }

    if (
      stored
      && stored.claimExpiresAt > window.now
    ) {
      return Promise.resolve({
        kind: 'in_flight',
        claimExpiresAt: stored.claimExpiresAt,
      });
    }

    this.#sends.set(
      id,
      {
        claimedAt: window.now,
        claimExpiresAt: new Date(window.now.getTime() + window.leaseMs),
        outcome: null,
      },
    );

    return Promise.resolve({
      kind: 'claimed',
      claimedAt: window.now,
    });
  }

  /** {@inheritDoc ProviderIdempotencyStore.settle} */
  settle(
    key: ProviderSendKey,
    claimedAt: Date,
    outcome: ProviderSendOutcome,
  ): Promise<boolean> {
    const stored = this.#heldClaim(
      key,
      claimedAt,
    );

    if (stored) {
      stored.outcome = outcome;
    }

    return Promise.resolve(stored !== undefined);
  }

  /** {@inheritDoc ProviderIdempotencyStore.release} */
  release(
    key: ProviderSendKey,
    claimedAt: Date,
  ): Promise<boolean> {
    const stored = this.#heldClaim(
      key,
      claimedAt,
    );

    if (stored) {
      this.#sends.delete(idOf(key));
    }

    return Promise.resolve(stored !== undefined);
  }

  #heldClaim(
    key: ProviderSendKey,
    claimedAt: Date,
  ): StoredSend | undefined {
    const stored = this.#sends.get(idOf(key));

    return stored?.outcome === null && stored.claimedAt.getTime() === claimedAt.getTime() ? stored : undefined;
  }
}

/** The map key of a send; the separator cannot appear in a provider name. */
function idOf(key: ProviderSendKey): string {
  return `${key.provider}/${key.idempotencyKey}`;
}
