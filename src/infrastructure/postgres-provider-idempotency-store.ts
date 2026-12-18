import type { Queryable } from './database.js';
import type {
  ProviderClaimWindow,
  ProviderIdempotencyStore,
  ProviderSendClaim,
  ProviderSendKey,
  ProviderSendOutcome,
} from './provider-idempotency-store.js';

/** A row of `provider_idempotency_keys`, as the read after a lost claim returns it. */
interface ProviderIdempotencyRow {
  status: 'claimed' | 'accepted' | 'permanent_error';
  provider_message_id: string | null;
  reason: string | null;
  claim_expires_at: Date;
}

/**
 * How many times a claim inserts and reads before giving up.
 *
 * @remarks
 * A claim that finds the key taken reads the row; when the holder released it in between, the row is
 * gone and the claim starts over. Each round means another worker released the same key meanwhile,
 * so three rounds without an answer is a fault, not contention.
 */
const MAX_CLAIM_ROUNDS = 3;

/**
 * Inserts a claim, or takes over a claim expired at the new one's time; returns a row only when the
 * caller got the claim.
 *
 * @remarks
 * One statement, so two claims racing for the key are ordered by the primary key: the second waits
 * for the first to commit, then finds its claim live and changes nothing.
 */
const CLAIM = `
  INSERT INTO provider_idempotency_keys AS keys (provider, idempotency_key, status, claimed_at, claim_expires_at)
  VALUES ($1, $2, 'claimed', $3, $4)
  ON CONFLICT (provider, idempotency_key) DO UPDATE
     SET claimed_at = EXCLUDED.claimed_at,
         claim_expires_at = EXCLUDED.claim_expires_at
   WHERE keys.status = 'claimed'
     AND keys.claim_expires_at <= EXCLUDED.claimed_at
  RETURNING keys.claimed_at`;

const FIND = `
  SELECT status, provider_message_id, reason, claim_expires_at
    FROM provider_idempotency_keys
   WHERE provider = $1
     AND idempotency_key = $2`;

const SETTLE = `
  UPDATE provider_idempotency_keys
     SET status = $4,
         provider_message_id = $5,
         reason = $6
   WHERE provider = $1
     AND idempotency_key = $2
     AND status = 'claimed'
     AND claimed_at = $3`;

const RELEASE = `
  DELETE FROM provider_idempotency_keys
   WHERE provider = $1
     AND idempotency_key = $2
     AND status = 'claimed'
     AND claimed_at = $3`;

/** Maps the row a lost claim found to what the claim reports. */
function toClaim(row: ProviderIdempotencyRow): ProviderSendClaim {
  if (row.status === 'accepted') {
    return {
      kind: 'settled',
      outcome: {
        kind: 'accepted',
        providerMessageId: row.provider_message_id ?? '',
      },
    };
  }

  if (row.status === 'permanent_error') {
    return {
      kind: 'settled',
      outcome: {
        kind: 'permanent_error',
        reason: row.reason ?? '',
      },
    };
  }

  return {
    kind: 'in_flight',
    claimExpiresAt: row.claim_expires_at,
  };
}

/** The sends to real providers in `provider_idempotency_keys`, each operation one statement on one row. */
export class PostgresProviderIdempotencyStore implements ProviderIdempotencyStore {
  readonly #pool: Queryable;

  /**
   * Creates a store that reads and writes through `pool`.
   *
   * @param pool - The pool, so each operation commits on its own, outside any delivery transaction.
   */
  constructor(pool: Queryable) {
    this.#pool = pool;
  }

  /**
   * {@inheritDoc ProviderIdempotencyStore.claim}
   *
   * @throws {@link Error} When the key was released under the claim three times in a row.
   */
  async claim(
    key: ProviderSendKey,
    window: ProviderClaimWindow,
  ): Promise<ProviderSendClaim> {
    const claimExpiresAt = new Date(window.now.getTime() + window.leaseMs);

    for (let round = 0; round < MAX_CLAIM_ROUNDS; round += 1) {
      const { rows: [claimed] } = await this.#pool.query<{ claimed_at: Date }>(
        CLAIM,
        [
          key.provider,
          key.idempotencyKey,
          window.now,
          claimExpiresAt,
        ],
      );

      if (claimed !== undefined) {
        return {
          kind: 'claimed',
          claimedAt: claimed.claimed_at,
        };
      }

      const { rows: [found] } = await this.#pool.query<ProviderIdempotencyRow>(
        FIND,
        [
          key.provider,
          key.idempotencyKey,
        ],
      );

      if (found !== undefined) {
        return toClaim(found);
      }
    }

    throw new Error(`the provider idempotency key ${key.provider}/${key.idempotencyKey} was released under every claim`);
  }

  /** {@inheritDoc ProviderIdempotencyStore.settle} */
  async settle(
    key: ProviderSendKey,
    claimedAt: Date,
    outcome: ProviderSendOutcome,
  ): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      SETTLE,
      [
        key.provider,
        key.idempotencyKey,
        claimedAt,
        outcome.kind,
        outcome.kind === 'accepted' ? outcome.providerMessageId : null,
        outcome.kind === 'permanent_error' ? outcome.reason : null,
      ],
    );

    return rowCount === 1;
  }

  /** {@inheritDoc ProviderIdempotencyStore.release} */
  async release(
    key: ProviderSendKey,
    claimedAt: Date,
  ): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      RELEASE,
      [
        key.provider,
        key.idempotencyKey,
        claimedAt,
      ],
    );

    return rowCount === 1;
  }
}
