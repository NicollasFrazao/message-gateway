# message-gateway

An HTTP service that accepts messages for several channels (e-mail, SMS, push) and delivers them
through pluggable providers: idempotent submission, an outbox drained by workers, retries with
backoff, failover between providers guarded by circuit breakers, an opt-out list, per-account rate
limits, and signed status webhooks.

Work in progress; the plan is in the [issues](https://github.com/NicollasFrazao/message-gateway/issues).
Today the service has its foundation and the HTTP baseline: accounts with API keys, Bearer
authentication, problem details, request ids, snake_case JSON, strict validation, an OpenAPI 3.1
document, liveness and readiness checks, opt-outs, webhook registration (the endpoints status events
will be posted to, each with its signing secret), and idempotent message submission that stores
each message with its outbox record in one transaction. The worker drains the outbox through
simulated providers, with retries, expiry (a global deadline, or a message's own `expires_at` when it
comes first) and a graceful shutdown.

## Run it

Requirements: Node.js 22 and Docker.

```bash
npm ci
docker compose up -d --wait    # PostgreSQL 16 on localhost:5432 (user/password/db: gateway), PgBouncer on 6432, Redis 7 on 6379
npm run migrate                # applies migrations/ in name order, on PostgreSQL directly
npm run maintenance            # partitions ahead, retention, idempotency key expiry; the worker also runs it hourly
npm run account:create -- --name "Acme"   # creates an account and prints its API key, once
npm run start:api              # http://localhost:3000
npm run start:worker           # the worker, in another terminal
```

```bash
curl -i localhost:3000/health/ready
# 200 {"status":"ok","checks":{"database":"up","redis":"up"}}, or 503 {"status":"unavailable","checks":{"database":"down","redis":"up"}}
curl -H "Authorization: Bearer mgw_..." localhost:3000/v1/account
# 200 {"id":"...","name":"Acme","rate_limit_per_second":10,"burst":20}
curl -i -H "Authorization: Bearer mgw_..." -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" localhost:3000/v1/messages \
  -d '{"channel":"sms","recipient":"+55 11 98765-4321","content":{"text":"Your code is 1234"}}'
# 201, Location: /v1/messages/..., {"id":"...","status":"queued",...}; the same key again gets the same bytes
# add "expires_at":"2026-12-16T18:00:00-03:00" to drop the message rather than send it after then;
# every message answers expires_at, its effective deadline
```

### Real providers on AWS

Every provider is simulated unless its `PROVIDER_<NAME>_KIND` says otherwise. To send e-mail through
Amazon SES and SMS through AWS End User Messaging SMS, give the providers of those channels a real
kind and its settings (see [Configuration](#configuration)), for example:

```bash
export PROVIDER_EMAIL_PRIMARY_KIND=ses
export PROVIDER_EMAIL_PRIMARY_REGION=eu-west-1
export PROVIDER_EMAIL_PRIMARY_FROM_ADDRESS=noreply@example.com   # verified in SES
export PROVIDER_SMS_PRIMARY_KIND=aws_sms
export PROVIDER_SMS_PRIMARY_REGION=eu-west-1
export PROVIDER_SMS_PRIMARY_ORIGINATION_IDENTITY=+15550100       # a number, sender id or pool of the account
```

What the AWS account owner sets up first:

- **SES**: the sender address or its domain verified in the region. While the account is in the SES
  sandbox, every recipient must be verified too, and sending is capped.
- **AWS End User Messaging SMS**: an origination identity (a phone number, sender id or pool) in the
  region. While the account is in the SMS sandbox, every destination number must be verified.
- **Credentials**: a least-privilege IAM role (or user) that allows only `ses:SendEmail` and
  `sms-voice:SendTextMessage`, reached through the SDK's default chain (the environment, a profile
  of the shared files, or the instance or task role). The gateway never takes AWS keys in its own
  settings.
- **Cost**: an AWS Budgets alert on the account, since every send through a real provider is billed.

A message sent through a real provider stays `sent` once the provider accepts it: its `delivered`
or `failed` status events from AWS are not received yet, so only a simulated provider's callbacks
move a message past `sent` today.

Before routing traffic to them, check both providers by hand with the opt-in smoke script, which
sends one e-mail and one SMS and prints each provider's name and `MessageId`:

```bash
npm run smoke:aws -- --email email_primary:ana@example.com --sms sms_primary:+5511987654321
# email_primary (email) accepted: MessageId 0102018f...
# sms_primary (sms) accepted: MessageId 5f1c...
```

Either part may be left out. The script reads the same configuration as the worker, through
`loadConfig`, and needs no database: each send carries a fresh idempotency key over an in-memory
idempotency store. It exits 1, with the reason, when a named provider is not configured or is
simulated, a setting is missing (the variable is named), the default chain finds no AWS
credentials, or a send answers anything other than `accepted` (the answer and its reason are
printed). It never prints credentials. It costs a message each run, so it is in neither CI nor
`npm run gate`.

## Configuration

Read from the environment and validated at startup by `src/config.ts`; an invalid value stops the
process with the variable's name.

| Variable | Default | Accepts |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://gateway:gateway@localhost:6432/gateway` (PgBouncer) | a `postgres://` or `postgresql://` URL: where the API, the worker, maintenance and `account:create` connect |
| `MIGRATION_DATABASE_URL` | `DATABASE_URL` when set, else `postgres://gateway:gateway@localhost:5432/gateway` | a `postgres://` or `postgresql://` URL: where `npm run migrate` connects; PostgreSQL directly, never PgBouncer in transaction mode |
| `API_DATABASE_POOL_SIZE` | `10` | an integer ≥ 1: the most connections one API replica opens |
| `WORKER_DATABASE_POOL_SIZE` | `4` | an integer ≥ 2: the most connections one worker opens, shared by maintenance, the outbox drain and the webhook dispatcher |
| `WORKER_MAX_IN_FLIGHT` | `16` | an integer ≥ 1: the deliveries one worker handles at once, whatever their provider (`WORKER_CONCURRENCY`, its former name, is refused) |
| `PROVIDER_<NAME>_KIND` | `simulated` | `simulated`, `ses` or `aws_sms`: how the provider named in `PROVIDERS` is built. `ses` sends e-mail through Amazon SES and delivers the `email` channel only; `aws_sms` sends texts through AWS End User Messaging SMS and delivers the `sms` channel only. A variable of another kind set on a provider is refused |
| `PROVIDER_<NAME>_REGION` | required when `ses` or `aws_sms` | an AWS region such as `eu-west-1`: the SES or the AWS End User Messaging SMS endpoint |
| `PROVIDER_<NAME>_FROM_ADDRESS` | required when `ses` | an e-mail address verified in SES: what the e-mails are sent from |
| `PROVIDER_<NAME>_CONFIGURATION_SET` | unset | letters, digits, `_` and `-`, at most 64: the SES configuration set the sends name |
| `PROVIDER_<NAME>_ORIGINATION_IDENTITY` | required when `aws_sms` | a phone number, sender id or pool, or one of their ids or ARNs: what the texts are sent from |
| `PROVIDER_<NAME>_MESSAGE_TYPE` | `transactional` | `transactional` or `promotional`: the message type of an `aws_sms` provider's texts |
| `PROVIDER_<NAME>_TIMEOUT_MS` | `10000` | an integer from 1 to 30000: how long a connection and a request to SES or AWS End User Messaging SMS may each take; a call past it is a `timeout`, retried, and the service may have sent it |
| `PROVIDER_<NAME>_CONCURRENCY` | `8` | an integer ≥ 1: the most calls one worker may have in flight to that provider; a provider at its limit makes its messages wait in the queue while the others keep flowing |
| `WORKER_SHUTDOWN_DEADLINE_MS` | `10000` | an integer ≥ 0: how long a stopping worker waits for deliveries in flight before releasing them |
| `MESSAGE_TTL_SECONDS` | `86400` | an integer ≥ 1: how long after it is due a message may still be sent, then it fails as `expired`; a message's own `expires_at` applies when it comes first. The API and the worker must have the same value: the API counts each message's `expires_at` with it |
| `RETRY_BASE_DELAY_MS`, `RETRY_MAX_DELAY_MS`, `RETRY_MAX_ATTEMPTS` | `1000`, `300000`, `5` | integers ≥ 1, the cap at least the base: the backoff and the most attempts a message gets |
| `CIRCUIT_BREAKER_FAILURE_THRESHOLD`, `CIRCUIT_BREAKER_WINDOW_MS`, `CIRCUIT_BREAKER_COOLDOWN_MS` | `5`, `30000`, `30000` | integers ≥ 1: the failures within the window that open a provider's breaker, shared by every worker in Redis, and how long it stays open before a probe |
| `PROVIDER_<NAME>_CALLBACK_SECRET` | unset | at least 32 characters, the same in the API and the worker: the secret a provider signs its status callbacks with; without one, the provider does not call back and the API refuses callbacks in its name |
| `CALLBACK_BASE_URL` | `http://localhost:<PORT>` | an `http://` or `https://` URL, read by the worker: the API its simulated providers call back |
| `WEBHOOK_TIMEOUT_MS` | `10000` | an integer ≥ 1, read by the worker: the most one webhook post may take, from connecting to the response's status line; past it the attempt is a `timeout`, retried |
| `WEBHOOK_MAX_ATTEMPTS` | `10` | an integer ≥ 1: the most posts of one webhook delivery, the first one included; retries also stop 24 hours after the delivery was written |
| `WEBHOOK_RETRY_BASE_DELAY_MS`, `WEBHOOK_RETRY_MAX_DELAY_MS` | `1000`, `3600000` | integers ≥ 1, the cap at least the base: the backoff with full jitter between webhook posts, unless the receiver's `Retry-After` asks otherwise |
| `WEBHOOK_MAX_IN_FLIGHT` | `16` | an integer ≥ 1: the webhook posts one worker has in flight at once |
| `NODE_ENV` | `production` | `development`, `test` or `production`; only `development` lets a webhook point at `http://localhost` |
| `PORT` | `3000` | an integer from 1 to 65535 |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent` |
| `API_KEY_CACHE_TTL_SECONDS` | `30` | an integer ≥ 0: how long an API key lookup is cached (`0` turns it off), and so how long a revoked key keeps working |
| `REDIS_URL` | `redis://localhost:6379` | a `redis://` or `rediss://` URL, or a Unix socket as `unix:///path/to/redis.sock`, optionally with `?db=N` |

An `ses` or `aws_sms` provider takes its AWS credentials from the SDK's default chain only (the environment, the
shared files, or the instance or task role); the gateway holds no AWS keys, and nothing reaches AWS
until its first send. With no `KIND` set, every provider is simulated and nothing needs credentials.
See [ADR 0020](.context/docs/adr/0020-real-providers-on-aws.md).

The full list, and the connection budget the pool sizes must fit behind PgBouncer (with a worked
example), are in [architecture.md](.context/docs/architecture.md#configuration).

## Endpoints

| Method | Path | Auth | Answers |
| --- | --- | --- | --- |
| `GET` | `/health/live` | none | `200` while the process answers |
| `GET` | `/health/ready` | none | `200` when every dependency answers, `503` otherwise |
| `GET` | `/v1/openapi.json` | none | the OpenAPI 3.1 document of the API |
| `GET` | `/v1/account` | Bearer | the account of the key: `id`, `name`, `rate_limit_per_second`, `burst` |
| `POST` | `/v1/opt-outs` | Bearer | opts a recipient out of a channel: `201`, or `200` with the existing opt-out |
| `GET` | `/v1/opt-outs` | Bearer | the account's opt-outs, paginated (`limit`, `cursor`, `channel`), with `ETag` |
| `GET` | `/v1/opt-outs/{id}` | Bearer | one opt-out, with `ETag`; `404` for another account's |
| `DELETE` | `/v1/opt-outs/{id}` | Bearer | `204`, then `404` |
| `POST` | `/v1/messages` | Bearer | submits a message; needs `Idempotency-Key`: `201` with `Location`, the same bytes on a retry, `409` + `Retry-After` while the key is in flight, `422` for the key reused with another body |
| `GET` | `/v1/messages` | Bearer | the account's messages, newest first, paginated (`limit`, `cursor`, `status`, `channel`, `batch_id`, `created_from`, `created_to`), with `ETag` |
| `GET` | `/v1/messages/{id}` | Bearer | one message with its status history, with `ETag`; `404` for another account's |
| `GET` | `/v1/messages/{id}/events` | Bearer | the message's status history, oldest first, paginated (`limit`, `cursor`), with `ETag`; `404` for another account's |
| `POST` | `/v1/message-batches` | Bearer | submits 1 to 1000 messages, each with an optional key of its own; needs `Idempotency-Key`: `201` with `Location` and each item's outcome (`accepted`, `rejected`, `replayed` or `invalid` with problem details), never `207` |
| `GET` | `/v1/message-batches/{id}` | Bearer | one batch with the outcome of each item, with `ETag`; `404` for another account's; its messages are `GET /v1/messages?batch_id=` |
| `POST` | `/v1/webhooks` | Bearer | registers a webhook (`url`, `events`, `enabled`): `201` with its signing `secret`, shown only here; at most 10 per account; `422` for a URL that reaches a private or reserved address |
| `GET` | `/v1/webhooks` | Bearer | the account's webhooks, paginated, without their secrets, with `ETag` |
| `GET` | `/v1/webhooks/{id}` | Bearer | one webhook, without its secret, with its strong `ETag`; `404` for another account's |
| `PATCH` | `/v1/webhooks/{id}` | Bearer | a JSON Merge Patch; needs `If-Match`: `200`, `412` for a stale `ETag`, `428` without one |
| `DELETE` | `/v1/webhooks/{id}` | Bearer | `204`, then `404` |
| `POST` | `/v1/webhooks/{id}/secret-rotations` | Bearer | `201` with a new `secret`; the old one keeps signing for 24 hours |
| `GET` | `/v1/webhooks/{id}/deliveries` | Bearer | the webhook's deliveries, newest first, paginated, with `status` and `event` filters and a weak `ETag`; `422` for an invalid filter |
| `GET` | `/v1/webhooks/{id}/deliveries/{delivery_id}` | Bearer | one delivery with its `attempt_history`, oldest first, and a weak `ETag`; `404` through another webhook or account, or once the webhook is deleted |
| `POST` | `/v1/webhooks/{id}/deliveries/{delivery_id}/attempts` | Bearer | one more attempt of a `failed` delivery, under a new 24-hour deadline: `202` with `Location` and the `pending` delivery; `409` `delivery_not_failed` otherwise |

`GET /health` was replaced by `/health/live` and `/health/ready`. Errors are
`application/problem+json` with a stable `code` and the `request_id`; bodies are snake_case JSON. The
conventions are in [.context/docs/api-conventions.md](.context/docs/api-conventions.md).

## Verifying a webhook

Every webhook delivery carries `X-Webhook-Signature: t=<unix seconds>,v1=<hex>`, where each `v1` is
the HMAC-SHA256 of `<t>.<raw body>` under one of the webhook's secrets. During the 24 hours after a
secret rotation there are two `v1` entries, one per valid secret, so either secret verifies.

[`src/webhook-verify.ts`](src/webhook-verify.ts) is the verifier. Its only import is `node:crypto`:
copy it into the receiver as it is.

```ts
import { verify } from './webhook-verify.js';

// secret: the webhook's whsec_ secret; header: the X-Webhook-Signature header, as a string;
// rawBody: the request body exactly as received (a string or the bytes), before any JSON parsing.
const trusted = verify(
  secret,
  rawBody,
  header,
  { toleranceSeconds: 300 },
);

if (!trusted) {
  // answer 401 and ignore the delivery
}
```

`verify` returns `false`, and never throws, for a wrong secret, a tampered body, a malformed header,
or a timestamp more than `toleranceSeconds` (default 300) from the receiver's clock in either
direction, which is what stops a captured delivery from being replayed later. `nowSeconds` replaces
the clock, for tests. Deduplicate on `X-Webhook-Id`: a retry carries the same one.

## Development

`npm run gate` runs every check in the CI order: lint, typecheck, layer rules, unused code, the
OpenAPI lint, tests with the 80% coverage gate, the dependency audit and the context check. The integration tests need
a PostgreSQL reachable through `DATABASE_URL` and a Redis through `REDIS_URL`; they run against
`<database>_test`, recreated from the migrations on every run, and Redis database 15, flushed on
every run.

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. The context base for people
and coding agents starts at [.context/docs/README.md](.context/docs/README.md); the decisions are in
[.context/docs/adr/](.context/docs/adr/README.md).

## License

[MIT](LICENSE)
