import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpStatus, MediaType } from '../http-constants.js';
import type { RouteRegistry } from '../openapi.js';

const DOCUMENT_URL = '/v1/openapi.json';

/**
 * Registers `GET /v1/openapi.json`: the OpenAPI 3.1 document of every route, served without an API key.
 *
 * @remarks
 * The document is written on the first request, once every route is registered, and kept. It is sent
 * as prepared JSON, so the response serializer, which would rename its keys to snake_case, never sees it.
 */
export function registerOpenApiRoute(
  app: FastifyInstance,
  routes: RouteRegistry,
): void {
  let document: string | undefined;

  routes.describe({
    method: 'GET',
    url: DOCUMENT_URL,
    operationId: 'getOpenApiDocument',
    summary: 'This OpenAPI document',
    tag: 'meta',
    isPublic: true,
    result: z.looseObject({ openapi: z.string() }),
    statuses: { [HttpStatus.ok]: 'The OpenAPI 3.1 document of the API.' },
  });

  app.get(
    DOCUMENT_URL,
    async (
      _request,
      reply,
    ) => {
      document ??= JSON.stringify(routes.document());

      return reply.code(HttpStatus.ok).type(MediaType.json).send(document);
    },
  );
}
