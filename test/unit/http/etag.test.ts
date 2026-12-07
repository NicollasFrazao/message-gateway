import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ifNoneMatchMatches, weakEtag } from '../../../src/http/etag.js';
import { AUTHORIZED, testApp } from '../../support/http.js';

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
