import type pg from 'pg';
import type { AccountRepository } from '../application/ports.js';
import { Account } from '../domain/account.js';

/** A row of `accounts`, as `pg` returns it. */
interface AccountRow {
  id: string;
  name: string;
  rate_limit_per_sec: number;
  burst: number;
}

/** Accounts in the `accounts` table. */
export class PostgresAccountRepository implements AccountRepository {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /** {@inheritDoc AccountRepository.create} */
  async create(account: Account): Promise<void> {
    await this.#pool.query(
      'INSERT INTO accounts (id, name, rate_limit_per_sec, burst) VALUES ($1, $2, $3, $4)',
      [
        account.id,
        account.name,
        account.rateLimit.perSecond,
        account.rateLimit.burst,
      ],
    );
  }

  /** {@inheritDoc AccountRepository.findById} */
  async findById(id: string): Promise<Account | null> {
    const { rows: [row] } = await this.#pool.query<AccountRow>(
      'SELECT id, name, rate_limit_per_sec, burst FROM accounts WHERE id = $1',
      [id],
    );

    if (row === undefined) {
      return null;
    }

    return Account.create({
      id: row.id,
      name: row.name,
      rateLimit: {
        perSecond: row.rate_limit_per_sec,
        burst: row.burst,
      },
    });
  }
}
