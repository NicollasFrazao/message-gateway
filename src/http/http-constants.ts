/** The status codes the API answers with, by name. */
export const HttpStatus = {
  ok: 200,
  created: 201,
  noContent: 204,
  notModified: 304,
  badRequest: 400,
  unauthorized: 401,
  notFound: 404,
  methodNotAllowed: 405,
  notAcceptable: 406,
  payloadTooLarge: 413,
  unsupportedMediaType: 415,
  unprocessableContent: 422,
  internalServerError: 500,
  serviceUnavailable: 503,
} as const;

/** The header names the API reads or writes, in the lower case Node.js gives them. */
export const HttpHeader = {
  accept: 'accept',
  allow: 'allow',
  authorization: 'authorization',
  contentType: 'content-type',
  etag: 'etag',
  ifNoneMatch: 'if-none-match',
  link: 'link',
  requestId: 'x-request-id',
  wwwAuthenticate: 'www-authenticate',
} as const;

/** The media types the API speaks. */
export const MediaType = {
  json: 'application/json',
  problem: 'application/problem+json',
} as const;

/** The prefix of every versioned route; everything under it needs an API key unless marked public. */
export const API_PREFIX = '/v1/';

/** The authentication scheme of the API, as `WWW-Authenticate` names it. */
export const BEARER_SCHEME = 'Bearer';
