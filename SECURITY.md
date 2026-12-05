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

Providers are simulated and client authentication is not built yet (see
`.context/docs/tech-debt.md`); reports that amount to "anyone can call the API" are known.
Everything that breaks the documented guarantees — idempotent submission, delivery through the
outbox, opt-out, rate limits, webhook signatures — is in scope.
