import type { FastifyReply, FastifyRequest } from 'fastify';
import { HttpHeader, HttpStatus } from './http-constants.js';

/** A cryptographic hash of the UTF-8 bytes of a text, such as SHA-256; handed in, as `node:crypto` stays in the infrastructure. */
export type Digest = (text: string) => Uint8Array;

/** What `If-None-Match: *` means: any current representation matches. */
const ANY_ENTITY_TAG = '*';

/** The prefix of a weak entity tag (RFC 9110, section 8.8.3). */
const WEAK_PREFIX = 'W/';

/**
 * Computes the weak entity tag of a serialized body: `W/"<base64url of its digest>"`.
 *
 * @remarks
 * Weak because the tag stands for the JSON the API wrote, not for its bytes on the wire: the same
 * resource sent compressed, or with its properties in another order by a later version, is still
 * the same representation to a client revalidating its cache.
 */
export function weakEtag(
  body: string,
  digest: Digest,
): string {
  return `${WEAK_PREFIX}"${Buffer.from(digest(body)).toString('base64url')}"`;
}

/** Returns the opaque part of an entity tag, its quotes included, without the weak prefix. */
function opaqueTag(entityTag: string): string {
  const trimmed = entityTag.trim();

  return trimmed.startsWith(WEAK_PREFIX) ? trimmed.slice(WEAK_PREFIX.length) : trimmed;
}

/**
 * Tells whether an `If-None-Match` header matches `etag`, by the weak comparison RFC 9110 prescribes for it.
 *
 * @param ifNoneMatch - The header as received: `*`, or a comma-separated list of entity tags; absent matches nothing.
 * @param etag - The entity tag of the current representation.
 */
export function ifNoneMatchMatches(
  ifNoneMatch: string | undefined,
  etag: string,
): boolean {
  if (ifNoneMatch === undefined) {
    return false;
  }

  const current = opaqueTag(etag);

  return ifNoneMatch.split(',').some((candidate) => candidate.trim() === ANY_ENTITY_TAG || opaqueTag(candidate) === current);
}

/**
 * Builds an `onSend` hook that tags every 200 answer with a weak `ETag` and answers 304, with no body, to a
 * request whose `If-None-Match` already holds it.
 *
 * @remarks
 * It runs after the serializer, so the tag is the hash of exactly the JSON the client would receive:
 * a change to any field, or to the page a list holds, changes it.
 */
export function conditionalResponses(digest: Digest): (
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
) => Promise<unknown> {
  return async (
    request,
    reply,
    payload,
  ) => {
    if (
      reply.statusCode !== HttpStatus.ok
      || typeof payload !== 'string'
    ) {
      return Promise.resolve(payload);
    }

    const etag = weakEtag(
      payload,
      digest,
    );

    reply.header(
      HttpHeader.etag,
      etag,
    );

    if (!ifNoneMatchMatches(
      request.headers[HttpHeader.ifNoneMatch],
      etag,
    )) {
      return Promise.resolve(payload);
    }

    reply.code(HttpStatus.notModified);
    reply.removeHeader(HttpHeader.contentType);

    return Promise.resolve(null);
  };
}
