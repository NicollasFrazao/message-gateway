import type {
  Clock,
  Provider,
  ProviderRequest,
  ProviderResponse,
  Timer,
} from '../../application/ports.js';
import type { Channel } from '../../domain/channel.js';
import { seededRandom } from './seeded-random.js';

const MS_PER_SECOND = 1000;
/** The factor of Box-Muller's radius, `sqrt(-2 ln u)`. */
const BOX_MULLER_FACTOR = -2;
/** The reason of the permanent errors the simulation draws. */
const SIMULATED_PERMANENT_FAILURE = 'simulated_permanent_failure';
/** The reason of the transient errors the simulation draws. */
const SIMULATED_TRANSIENT_FAILURE = 'simulated_transient_failure';
/** The reason a provider gives for a message of a channel it does not deliver. */
const UNSUPPORTED_CHANNEL = 'unsupported_channel';

/**
 * How long a simulated send takes: always the same, or drawn from a normal distribution.
 *
 * @remarks
 * A normal draw below 0 is taken as 0, and every draw is rounded to the millisecond.
 */
export type LatencyDistribution =
  | {
    readonly kind: 'fixed';
    readonly ms: number;
  }
  | {
    readonly kind: 'normal';
    readonly meanMs: number;
    readonly deviationMs: number;
  };

/** How a {@link SimulatedProvider} behaves, and what it runs on. */
export interface SimulatedProviderOptions {
  readonly name: string;
  readonly channel: Channel;
  readonly latency: LatencyDistribution;
  /** The share of sends, in [0, 1], that answer `transient_error`. */
  readonly retryableRate: number;
  /** The share of sends, in [0, 1], that answer `permanent_error`; with `retryableRate`, at most 1. */
  readonly permanentRate: number;
  /** The sends a second the provider takes, sustained and at once; past it, sends answer `rate_limited`. */
  readonly rateLimitPerSecond: number;
  /** Where the provider's random draws start: the same seed and the same calls give the same answers. */
  readonly seed: number;
  /** What the rate limit is measured against. */
  readonly clock: Clock;
  /** What the latency is waited on. */
  readonly timer: Timer;
}

/**
 * A provider that sends nothing: it waits a drawn latency, then answers a drawn result.
 *
 * @remarks
 * Every draw comes from one seeded sequence, the latency first and then the result, so a test with a
 * fixed seed, a fake clock and a fake timer gets the same answers every run. The rate limit is a token
 * bucket of `rateLimitPerSecond` tokens, full at first, refilled continuously on the clock; a refused
 * send draws nothing. Results kept for idempotency stay in memory for the life of the process.
 *
 * An accepted send gets the provider message id `<name>_<n>`, where `n` counts the provider's accepted
 * sends from 1. The id takes no draw, so it leaves the seeded sequence of answers as it was, and a kept
 * answer repeats its id.
 */
export class SimulatedProvider implements Provider {
  /** {@inheritDoc Provider.name} */
  readonly name: string;

  /** {@inheritDoc Provider.channel} */
  readonly channel: Channel;

  readonly #options: SimulatedProviderOptions;

  readonly #random: () => number;

  // A send in flight is kept as its promise, so an overlapping call with
  // the same key waits for it instead of sending a second time.
  readonly #results = new Map<string, Promise<ProviderResponse>>();

  #accepted = 0;

  #tokens: number;

  #refilledAt: number;

  constructor(options: SimulatedProviderOptions) {
    this.name = options.name;
    this.channel = options.channel;
    this.#options = options;
    this.#random = seededRandom(options.seed);
    this.#tokens = options.rateLimitPerSecond;
    this.#refilledAt = options.clock.now().getTime();
  }

  /** {@inheritDoc Provider.send} */
  async send(request: ProviderRequest): Promise<ProviderResponse> {
    const known = this.#results.get(request.idempotencyKey);

    if (known !== undefined) {
      return known;
    }

    if (request.channel !== this.channel) {
      return {
        kind: 'permanent_error',
        reason: UNSUPPORTED_CHANNEL,
      };
    }

    const refusal = this.#takeToken();

    if (refusal !== undefined) {
      return refusal;
    }

    const pending = this.#attempt();

    this.#results.set(
      request.idempotencyKey,
      pending,
    );

    const response = await pending;

    // Only a final answer is kept: a transient error must stay retryable
    // with the same key, as a real provider's would.
    if (response.kind === 'transient_error') {
      this.#results.delete(request.idempotencyKey);
    }

    return response;
  }

  /** Takes one token from the bucket, or says when the next one will be there. */
  #takeToken(): ProviderResponse | undefined {
    const now = this.#options.clock.now().getTime();
    const perSecond = this.#options.rateLimitPerSecond;
    const refill = (now - this.#refilledAt) * perSecond / MS_PER_SECOND;

    this.#tokens = Math.min(
      perSecond,
      this.#tokens + refill,
    );

    this.#refilledAt = now;

    if (this.#tokens >= 1) {
      this.#tokens -= 1;

      return undefined;
    }

    const waitMs = Math.ceil((1 - this.#tokens) * MS_PER_SECOND / perSecond);

    return {
      kind: 'rate_limited',
      retryAt: new Date(now + waitMs),
    };
  }

  async #attempt(): Promise<ProviderResponse> {
    const latencyMs = this.#drawLatency();
    const draw = this.#random();

    await this.#options.timer.wait(latencyMs);

    if (draw < this.#options.permanentRate) {
      return {
        kind: 'permanent_error',
        reason: SIMULATED_PERMANENT_FAILURE,
      };
    }

    if (draw < this.#options.permanentRate + this.#options.retryableRate) {
      return {
        kind: 'transient_error',
        reason: SIMULATED_TRANSIENT_FAILURE,
      };
    }

    this.#accepted += 1;

    return {
      kind: 'accepted',
      providerMessageId: `${this.name}_${this.#accepted}`,
    };
  }

  #drawLatency(): number {
    const latency = this.#options.latency;

    if (latency.kind === 'fixed') {
      return latency.ms;
    }

    // Box-Muller: two uniform draws make one standard normal one. The first
    // is taken from (0, 1] so its logarithm is finite.
    const radius = Math.sqrt(BOX_MULLER_FACTOR * Math.log(1 - this.#random()));
    const standard = radius * Math.cos(2 * Math.PI * this.#random());

    return Math.max(
      0,
      Math.round(latency.meanMs + latency.deviationMs * standard),
    );
  }
}
