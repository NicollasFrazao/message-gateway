# 0001. Record architecture decisions

- Status: accepted
- Date: 2026-12-05

## Context

The reasons behind the expensive choices (where the queue lives, what a provider is, how the layers
talk) are what a newcomer, a reviewer or a coding agent most needs and what the code says least.
Commit messages and pull requests hold them, but scattered and hard to find later.

## Options

1. **A short record per decision in `.context/docs/adr/`**, next to the rest of the context base.
2. **Decisions in the pull request descriptions** only.
3. **A single design document** kept up to date.

## Decision

Option 1. One Markdown file per decision, numbered `NNNN-title.md`, with status, date, context,
options, decision and consequences, listed in `adr/README.md`.

- Pull requests are searchable but not read before a change; the context base is (its index tells
  agents and people what to read first).
- A single design document is rewritten as decisions change and loses the options that were turned
  down, which is the part that stops the same debate from happening again.

## Consequences

- A change that reverses a decision adds a record that supersedes the old one; the old one stays,
  marked as superseded.
- `npm run check:context` fails on a template gap left in a record, so a record cannot be merged
  half written.
