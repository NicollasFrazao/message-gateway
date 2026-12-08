import type { OptOutCandidate, OptOutListQuery, OptOutRepository, StoredOptOut } from '../application/ports.js';
import type { Channel } from '../domain/channel.js';
import { OptOut } from '../domain/opt-out.js';
import type { Queryable } from './database.js';

/** A row of `opt_outs`, as `pg` returns it, with whether the statement inserted it. */
interface OptOutRow {
  id: string;
  account_id: string;
  channel: Channel;
  recipient: string;
  created_at: Date;
}

const COLUMNS = 'id, account_id, channel, recipient, created_at';

/**
 * Inserts the opt-out unless the account has one for the channel and recipient, and reads back the
 * stored row either way, flagged with whether this statement inserted it.
 */
const INSERT_OR_GET = `
  WITH inserted AS (
    INSERT INTO opt_outs (${COLUMNS}) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (account_id, channel, recipient) DO NOTHING
    RETURNING ${COLUMNS}
  )
  SELECT ${COLUMNS}, true AS created FROM inserted
  UNION ALL
  SELECT ${COLUMNS}, false AS created FROM opt_outs
  WHERE account_id = $2 AND channel = $3 AND recipient = $4
  LIMIT 1`;

/**
 * How many times the insert is tried: a conflict with a row committed after the statement's snapshot
 * finds nothing to read back, and the next statement, with a new snapshot, sees it.
 */
const INSERT_ATTEMPTS = 2;

/** Maps a row to the opt-out it holds, validated again through the domain. */
function toOptOut(row: OptOutRow): OptOut {
  return OptOut.create({
    id: row.id,
    accountId: row.account_id,
    channel: row.channel,
    recipient: row.recipient,
    createdAt: row.created_at,
  });
}

/** Opt-outs in the `opt_outs` table. */
export class PostgresOptOutRepository implements OptOutRepository {
  readonly #pool: Queryable;

  /**
   * Creates a repository that reads and writes through `pool`.
   *
   * @param pool - The pool, or the client of the transaction the repository works in.
   */
  constructor(pool: Queryable) {
    this.#pool = pool;
  }

  /**
   * {@inheritDoc OptOutRepository.insertOrGet}
   *
   * @throws {@link Error} When the row is neither inserted nor found twice in a row, which takes a
   * concurrent delete racing every attempt.
   */
  async insertOrGet(optOut: OptOut): Promise<StoredOptOut> {
    for (let attempt = 0; attempt < INSERT_ATTEMPTS; attempt += 1) {
      const { rows: [row] } = await this.#pool.query<OptOutRow & { created: boolean }>(
        INSERT_OR_GET,
        [
          optOut.id,
          optOut.accountId,
          optOut.channel,
          optOut.recipient,
          optOut.createdAt,
        ],
      );

      if (row !== undefined) {
        return {
          optOut: toOptOut(row),
          created: row.created,
        };
      }
    }

    throw new Error('the opt-out was neither inserted nor found');
  }

  /** {@inheritDoc OptOutRepository.findById} */
  async findById(
    accountId: string,
    id: string,
  ): Promise<OptOut | null> {
    const { rows: [row] } = await this.#pool.query<OptOutRow>(
      `SELECT ${COLUMNS} FROM opt_outs WHERE id = $1 AND account_id = $2`,
      [
        id,
        accountId,
      ],
    );

    return row === undefined ? null : toOptOut(row);
  }

  /** {@inheritDoc OptOutRepository.list} */
  async list(query: OptOutListQuery): Promise<OptOut[]> {
    // A missing filter or cursor is a NULL parameter that turns its condition off, so one statement
    // serves every combination.
    const { rows } = await this.#pool.query<OptOutRow>(
      `SELECT ${COLUMNS} FROM opt_outs
       WHERE account_id = $1
         AND ($2::text IS NULL OR channel = $2)
         AND ($3::timestamptz IS NULL OR (created_at, id) > ($3, $4::text))
       ORDER BY created_at, id
       LIMIT $5`,
      [
        query.accountId,
        query.channel ?? null,
        query.after?.createdAt ?? null,
        query.after?.id ?? null,
        query.limit,
      ],
    );

    return rows.map(toOptOut);
  }

  /** {@inheritDoc OptOutRepository.delete} */
  async delete(
    accountId: string,
    id: string,
  ): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      'DELETE FROM opt_outs WHERE id = $1 AND account_id = $2',
      [
        id,
        accountId,
      ],
    );

    return rowCount !== null && rowCount > 0;
  }

  /** {@inheritDoc OptOutRepository.isOptedOut} */
  async isOptedOut(
    accountId: string,
    channel: Channel,
    recipient: string,
  ): Promise<boolean> {
    const { rows: [row] } = await this.#pool.query<{ exists: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM opt_outs WHERE account_id = $1 AND channel = $2 AND recipient = $3) AS exists',
      [
        accountId,
        channel,
        recipient,
      ],
    );

    return row?.exists === true;
  }

  /** {@inheritDoc OptOutRepository.findOptedOut} */
  async findOptedOut(
    accountId: string,
    candidates: readonly OptOutCandidate[],
  ): Promise<OptOutCandidate[]> {
    if (candidates.length === 0) {
      return [];
    }

    const { rows } = await this.#pool.query<OptOutCandidate>(
      `SELECT DISTINCT o.channel, o.recipient
         FROM opt_outs o
         JOIN unnest($2::text[], $3::text[]) AS c(channel, recipient)
           ON o.channel = c.channel AND o.recipient = c.recipient
        WHERE o.account_id = $1`,
      [
        accountId,
        candidates.map((candidate) => candidate.channel),
        candidates.map((candidate) => candidate.recipient),
      ],
    );

    return rows;
  }
}
