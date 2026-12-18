/** The send a provider idempotency record belongs to: one key of one provider. */
export interface ProviderSendKey {
  /** The configured name of the provider the send goes to. */
  provider: string;
  /** The key the send carries, `messageId:attempt`. */
  idempotencyKey: string;
}

/** The answer of a provider a send is settled with: the ones that never change on a retry. */
export type ProviderSendOutcome =
  | {
    kind: 'accepted';
    providerMessageId: string;
  }
  | {
    kind: 'permanent_error';
    reason: string;
  };

/** What a claim found: the send is the caller's, another worker's, or already answered. */
export type ProviderSendClaim =
  | {
    /** The caller holds the send and calls the provider; `claimedAt` fences its settle and release. */
    kind: 'claimed';
    claimedAt: Date;
  }
  | {
    /** Another claim holds the send until `claimExpiresAt`; the caller does not call the provider. */
    kind: 'in_flight';
    claimExpiresAt: Date;
  }
  | {
    /** The provider already answered the send; the caller replays the answer without calling it. */
    kind: 'settled';
    outcome: ProviderSendOutcome;
  };

/** The moment of a claim and how long it holds the send. */
export interface ProviderClaimWindow {
  /** When the claim is taken. */
  now: Date;
  /** How long, in milliseconds and more than zero, the claim holds before another claimer may take it over. */
  leaseMs: number;
}

/**
 * The record of the sends to real providers, so a send repeated after a crash or a lost lease never
 * reaches the provider twice once it was answered.
 *
 * @remarks
 * An infrastructure seam, not an application port: the real provider adapters use it around their
 * calls, and `Provider` does not change. Each operation is one atomic step on one key; of two claims
 * racing for a free or expired key, exactly one gets `claimed`.
 */
export interface ProviderIdempotencyStore {
  /**
   * Claims a send before its provider call.
   *
   * @remarks
   * A free key, or one whose claim expired at or before `window.now`, becomes the caller's; a claim
   * still in flight or a settled send is reported as it is.
   */
  claim(
    key: ProviderSendKey,
    window: ProviderClaimWindow,
  ): Promise<ProviderSendClaim>;

  /**
   * Records the provider's final answer to a claimed send, so later claims replay it.
   *
   * @param key - The send.
   * @param claimedAt - The `claimedAt` of the caller's claim.
   * @param outcome - The answer to keep.
   *
   * @returns Whether the claim still held; `false` when another claimer took it over, or the send is
   * settled or released, and nothing changed.
   */
  settle(
    key: ProviderSendKey,
    claimedAt: Date,
    outcome: ProviderSendOutcome,
  ): Promise<boolean>;

  /**
   * Gives a claimed send back, after an answer worth retrying, so the next attempt claims it at once.
   *
   * @param key - The send.
   * @param claimedAt - The `claimedAt` of the caller's claim.
   *
   * @returns Whether the claim still held; `false` when another claimer took it over, or the send is
   * settled or released, and nothing changed.
   */
  release(
    key: ProviderSendKey,
    claimedAt: Date,
  ): Promise<boolean>;
}
