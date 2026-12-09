import type {
  Clock,
  Provider,
  ProviderRequest,
  ProviderResponse,
  Timer,
} from '../../application/ports.js';
import { randomBytes } from 'node:crypto';
import type { Channel } from '../../domain/channel.js';
import type { CallbackSender } from './callback-sender.js';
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
/** The reason of the delivery failures the simulation reports in its callbacks. */
const SIMULATED_DELIVERY_FAILURE = 'simulated_delivery_failure';
/**
 * Mixed into the seed of the callback draws, so they form a sequence apart from the send draws: a
 * provider that calls back answers its sends as it did before it called back.
 */
const CALLBACK_SEED_SALT = 0x5B_D1_E9_95;
/** The random bytes of an instance's part of the provider message ids, written as twice as many hex digits. */
const INSTANCE_BYTES = 4;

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
  /** What the latency, and the delay of each callback, are waited on. */
  readonly timer: Timer;
  /** The status callback that follows each accepted send; none when left out. */
  readonly callback?: {
    /** The share of accepted sends, in [0, 1], reported `delivered`; the others are reported `failed`. */
    readonly deliveredRate: number;
    /** How long after the acceptance the callback is sent. */
    readonly delayMs: number;
  };
  /**
   * What sets this instance's provider message ids apart from those of the same provider in other
   * processes; random hex digits, drawn apart from the seeded sequence, when left out.
   */
  readonly instance?: string;
  /** The secret the callbacks are signed with; without one, the provider does not call back. */
  readonly callbackSecret?: string | null;
  /** What sends the callbacks; without one, the provider does not call back. */
  readonly callbackSender?: CallbackSender;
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
 * An accepted send gets the provider message id `<name>_<instance>_<n>`, where `n` counts the
 * provider's accepted sends from 1 and `instance` is given or, when left out, random for this object,
 * so two workers running the same provider never hand out the same id. The id takes no seeded draw,
 * so it leaves the seeded sequence of answers as it was, and a kept answer repeats its id.
 *
 * With `callback`, `callbackSecret` and `callbackSender` all given, each accepted send is followed,
 * `callback.delayMs` later on the timer, by one status callback: `delivered` or `failed`, drawn at
 * acceptance from a second seeded sequence, derived from the seed, so the answers of a seed are the
 * same with or without callbacks. The send answers without waiting for it, and a kept answer does not
 * call back again.
 */
export class SimulatedProvider implements Provider {
  /** {@inheritDoc Provider.name} */
  readonly name: string;

  /** {@inheritDoc Provider.channel} */
  readonly channel: Channel;

  readonly #options: SimulatedProviderOptions;

  readonly #random: () => number;

  readonly #callbackRandom: () => number;

  // A send in flight is kept as its promise, so an overlapping call with
  // the same key waits for it instead of sending a second time.
  readonly #results = new Map<string, Promise<ProviderResponse>>();

  readonly #instance: string;

  #accepted = 0;

  #tokens: number;

  #refilledAt: number;

  constructor(options: SimulatedProviderOptions) {
    this.name = options.name;
    this.channel = options.channel;
    this.#options = options;
    this.#instance = options.instance ?? randomBytes(INSTANCE_BYTES).toString('hex');
    this.#random = seededRandom(options.seed);
    this.#callbackRandom = seededRandom(options.seed ^ CALLBACK_SEED_SALT);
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

    const providerMessageId = `${this.name}_${this.#instance}_${this.#accepted}`;

    this.#scheduleCallback(providerMessageId);

    return {
      kind: 'accepted',
      providerMessageId,
    };
  }

  // Not awaited: a real provider answers the send long before it knows the
  // outcome, and the callback reaches the gateway through its HTTP route.
  #scheduleCallback(providerMessageId: string): void {
    const {
      callback,
      callbackSecret,
      callbackSender,
      timer,
    } = this.#options;

    if (
      callback === undefined
      || callbackSecret === undefined
      || callbackSecret === null
      || callbackSender === undefined
    ) {
      return;
    }

    const isDelivered = this.#callbackRandom() < callback.deliveredRate;

    void timer.wait(callback.delayMs).then(async () => callbackSender.send({
      provider: this.name,
      secret: callbackSecret,
      providerMessageId,
      ...(isDelivered ? { status: 'delivered' } : {
        status: 'failed',
        reason: SIMULATED_DELIVERY_FAILURE,
      }),
    }));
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
