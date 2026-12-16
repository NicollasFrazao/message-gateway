import type { WebhookSignatures } from '../application/ports.js';
import { sign } from '../webhook-verify.js';

/**
 * Webhook signatures with `node:crypto`, through the module receivers verify with, so the dispatcher
 * and its receivers share one implementation of the format.
 */
export const hmacWebhookSignatures: WebhookSignatures = {
  /** {@inheritDoc WebhookSignatures.sign} */
  sign,
};
