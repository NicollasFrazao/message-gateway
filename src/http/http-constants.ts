/** The status codes the API answers with, by name. */
export const HttpStatus = {
  ok: 200,
  created: 201,
  accepted: 202,
  noContent: 204,
  notModified: 304,
  badRequest: 400,
  unauthorized: 401,
  notFound: 404,
  methodNotAllowed: 405,
  notAcceptable: 406,
  conflict: 409,
  preconditionFailed: 412,
  payloadTooLarge: 413,
  unsupportedMediaType: 415,
  unprocessableContent: 422,
  preconditionRequired: 428,
  tooManyRequests: 429,
  internalServerError: 500,
  serviceUnavailable: 503,
} as const;

/** The header names the API reads or writes, in the lower case Node.js gives them. */
export const HttpHeader = {
  accept: 'accept',
  allow: 'allow',
  authorization: 'authorization',
  callbackSignature: 'x-callback-signature',
  callbackTimestamp: 'x-callback-timestamp',
  contentType: 'content-type',
  etag: 'etag',
  idempotencyKey: 'idempotency-key',
  ifMatch: 'if-match',
  ifNoneMatch: 'if-none-match',
  link: 'link',
  location: 'location',
  rateLimit: 'ratelimit',
  rateLimitPolicy: 'ratelimit-policy',
  requestId: 'x-request-id',
  retryAfter: 'retry-after',
  wwwAuthenticate: 'www-authenticate',
} as const;

/** The media types the API speaks. */
export const MediaType = {
  json: 'application/json',
  mergePatch: 'application/merge-patch+json',
  problem: 'application/problem+json',
} as const;

/** The prefix of every versioned route; everything under it needs an API key unless marked public. */
export const API_PREFIX = '/v1/';

/** The authentication scheme of the API, as `WWW-Authenticate` names it. */
export const BEARER_SCHEME = 'Bearer';

/** How many seconds `Retry-After` asks a client to wait while its idempotency key is in flight. */
export const IN_FLIGHT_RETRY_AFTER_SECONDS = 1;

/** How many seconds `Retry-After` asks a client to wait while the rate limiter is unavailable and failing closed. */
export const RATE_LIMITER_UNAVAILABLE_RETRY_AFTER_SECONDS = 1;

/** How many seconds `Retry-After` asks a client to wait while the outbox lags behind and submissions are refused. */
export const QUEUE_LAGGING_RETRY_AFTER_SECONDS = 10;
