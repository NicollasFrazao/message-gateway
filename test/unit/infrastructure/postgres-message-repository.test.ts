import { describe, expect, it } from 'vitest';
import type { Queryable } from '../../../src/infrastructure/database.js';
import { PostgresMessageRepository } from '../../../src/infrastructure/postgres-message-repository.js';
import { newMessage } from '../../support/messages.js';

/** A pool that records the text of every statement and answers each with no rows. */
function recordingPool(): {
  pool: Queryable;
  statements: string[];
} {
  const statements: string[] = [];

  const pool = {
    query: (text: string) => {
      statements.push(text);

      return Promise.resolve({
        rows: [],
        rowCount: 0,
      });
    },
  } as unknown as Queryable;

  return {
    pool,
    statements,
  };
}

/** The table a statement inserts into. */
function insertedTable(statement: string): string | undefined {
  return /INSERT INTO (\w+)/u.exec(statement)?.[1];
}

describe('PostgresMessageRepository.insert', () => {
  it('writes a message and all its events in exactly one statement per table', async () => {
    const {
      pool,
      statements,
    } = recordingPool();

    const message = newMessage('acct-1');

    expect(message.events.length).toBeGreaterThan(1);

    await new PostgresMessageRepository(pool).insert(message);

    expect(statements.map(insertedTable)).toEqual([
      'messages',
      'message_events',
    ]);
  });
});
