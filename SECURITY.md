# Security policy

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub's
[private vulnerability reporting](https://github.com/NicollasFrazao/message-gateway/security/advisories/new)
with:

- what an attacker can do (for example: send a message twice, reach a recipient who opted out,
  forge a status webhook, bypass a rate limit);
- the requests or the test that reproduce it;
- the commit you tested.

You can expect an acknowledgement within a week. Fixes are released on `master` and credited in the
advisory unless you prefer otherwise.

## Supported versions

Only the latest commit on `master` is supported.

## Scope

Providers are simulated (see `.context/docs/tech-debt.md`). Everything that breaks the documented
guarantees — API key authentication and account isolation, idempotent submission, delivery through
the outbox, opt-out, rate limits, webhook signatures — is in scope. The revocation lag of the API key
cache (`.context/docs/security.md`) is documented behaviour, not a vulnerability.
