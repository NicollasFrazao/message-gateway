import type { CallbackSignatures, Clock } from '../../application/ports.js';
import type { CallbackSender, ProviderCallback } from './callback-sender.js';

const MS_PER_SECOND = 1000;

/** Where a {@link FetchCallbackSender} sends, how it signs, and who hears of its failures. */
export interface FetchCallbackSenderOptions {
  /** The gateway's base URL, such as `http://localhost:3000`, without a trailing slash or the `/v1/...` path. */
  readonly baseUrl: string;
  readonly signatures: CallbackSignatures;
  /** What the `X-Callback-Timestamp` of each callback is read from. */
  readonly clock: Clock;
  /** Hears of every callback that got a non-2xx answer or no answer at all. */
  readonly onError: (error: Error) => void;
}

/**
 * Sends provider status callbacks over HTTP with `fetch`, to
 * `<baseUrl>/v1/providers/<provider>/callbacks`.
 *
 * @remarks
 * The body is `{ provider_message_id, status, reason? }`, signed with the provider's secret over the
 * timestamp and the exact bytes sent (ADR 0014). A failed callback is reported to `onError` and not
 * retried: the providers are a simulation, and a lost callback leaves the message `sent`, as a real
 * provider's lost callback would.
 */
export class FetchCallbackSender implements CallbackSender {
  readonly #options: FetchCallbackSenderOptions;

  constructor(options: FetchCallbackSenderOptions) {
    this.#options = options;
  }

  /** {@inheritDoc CallbackSender.send} */
  async send(callback: ProviderCallback): Promise<void> {
    const url = `${this.#options.baseUrl}/v1/providers/${encodeURIComponent(callback.provider)}/callbacks`;

    try {
      const rawBody = JSON.stringify({
        provider_message_id: callback.providerMessageId,
        status: callback.status,
        ...(callback.reason === undefined ? {} : { reason: callback.reason }),
      });

      const timestamp = Math.floor(this.#options.clock.now().getTime() / MS_PER_SECOND);

      const response = await fetch(
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-callback-timestamp': String(timestamp),
            'x-callback-signature': this.#options.signatures.sign(
              callback.secret,
              timestamp,
              rawBody,
            ),
          },
          body: rawBody,
        },
      );

      // Read to the end, so the connection goes back to the pool.
      const answer = await response.text();

      if (!response.ok) {
        this.#options.onError(new Error(`callback to ${url} answered ${response.status}: ${answer}`));
      }
    } catch (error) {
      this.#options.onError(new Error(
        `callback to ${url} failed`,
        { cause: error },
      ));
    }
  }
}
