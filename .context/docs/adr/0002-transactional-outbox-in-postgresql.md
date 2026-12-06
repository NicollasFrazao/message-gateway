# 0002. Transactional outbox in PostgreSQL instead of a message broker

- Status: accepted
- Date: 2026-12-05

## Context

A submitted message must be delivered even if the API process dies right after acknowledging it,
and must never be delivered because of a submission that was rolled back. Delivery is slow and
fallible (providers time out, fail, rate-limit), so it cannot happen inside the request. Something
has to hand the work from the API to the workers, durably, and agree with the database about what
was accepted.

## Options

1. **Transactional outbox in PostgreSQL**: the submission inserts the message and an outbox record
   in one transaction; workers claim due records with `SELECT ... FOR UPDATE SKIP LOCKED`, deliver,
   and record the result.
2. **A message broker** (RabbitMQ, SQS, Kafka): the API writes the message to the database and
   publishes to the broker.
3. **Outbox in PostgreSQL relayed to a broker**: option 1, plus a relay that publishes outbox
   records to a broker that the workers consume.

## Decision

Option 1.

- One transaction decides everything: the message, its idempotency key and its delivery work commit
  together or not at all. With option 2 the database write and the publish are two systems with no
  shared transaction; a crash between them loses a message or announces one that was rolled back.
- Retries with backoff, scheduling (`next_attempt_at`), failover and per-provider state are rows the
  workers query and update in the same transactions as the attempts, instead of broker features
  (delays, dead-letter queues) configured outside the code.
- One dependency to run, test and reason about: the integration tests exercise the real queue
  against the same PostgreSQL the CI already provides.
- Option 3 keeps option 1's guarantee but adds a relay and a broker the expected throughput does not
  need.

## Consequences

- Workers poll. The interval bounds the delivery latency; `LISTEN` / `NOTIFY` can wake them earlier
  later without changing the guarantee.
- `SKIP LOCKED` lets any number of workers drain the outbox without claiming the same record twice;
  a worker that dies mid-delivery releases its row lock with its connection, and a claim timeout
  makes the record due again. Delivery is therefore **at least once**; providers and webhooks must
  tolerate a repeat.
- The outbox table grows with traffic; delivered records need a retention policy before volume
  matters.
- Throughput is bounded by PostgreSQL. Moving to option 3 later keeps the outbox and the guarantee
  and changes only the transport ([tech-debt.md](../tech-debt.md), TD-03).
