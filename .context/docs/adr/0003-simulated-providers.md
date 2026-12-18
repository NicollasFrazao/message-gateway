# 0003. Simulated providers instead of real integrations

- Status: accepted, amended by [0020](0020-real-providers-on-aws.md)
- Date: 2026-12-05

## Context

The gateway exists to show delivery guarantees: retries with backoff, failover between providers,
circuit breakers, idempotent submission, signed status webhooks. Those behaviours only show when a
provider is slow, fails, or fails in a pattern. Real e-mail, SMS and push providers need accounts,
credentials, verified senders and money, and they fail rarely and unpredictably.

## Options

1. **Simulated providers** behind the application's provider port: in-process adapters whose
   latency, error rate and failure kind (transient, permanent, timeout) are configurable and
   deterministic in tests.
2. **Real integrations** (an e-mail API, an SMS API, a push service) behind the same port.
3. **Real integrations in sandbox mode**, plus fault injection around them.

## Decision

Option 1.

- Every failure mode the design handles can be produced on demand and asserted on, in CI, without
  network or secrets. A test can open a circuit breaker or force a failover in milliseconds.
- No provider credentials exist, so none can leak, and the CI needs no secrets to run the suite.
- The port is the same one a real adapter would implement, so options 2 and 3 stay additions, not
  rewrites.

## Consequences

- The project says nothing about a specific provider's API, quotas or error codes; mapping a real
  provider's errors onto transient and permanent ones is left to whoever adds one
  ([tech-debt.md](../tech-debt.md), TD-02).

  > Amended by [ADR 0020](0020-real-providers-on-aws.md) (2026-12-18): real adapters now sit beside
  > the simulated ones, behind the same `Provider` port. `PROVIDER_<NAME>_KIND` selects each
  > provider's kind, `simulated` by default, so this decision still holds for every provider that
  > does not set it, and the suite and CI still need no secrets. Amazon SES delivers e-mail
  > (`KIND=ses`) and AWS End User Messaging SMS delivers SMS (`KIND=aws_sms`, #129), with their
  > errors mapped in ADR 0020; push stays simulated (TD-02).
- The simulations must be honest: a transient failure must be retryable, a permanent one must not,
  and a timeout must look like one to the caller. Their behaviour is part of what the tests verify.
- Nothing leaves the process, so the "sent" state means "accepted by the simulated provider".

## Configuration knobs

Added 2026-12-09. The port is `Provider` in `src/application/ports.ts`: `send({ messageId,
idempotencyKey, channel, recipient, content })` answers the domain's `ProviderResult` (`accepted`,
`transient_error`, `timeout`, `permanent_error`) or `rate_limited` with a `retryAt` time. The
simulation is `SimulatedProvider` in `src/infrastructure/providers/`, configured by `src/config.ts`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PROVIDERS` | `email_primary,email_backup,sms_primary,sms_backup,push_primary,push_backup` | the providers, comma-separated; names are lower-case letters, digits and `_`, starting with a letter, each listed once |
| `PROVIDER_<NAME>_KIND` | `simulated` | `simulated` for the provider of this record; `ses` (e-mail) or `aws_sms` (SMS) builds a real one instead, with its own variables, and refuses the ones below ([ADR 0020](0020-real-providers-on-aws.md)) |
| `PROVIDER_<NAME>_CHANNEL` | the channel in the default name; required for any other name | `email`, `sms` or `push`, the only channel the provider delivers; `email` only for `ses`, `sms` only for `aws_sms` |
| `PROVIDER_<NAME>_LATENCY` | `normal:80,20` | `fixed:<ms>`, or `normal:<mean ms>,<deviation ms>`; a normal draw below 0 waits 0, every draw is rounded to the millisecond |
| `PROVIDER_<NAME>_RETRYABLE_RATE` | `0.05` | the share of sends, 0 to 1, that answer `transient_error` |
| `PROVIDER_<NAME>_PERMANENT_RATE` | `0.01` | the share of sends, 0 to 1, that answer `permanent_error`; with the retryable rate, at most 1 |
| `PROVIDER_<NAME>_RATE_LIMIT_PER_SECOND` | `50` | integer ≥ 1; a token bucket of that many tokens, refilled at that rate on the clock; a send past it answers `rate_limited` |
| `PROVIDER_<NAME>_SEED` | the 32-bit FNV-1a hash of the name | integer, 0 to 2^32 − 1; where the provider's random draws start |
| `PROVIDER_<NAME>_CALLBACK_DELIVERED_RATE` | `0.95` | the share of accepted sends, 0 to 1, whose status callback reports `delivered`; the others report `failed` (`simulated_delivery_failure`) |
| `PROVIDER_<NAME>_CALLBACK_DELAY_MS` | `1000` | integer ≥ 0; how long after the acceptance the status callback is sent |
| `PROVIDER_<NAME>_CALLBACK_SECRET` | unset | at least 32 characters; the secret the provider signs its status callbacks with ([ADR 0014](0014-provider-callbacks-signed-with-hmac-over-the-timestamp-and-raw-body.md)); a provider without one does not call back, and the API refuses every callback in its name |
| `CALLBACK_BASE_URL` | `http://localhost:<PORT>` | `http://` or `https://`; read by the worker only: the API the providers call back, to which `/v1/providers/<name>/callbacks` is added |
| `ROUTE_EMAIL`, `ROUTE_SMS`, `ROUTE_PUSH` | the channel's providers, in `PROVIDERS` order | the route plan of the channel, comma-separated, built with `createRoutePlan` |

`<NAME>` is the provider's name in upper case: `email_primary` reads `PROVIDER_EMAIL_PRIMARY_*`.
Startup fails, naming each variable, when a setting does not parse, when a route names a provider
`PROVIDERS` does not configure or one of another channel, and when a channel's route is empty or
lists a provider twice.

How a send is simulated, so tests can rely on it:

- **Deterministic.** Every draw comes from a Mulberry32 sequence started at the seed: the latency
  first (two draws for a normal one, Box-Muller), then the result. The latency is waited on the
  injected `Timer` and the rate limit is measured on the injected `Clock`, so a test with a fixed
  seed, a fake clock and a fake timer gets the same answers every run and never sleeps.
- **The result** is `permanent_error` for a draw below the permanent rate, `transient_error` below
  the sum of both rates, and `accepted` otherwise. The simulation draws no `timeout`; it stays in the
  result type for real adapters.
- **The provider message id.** An `accepted` answer carries `providerMessageId`, the id a provider's
  status callbacks name the message by (added 2026-12-09). The simulation makes it
  `<name>_<instance>_<n>`, where `n` counts the provider's accepted sends from 1 and `instance` is
  eight hex digits drawn from `node:crypto` when the provider is built (`email_primary_3f9a01c2_1`,
  `email_primary_3f9a01c2_2`, ...); tests may set it. It takes no seeded draw, so the seeded sequence
  of latencies and results is the one it was before the id existed; a `transient_error`, a
  `permanent_error` or a `rate_limited` answer does not advance the count; and a kept answer repeats
  its id. The count lives in memory and restarts at 1 with the process, so the instance part is what
  keeps the ids apart across processes: the callbacks find their message by provider and id, and
  two workers running the same provider, or a worker after a restart, would otherwise hand out the
  same `<name>_1` and have one message's callback applied to another (corrected 2026-12-09, when the
  callbacks went live; a per-run count alone was enough while nothing routed by the id). Delivery stores
  the id on the message with `markSent` (`messages.provider_message_id`, since 011).
- **Rate limit before anything else.** A refused send draws nothing and waits nothing, so it does not
  shift the sequence of the sends that go through.
- **Idempotent by key.** The answer to an idempotency key is kept and returned again, without
  waiting or drawing, once it is final: `accepted` or `permanent_error`. An overlapping call with the
  same key waits for the first one instead of sending again. A `transient_error` and a
  `rate_limited` answer are not kept, since nothing was sent: a retry with the same key is a real new
  attempt, as the retry policy expects. The kept answers live in memory for the life of the process.
- A message of a channel the provider does not deliver answers `permanent_error`
  (`unsupported_channel`) at once.
- **Status callbacks** (added 2026-12-09). A provider with a callback secret, given a
  `CallbackSender` (the worker passes a `FetchCallbackSender` to every provider), follows each
  `accepted` send with one callback, `CALLBACK_DELAY_MS` later on the injected `Timer`: the send
  answers at once and does not wait for it. Whether it reports `delivered` or `failed` is drawn at
  acceptance from a **second** Mulberry32 sequence, started at the seed mixed with a constant, so the
  latencies and results of a seed are the ones they were before callbacks existed. A kept idempotent
  answer does not call back again; an error or a `rate_limited` answer never calls back. The
  `FetchCallbackSender` posts `{ provider_message_id, status, reason? }` to
  `CALLBACK_BASE_URL/v1/providers/<name>/callbacks`, signed with `hmacCallbackSignatures` over the
  timestamp and the raw body, as a real provider would; a non-2xx answer or a network error goes to
  its `onError`, which the worker logs at `warn`, and is not retried: a lost callback leaves the
  message `sent`.
