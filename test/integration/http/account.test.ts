import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();
const subject = await integrationApp(pool);

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

describe('GET /v1/account against PostgreSQL', () => {
  it('answers the account of the key, in snake_case', async () => {
    const created = await subject.newAccount('Account Ltd');

    const response = await subject.client.inject({
      method: 'GET',
      url: '/v1/account',
      headers: { authorization: `Bearer ${created.apiKey}` },
    });

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      id: created.account.id,
      name: 'Account Ltd',
      rate_limit_per_second: 10,
      burst: 20,
    });
  });

  it('never answers another account', async () => {
    const first = await subject.newAccount('First Ltd');
    const second = await subject.newAccount('Second Ltd');

    const responses = await Promise.all([
      first,
      second,
    ].map((created) => subject.client.inject({
      method: 'GET',
      url: '/v1/account',
      headers: { authorization: `Bearer ${created.apiKey}` },
    })));

    expect(responses.map((response) => response.json<{ id: string }>().id)).toEqual([
      first.account.id,
      second.account.id,
    ]);
  });

  it('ignores an account id sent in the query', async () => {
    const mine = await subject.newAccount('Mine Ltd');
    const theirs = await subject.newAccount('Theirs Ltd');

    const response = await subject.client.inject({
      method: 'GET',
      url: `/v1/account?account_id=${theirs.account.id}`,
      headers: { authorization: `Bearer ${mine.apiKey}` },
    });

    expect(response.json<{ id: string }>().id).toBe(mine.account.id);
  });
});
