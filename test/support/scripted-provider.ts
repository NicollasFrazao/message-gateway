import type { Provider, ProviderRequest, ProviderResponse } from '../../src/application/ports.js';
import type { Channel } from '../../src/domain/channel.js';

/** A scripted answer: any response, with an `accepted` one's id left to the provider. */
export type ScriptedAnswer =
  | Exclude<ProviderResponse, { kind: 'accepted' }>
  | { readonly kind: 'accepted' };

/**
 * A provider that answers from a script, one answer per real send, and `accepted` once the script is
 * spent; idempotent by key as the port requires.
 *
 * An `accepted` answer, scripted or not, carries the provider message id `${name}-${idempotencyKey}`.
 *
 * @remarks
 * `calls` logs every call, `sends` only those that were really attempted: a key already accepted or
 * refused for good is answered with its first result and not sent again.
 */
export class ScriptedProvider implements Provider {
  readonly name: string;

  readonly channel: Channel;

  /** Every request, in the order it came. */
  readonly calls: ProviderRequest[] = [];

  /** The idempotency key of every real send, in order. */
  readonly sends: string[] = [];

  /** Runs before each real send answers, such as to hold it until a test lets it go. */
  beforeAnswer: () => Promise<void> = () => Promise.resolve();

  readonly #script: ScriptedAnswer[];

  readonly #kept = new Map<string, ProviderResponse>();

  constructor(
    name: string,
    channel: Channel,
    script: readonly ScriptedAnswer[] = [],
  ) {
    this.name = name;
    this.channel = channel;
    this.#script = [...script];
  }

  /** Sends one message, or answers the result kept for its key. */
  async send(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls.push(request);

    const kept = this.#kept.get(request.idempotencyKey);

    if (kept !== undefined) {
      return kept;
    }

    const scripted = this.#script.shift() ?? { kind: 'accepted' };

    const response: ProviderResponse = scripted.kind === 'accepted'
      ? {
          kind: 'accepted',
          providerMessageId: `${this.name}-${request.idempotencyKey}`,
        }
      : scripted;

    if (response.kind !== 'rate_limited') {
      this.sends.push(request.idempotencyKey);
    }

    if (
      response.kind === 'accepted'
      || response.kind === 'permanent_error'
    ) {
      this.#kept.set(
        request.idempotencyKey,
        response,
      );
    }

    await this.beforeAnswer();

    return response;
  }
}
