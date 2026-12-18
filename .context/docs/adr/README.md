# Architecture decision records

One file per decision that shaped the code and would be expensive to reverse. Each says what was
decided, what else was considered, and what it costs. A superseded record stays, marked as such.
New records take the next number and today's date.

| # | Decision | Status |
| --- | --- | --- |
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions in `.context/docs/adr/` | Accepted |
| [0002](0002-transactional-outbox-in-postgresql.md) | Transactional outbox in PostgreSQL instead of a message broker | Accepted |
| [0003](0003-simulated-providers.md) | Simulated providers instead of real integrations | Accepted, amended by 0020 |
| [0004](0004-delivery-state-machine-with-recorded-events.md) | Delivery state machine with recorded events | Accepted |
| [0005](0005-idempotency-stored-with-the-response.md) | Idempotency stored with the response, in the submission transaction | Accepted |
| [0006](0006-distributed-rate-limits-in-redis-failing-open.md) | Distributed rate limits in Redis, failing open | Accepted |
| [0007](0007-at-least-once-delivery-with-idempotent-processing.md) | At-least-once delivery with idempotent processing: the outbox claimed under leases fenced by a claim token | Accepted |
| [0008](0008-bulkheads-per-provider.md) | Bulkheads per provider, in each worker, under a global in-flight limit | Accepted |
| [0011](0011-monthly-partitions-and-retention-by-dropping-partitions.md) | Monthly partitions of `messages` and `message_events`, and retention by dropping partitions | Accepted |
| [0012](0012-postgresql-through-pg-and-plain-sql-without-an-orm.md) | PostgreSQL through `pg` and plain SQL, without an ORM | Accepted |
| [0013](0013-circuit-breakers-shared-in-redis-failing-open.md) | Circuit breakers shared in Redis, failing open | Accepted |
| [0014](0014-provider-callbacks-signed-with-hmac-over-the-timestamp-and-raw-body.md) | Provider callbacks signed with HMAC over the timestamp and raw body | Accepted |
| [0015](0015-claimed-batches-with-grouped-delivery-writes.md) | Claimed batches with grouped delivery writes: two transactions per batch, locked in key order | Accepted |
| [0016](0016-webhooks-as-a-resource-per-message-routing-and-signatures-shared-with-the-dispatcher.md) | Webhooks as a resource, per-message routing and signatures shared with the dispatcher | Accepted, amended by 0017 |
| [0017](0017-messages-may-name-their-webhooks-routing-filtered-at-each-event.md) | Messages may name their webhooks; routing filtered at each event | Accepted |
| [0018](0018-a-message-may-carry-its-own-expiry-under-the-global-deadline.md) | A message may carry its own expiry, under the global deadline | Accepted |
| [0019](0019-webhook-delivery-retries-classified-by-response-under-a-24-hour-deadline.md) | Webhook delivery retries, classified by response, under a 24-hour deadline | Accepted |
| [0020](0020-real-providers-on-aws.md) | Real providers on AWS: selected by `PROVIDER_<NAME>_KIND`, made idempotent by a provider store, SES errors mapped so the breaker and failover act | Accepted |
