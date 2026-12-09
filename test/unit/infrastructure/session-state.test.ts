import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

/**
 * The infrastructure folder: every statement the processes send is written here.
 */
const INFRASTRUCTURE = new URL(
  '../../../src/infrastructure/',
  import.meta.url,
);

/**
 * The migration runner connects to PostgreSQL directly (`MIGRATION_DATABASE_URL`), so its session
 * advisory lock is the one session state allowed.
 */
const DIRECT_ONLY = new Set(['migrate.ts']);

/**
 * What PgBouncer in transaction mode cannot carry from one transaction to the next: the server
 * connection behind a client changes between transactions, so anything kept on the session is lost,
 * or leaks to another client.
 */
const SESSION_STATE = [
  {
    what: 'a session advisory lock',
    pattern: /pg_(try_)?advisory_lock(_shared)?\s*\(/,
  },
  {
    what: 'a session setting (SET without LOCAL)',
    pattern: /['"`]\s*SET\s+(?!LOCAL\b)/i,
  },
  {
    what: 'a session setting through set_config(..., false)',
    pattern: /set_config\([^)]*,\s*false\s*\)/i,
  },
  {
    what: 'LISTEN',
    pattern: /['"`]\s*LISTEN\b/i,
  },
  {
    what: 'a query config object, where a prepared statement name would go',
    pattern: /\.query(<[^>]*>)?\(\s*\{/,
  },
];

const pooledFiles = (await readdir(INFRASTRUCTURE)).filter((name) => (
  name.endsWith('.ts')
  && !DIRECT_ONLY.has(name)
));

describe('session state on the pooled path', () => {
  it('finds the infrastructure files to audit', () => {
    expect(pooledFiles).toContain('postgres-submission-unit-of-work.ts');
    expect(pooledFiles).toContain('postgres-database-maintenance.ts');
  });

  it.each(pooledFiles)('%s keeps no session state PgBouncer in transaction mode would lose', async (name) => {
    const source = await readFile(
      new URL(
        name,
        INFRASTRUCTURE,
      ),
      'utf8',
    );

    const found = SESSION_STATE
      .filter(({ pattern }) => pattern.test(source))
      .map(({ what }) => what);

    expect(found).toEqual([]);
  });

  it.each([
    [
      'SELECT pg_advisory_lock($1)',
      'a session advisory lock',
    ],
    [
      "'SET lock_timeout = 1'",
      'a session setting (SET without LOCAL)',
    ],
    [
      "set_config('lock_timeout', $1, false)",
      'a session setting through set_config(..., false)',
    ],
    [
      "'LISTEN outbox'",
      'LISTEN',
    ],
    [
      'pool.query({ name: "find", text: sql })',
      'a query config object, where a prepared statement name would go',
    ],
  ])('recognizes %s as %s', (
    source,
    what,
  ) => {
    expect(SESSION_STATE.filter(({ pattern }) => pattern.test(source)).map((rule) => rule.what)).toEqual([what]);
  });

  it.each([
    "'SET LOCAL lock_timeout = 1'",
    "set_config('lock_timeout', $1, true)",
    'UPDATE api_keys SET revoked_at = $2',
    'pg_try_advisory_xact_lock(hashtextextended($1, 0))',
  ])('lets %s through', (source) => {
    expect(SESSION_STATE.filter(({ pattern }) => pattern.test(source))).toEqual([]);
  });
});
