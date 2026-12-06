# message-gateway

An HTTP service that accepts messages for several channels (e-mail, SMS, push) and delivers them
through pluggable providers: idempotent submission, an outbox drained by workers, retries with
backoff, failover between providers guarded by circuit breakers, an opt-out list, per-account rate
limits, and signed status webhooks.

Work in progress; the plan is in the [issues](https://github.com/NicollasFrazao/message-gateway/issues).
Today the service has its foundation: configuration, migrations, an API with a health check, and a
worker process that the outbox phase will put to work.

## Run it

Requirements: Node.js 22 and Docker.

```bash
npm ci
docker compose up -d --wait    # PostgreSQL 16 on localhost:5432 (user/password/db: gateway)
npm run migrate                # applies migrations/ in name order
npm run start:api              # http://localhost:3000
npm run start:worker           # the worker, in another terminal
```

```bash
curl -i localhost:3000/health
# 200 {"status":"ok","database":"up"}, or 503 {"status":"unavailable","database":"down"}
```

## Configuration

Read from the environment and validated at startup by `src/config.ts`; an invalid value stops the
process with the variable's name.

| Variable | Default | Accepts |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://gateway:gateway@localhost:5432/gateway` | a `postgres://` or `postgresql://` URL |
| `PORT` | `3000` | an integer from 1 to 65535 |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent` |

## Endpoints

| Method | Path | Answers |
| --- | --- | --- |
| `GET` | `/health` | `200` when the database answers, `503` otherwise |

## Development

`npm run gate` runs every check in the CI order: lint, typecheck, layer rules, unused code, tests
with the 80% coverage gate, the dependency audit and the context check. The integration tests need
a PostgreSQL reachable through `DATABASE_URL`; they run against `<database>_test`, recreated from
the migrations on every run.

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. The context base for people
and coding agents starts at [.context/docs/README.md](.context/docs/README.md); the decisions are in
[.context/docs/adr/](.context/docs/adr/README.md).

## License

[MIT](LICENSE)
