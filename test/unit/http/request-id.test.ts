import { describe, expect, it } from 'vitest';
import { testApp } from '../../support/http.js';

describe('request id', () => {
  it('echoes a valid X-Request-Id', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/health/live',
      headers: { 'x-request-id': 'client-1.retry_2' },
    });

    expect(response.headers['x-request-id']).toBe('client-1.retry_2');
  });

  it.each([
    [
      'missing',
      undefined,
    ],
    [
      'empty',
      '',
    ],
    [
      'with a space',
      'two words',
    ],
    [
      'with a colon',
      'a:b',
    ],
    [
      'too long',
      'a'.repeat(129),
    ],
  ])('generates one when the header is %s', async (
    _case,
    header,
  ) => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/health/live',
      ...(header === undefined ? {} : { headers: { 'x-request-id': header } }),
    });

    expect(response.headers['x-request-id']).toBe('req-1');
  });

  it('accepts the longest valid id, 128 characters', async () => {
    const id = 'a'.repeat(128);

    const response = await testApp().inject({
      method: 'GET',
      url: '/health/live',
      headers: { 'x-request-id': id },
    });

    expect(response.headers['x-request-id']).toBe(id);
  });

  it('puts the id in problem bodies as well as in the header', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/account',
      headers: { 'x-request-id': 'abc' },
    });

    expect(response.headers['x-request-id']).toBe('abc');
    expect(response.json()).toMatchObject({ request_id: 'abc' });
  });
});
