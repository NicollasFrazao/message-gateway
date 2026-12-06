---
type: doc
name: api-conventions
description: The HTTP contract every route follows — versioning, authentication, wire format, validation, errors, request ids and the OpenAPI document
category: architecture
generated: 2026-12-06
status: filled
scaffoldVersion: "2.0.0"
---

# API conventions

What every route of the API promises its clients. The conventions are built once, in `src/http/`,
and every route inherits them by registering through the route registry (`RouteRegistry.add` in
`src/http/openapi.ts`); a route never sets them up itself.

## Versioning and paths

- Every client route lives under `/v1/`. A change that breaks a client is a new version prefix, or at
  least a `feat!:` commit with a `BREAKING CHANGE:` footer.
- Operational routes stay outside the version: `GET /health/live` and `GET /health/ready`.
- The OpenAPI 3.1 document of every route is served at `GET /v1/openapi.json`, without an API key.

| Method | Path | Auth | Answers |
| --- | --- | --- | --- |
| `GET` | `/health/live` | none | `200 {"status":"ok"}` while the process answers |
| `GET` | `/health/ready` | none | `200` when every probe answers, `503` otherwise, with `checks` per dependency |
| `GET` | `/v1/openapi.json` | none | the OpenAPI 3.1 document |
| `GET` | `/v1/account` | Bearer | the account of the key: `id`, `name`, `rate_limit_per_second`, `burst` |

## Authentication

- `Authorization: Bearer <api key>` on every route under `/v1/` except the document. The scheme is
  read in any case.
- A missing, malformed, unknown or revoked key is the same answer: **401**, `WWW-Authenticate: Bearer`
  and a problem body with `code: "unauthenticated"`. The answer never tells which case it was.
- The account a request acts for is always the key's, never one named in the request, so no request
  reads or writes another account.
- Keys, their storage and the cache in front of the lookup are described in [security.md](security.md).

## Wire format

- Request and response bodies are JSON (`application/json`); errors are
  `application/problem+json`.
- **Property names are snake_case on the wire** (`rate_limit_per_second`) and camelCase in the code
  (`rateLimitPerSecond`). The mapping happens in exactly two places: the validator compiler for
  input (body, query and path parameters) and the serializer compiler for output (`src/http/validation.ts`, using `src/http/case.ts`). Handlers and schemas never
  see snake_case.
- The renaming is deep: it walks nested objects and arrays. A future route with a free-form map
  (metadata, push data) must exempt that map, or its keys would be renamed too.
- A request property that is not snake_case (`rateLimit`) is refused as unknown instead of being
  read as the property it would rename to.

## Content negotiation

| Case | Answer |
| --- | --- |
| A body with a `Content-Type` other than `application/json` (parameters such as `charset` allowed) | **415** `unsupported_media_type` |
| A JSON body that does not parse | **400** `malformed_request` |
| An `Accept` header with none of `application/json`, `application/problem+json`, `application/*`, `*/*` | **406** `not_acceptable` |
| No `Accept` header | accepted |

## Validation

- Schemas are zod, written in camelCase, and **strict**: an object rejects properties it does not
  list. Fastify's own (Ajv) compilers are replaced, so nothing is validated twice.
- Every problem with a request is a **422** `validation_failed`, with one entry per problem in
  `errors[]`, each with the **JSON Pointer** (RFC 6901) of the place in the request, written as the
  client sent it: `/foo` for an unknown property `foo`, `/items/0/item_count` for a nested one, `""`
  for the whole body. The entries are sorted by pointer.
- A broken domain rule (a `DomainError`, such as an invalid recipient) is a **422** whose `code` is
  the domain error's code (`invalid_recipient`).
- Responses are parsed by their strict schema before they are written, so a field the schema does not
  list is a 500 instead of a leak.

## Errors: problem details

Every error is RFC 9457 problem details, built in `src/http/problem.ts` by one error handler and the
not-found handler:

```json
{
  "type": "urn:message-gateway:problem:validation_failed",
  "title": "Unprocessable Entity",
  "status": 422,
  "detail": "the request does not match its schema; see errors",
  "code": "validation_failed",
  "request_id": "6f1c2a7e-0d4b-4e8a-9a51-3f0c8f1d2b61",
  "errors": [{ "pointer": "/foo", "detail": "unknown property" }]
}
```

| Status | `code` | When |
| --- | --- | --- |
| 400 | `malformed_request` | the body is not valid JSON, or another client error Fastify raises |
| 401 | `unauthenticated` | no valid API key (with `WWW-Authenticate: Bearer`) |
| 404 | `not_found` | no route answers the path, or the resource does not exist |
| 405 | `method_not_allowed` | the path exists with other methods (listed in `Allow`) |
| 406 | `not_acceptable` | the client does not accept JSON |
| 413 | `payload_too_large` | the body is over Fastify's limit |
| 415 | `unsupported_media_type` | the body is not `application/json` |
| 422 | `validation_failed` or a domain code | the request does not match its schema, or breaks a domain rule |
| 500 | `internal_error` | anything unexpected; the body says nothing about the cause, the log has it |

- `code` is stable and meant for clients to branch on; `title` and `detail` are for people and may
  change. `type` is `urn:message-gateway:problem:<code>`.
- `errors[]` is present only when there are field errors (422).
- Application errors (`ApplicationError` in `src/application/errors.ts`) carry a `code` that maps to a
  status: `unauthenticated` → 401, `not_found` → 404.

## Request id

- A client may send `X-Request-Id`; one matching `^[A-Za-z0-9._-]{1,128}$` is used as the request's
  id. Anything else, or no header, gets a new UUID. An invalid id is replaced, never refused and never
  echoed.
- Every response carries the id in `X-Request-Id`, errors included, and every problem body carries
  it in `request_id`. The server log lines of the request carry it as `reqId`.

## The OpenAPI document

- Written from the route registry: each route's zod schemas become JSON Schema 2020-12 through
  `z.toJSONSchema`, with property names renamed to snake_case. The document adds the problem schema
  (`#/components/schemas/Problem`), the `apiKey` Bearer security scheme, and the problem responses
  each operation may answer (406 and 500 everywhere, 401 behind authentication, 400/415/422 with a
  body, plus the route's own).
- `npm run lint:openapi` dumps the document (`scripts/openapi-dump.ts`) and lints it with Redocly's
  recommended rules; it is part of `npm run gate`.
- Every HTTP integration test calls through `ConformantClient`
  (`test/integration/http/openapi-conformance.ts`), which fails a test whose response is not in the
  document or does not match its schema.

## Adding a route

1. Write the request and response schemas in camelCase with `z.strictObject`.
2. Register it with `routes.add(app, { method, url, operationId, summary, tag, body?, result,
   statuses, problems?, handler })` in a module under `src/http/routes/`, called from `buildApp`.
3. The handler receives the validated camelCase body and returns `{ status, body }` with a status
   listed in `statuses`.
4. Throw a `DomainError` or an `ApplicationError` for refusals; never build an error response by hand.
5. Test it in `test/integration/http/` through the conformance client, and list it in the README.
