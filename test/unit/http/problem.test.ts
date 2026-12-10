import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { AUTHORIZED, testApp } from '../../support/http.js';

/** Asserts the response is problem details with this status and code, and gives the body. */
function expectProblem(
  response: LightMyRequestResponse,
  status: number,
  code: string,
): Record<string, unknown> {
  expect(response.statusCode).toBe(status);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);

  const body = response.json<Record<string, unknown>>();

  expect(body).toMatchObject({
    type: `urn:message-gateway:problem:${code}`,
    status,
    code,
    request_id: response.headers['x-request-id'],
  });

  expect(typeof body.title).toBe('string');
  expect(typeof body.detail).toBe('string');

  return body;
}

/** A POST to the test-only strict route. */
function strict(
  payload: NonNullable<InjectOptions['payload']>,
  headers: Record<string, string> = {},
): InjectOptions {
  return {
    method: 'POST',
    url: '/v1/test/strict',
    headers: {
      ...AUTHORIZED,
      ...headers,
    },
    payload,
  };
}

describe('problem details', () => {
  it('401 for a request without a key', async () => {
    expectProblem(
      await testApp().inject({
        method: 'GET',
        url: '/v1/account',
      }),
      401,
      'unauthenticated',
    );
  });

  it('404 for a path no route answers', async () => {
    const body = expectProblem(
      await testApp().inject({
        method: 'GET',
        url: '/nowhere?x=1',
      }),
      404,
      'not_found',
    );

    expect(body.detail).toBe('no route answers /nowhere');
  });

  it('405 with Allow for a method the path does not answer', async () => {
    const response = await testApp().inject({
      method: 'DELETE',
      url: '/v1/account',
      headers: AUTHORIZED,
    });

    expectProblem(
      response,
      405,
      'method_not_allowed',
    );

    expect(response.headers.allow).toBe('GET, HEAD');
  });

  it.each([
    'text/html',
    'application/xml, text/plain;q=0.5',
  ])('406 for Accept: %s', async (accept) => {
    expectProblem(
      await testApp().inject({
        method: 'GET',
        url: '/health/live',
        headers: { accept },
      }),
      406,
      'not_acceptable',
    );
  });

  it.each([
    'application/json',
    'application/problem+json',
    '*/*',
    'text/html, application/*;q=0.8',
    'APPLICATION/JSON; charset=utf-8',
  ])('no 406 for Accept: %s', async (accept) => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/health/live',
      headers: { accept },
    });

    expect(response.statusCode).toBe(200);
  });

  it('415 for a body that is not JSON', async () => {
    expectProblem(
      await testApp().inject(strict(
        'display_name=x',
        { 'content-type': 'application/x-www-form-urlencoded' },
      )),
      415,
      'unsupported_media_type',
    );
  });

  it.each([
    'text/plain',
    'application/json',
  ])('415 for a %s body to a route that takes Merge Patch only', async (contentType) => {
    expectProblem(
      await testApp().inject({
        method: 'PATCH',
        url: '/v1/test/versioned',
        headers: {
          ...AUTHORIZED,
          'content-type': contentType,
          'if-match': '*',
        },
        payload: '{}',
      }),
      415,
      'unsupported_media_type',
    );
  });

  it('415 for a Merge Patch body to a route that takes JSON only', async () => {
    expectProblem(
      await testApp().inject(strict(
        '{"display_name":"x"}',
        { 'content-type': 'application/merge-patch+json' },
      )),
      415,
      'unsupported_media_type',
    );
  });

  it.each([
    [
      'precondition_failed',
      412,
    ],
    [
      'webhook_limit_reached',
      422,
    ],
    [
      'webhook_url_not_allowed',
      422,
    ],
  ])('the application error %s answers %i', async (
    code,
    status,
  ) => {
    expectProblem(
      await testApp().inject({
        method: 'GET',
        url: `/v1/test/application-errors/${code}`,
        headers: AUTHORIZED,
      }),
      status,
      code,
    );
  });

  it('400 for JSON that does not parse', async () => {
    expectProblem(
      await testApp().inject(strict(
        '{"display_name":',
        { 'content-type': 'application/json' },
      )),
      400,
      'malformed_request',
    );
  });

  it('422 with the JSON Pointer of each unknown property, as the client wrote it', async () => {
    const body = expectProblem(
      await testApp().inject(strict({
        display_name: 'Acme',
        foo: 1,
        items: [{
          item_count: 1,
          extra_field: true,
        }],
      })),
      422,
      'validation_failed',
    );

    expect(body.errors).toEqual([
      {
        pointer: '/foo',
        detail: 'unknown property',
      },
      {
        pointer: '/items/0/extra_field',
        detail: 'unknown property',
      },
    ]);
  });

  it('422 for a property written in camelCase instead of snake_case', async () => {
    const body = expectProblem(
      await testApp().inject(strict({
        display_name: 'Acme',
        displayName: 'Acme',
      })),
      422,
      'validation_failed',
    );

    expect(body.errors).toEqual([{
      pointer: '/displayName',
      detail: 'unknown property',
    }]);
  });

  it('422 for a missing or mistyped property, pointing at it', async () => {
    const body = expectProblem(
      await testApp().inject(strict({ items: [{ item_count: 'one' }] })),
      422,
      'validation_failed',
    );

    expect((body.errors as { pointer: string }[]).map((error) => error.pointer)).toEqual([
      '/display_name',
      '/items/0/item_count',
    ]);
  });

  it('422 for a missing body, pointing at the whole of it', async () => {
    const body = expectProblem(
      await testApp().inject({
        method: 'POST',
        url: '/v1/test/strict',
        headers: AUTHORIZED,
      }),
      422,
      'validation_failed',
    );

    expect(body.errors).toEqual([expect.objectContaining({ pointer: '' })]);
  });

  it('422 with the domain code for a broken domain rule', async () => {
    expectProblem(
      await testApp().inject({
        method: 'POST',
        url: '/v1/test/domain-error',
        headers: AUTHORIZED,
        payload: {},
      }),
      422,
      'invalid_recipient',
    );
  });

  it('500 that says nothing about the cause', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/test/boom',
      headers: AUTHORIZED,
    });

    expectProblem(
      response,
      500,
      'internal_error',
    );

    expect(response.body).not.toContain('password');
  });

  it('500, not a leak, when a handler returns a field its schema does not list', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/test/leak',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('secret');
  });
});

describe('a valid request through the conventions', () => {
  it('reaches the handler in camelCase and answers in snake_case', async () => {
    const response = await testApp().inject(strict({
      display_name: 'Acme',
      items: [
        { item_count: 2 },
        { item_count: 3 },
      ],
    }));

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      display_name: 'Acme',
      item_total: 5,
    });
  });

  it('accepts a Merge Patch body, parsed as JSON and kept as it was sent', async () => {
    const payload = '{ "display_name" : "x" }';

    const response = await testApp().inject({
      method: 'PATCH',
      url: '/v1/test/versioned',
      headers: {
        ...AUTHORIZED,
        'content-type': 'application/merge-patch+json; charset=utf-8',
        'if-match': '*',
      },
      payload,
    });

    expect(response.statusCode).toBe(200);

    expect(response.json()).toEqual({
      version: 4,
      raw_body: payload,
    });
  });

  it('400 for a Merge Patch body that does not parse', async () => {
    expectProblem(
      await testApp().inject({
        method: 'PATCH',
        url: '/v1/test/versioned',
        headers: {
          ...AUTHORIZED,
          'content-type': 'application/merge-patch+json',
          'if-match': '*',
        },
        payload: '{"display_name":',
      }),
      400,
      'malformed_request',
    );
  });

  it('accepts JSON with a charset', async () => {
    const response = await testApp().inject(strict(
      JSON.stringify({ display_name: 'Acme' }),
      { 'content-type': 'application/json; charset=utf-8' },
    ));

    expect(response.statusCode).toBe(200);
  });
});
