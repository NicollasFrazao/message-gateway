import type { FastifyInstance } from 'fastify';
import type { QueueStats } from '../application/ports.js';
import { isAuthenticatedRoute } from './auth.js';
import { HttpHeader, HttpStatus, QUEUE_LAGGING_RETRY_AFTER_SECONDS } from './http-constants.js';
import { HttpProblem } from './problem.js';

/** The method of the routes that add work to the outbox, and so are refused while it lags. */
const SUBMITTING_METHOD = 'POST';

/** How the API pushes back on submissions while the outbox lags, from the composition root. */
export interface BackpressureSettings {
  /** How far behind the outbox is. */
  queueStats: QueueStats;
  /** How old, in seconds, the oldest due outbox row may get before submissions are refused. */
  maxQueueLagSeconds: number;
}

/**
 * Tells whether a route, by its method and URL, is refused while the outbox lags: a `POST` that needs
 * an API key.
 *
 * @param method - The HTTP method of the request, such as `POST`.
 * @param routeUrl - The route's URL in Fastify's form, or `undefined` for a request no route matches.
 * @param isPublic - Whether a route under `/v1/` is reachable without a key.
 */
export function isBackpressuredRoute(
  method: string,
  routeUrl: string | undefined,
  isPublic: (routeUrl: string) => boolean,
): boolean {
  return method === SUBMITTING_METHOD
    && isAuthenticatedRoute(
      routeUrl,
      isPublic,
    );
}

/** Builds the 503 that answers a submission while the outbox lags. */
function queueLagging(): HttpProblem {
  return new HttpProblem({
    status: HttpStatus.serviceUnavailable,
    code: 'queue_lagging',
    detail: 'delivery is behind; retry after the time Retry-After gives',
    headers: { [HttpHeader.retryAfter]: String(QUEUE_LAGGING_RETRY_AFTER_SECONDS) },
  });
}

/**
 * Refuses submissions with a 503 `queue_lagging` while the oldest due outbox row is older than the
 * threshold, so the queue stops growing when the drain falls behind.
 *
 * @remarks
 * Register it after {@link installAccountRateLimit}: hooks of one kind run in the order they were
 * added, so a refused submission has been authenticated and counted, and still carries the
 * `RateLimit` headers. Reads (`GET`) are never refused. When the snapshot cannot be read, the
 * request goes through with a `warn` line: the readiness probe already reports the database.
 *
 * @param app - The app whose submissions are guarded.
 * @param settings - The queue stats and the threshold.
 * @param isPublic - Whether a route under `/v1/` is reachable without a key.
 */
export function installBackpressure(
  app: FastifyInstance,
  settings: BackpressureSettings,
  isPublic: (routeUrl: string) => boolean,
): void {
  app.addHook(
    'preValidation',
    async (request) => {
      if (!isBackpressuredRoute(
        request.method,
        request.routeOptions.url,
        isPublic,
      )) {
        return;
      }

      let oldestPendingAgeSeconds: number;

      try {
        ({ oldestPendingAgeSeconds } = await settings.queueStats.snapshot());
      } catch (error) {
        request.log.warn(
          { err: error },
          'queue stats unavailable; submission let through',
        );

        return;
      }

      if (oldestPendingAgeSeconds > settings.maxQueueLagSeconds) {
        throw queueLagging();
      }
    },
  );
}
