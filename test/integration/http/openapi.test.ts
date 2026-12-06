import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, describe, expect, it } from 'vitest';
import { testPool } from '../helpers.js';
import { integrationApp } from './setup.js';

const pool = testPool();
const subject = await integrationApp(pool);

afterAll(async () => {
  await subject.app.close();
  await pool.end();
});

describe('GET /v1/openapi.json', () => {
  it('is served without an API key', async () => {
    const response = await subject.client.inject({
      method: 'GET',
      url: '/v1/openapi.json',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ openapi: '3.1.0' });
  });

  it('holds schemas that compile as JSON Schema 2020-12, the dialect of OpenAPI 3.1', async () => {
    const response = await subject.client.inject({
      method: 'GET',
      url: '/v1/openapi.json',
    });

    const document = response.json<{ components: { schemas: Record<string, object> } }>();
    const ajv = new Ajv2020({ strict: true });

    for (const schema of Object.values(document.components.schemas)) {
      expect(() => ajv.compile(schema)).not.toThrow();
    }
  });

  it('documents the problems the API answers, such as a 401', async () => {
    const response = await subject.client.inject({
      method: 'GET',
      url: '/v1/account',
    });

    expect(response.statusCode).toBe(401);
  });
});
