# Contributing

Thanks for taking the time. This project is small on purpose; the bar is delivery guarantees under
retries, crashes and provider failures, and code a reviewer can read in one sitting.

The full rules are in [`.context/docs/development-conventions.md`](.context/docs/development-conventions.md).
This page is the short version.

## Setup

```bash
npm ci                         # installs dependencies and the git hooks
docker compose up -d --wait    # PostgreSQL 16 and Redis 7 for the integration tests
```

## Branches

Branch from `master`, named by the kind of change:

| Prefix | For |
| --- | --- |
| `feat/` | a new capability |
| `fix/` | a defect |
| `docs/` | documentation only |
| `refactor/` | a structural change with no behaviour change |
| `chore/` | maintenance, dependencies |
| `test/` | tests only |
| `ci/` | workflows |

## Commits

[Conventional Commits](https://www.conventionalcommits.org/), checked by commitlint in the
`commit-msg` hook and, in CI, on every commit of a pull request:

```
fix(http): answer 503 when the database probe times out

The health check waited for a pool connection with no timeout, so a
load balancer saw a hanging request instead of an unhealthy instance.
The pool now fails a checkout after 5 seconds.

Closes #12
```

**The commit type is the version**: `feat` → minor; `fix`, `perf`, `refactor` → patch; `!` after the
type or a `BREAKING CHANGE:` footer → major; `docs`, `test`, `build`, `ci`, `chore`, `style` → no
release. Use `!` only when a client integration breaks.

## Before pushing: the local gate

One command runs every check in the CI order, one at a time (the integration tests need the
database):

```bash
npm run gate
```

It runs:

```bash
npm run lint                # ESLint, any warning fails
npm run typecheck
npm run check:architecture  # layer rules
npm run check:unused        # unused files, exports, dependencies
npm run test:coverage       # all tests, 80% coverage on all four metrics
npm run audit               # production dependencies, high severity and above
npm run check:context       # agent surfaces in sync with .context/docs/README.md, no template gaps
```

They are the CI jobs. If they pass locally, CI passes.

## Pull requests

- Small, one concern each. A refactor and a behaviour change are two pull requests.
- Fill in the template. Verification states **results** ("71/71 tests, coverage 97/100/89/97"),
  not "tested".
- Link the issue with an English closing keyword: `Closes #12`. Other words do not link.
- Changes to submission, the outbox, retries or failover need a test that fails without the
  change, and a concurrency test when several workers or requests can race.

## Language

Code, comments, docs, commits, issues and pull requests are in English.

## Repository settings (maintainers)

After the repository is published, configure on GitHub:

- **Branch ruleset on `master`**: require a pull request; require the status checks `lint`,
  `typecheck`, `architecture`, `unused`, `openapi`, `test`, `audit`, `context`, `commitlint` and
  `CodeQL`; block force pushes; require linear history.
- **Code security**: enable secret scanning, push protection, Dependabot alerts and private
  vulnerability reporting (used by [SECURITY.md](SECURITY.md)).
