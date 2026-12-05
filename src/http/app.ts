import Fastify, { type FastifyInstance } from 'fastify';

const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;

/** Resolves when the database answers, rejects when it does not. */
export type DatabaseProbe = () => Promise<void>;

/** What the HTTP app needs from the composition root. */
export interface AppDependencies {
  /** Asked on every `GET /health`. */
  probeDatabase: DatabaseProbe;
  /** Fastify's logger setting: `false` (the default) or the pino options, such as `{ level: 'info' }`. */
  logger?: boolean | { level: string };
}

/**
 * Builds the Fastify app with its routes; the caller decides whether it listens.
 *
 * @remarks
 * `GET /health` answers 200 when the database answers, and 503 otherwise, so a
 * load balancer stops sending traffic to an instance that cannot reach it. The
 * probe's error is logged, never returned.
 */
export function buildApp(dependencies: AppDependencies): FastifyInstance {
  const app = Fastify({ logger: dependencies.logger ?? false });

  app.get(
    '/health',
    async (
      request,
      reply,
    ) => {
      try {
        await dependencies.probeDatabase();

        return await reply.code(HTTP_OK).send({
          status: 'ok',
          database: 'up',
        });
      } catch (error) {
        request.log.error(
          { err: error },
          'database health probe failed',
        );

        return await reply.code(HTTP_SERVICE_UNAVAILABLE).send({
          status: 'unavailable',
          database: 'down',
        });
      }
    },
  );

  return app;
}
