/** What a simulated provider reports about a message it accepted, in one status callback. */
export interface ProviderCallback {
  /** The name of the provider that calls back, as `PROVIDERS` lists it. */
  readonly provider: string;
  /** The secret the callback is signed with: the provider's `PROVIDER_<NAME>_CALLBACK_SECRET`. */
  readonly secret: string;
  /** The id the provider gave the message when it accepted it. */
  readonly providerMessageId: string;
  readonly status: 'delivered' | 'failed';
  /** Why the message failed; left out for `delivered`. */
  readonly reason?: string;
}

/**
 * Sends the status callbacks of the simulated providers to the gateway, as a real provider would.
 *
 * @remarks
 * An infrastructure interface, not a port: only the simulated providers call back, and the
 * application receives callbacks through the HTTP route, never through this.
 */
export interface CallbackSender {
  /**
   * Signs and sends one callback; resolves once it is answered or has failed.
   *
   * @remarks
   * It never rejects: a failure is the sender's to report, as nothing waits on a callback.
   */
  send(callback: ProviderCallback): Promise<void>;
}
