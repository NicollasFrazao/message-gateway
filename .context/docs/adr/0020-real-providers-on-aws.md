# 0020. Real providers on AWS

- Status: accepted
- Date: 2026-12-18

## Context

Until now every provider was simulated ([ADR 0003](0003-simulated-providers.md)). The delivery
guarantees (retries, failover, breakers, bulkheads, leases) were proven against providers whose
failures are drawn on demand. A real provider brings what the simulation never had. It needs
credentials, its answers have names and status codes that must be mapped, and a call that times out
leaves its outcome unknown.

Amazon SES is the first real provider (#128, in three parts: #142, #143, #144). AWS End User
Messaging SMS is the second, for SMS (#129, part 2 of #119). Its API v2
`SendEmail` takes no idempotency token. Delivery already gives each attempt the key
`messageId:attempt` and makes the same attempt again with the same key after a crash
([ADR 0007](0007-at-least-once-delivery-with-idempotent-processing.md)). SES alone cannot tell such
a repeat from a new message. The simulated provider kept the answer to each key in memory, but that
is lost with the process and not shared between workers.

The choices this record makes are these:

- how a deployment selects a real provider;
- how a send is made at most once per key once SES has answered;
- how SES errors map onto the answers the delivery rules know;
- what is left out for now.

## Options

For the selection:

1. **A kind per provider, `PROVIDER_<NAME>_KIND`**, with `simulated` as the default. Real and
   simulated providers then mix within one route.
2. **A global switch** between all simulated and all real. Simpler, but it rules out a real primary
   with a simulated backup. It also rules out a real e-mail provider while SMS and push stay
   simulated.

For idempotency:

1. **A provider idempotency store in PostgreSQL**, claimed before each call and settled after.
2. **Keep the answers in memory**, as the simulation does. A second worker, or the same worker after
   a restart, sends again.
3. **Rely on the lease alone.** Every crash between the call and the commit then sends twice.

## Decision

Option 1 for the selection and option 1 for idempotency.

### Selection

`PROVIDER_<NAME>_KIND` is `simulated` when unset, `ses` or `aws_sms`. `src/config.ts` reads the kind
first and then only that kind's variables. `ProviderSettings` is a union on `kind`.

- **`ses`** requires `REGION` (an AWS region name) and `FROM_ADDRESS` (an e-mail address).
  `CONFIGURATION_SET` is optional. `TIMEOUT_MS` defaults to 10 000 and is at most 30 000, so a call,
  and the claim that outlasts it by five seconds, end well within the worker's 60-second lease.
- **An `ses` provider delivers `email` only.** Its `CHANNEL` defaults to `email`, and any other
  channel stops startup, as does `KIND=ses` on a default provider of another channel such as
  `sms_primary`.
- **`aws_sms`** (added by #129) requires `REGION` and `ORIGINATION_IDENTITY` (a phone number, a
  sender id, a pool, or one of their ids or ARNs). `MESSAGE_TYPE` is `transactional` (the default) or
  `promotional`, sent as `TRANSACTIONAL` or `PROMOTIONAL`. `TIMEOUT_MS` follows the same rules as for
  `ses`.
- **An `aws_sms` provider delivers `sms` only.** Its `CHANNEL` defaults to `sms`, and any other
  channel stops startup, as does `KIND=aws_sms` on a default provider of another channel such as
  `email_primary`.
- Any other unknown kind is refused with the list of kinds.
- **A variable of the other kind is refused**, not ignored, as `WORKER_CONCURRENCY` is: a simulated
  provider's `LATENCY` or `SEED` set on an `ses` provider, an `ses` provider's `REGION` set on a
  simulated one, or `FROM_ADDRESS` set on an `aws_sms` one. A setting that does nothing must not look as if it did.
- Every error names the variable and never its value.
- Routes are unchanged: `ROUTE_EMAIL=ses_primary,email_backup` puts SES first and a simulated backup
  after it.

`src/worker.ts` builds each provider by its kind. An `ses` provider is a `SesEmailProvider` over
`createSesClient(settings)`, and an `aws_sms` provider an `AwsSmsProvider` over
`createSmsClient(settings)`; both share one `PostgresProviderIdempotencyStore` on the worker's pool. A store
failure after a send is logged at `warn`. With no `KIND` set, the worker builds what it built before,
and neither the suite nor CI needs a secret.

**Credentials come from the SDK's default chain only**: the environment, the shared files, or the
instance or task role. The configuration has no variable for an AWS key, so the gateway never holds
one. **The SDK's own retries are off** (`maxAttempts: 1`): delivery's retry policy, the breakers and
failover own the retries, and an SDK retry would hide failures from the breaker and send again under
the same key without a claim.

### The provider idempotency store

`provider_idempotency_keys` (migration `019`) holds one row per provider and idempotency key. It is
written by `IdempotentSend` around each SES call:

- **Claim** the key for the request timeout plus five seconds, in one statement:
  - a free key, or a claim whose time has passed, becomes this worker's, and it calls SES;
  - a key settled `accepted` or `permanent_error` replays its answer without a call;
  - a claim another worker holds answers `transient_error` `send_in_progress`, without a call.
- **Settle** `accepted` (with the SES `MessageId`) and `permanent_error`: final, never sent again.
- **Release** `transient_error`, `timeout` and `rate_limited`, and a call that threw. A retry with the
  same key then calls SES again.
- Settle and release act only while the row is still the caller's claim. A claim that expired and
  was taken over is not overwritten by its late first owner.
- A settle or a release that fails after the call is reported, and the answer is still returned. The
  send happened, and the claim expires by itself.
- Two overlapping sends of the same key in one process share one call. `send_in_progress` is a
  `transient_error`, so answering it to a sibling would count a failure against the provider's own
  breaker.

**The cost of `send_in_progress`.** It is a `transient_error`, so it records a breaker failure and the
message is retried at the backoff. This happens only while another worker holds the same key, which
takes a lease lost mid-call. Each such case costs one failure on the breaker.

### The timeout window: at least once under ADR 0007

A call that times out has an unknown outcome, because SES may have accepted the message. The claim is
released and the answer is `timeout`, so the retry calls SES again and **the recipient may get the
e-mail twice**. Settling a `timeout` as sent would lose every message SES did not receive, so the
duplicate is the price of at least once, as ADR 0007 already accepts for a crash between the call and
the commit. The store narrows the window to the time-outs. A crash after SES answered and before the
settle leaves a claim that expires within the timeout plus five seconds, and the retry then sends
once more, inside the same window.

### SES errors

`mapSesError(error, now)` in `src/infrastructure/providers/ses-email-provider.ts` is pure, and each
row has a test:

| SES error | Answer |
| --- | --- |
| `MessageRejected` | `permanent_error` `ses_message_rejected` |
| `BadRequestException` | `permanent_error` `ses_bad_request` |
| `TooManyRequestsException` | `rate_limited`, retried one second later |
| `LimitExceededException` | `transient_error` `ses_limit_exceeded` |
| `AccountSuspendedException` | `transient_error` `ses_account_suspended` |
| `SendingPausedException` | `transient_error` `ses_sending_paused` |
| `MailFromDomainNotVerifiedException` | `transient_error` `ses_mail_from_domain_not_verified` |
| `NotFoundException` (the configuration set) | `transient_error` `ses_configuration_set_not_found` |
| `AccessDeniedException`, `UnrecognizedClientException`, `InvalidClientTokenId`, `ExpiredTokenException`, `CredentialsProviderError` | `transient_error` `ses_credentials_rejected` |
| `TimeoutError`, `RequestTimeout`, `AbortError`, `ETIMEDOUT`, `ESOCKETTIMEDOUT` | `timeout`: SES may have sent |
| any other service error with status ≥ 500 | `transient_error` `ses_server_error` |
| any other service error | `transient_error` `ses_unexpected_error` |
| anything without the service's `$metadata`, such as a refused connection | rethrown: a breaker failure, the row retried after the failure delay |

**The faults of the account are `transient_error`, not `permanent_error`.** A quota, a suspension,
paused sending, an unverified domain, a missing configuration set or rejected credentials are not the
message's fault, and every message would hit them. As `permanent_error` they would fail every message
for good. As `transient_error` each one counts against the SES breaker, which opens after the
threshold, and the route fails over to the next provider. Messages keep flowing while an operator
fixes the account. An unknown service error is `transient_error` for the same reason: an answer the
gateway does not recognise never fails a message for good.

`test/unit/infrastructure/ses-email-provider-failover.test.ts` proves it through delivery. SES
answers a 5xx on the route `ses_primary,email_backup`, its breaker opens, and the retry is sent by the
simulated backup.

### SMS errors

`AwsSmsProvider` (`src/infrastructure/providers/aws-sms-provider.ts`) sends with `SendTextMessage` of
`@aws-sdk/client-pinpoint-sms-voice-v2`: `DestinationPhoneNumber` is the E.164 recipient,
`MessageBody` the text, `OriginationIdentity` and `MessageType` come from the settings, and the
answer's `MessageId` is the provider message id. `SendTextMessage` takes no idempotency token either,
so each send goes through `IdempotentSend` over the same store, with the same claim of the timeout
plus five seconds and the same timeout window. Its client, built by `createSmsClient`, has the SDK's
retries off, the request timeout on and credentials from the default chain only, as SES's does.

`mapSmsError(error, now)` is pure, and each row has a test:

| SMS error | Answer |
| --- | --- |
| `ThrottlingException` with a `Retry-After` header (seconds or an HTTP date) | `rate_limited`, retried at the time it gives |
| `ThrottlingException` without a readable `Retry-After` | `transient_error` `throttled` |
| `ServiceQuotaExceededException` | `transient_error` `service_quota_exceeded` |
| `ValidationException` | `permanent_error`, the reason its `Reason` in snake case (`INVALID_PARAMETER` → `invalid_parameter`), else `validation_error` |
| `ConflictException` `DESTINATION_PHONE_NUMBER_OPTED_OUT` | `permanent_error` `destination_phone_number_opted_out` |
| `ConflictException` of any other reason | `permanent_error`, the reason its `Reason` in snake case, else `conflict` |
| `ResourceNotFoundException` (the origination identity) | `permanent_error` `origination_identity_not_found` |
| `AccessDeniedException` | `transient_error` `access_denied` |
| `InternalServerException`, any other service error with status ≥ 500 | `transient_error` `server_error` |
| a network error: `ECONNREFUSED`, `ECONNRESET`, `ECONNABORTED`, `EPIPE`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH` | `transient_error` `network_error` |
| `TimeoutError`, `RequestTimeout`, `AbortError`, `ETIMEDOUT`, `ESOCKETTIMEDOUT` | `timeout`: the service may have sent |
| any other service error | `transient_error` `unexpected_error` |
| anything else, without the service's `$metadata` or a network code | rethrown: a breaker failure, the row retried after the failure delay |

Two choices differ from SES. **A missing origination identity is a `permanent_error`**, as the plan
on #119 asks, although it is a fault of the configuration rather than of the message: every message
routed to the provider fails at once instead of opening the breaker and failing over, so a wrong
`ORIGINATION_IDENTITY` shows at the first send. **A network error is answered `transient_error`**
rather than rethrown, so it counts against the breaker as a 5xx does and the message follows the
retry policy and failover instead of the flat failure delay.

`test/unit/infrastructure/aws-sms-provider-failover.test.ts` proves the failover through delivery:
the provider answers a 5xx on the route `sms_primary,sms_backup`, its breaker opens, and the retry is
sent by the simulated backup.

### Out of scope

**Status events of real providers.** SES reports deliveries, bounces and complaints through a
configuration set's event destination (SNS or EventBridge), not through the signed callbacks of
[ADR 0014](0014-provider-callbacks-signed-with-hmac-over-the-timestamp-and-raw-body.md). Nothing
receives them yet, so an `ses` provider has no callback secret and its messages stay `sent`
([tech-debt.md](../tech-debt.md), TD-20). The same holds for `aws_sms`, whose events also go to a
configuration set's event destination. Push stays simulated (TD-02).

## Consequences

- A deployment opts in per provider, and the default stays all simulated, so CI needs no secrets
  and no test calls AWS: the SES and SMS tests stub their clients.
- `@aws-sdk` is confined to `src/infrastructure/` by a dependency-cruiser rule, as `pg` and `ioredis`
  are.
- Every SES send costs a few statements on the worker's pool, each committed on its own and
  outside the delivery transactions: the claim, then the settle or the release. They are short, and
  they run between a batch's two transactions, while neither holds a connection.
- `provider_idempotency_keys` grows by one row per send and nothing expires it yet (TD-19).
- The recipient may get an e-mail twice after a timeout, or after a crash between SES's answer and the
  settle. This is the at least once of ADR 0007, narrowed and not removed.
- `sent` now means "accepted by SES" for an `ses` provider, and "accepted by AWS End User Messaging
  SMS" for an `aws_sms` one. Without status events (TD-20), it stays
  the last state such a message reaches.
