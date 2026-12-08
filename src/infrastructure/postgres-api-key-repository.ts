import type pg from 'pg';
import type { ActiveApiKey, ApiKeyRecord, ApiKeyRepository } from '../application/ports.js';

/** API keys in the `api_keys` table. */
export class PostgresApiKeyRepository implements ApiKeyRepository {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /** {@inheritDoc ApiKeyRepository.create} */
  async create(key: ApiKeyRecord): Promise<void> {
    await this.#pool.query(
      'INSERT INTO api_keys (id, account_id, key_hash, key_prefix, created_at) VALUES ($1, $2, $3, $4, $5)',
      [
        key.id,
        key.accountId,
        Buffer.from(key.keyHash),
        key.keyPrefix,
        key.createdAt,
      ],
    );
  }

  /** {@inheritDoc ApiKeyRepository.findActiveByHash} */
  async findActiveByHash(keyHash: Uint8Array): Promise<ActiveApiKey | null> {
    const { rows: [row] } = await this.#pool.query<{
      id: string;
      account_id: string;
      rate_limit_per_sec: number;
      burst: number;
    }>(
      `SELECT k.id, k.account_id, a.rate_limit_per_sec, a.burst
         FROM api_keys k
         JOIN accounts a ON a.id = k.account_id
        WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
      [Buffer.from(keyHash)],
    );

    if (row === undefined) {
      return null;
    }

    return {
      id: row.id,
      accountId: row.account_id,
      rateLimit: {
        perSecond: row.rate_limit_per_sec,
        burst: row.burst,
      },
    };
  }

  /** {@inheritDoc ApiKeyRepository.revoke} */
  async revoke(
    id: string,
    at: Date,
  ): Promise<void> {
    await this.#pool.query(
      'UPDATE api_keys SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL',
      [
        id,
        at,
      ],
    );
  }
}
