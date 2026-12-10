import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { expectedVersionsOf, ifNoneMatchMatches, strongEtag, weakEtag } from '../../../src/http/etag.js';
import { AUTHORIZED, TEST_VERSION, testApp } from '../../support/http.js';

const sha256 = (text: string): Uint8Array => createHash('sha256').update(text).digest();

describe('weakEtag', () => {
  it('is the weak tag of the base64url SHA-256 of the body', () => {
    expect(weakEtag(
      '{"a":1}',
      sha256,
    )).toBe(`W/"${createHash('sha256').update('{"a":1}').digest('base64url')}"`);
  });

  it('changes with the body', () => {
    expect(weakEtag(
      '{"a":1}',
      sha256,
    )).not.toBe(weakEtag(
      '{"a":2}',
      sha256,
    ));
  });
});

describe('ifNoneMatchMatches', () => {
  const etag = 'W/"abc"';

  it.each([
    [
      'the same weak tag',
      'W/"abc"',
    ],
    [
      'the strong form of the tag',
      '"abc"',
    ],
    [
      'the tag inside a list',
      '"xyz", W/"abc"',
    ],
    [
      'a wildcard',
      '*',
    ],
  ])('matches %s', (
    _case,
    header,
  ) => {
    expect(ifNoneMatchMatches(
      header,
      etag,
    )).toBe(true);
  });

  it.each([
    [
      'no header',
      undefined,
    ],
    [
      'another tag',
      'W/"xyz"',
    ],
    [
      'the tag without its quotes',
      'abc',
    ],
  ])('does not match %s', (
    _case,
    header,
  ) => {
    expect(ifNoneMatchMatches(
      header,
      etag,
    )).toBe(false);
  });
});

describe('conditional GET', () => {
  it('tags a 200 and answers 304 with no body to a request that holds the tag', async () => {
    const app = testApp();

    const first = await app.inject({
      method: 'GET',
      url: '/v1/opt-outs',
      headers: AUTHORIZED,
    });

    expect(first.statusCode).toBe(200);

    expect(first.headers.etag).toBe(weakEtag(
      first.body,
      sha256,
    ));

    const second = await app.inject({
      method: 'GET',
      url: '/v1/opt-outs',
      headers: {
        ...AUTHORIZED,
        'if-none-match': String(first.headers.etag),
      },
    });

    expect(second.statusCode).toBe(304);
    expect(second.body).toBe('');
    expect(second.headers.etag).toBe(first.headers.etag);
    expect(second.headers['content-type']).toBeUndefined();
  });

  it('answers 200 again once the body changes', async () => {
    const app = testApp();

    const before = await app.inject({
      method: 'GET',
      url: '/v1/opt-outs',
      headers: AUTHORIZED,
    });

    await app.inject({
      method: 'POST',
      url: '/v1/opt-outs',
      headers: AUTHORIZED,
      payload: {
        channel: 'email',
        recipient: 'jane@example.com',
      },
    });

    const after = await app.inject({
      method: 'GET',
      url: '/v1/opt-outs',
      headers: {
        ...AUTHORIZED,
        'if-none-match': String(before.headers.etag),
      },
    });

    expect(after.statusCode).toBe(200);
    expect(after.headers.etag).not.toBe(before.headers.etag);
  });

  it('leaves an error untagged', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/opt-outs/missing',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(404);
    expect(response.headers.etag).toBeUndefined();
  });
});

describe('strongEtag', () => {
  it('is the version in quotes, without the weak prefix', () => {
    expect(strongEtag(7)).toBe('"7"');
  });
});

describe('expectedVersionsOf', () => {
  it('refuses an absent header with a 428', () => {
    expect(() => expectedVersionsOf(undefined)).toThrow(expect.objectContaining({
      statusCode: 428,
      code: 'precondition_required',
    }));
  });

  it.each([
    '*',
    '"1", *',
  ])('accepts any version for %s', (header) => {
    expect(expectedVersionsOf(header)).toBe('any');
  });

  it('reads every version of a list, in its order', () => {
    expect(expectedVersionsOf(' "4" ,"2","10"')).toEqual([
      4,
      2,
      10,
    ]);
  });

  it.each([
    [
      'a weak tag',
      'W/"3"',
    ],
    [
      'a non-numeric tag',
      '"abc"',
    ],
    [
      'a version without its quotes',
      '3',
    ],
    [
      'a version with a leading zero',
      '"03"',
    ],
    [
      'a version beyond the safe integers',
      '"9007199254740993"',
    ],
  ])('leaves out %s, by the strong comparison', (
    _case,
    header,
  ) => {
    expect(expectedVersionsOf(header)).toEqual([]);
    expect(expectedVersionsOf(`${header}, "5"`)).toEqual([5]);
  });
});

describe('strong conditional responses', () => {
  it('tags a 200 with the strong ETag its handler set', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/test/versioned',
      headers: AUTHORIZED,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers.etag).toBe(strongEtag(TEST_VERSION));
  });

  it.each([
    strongEtag(TEST_VERSION),
    `W/${strongEtag(TEST_VERSION)}`,
    '*',
  ])('answers 304 with no body to If-None-Match: %s', async (ifNoneMatch) => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/test/versioned',
      headers: {
        ...AUTHORIZED,
        'if-none-match': ifNoneMatch,
      },
    });

    expect(response.statusCode).toBe(304);
    expect(response.body).toBe('');
    expect(response.headers.etag).toBe(strongEtag(TEST_VERSION));
    expect(response.headers['content-type']).toBeUndefined();
  });

  it('answers 200 to an If-None-Match that holds another version', async () => {
    const response = await testApp().inject({
      method: 'GET',
      url: '/v1/test/versioned',
      headers: {
        ...AUTHORIZED,
        'if-none-match': strongEtag(TEST_VERSION - 1),
      },
    });

    expect(response.statusCode).toBe(200);
  });

  it('never answers 304 to a write, even when its If-None-Match holds the new tag', async () => {
    const response = await testApp().inject({
      method: 'PATCH',
      url: '/v1/test/versioned',
      headers: {
        ...AUTHORIZED,
        'content-type': 'application/merge-patch+json',
        'if-match': '*',
        'if-none-match': strongEtag(TEST_VERSION + 1),
      },
      payload: '{}',
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers.etag).toBe(strongEtag(TEST_VERSION + 1));
  });
});

describe('a write that requires If-Match', () => {
  /** A Merge Patch of the test-only versioned resource, with these headers on top. */
  async function patch(headers: Record<string, string>): Promise<{
    statusCode: number;
    code: unknown;
  }> {
    const response = await testApp().inject({
      method: 'PATCH',
      url: '/v1/test/versioned',
      headers: {
        ...AUTHORIZED,
        'content-type': 'application/merge-patch+json',
        ...headers,
      },
      payload: '{"display_name":"x"}',
    });

    return {
      statusCode: response.statusCode,
      code: response.statusCode === 200 ? undefined : response.json<{ code: unknown }>().code,
    };
  }

  it('answers 428 precondition_required without If-Match', async () => {
    expect(await patch({})).toEqual({
      statusCode: 428,
      code: 'precondition_required',
    });
  });

  it.each([
    strongEtag(TEST_VERSION - 1),
    `W/${strongEtag(TEST_VERSION)}`,
  ])('answers 412 precondition_failed to If-Match: %s', async (ifMatch) => {
    expect(await patch({ 'if-match': ifMatch })).toEqual({
      statusCode: 412,
      code: 'precondition_failed',
    });
  });

  it.each([
    strongEtag(TEST_VERSION),
    `"1", ${strongEtag(TEST_VERSION)}`,
    '*',
  ])('applies the change for If-Match: %s', async (ifMatch) => {
    expect(await patch({ 'if-match': ifMatch })).toEqual({
      statusCode: 200,
      code: undefined,
    });
  });
});
