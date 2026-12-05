# message-gateway

An HTTP service that accepts messages for several channels (e-mail, SMS, push) and delivers them
through pluggable providers: idempotent submission, an outbox drained by workers, retries with
backoff, failover between providers guarded by circuit breakers, an opt-out list, per-account rate
limits, and signed status webhooks.

Work in progress; the plan is in the [issues](https://github.com/NicollasFrazao/message-gateway/issues).

## License

[MIT](LICENSE)
