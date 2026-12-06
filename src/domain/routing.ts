import type { Channel } from './channel.js';
import type { CircuitBreaker } from './circuit-breaker.js';
import { InvalidRoutePlanError } from './errors.js';

/** The providers of a channel, in the order they are tried. */
export interface RoutePlan {
  readonly channel: Channel;
  readonly providers: readonly string[];
}

/** The provider to call next, or why there is none. */
export type ProviderChoice =
  | {
    readonly kind: 'provider';
    readonly provider: string;
  }
  | {
    readonly kind: 'none';
    readonly reason: 'all_breakers_open';
    /** The providers whose breaker refused the call, in plan order. */
    readonly openProviders: readonly string[];
  };

/**
 * Creates the route plan of a channel.
 *
 * @throws {@link InvalidRoutePlanError} when the plan has no provider, or lists one twice.
 */
export function createRoutePlan(
  channel: Channel,
  providers: readonly string[],
): RoutePlan {
  if (providers.length === 0) {
    throw new InvalidRoutePlanError(`the route plan for ${channel} has no provider`);
  }

  if (new Set(providers).size !== providers.length) {
    throw new InvalidRoutePlanError(`the route plan for ${channel} lists a provider twice`);
  }

  return Object.freeze({
    channel,
    providers: Object.freeze([...providers]),
  });
}

/**
 * Chooses the provider for the next attempt: the first in the plan whose breaker allows a call and
 * that was not the one just tried.
 *
 * @remarks
 * Moving past the provider that just failed is the failover. When it is the only provider whose
 * breaker still allows a call, it is chosen again, so a plan of one provider still retries. When
 * every breaker refuses, there is no provider, and the choice says which ones are open.
 *
 * @param plan - The providers of the message's channel, in order.
 * @param attempts - The provider of each attempt made so far, oldest first.
 * @param breakers - The breaker of each provider; a provider with none is treated as closed.
 * @param now - The time the breakers are read at.
 */
export function nextProvider(
  plan: RoutePlan,
  attempts: readonly string[],
  breakers: ReadonlyMap<string, CircuitBreaker>,
  now: Date,
): ProviderChoice {
  const justTried = attempts.at(-1);
  const available = plan.providers.filter((provider) => breakers.get(provider)?.allowsCall(now) ?? true);
  const chosen = available.find((provider) => provider !== justTried) ?? available[0];

  if (chosen === undefined) {
    return {
      kind: 'none',
      reason: 'all_breakers_open',
      openProviders: plan.providers,
    };
  }

  return {
    kind: 'provider',
    provider: chosen,
  };
}
