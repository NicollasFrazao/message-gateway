import Fastify, { type FastifyInstance } from 'fastify';
import type { MessageBatchUseCases } from '../application/message-batches.js';
import type { MessageUseCases } from '../application/messages.js';
import type { OptOutUseCases } from '../application/opt-outs.js';
import type { IdGenerator } from '../application/ports.js';
import type { ProviderCallbackUseCases } from '../application/provider-callbacks.js';
import type { WebhookDeliveryUseCases } from '../application/webhook-deliveries.js';
import type { WebhookUseCases } from '../application/webhooks.js';
import { installAuthentication, type RequestAuthenticator } from './auth.js';
import { installBackpressure, type BackpressureSettings } from './backpressure.js';
import type { Digest } from './etag.js';
import { RouteRegistry } from './openapi.js';
import { installProblemHandling } from './problem.js';
import { installAccountRateLimit, installIpRateLimit, type RateLimitSettings } from './rate-limit.js';
import { installRequestIdEcho, requestIdGenerator } from './request-id.js';
import { registerAccountRoutes, type AccountLookup } from './routes/account.js';
import { registerHealthRoutes, type Probe } from './routes/health.js';
import { registerMessageBatchRoutes } from './routes/message-batches.js';
import { registerMessageRoutes } from './routes/messages.js';
import { registerOpenApiRoute } from './routes/openapi.js';
import { registerOptOutRoutes } from './routes/opt-outs.js';
import { registerProviderCallbackRoutes } from './routes/provider-callbacks.js';
import { registerWebhookDeliveryRoutes } from './routes/webhook-deliveries.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import { installContentNegotiation, serializerCompiler, validatorCompiler } from './validation.js';

/** What the HTTP app needs from the composition root. */
export interface AppDependencies {
  /** Turns the API key of a request into its account and rate limit. */
  authenticator: RequestAuthenticator;
  /** The per-IP and per-account rate limits of the authenticated routes. */
  rateLimits: RateLimitSettings;
  /** When submissions are refused because the outbox lags behind. */
  backpressure: BackpressureSettings;
  /**
   * Whether `request.ip` is read from `X-Forwarded-For` rather than the socket; `false` (the
   * default) unless a proxy in front overwrites the header.
   */
  trustProxy?: boolean;
  /** Reads the authenticated account for `GET /v1/account`. */
  getAccount: AccountLookup;
  /** The opt-out use cases behind `/v1/opt-outs`. */
  optOuts: OptOutUseCases;
  /** The message use cases behind `/v1/messages`. */
  messages: MessageUseCases;
  /**
   * How long after it is due any message stops being worth sending, as the worker holds it to: what
   * bounds the `expires_at` every message route shows.
   */
  messageTtlSeconds: number;
  /** The batch use cases behind `/v1/message-batches`. */
  batches: MessageBatchUseCases;
  /** The provider callback use cases behind `/v1/providers/{provider}/callbacks`. */
  providerCallbacks: ProviderCallbackUseCases;
  /** The webhook use cases behind `/v1/webhooks`. */
  webhooks: WebhookUseCases;
  /** The webhook delivery use cases behind `/v1/webhooks/{id}/deliveries`. */
  webhookDeliveries: WebhookDeliveryUseCases;
  /** The hash the `ETag` of a conditional `GET` is made from, such as SHA-256. */
  digest: Digest;
  /** Each dependency `GET /health/ready` asks, by name. */
  probes: Readonly<Record<string, Probe>>;
  /** Makes the id of a request that brings no valid `X-Request-Id`. */
  requestIds: IdGenerator;
  /**
   * Fastify's logger setting: `false` (the default) or the pino options, such as `{ level: 'info' }`,
   * with the stream the lines are written to (standard output when left out).
   */
  logger?: boolean | {
    level: string;
    stream?: { write: (line: string) => void };
  };
  /** Registers more routes before the app starts; tests use it to mount routes of their own. */
  extraRoutes?: (
    app: FastifyInstance,
    routes: RouteRegistry,
  ) => void;
}

/**
 * Builds the Fastify app with its routes; the caller decides whether it listens.
 *
 * @remarks
 * Everything the API conventions promise is set up here once, for every route: problem details for
 * every error, the request id, the snake_case wire format, strict zod validation, content negotiation,
 * Bearer authentication under `/v1/` behind a per-IP limit, the per-account limit and its headers,
 * the backpressure on submissions while the outbox lags, and the OpenAPI document at `/v1/openapi.json`. Fastify's own schema compilers are replaced by the
 * zod ones, so nothing is validated twice.
 */
export function buildApp(dependencies: AppDependencies): FastifyInstance {
  const routes = new RouteRegistry(dependencies.digest);

  const app = Fastify({
    logger: dependencies.logger ?? false,
    genReqId: requestIdGenerator(dependencies.requestIds),
    requestIdHeader: false,
    trustProxy: dependencies.trustProxy ?? false,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  installProblemHandling(
    app,
    (path) => routes.allowedMethods(path),
  );

  installRequestIdEcho(app);
  installContentNegotiation(app);

  const isPublic = (url: string): boolean => routes.isPublic(url);

  // The IP limit is added first so it runs before the key lookup it protects.
  installIpRateLimit(
    app,
    dependencies.rateLimits,
    isPublic,
  );

  installAuthentication(
    app,
    dependencies.authenticator,
    isPublic,
  );

  installAccountRateLimit(
    app,
    dependencies.rateLimits,
    isPublic,
  );

  // After the account limit, so a refused submission still carries the RateLimit headers.
  installBackpressure(
    app,
    dependencies.backpressure,
    isPublic,
  );

  registerHealthRoutes(
    app,
    routes,
    dependencies.probes,
  );

  registerAccountRoutes(
    app,
    routes,
    dependencies.getAccount,
  );

  registerOptOutRoutes(
    app,
    routes,
    dependencies.optOuts,
  );

  registerMessageRoutes(
    app,
    routes,
    dependencies.messages,
    dependencies.messageTtlSeconds,
  );

  registerMessageBatchRoutes(
    app,
    routes,
    dependencies.batches,
    dependencies.messageTtlSeconds,
  );

  registerProviderCallbackRoutes(
    app,
    routes,
    dependencies.providerCallbacks,
  );

  registerWebhookRoutes(
    app,
    routes,
    dependencies.webhooks,
  );

  registerWebhookDeliveryRoutes(
    app,
    routes,
    dependencies.webhookDeliveries,
  );

  registerOpenApiRoute(
    app,
    routes,
  );

  dependencies.extraRoutes?.(
    app,
    routes,
  );

  return app;
}
