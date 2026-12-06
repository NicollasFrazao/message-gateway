import type { IncomingMessage } from 'node:http';
import type { FastifyInstance } from 'fastify';
import type { IdGenerator } from '../application/ports.js';
import { HttpHeader } from './http-constants.js';

/** A request id a client may choose: 1 to 128 of letters, digits, `.`, `_` and `-`, safe to log and echo. */
const CLIENT_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/u;

/**
 * Fastify's `genReqId`: the client's `X-Request-Id` when it is valid, a new id otherwise.
 *
 * @remarks
 * Reusing the client's id lets one id follow a request through the client's logs and ours. One that
 * is too long or carries other characters is replaced rather than refused, since it is only a
 * correlation aid, and never echoed, so it cannot inject anything into a log line or a header.
 */
export function requestIdGenerator(ids: IdGenerator): (request: IncomingMessage) => string {
  return (request) => {
    const header = request.headers[HttpHeader.requestId];

    if (
      typeof header === 'string'
      && CLIENT_REQUEST_ID.test(header)
    ) {
      return header;
    }

    return ids.next();
  };
}

/** Echoes the request id in `X-Request-Id` on every response, errors included. */
export function installRequestIdEcho(app: FastifyInstance): void {
  app.addHook(
    'onSend',
    async (
      request,
      reply,
    ) => {
      reply.header(
        HttpHeader.requestId,
        request.id,
      );
    },
  );
}
