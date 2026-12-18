import type { Clock, ProviderResponse } from '../../application/ports.js';
import type {
  ProviderIdempotencyStore,
  ProviderSendKey,
  ProviderSendOutcome,
} from '../provider-idempotency-store.js';

/** The reason a send answers while another worker holds its claim. */
const SEND_IN_PROGRESS = 'send_in_progress';

/** What an {@link IdempotentSend} keeps its sends in, and how it reports a failing store. */
export interface IdempotentSendOptions {
  /** The record of the sends, shared by every worker that sends through this provider. */
  readonly store: ProviderIdempotencyStore;
  /** The configured name of the provider, the first half of every key it stores. */
  readonly provider: string;
  /** What the claims are timed on. */
  readonly clock: Clock;
  /**
   * How long, in milliseconds and more than zero, a claim holds before another worker may take it
   * over: longer than the provider call can take, so a live call is never sent twice.
   */
  readonly claimTtlMs: number;
  /**
   * Hears a settle or a release that threw after the provider answered; the answer is returned
   * anyway, and the claim expires by itself.
   */
  readonly onStoreError: (
    error: unknown,
    key: ProviderSendKey,
  ) => void;
}

/**
 * Sends through a real provider at most once per idempotency key once the provider answered for
 * good, across workers through the store and within one process through the promise in flight.
 *
 * @remarks
 * Each send claims its key first. A settled key replays its answer without a call; a claim another
 * worker holds answers `transient_error` `send_in_progress`; a free key, or one whose claim expired,
 * is the caller's, who calls the provider. `accepted` and `permanent_error` are then settled, and
 * `transient_error`, `timeout` and `rate_limited` released, so a retry with the same key calls the
 * provider again. A call that throws releases its claim, and the error is rethrown. A claim that
 * throws is rethrown at once: nothing was sent.
 *
 * A `timeout` is released too, though the provider may have sent: the retry may send twice, the at
 * least once of ADR 0007.
 */
export class IdempotentSend {
  readonly #options: IdempotentSendOptions;

  // A send in flight is kept as its promise, so an overlapping call with the
  // same key joins it instead of being answered send_in_progress, a
  // transient error that would count against the provider's breaker.
  readonly #inFlight = new Map<string, Promise<ProviderResponse>>();

  constructor(options: IdempotentSendOptions) {
    this.#options = options;
  }

  /**
   * Answers the send of `idempotencyKey`: the stored answer, the answer of the same send in flight
   * in this process, `send_in_progress`, or the answer of `call`, made once the key is claimed.
   *
   * @param idempotencyKey - The key the send carries.
   * @param call - The provider call; it may throw when the provider cannot be reached.
   *
   * @throws Whatever the store's claim, or `call`, throws.
   */
  async send(
    idempotencyKey: string,
    call: () => Promise<ProviderResponse>,
  ): Promise<ProviderResponse> {
    const joined = this.#inFlight.get(idempotencyKey);

    if (joined !== undefined) {
      return joined;
    }

    const pending = this.#claimAndCall(
      {
        provider: this.#options.provider,
        idempotencyKey,
      },
      call,
    );

    this.#inFlight.set(
      idempotencyKey,
      pending,
    );

    try {
      return await pending;
    } finally {
      this.#inFlight.delete(idempotencyKey);
    }
  }

  async #claimAndCall(
    key: ProviderSendKey,
    call: () => Promise<ProviderResponse>,
  ): Promise<ProviderResponse> {
    const claim = await this.#options.store.claim(
      key,
      {
        now: this.#options.clock.now(),
        leaseMs: this.#options.claimTtlMs,
      },
    );

    if (claim.kind === 'settled') {
      return claim.outcome;
    }

    if (claim.kind === 'in_flight') {
      return {
        kind: 'transient_error',
        reason: SEND_IN_PROGRESS,
      };
    }

    let response: ProviderResponse;

    try {
      response = await call();
    } catch (error) {
      await this.#release(
        key,
        claim.claimedAt,
      );

      throw error;
    }

    const outcome = finalOutcome(response);

    if (outcome === undefined) {
      await this.#release(
        key,
        claim.claimedAt,
      );
    } else {
      await this.#settle(
        key,
        claim.claimedAt,
        outcome,
      );
    }

    return response;
  }

  async #settle(
    key: ProviderSendKey,
    claimedAt: Date,
    outcome: ProviderSendOutcome,
  ): Promise<void> {
    try {
      await this.#options.store.settle(
        key,
        claimedAt,
        outcome,
      );
    } catch (error) {
      this.#options.onStoreError(
        error,
        key,
      );
    }
  }

  async #release(
    key: ProviderSendKey,
    claimedAt: Date,
  ): Promise<void> {
    try {
      await this.#options.store.release(
        key,
        claimedAt,
      );
    } catch (error) {
      this.#options.onStoreError(
        error,
        key,
      );
    }
  }
}

/** The answer to keep for good, or `undefined` for one a retry must call the provider again after. */
function finalOutcome(response: ProviderResponse): ProviderSendOutcome | undefined {
  if (
    response.kind === 'accepted'
    || response.kind === 'permanent_error'
  ) {
    return response;
  }

  return undefined;
}
