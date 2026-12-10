import type { FastifyReply, FastifyRequest } from 'fastify';
import { HttpHeader, HttpStatus } from './http-constants.js';
import { HttpProblem } from './problem.js';

/** A cryptographic hash of the UTF-8 bytes of a text, such as SHA-256; handed in, as `node:crypto` stays in the infrastructure. */
export type Digest = (text: string) => Uint8Array;

/** What `If-None-Match: *` means: any current representation matches. */
const ANY_ENTITY_TAG = '*';

/** The prefix of a weak entity tag (RFC 9110, section 8.8.3). */
const WEAK_PREFIX = 'W/';

/** A strong entity tag that holds a version: a non-negative integer, without leading zeros, in quotes. */
const VERSION_TAG = /^"(?<version>0|[1-9]\d*)"$/u;

/** The methods a 304 may answer: RFC 9110 sends any other method with a matching `If-None-Match` a 412. */
const NOT_MODIFIED_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
]);

/** The versions an `If-Match` header accepts: any current one, or those it lists. */
export type ExpectedVersions = 'any' | readonly number[];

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

/**
 * Returns the strong entity tag of a version of a resource: `"<version>"`.
 *
 * @remarks
 * Strong because the version changes with every change to the resource, so two representations with
 * the same tag are the same resource byte for byte, which `If-Match` needs to fence a write.
 */
export function strongEtag(version: number): string {
  return `"${String(version)}"`;
}

/**
 * Reads the versions a write is conditional on from its `If-Match` header.
 *
 * @remarks
 * `If-Match` uses the strong comparison (RFC 9110, section 13.1.1): a weak tag never matches, and
 * neither does a tag that holds no version. Both are left out, so a header with nothing else gives no
 * version and the write fails its precondition.
 *
 * @param ifMatch - The header as received: `*`, or a comma-separated list of entity tags.
 *
 * @returns `any` for `*`, or the versions the header lists, in its order.
 *
 * @throws {@link HttpProblem} When the header is absent: a 428, as a write without it could
 * overwrite a change the client never saw.
 */
export function expectedVersionsOf(ifMatch: string | undefined): ExpectedVersions {
  if (ifMatch === undefined) {
    throw new HttpProblem({
      status: HttpStatus.preconditionRequired,
      code: 'precondition_required',
      detail: 'this request needs If-Match with the ETag of the resource, or *',
    });
  }

  const candidates = ifMatch.split(',').map((candidate) => candidate.trim());

  if (candidates.includes(ANY_ENTITY_TAG)) {
    return 'any';
  }

  return candidates.flatMap((candidate) => {
    const version = VERSION_TAG.exec(candidate)?.groups?.version;

    if (version === undefined) {
      return [];
    }

    const parsed = Number(version);

    return Number.isSafeInteger(parsed) ? [parsed] : [];
  });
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

/**
 * Builds an `onSend` hook that answers 304, with no body, to a `GET` whose `If-None-Match` holds the
 * strong `ETag` its handler set on a 200.
 *
 * @remarks
 * The handler sets the tag from the resource's version (see {@link strongEtag}), as the hook cannot
 * know it. `If-None-Match` still uses the weak comparison, as RFC 9110 prescribes for it.
 */
export function strongConditionalResponses(): (
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
) => Promise<unknown> {
  return async (
    request,
    reply,
    payload,
  ) => {
    const etag = reply.getHeader(HttpHeader.etag);

    if (
      reply.statusCode !== HttpStatus.ok
      || typeof etag !== 'string'
      || !NOT_MODIFIED_METHODS.has(request.method)
      || !ifNoneMatchMatches(
        request.headers[HttpHeader.ifNoneMatch],
        etag,
      )
    ) {
      return Promise.resolve(payload);
    }

    reply.code(HttpStatus.notModified);
    reply.removeHeader(HttpHeader.contentType);

    return Promise.resolve(null);
  };
}
