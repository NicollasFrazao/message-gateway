---
type: doc
name: development-conventions
description: Normative conventions — quality gate, layer rules, doc comments, readability, commits, branches, PRs, language
category: workflow
generated: 2026-12-05
status: filled
scaffoldVersion: "2.0.0"
---

# Development conventions

What is mandatory when changing this repository. Setup and step-by-step recipes are in
[development-workflow.md](development-workflow.md); this file holds only what must hold without
anything prompting it, written as commands.

## Quality gate

**Before every commit, run the gate** (the integration tests need `docker compose up -d --wait`
first, or any PostgreSQL 16 reachable through `DATABASE_URL` and Redis 7 through `REDIS_URL`):

```bash
npm run gate
```

It runs, one after the other and in the CI order, stopping at the first failure:

```bash
npm run lint                # ESLint, --max-warnings 0
npm run typecheck           # tsc --noEmit, strict
npm run check:architecture  # dependency-cruiser layer rules
npm run check:unused        # knip: unused files, exports, types, dependencies
npm run lint:openapi        # the served OpenAPI document, linted by Redocly
npm run test:coverage       # unit + tooling + integration, 80% on all four metrics
npm run audit               # npm audit of the production dependencies, high and above
npm run check:context       # agent surfaces are copies of .context/docs/README.md; no template gaps
```

These are the CI jobs, one job per command (plus `commitlint` on pull requests), and every one of
them is meant to be a required check on `master`; `lint:openapi` is the exception until its job is
added (TD-08 in [tech-debt.md](tech-debt.md)). A green local gate means a green CI.

- They run **one at a time** on purpose. Each of `lint`, `typecheck` and `test:coverage` takes a few hundred MB
  to over a GB; running them in parallel on a small machine is how it runs out of memory.
- The `pre-commit` hook runs ESLint on the staged files only, and `commit-msg` runs commitlint. They
  are a fast first filter, not the gate: a change to a signature can break a file you did not stage.
- A rule is fixed in the code, never silenced. A targeted `eslint-disable-next-line <rule>` is
  allowed only with a comment on the same line saying why the rule does not apply there. No
  file-level or blanket disables.

## Layer rules

Enforced by `npm run check:architecture` (`.dependency-cruiser.cjs`). See
[architecture.md](architecture.md) for the reasoning.

- `src/domain/` imports **nothing** outside `src/domain/`: no other layer, no npm package, no Node
  built-in. A domain rule that needs I/O is not a domain rule.
- `src/application/` imports only `src/domain/` and its own folder: no package, no Node built-in.
  It talks to the database, the providers and the clock through the interfaces it declares (ports).
- `src/http/` and `src/worker/` never import `src/infrastructure/`, nor each other. They receive what
  they need from the composition roots, `src/api.ts` and `src/worker.ts`.
- `src/config.ts` is the only module that reads the environment, and only the composition roots and
  `src/migrate.ts` import it.
- No import cycles, type-only ones included. No module that nothing imports (entry points excepted).

## Invariants you must not break

- Schema changes are new files in `migrations/` named `NNN_description.sql`; an applied migration is
  never edited. The runner refuses any other name.
- A write that must reach a provider is recorded in the outbox in the **same transaction** as the
  message it belongs to ([ADR 0002](adr/0002-transactional-outbox-in-postgresql.md)). Nothing calls a
  provider from inside a request.
- Providers are reached only through the application's provider port; the simulated adapters live in
  `src/infrastructure/` ([ADR 0003](adr/0003-simulated-providers.md)).
- Configuration is read once, at startup, through `loadConfig`. No `process.env` anywhere else.

## Doc comments

A doc comment is written for the caller, who reads it in the editor without opening the file. It
says what the symbol does for them and what can go wrong; the code already says how.

Enforced by `eslint-plugin-jsdoc` in TypeScript mode and the local rules in `eslint-rules/`.

- **Every exported symbol has a doc comment**: classes, functions, public methods of exported
  classes, interfaces, type aliases and exported constants (`jsdoc/require-jsdoc`, without its
  fixer: an empty stub would pass).
- **The summary is one complete sentence**: a capital first letter and a full stop at the end
  (`jsdoc/require-description`, `jsdoc/require-description-complete-sentence`). A function's or a
  method's summary starts with a verb in the third person ("Validates a draft and creates the
  message…", "Returns…"); a type's or a constant's is a noun phrase ("An opt-out that…"). It does
  not repeat the name (`jsdoc/informative-docs`): `/** The account id. */` on `accountId` fails. The
  why goes in `@remarks`.
- `@param` and `@returns` only when they add something the type does not say. When present, they
  have a description, written as a sentence too (`@param max - The most connections the pool
  opens.`), and a function that documents one parameter documents all of them
  (`jsdoc/check-param-names`).
- `@throws {@link ErrorClass} When ...` for every error a caller must handle
  (`@throws {@link InvalidRecipientError} When the recipient does not parse for the channel.`). A
  function with a `throw` statement and no `@throws` fails the lint (`jsdoc/require-throws`).
- An implementation of a port method may use `{@inheritDoc Port.method}` instead of repeating it.
- Tag order: `@remarks`, `@typeParam`, `@param`, `@returns`, `@throws`, `@example`, `@see`,
  `@deprecated`. No blank line between tags of the same kind, exactly one between kinds, one after
  the summary (`jsdoc/sort-tags`, `local/jsdoc-tag-spacing`).
- Private and protected code needs no doc comment. When it carries a comment, the comment says why.
- Comments explain **why**, not what. No commented-out code (`sonarjs/no-commented-code`).
- **`TODO` and `FIXME` name their issue**: `TODO(#12): ...` (`local/todo-with-issue`;
  `sonarjs/todo-tag` and `sonarjs/fixme-tag` are off, since they reject the comment even with its
  issue). Deferred work without an issue is invisible to planning; larger gaps go to
  [tech-debt.md](tech-debt.md) with their number.

## Readability rules

Enforced by ESLint, at error level:

- Cognitive complexity at most **15** per function (`sonarjs/cognitive-complexity`); nesting at most
  **3** (`max-depth`); at most **4** parameters (`@typescript-eslint/max-params`) — beyond that, take
  an input object with a named interface.
- One statement per line. With more than one item, every parameter, argument, property, array
  element and type-literal member goes on its own line (`local/one-per-line`; the test DSL's
  `(name, callback)` is exempt). A condition with `&&` / `||` puts each clause on its own line, with
  the operator leading (`local/multiline-if-condition`). Control-block bodies are never inline
  (`local/block-multiline`, `curly: all`).
- Blank lines around multi-line blocks and statements, and before `return`, `throw` and control
  statements.
- No magic numbers in `src/`: name them (`HTTP_SERVICE_UNAVAILABLE`, `CONNECTION_TIMEOUT_MS`). Tests are exempt,
  because a literal amount is the readable form of a test case.
- No unused code: variables, imports, function arguments, private class members, dead stores,
  collections never read (`sonarjs`, `@typescript-eslint/no-unused-vars`,
  `@typescript-eslint/no-unused-private-class-members`), and no unused file, export, type or
  dependency across the project (`knip`). Remove it; do not export it "for later".
- No duplicated string literal three times or more in `src/` (`sonarjs/no-duplicate-string`): name it.

## Naming

- Intention-revealing names in the domain vocabulary of [glossary.md](glossary.md): `message`,
  `channel`, `provider`, `outbox`, `attempt`, `opt-out`.
- No abbreviations except those in the glossary (`id`, `tx`, `db`, `http`, `url`, `sql`, `sms`).
  `id-length` rejects one-letter names, including in callbacks (`(response) =>`, not `(r) =>`).
- Booleans read as predicates: `isDue`, `isOpen`, `exists`, `replayed`.

## Language

Everything is in English: identifiers, comments, log messages, error messages, documentation,
commit messages, PR and issue text.

## Branches, commits and pull requests

- `master` is the default branch and is never pushed to directly. Branch prefixes: `feat/`, `fix/`,
  `docs/`, `refactor/`, `chore/`, `test/`, `ci/`.
- Commits follow **Conventional Commits** (`type(scope): description`), checked by commitlint in the
  `commit-msg` hook and, for every commit of a pull request, in CI.
- **The commit type is the version.** `feat` → minor; `fix`, `perf`, `refactor` → patch; a `!` after
  the type or a `BREAKING CHANGE:` footer → major; `docs`, `test`, `build`, `ci`, `chore`, `style` →
  no release. A `!` is a statement that a client integration breaks, not emphasis.
- Small pull requests, one concern each. The PR template asks for the what and why, the issue, the
  verification **as results** ("71/71 tests, coverage 97/100/89/97"), and the risks.
- Link the issue with an English closing keyword (`Closes #12`, `Fixes #12`); anything else does not
  link, silently.

## Context base

`.context/docs/` is the source. `AGENTS.md`, `.claude/CLAUDE.md` and
`.github/copilot-instructions.md` are copies of `.context/docs/README.md` written by
`npm run export:context`; edit the source and re-export. Never generate the surfaces with the
dotcontext `exportDocs`, `exportContext` or `reverseSync` tools: they write targets this repository
does not control and re-import generated files as sources.
