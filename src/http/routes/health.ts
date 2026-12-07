import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpStatus } from '../http-constants.js';
import type { RouteRegistry } from '../openapi.js';

/** Resolves when a dependency answers, rejects when it does not. */
export type Probe = () => Promise<void>;

const TAG = 'health';

const livenessSchema = z.strictObject({ status: z.literal('ok') });

const readinessSchema = z.strictObject({
  status: z.enum([
    'ok',
    'unavailable',
  ]),
  /** Each dependency, by name, and whether it answered. */
  checks: z.record(
    z.string(),
    z.enum([
      'up',
      'down',
    ]),
  ),
});

/**
 * Registers `GET /health/live` and `GET /health/ready`.
 *
 * @remarks
 * Liveness says only that the process answers, so an orchestrator restarts it when it does not; it
 * checks no dependency, or an outage of the database would restart every replica. Readiness asks
 * every probe, at once, on each request: 200 when all answer, 503 otherwise, so a load balancer stops
 * sending traffic to an instance that cannot serve it. A probe's error is logged, never returned.
 *
 * @param app - Where the routes are registered.
 * @param routes - Where they are documented.
 * @param probes - Each dependency the API needs, by name, such as `database`.
 */
export function registerHealthRoutes(
  app: FastifyInstance,
  routes: RouteRegistry,
  probes: Readonly<Record<string, Probe>>,
): void {
  routes.add(
    app,
    {
      method: 'GET',
      url: '/health/live',
      operationId: 'getLiveness',
      summary: 'Whether the process answers',
      tag: TAG,
      result: livenessSchema,
      statuses: { [HttpStatus.ok]: 'The process answers.' },
      handler: async () => Promise.resolve({
        status: HttpStatus.ok,
        body: { status: 'ok' as const },
      }),
    },
  );

  routes.add(
    app,
    {
      method: 'GET',
      url: '/health/ready',
      operationId: 'getReadiness',
      summary: 'Whether every dependency answers',
      tag: TAG,
      result: readinessSchema,
      statuses: {
        [HttpStatus.ok]: 'Every dependency answers.',
        [HttpStatus.serviceUnavailable]: 'At least one dependency does not answer.',
      },
      handler: async ({ request }) => {
        const names = Object.keys(probes);

        const outcomes = await Promise.allSettled(names.map(async (name) => {
          await probes[name]?.();
        }));

        const checks: Record<string, 'up' | 'down'> = {};

        outcomes.forEach((
          outcome,
          index,
        ) => {
          const name = names[index] ?? '';

          checks[name] = outcome.status === 'fulfilled' ? 'up' : 'down';

          if (outcome.status === 'rejected') {
            request.log.error(
              {
                err: outcome.reason,
                probe: name,
              },
              'readiness probe failed',
            );
          }
        });

        const isReady = outcomes.every((outcome) => outcome.status === 'fulfilled');

        return {
          status: isReady ? HttpStatus.ok : HttpStatus.serviceUnavailable,
          body: {
            status: isReady ? 'ok' as const : 'unavailable' as const,
            checks,
          },
        };
      },
    },
  );
}
