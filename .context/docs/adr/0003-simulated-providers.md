# 0003. Simulated providers instead of real integrations

- Status: accepted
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
- The simulations must be honest: a transient failure must be retryable, a permanent one must not,
  and a timeout must look like one to the caller. Their behaviour is part of what the tests verify.
- Nothing leaves the process, so the "sent" state means "accepted by the simulated provider".
