/**
 * Local ESLint rule: a `TODO` or `FIXME` comment names the issue that tracks it.
 *
 * Deferred work without an issue is invisible to planning, so every `TODO` or
 * `FIXME` in a comment, in any case, must be written as `TODO(#N): ...` or
 * `FIXME(#N): ...`, with the issue number and a colon.
 *
 *   CORRECT                              WRONG
 *   // TODO(#12): retry on timeout.      // TODO: retry on timeout.
 *   // FIXME(#3): drop the fallback.     // TODO(12) retry on timeout.
 *                                        // FIXME later
 *
 * `sonarjs/todo-tag` and `sonarjs/fixme-tag` are off: they reject the comment
 * even when it names its issue.
 */

/** Every `TODO` or `FIXME` word, in any case. */
const MARKER_PATTERN = /\b(?:todo|fixme)\b/gi;

/** The accepted form, read from the marker onwards. */
const ACCEPTED_PATTERN = /^(?:TODO|FIXME)\(#\d+\): \S/;

/** Returns the offsets, inside the comment text, of the markers that are not in the accepted form. */
function findViolations(text) {
  const offsets = [];

  for (const match of text.matchAll(MARKER_PATTERN)) {
    if (!ACCEPTED_PATTERN.test(text.slice(match.index))) {
      offsets.push({ index: match.index, marker: match[0] });
    }
  }

  return offsets;
}

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'suggestion',
    docs: {
      description: 'A TODO or FIXME comment reads `TODO(#N): ...`, naming the issue that tracks it.',
    },
    schema: [],
    messages: {
      missingIssue: '`{{marker}}` must name its issue: write `TODO(#N): ...` or `FIXME(#N): ...`.',
    },
  },

  create(context) {
    const { sourceCode } = context;

    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          // `comment.value` starts after `//` or `/*`, both two characters long.
          const valueStart = comment.range[0] + 2;

          for (const violation of findViolations(comment.value)) {
            const start = valueStart + violation.index;

            context.report({
              loc: {
                start: sourceCode.getLocFromIndex(start),
                end: sourceCode.getLocFromIndex(start + violation.marker.length),
              },
              messageId: 'missingIssue',
              data: { marker: violation.marker },
            });
          }
        }
      },
    };
  },
};
