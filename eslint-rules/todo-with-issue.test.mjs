import { ruleTester } from './rule-tester.mjs';
import rule from './todo-with-issue.mjs';

ruleTester.run('todo-with-issue', rule, {
  valid: [
    { name: 'a TODO with its issue', code: '// TODO(#12): retry on timeout.\nexport const value = 1;\n' },
    { name: 'a FIXME with its issue', code: '// FIXME(#3): drop the fallback.\nexport const value = 1;\n' },
    { name: 'a TODO with its issue in a block comment', code: '/*\n * TODO(#7): split the module.\n */\nexport const value = 1;\n' },
    { name: 'a comment without a marker', code: '// Retries once on timeout.\nexport const value = 1;\n' },
    { name: 'a word that only contains the letters', code: '// Lists every todolist entry.\nexport const value = 1;\n' },
    { name: 'a marker in a string is not a comment', code: "export const value = 'TODO: later';\n" },
  ],
  invalid: [
    {
      name: 'a TODO without an issue',
      code: '// TODO: retry on timeout.\nexport const value = 1;\n',
      errors: [{ messageId: 'missingIssue', line: 1, column: 4, endColumn: 8 }],
    },
    {
      name: 'a TODO with a number that is not an issue reference',
      code: '// TODO(12) retry on timeout.\nexport const value = 1;\n',
      errors: [{ messageId: 'missingIssue' }],
    },
    {
      name: 'a FIXME with nothing after it',
      code: '// FIXME later\nexport const value = 1;\n',
      errors: [{ messageId: 'missingIssue' }],
    },
    {
      name: 'a TODO with its issue but no colon',
      code: '// TODO(#12) retry on timeout.\nexport const value = 1;\n',
      errors: [{ messageId: 'missingIssue' }],
    },
    {
      name: 'a lower-case todo',
      code: '// todo: retry on timeout.\nexport const value = 1;\n',
      errors: [{ messageId: 'missingIssue' }],
    },
    {
      name: 'a marker inside a doc comment, on its second line',
      code: '/**\n * Sends the message.\n *\n * FIXME: drop the fallback.\n */\nexport const value = 1;\n',
      errors: [{ messageId: 'missingIssue', line: 4, column: 4 }],
    },
    {
      name: 'every marker in a comment is checked',
      code: '// TODO(#1): first. TODO: second.\nexport const value = 1;\n',
      errors: [{ messageId: 'missingIssue', column: 21 }],
    },
  ],
});
