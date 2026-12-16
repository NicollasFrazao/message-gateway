import { ApplicationError } from './errors.js';
import type { CallbackSignatures, Clock, DeliveryUnitOfWork } from './ports.js';
import { writeWebhookDeliveries, type WebhookFanOutDependencies } from './webhook-fan-out.js';

/** The reason a failure is recorded with when the provider's callback gives none. */
const DEFAULT_FAILURE_REASON = 'provider_reported_failure';

const MS_PER_SECOND = 1000;

/** A timestamp: Unix seconds, digits only, short enough to stay a safe integer. */
const TIMESTAMP_PATTERN = /^\d{1,15}$/;

/**
 * What receiving provider callbacks needs.
 *
 * @remarks
 * `ids`, `metrics` and `onWebhookSkipped` serve the deliveries the status events owe their webhooks.
 */
export interface ProviderCallbackDependencies extends WebhookFanOutDependencies {
  unitOfWork: DeliveryUnitOfWork;
  signatures: CallbackSignatures;
  clock: Clock;
  /**
   * The callback secret of every configured provider, by name, or `null` for a provider configured
   * without one, whose callbacks are all refused.
   */
  callbackSecrets: ReadonlyMap<string, string | null>;
  /** How far, in seconds, a callback's timestamp may be from now, in either direction. */
  timestampToleranceSeconds: number;
}

/** A callback as it arrived, before anything in it is trusted. */
export interface SignedCallback {
  /** The provider the callback claims to come from. */
  provider: string;
  /** When the provider says it sent the callback, in Unix seconds, as received; `undefined` when absent. */
  timestamp: string | undefined;
  /** The signature, as `sha256=<hex>`, as received; `undefined` when absent. */
  signature: string | undefined;
  /** The body exactly as received, which the signature covers. */
  rawBody: string;
}

/** What a provider reports about a message it accepted. */
export interface ProviderStatusReport {
  /** The id the provider gave the message when it accepted it. */
  providerMessageId: string;
  status: 'delivered' | 'failed';
  /** Why the message failed; `provider_reported_failure` when left out. */
  reason?: string;
}

/** A signed callback and the status report its body holds. */
export interface ProviderCallback extends SignedCallback {
  report: ProviderStatusReport;
}

/** Builds the refusal of a callback whose signature cannot be trusted. */
function invalidSignature(detail: string): ApplicationError {
  return new ApplicationError(
    'invalid_signature',
    detail,
  );
}

/**
 * Checks that a callback comes from the provider it names: a configured provider with a secret, a
 * timestamp within the tolerance of now, and the signature of the timestamp and the raw body.
 *
 * @remarks
 * The timestamp is refused in either direction, so neither a callback replayed late nor one dated
 * ahead to outlive the window passes. A replay within the window is harmless: the transitions it asks
 * for are no-ops the second time (ADR 0014).
 *
 * @throws {@link ApplicationError} `not_found` when no provider has this name.
 * @throws {@link ApplicationError} `invalid_signature` when the provider has no secret, or the timestamp or the signature is missing, malformed, out of the tolerance or wrong.
 */
export function verifyProviderCallback(
  dependencies: ProviderCallbackDependencies,
  callback: SignedCallback,
): void {
  const secret = dependencies.callbackSecrets.get(callback.provider);

  if (secret === undefined) {
    throw new ApplicationError(
      'not_found',
      `no provider is named ${callback.provider}`,
    );
  }

  if (secret === null) {
    throw invalidSignature('the provider has no callback secret, so none of its callbacks is accepted');
  }

  if (
    callback.timestamp === undefined
    || !TIMESTAMP_PATTERN.test(callback.timestamp)
  ) {
    throw invalidSignature('the timestamp is missing or not a whole number of Unix seconds');
  }

  const timestamp = Number(callback.timestamp);
  const nowSeconds = dependencies.clock.now().getTime() / MS_PER_SECOND;

  if (Math.abs(nowSeconds - timestamp) > dependencies.timestampToleranceSeconds) {
    throw invalidSignature('the timestamp is outside the tolerance of the current time');
  }

  if (
    callback.signature === undefined
    || !dependencies.signatures.verify(
      secret,
      timestamp,
      callback.rawBody,
      callback.signature,
    )
  ) {
    throw invalidSignature('the signature is missing or does not match the timestamp and the body');
  }
}

/**
 * Verifies a provider's status callback and applies its report: a `sent` message becomes `delivered`,
 * or `failed` with the report's reason, and writes the deliveries that event owes the message's
 * webhooks in the same transaction.
 *
 * @remarks
 * A message in any other status, or no message under the provider's id, changes nothing and is no
 * error: a callback sent twice, or after the message moved on, is answered as if it were applied, so
 * the provider stops resending it.
 *
 * @throws {@link ApplicationError} `not_found` or `invalid_signature`, as {@link verifyProviderCallback} throws them.
 */
export async function receiveProviderCallback(
  dependencies: ProviderCallbackDependencies,
  callback: ProviderCallback,
): Promise<void> {
  verifyProviderCallback(
    dependencies,
    callback,
  );

  const { report } = callback;

  await dependencies.unitOfWork.run(async (scope) => {
    const message = await scope.loadByProviderMessage({
      provider: callback.provider,
      providerMessageId: report.providerMessageId,
    });

    if (message?.status !== 'sent') {
      return;
    }

    const now = dependencies.clock.now();

    if (report.status === 'delivered') {
      message.markDelivered(now);
    } else {
      message.fail(
        now,
        report.reason ?? DEFAULT_FAILURE_REASON,
      );
    }

    await scope.save(message);

    await writeWebhookDeliveries(
      dependencies,
      scope,
      [message],
      now,
    );
  });
}

/** The provider callback use cases, bound to their dependencies. */
export interface ProviderCallbackUseCases {
  /** {@inheritDoc verifyProviderCallback} */
  verify(callback: SignedCallback): void;

  /** {@inheritDoc receiveProviderCallback} */
  receive(callback: ProviderCallback): Promise<void>;
}

/** Builds the provider callback use cases, as a composition root hands them out. */
export function providerCallbackUseCases(dependencies: ProviderCallbackDependencies): ProviderCallbackUseCases {
  return {
    verify: (callback) => {
      verifyProviderCallback(
        dependencies,
        callback,
      );
    },
    receive: (callback) => receiveProviderCallback(
      dependencies,
      callback,
    ),
  };
}
