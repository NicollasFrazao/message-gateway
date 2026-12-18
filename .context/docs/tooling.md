---
type: doc
name: tooling
description: Every npm script, hook and CI job, and what each one catches
category: tooling
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Tooling

## npm scripts

| Script | What it runs | Catches |
| --- | --- | --- |
| `lint` | `eslint . --max-warnings 0` | type-aware errors, sonarjs bugs and smells, unused code, complexity, missing or uninformative TSDoc, a `TODO` without its issue, layout |
| `typecheck` | `tsc --noEmit` | type errors, strict mode, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` |
| `check:architecture` | `depcruise src test` | layer violations (including `ioredis` or `pg` outside `src/infrastructure/`), cycles, orphans, unresolvable imports |
| `check:unused` | `knip` | unused files, exports, types and dependencies |
| `lint:openapi` | `tsx scripts/openapi-dump.ts tmp/openapi.json`, then `redocly lint` (recommended rules, `redocly.yaml`, telemetry off) | an OpenAPI document that is not valid 3.1, or breaks Redocly's recommended rules |
| `test` / `test:coverage` | Vitest, all projects (with the 80% gate) | behaviour |
| `test:unit`, `test:integration`, `test:tooling` | one Vitest project | — |
| `audit` | `npm audit --omit=dev --audit-level=high` | known vulnerabilities in the production dependencies |
| `check:context` / `export:context` | `scripts/check-context-surfaces.mjs` | agent surfaces drifting from `.context/docs/README.md`; a template placeholder or fill note left under `.context/` |
| `gate` | every check above, in the CI order, stopping at the first failure | — |
| `migrate`, `start:api`, `start:worker` | `tsx` on `src/migrate.ts`, `src/api.ts`, `src/worker.ts` | — |
| `account:create` | `tsx src/create-account.ts --name <name>` | — |
| `maintenance` | `tsx src/maintenance.ts` | creates the monthly partitions of `messages` and `message_events` for the current UTC month and the three after it; idempotent, prints a `blocked:` line on stderr for a month whose rows sit in a default partition and still exits 0 ([ADR 0011](adr/0011-monthly-partitions-and-retention-by-dropping-partitions.md)) |
| `smoke:aws` | `tsx src/smoke-aws.ts --email <provider>:<verified address> --sms <provider>:<verified number>` | a real provider that cannot send: sends one e-mail and one SMS through the named `ses` and `aws_sms` providers of the configuration, with the default AWS credential chain, and prints each provider's name and `MessageId`; exits 1 with the reason on an unknown or simulated provider, a missing setting, no AWS credentials, or an answer other than `accepted`. Opt-in, run by the owner against a real AWS account, and in neither CI nor `gate`: each run costs a message |

## ESLint (`eslint.config.js`)

- `typescript-eslint` `strictTypeChecked` and `stylisticTypeChecked`.
- `eslint-plugin-sonarjs` `recommended` (230 rules at error), plus rules it leaves off:
  `cognitive-complexity` (15), `no-unused-function-argument`, `no-duplicate-string` (threshold 3),
  `no-collapsible-if`, `prefer-immediate-return`, `no-commented-code`, `no-inconsistent-returns`,
  `no-variable-usage-before-declaration`. Unused and dead code from `recommended`: `no-unused-vars`,
  `unused-import`, `no-dead-store`, `no-redundant-jump`, `no-identical-functions`,
  `no-unused-collection`, `no-redundant-assignments`, `no-small-switch`, `no-useless-catch`,
  `no-ignored-return`, `no-all-duplicated-branches`. `todo-tag` and `fixme-tag` are off: they reject
  a `TODO` even when it names its issue, and `local/todo-with-issue` takes their place.
- `eslint-plugin-jsdoc` (`recommended-typescript-error`, `require-jsdoc` on exports and their public
  methods, `require-description` and `require-description-complete-sentence` for a one-sentence
  summary, `informative-docs`, `require-throws`, tag order, one blank line after the summary).
- `@stylistic`: indentation, quotes, semicolons, trailing commas, line length 120, one statement
  per line, blank lines around multi-line blocks.
- Local rules in `eslint-rules/`, each with RuleTester tests: `one-per-line`,
  `multiline-if-condition`, `block-multiline`, `jsdoc-tag-spacing`, `todo-with-issue`.
- Core: `max-depth` 3, `@typescript-eslint/max-params` 4, `id-length` 2, `curly`, `eqeqeq`,
  `@typescript-eslint/no-magic-numbers` (off in tests).

## Git hooks (husky)

- `pre-commit`: `lint-staged`, which runs `eslint --max-warnings 0` on staged `.ts`, `.js`,
  `.mjs` and `.cjs` files, and `npm run check:context` when a context file or surface is staged.
- `commit-msg`: `commitlint` with `@commitlint/config-conventional`.

## CI (`.github/workflows/ci.yml`)

One job per check: `lint`, `typecheck`, `architecture`, `unused`, `openapi` (`npm run lint:openapi`:
the document `scripts/openapi-dump.ts` dumps, linted by Redocly with the rules in `redocly.yaml`), `test` (with coverage, against a
`postgres:16-alpine` service and a `redis:7-alpine` service with
`REDIS_URL: redis://localhost:6379`), `audit` (`npm audit --omit=dev --audit-level=high`), `context`, and
`commitlint` (pull requests only, every commit of the PR). CodeQL runs in its own workflow
(`codeql.yml`), the board sync and the delivery agent in `pipeline.yml`, and Dependabot opens weekly
updates for npm (grouped), GitHub Actions and the docker compose image.
