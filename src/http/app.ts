import Fastify, { type FastifyInstance } from 'fastify';
import type { MessageUseCases } from '../application/messages.js';
import type { OptOutUseCases } from '../application/opt-outs.js';
import type { IdGenerator } from '../application/ports.js';
import { installAuthentication, type RequestAuthenticator } from './auth.js';
import type { Digest } from './etag.js';
import { RouteRegistry } from './openapi.js';
import { installProblemHandling } from './problem.js';
import { installRequestIdEcho, requestIdGenerator } from './request-id.js';
import { DEFAULT_REQUEST_LIMIT, installRequestLimit, type RequestLimit } from './request-limit.js';
import { registerAccountRoutes, type AccountLookup } from './routes/account.js';
import { registerHealthRoutes, type Probe } from './routes/health.js';
import { registerMessageRoutes } from './routes/messages.js';
import { registerOpenApiRoute } from './routes/openapi.js';
import { registerOptOutRoutes } from './routes/opt-outs.js';
import { installContentNegotiation, serializerCompiler, validatorCompiler } from './validation.js';

/** What the HTTP app needs from the composition root. */
export interface AppDependencies {
  /** Turns the API key of a request into its account id. */
  authenticator: RequestAuthenticator;
  /** Reads the authenticated account for `GET /v1/account`. */
  getAccount: AccountLookup;
  /** The opt-out use cases behind `/v1/opt-outs`. */
  optOuts: OptOutUseCases;
  /** The message use cases behind `/v1/messages`. */
  messages: MessageUseCases;
  /** The hash the `ETag` of a conditional `GET` is made from, such as SHA-256. */
  digest: Digest;
  /** Each dependency `GET /health/ready` asks, by name. */
  probes: Readonly<Record<string, Probe>>;
  /** Makes the id of a request that brings no valid `X-Request-Id`. */
  requestIds: IdGenerator;
  /** Fastify's logger setting: `false` (the default) or the pino options, such as `{ level: 'info' }`. */
  logger?: boolean | { level: string };
  /** How many requests one caller may make in a window; {@link DEFAULT_REQUEST_LIMIT} when left out. */
  requestLimit?: RequestLimit;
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
 * Bearer authentication under `/v1/`, a per-caller request limit, and the OpenAPI document at `/v1/openapi.json`. Fastify's own
 * schema compilers are replaced by the zod ones, so nothing is validated twice.
 */
export function buildApp(dependencies: AppDependencies): FastifyInstance {
  const routes = new RouteRegistry(dependencies.digest);

  const app = Fastify({
    logger: dependencies.logger ?? false,
    genReqId: requestIdGenerator(dependencies.requestIds),
    requestIdHeader: false,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  installProblemHandling(
    app,
    (path) => routes.allowedMethods(path),
  );

  installRequestIdEcho(app);
  installContentNegotiation(app);

  installAuthentication(
    app,
    dependencies.authenticator,
    (url) => routes.isPublic(url),
  );

  installRequestLimit(
    app,
    dependencies.requestLimit ?? DEFAULT_REQUEST_LIMIT,
  );

  // The routes load after the request limit, in a scope of their own, so its hook reaches every one.
  void app.register((
    scope,
    _options,
    done,
  ) => {
    registerHealthRoutes(
      scope,
      routes,
      dependencies.probes,
    );

    registerAccountRoutes(
      scope,
      routes,
      dependencies.getAccount,
    );

    registerOptOutRoutes(
      scope,
      routes,
      dependencies.optOuts,
    );

    registerMessageRoutes(
      scope,
      routes,
      dependencies.messages,
    );

    registerOpenApiRoute(
      scope,
      routes,
    );

    dependencies.extraRoutes?.(
      scope,
      routes,
    );

    done();
  });

  return app;
}
