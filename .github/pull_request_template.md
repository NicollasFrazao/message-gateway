## Description

<!-- What changes and why. If it fixes a defect, say what happened before. -->

## Issue

<!--
The keyword must be one GitHub recognizes: `Closes`, `Fixes` or `Resolves`
(or `closed` / `fixed` / `resolved`). Anything else is a plain mention, and the
issue stays open after the merge without anyone noticing.

Pasting the issue URL does not link it either. Use the number: `Closes #123`.

Check after opening, because the failure is silent:
  gh pr view <N> --json closingIssuesReferences
-->

Closes #

## Verification

<!-- Results, not "tested": "71/71 tests, coverage 97/100/89/97". -->

`npm run gate`, which runs:

- [ ] `npm run lint`
- [ ] `npm run typecheck`
- [ ] `npm run check:architecture`
- [ ] `npm run check:unused`
- [ ] `npm run test:coverage`
- [ ] `npm run audit`
- [ ] `npm run check:context`

## Risks and caveats

<!--
What the review must look at closely, and what was left out on purpose.
If it touches submission, the outbox, retries or failover, say what a retried
request, a second worker and a crash between steps do with this change.
-->
