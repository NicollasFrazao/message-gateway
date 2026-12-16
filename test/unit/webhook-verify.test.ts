import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { Webhook } from '../../src/domain/webhook.js';
import { sign, verify } from '../../src/webhook-verify.js';

const SECRET = 'whsec_current-secret-of-the-webhook';
const PREVIOUS_SECRET = 'whsec_previous-secret-of-the-webhook';
const NOW = 1_796_637_600;
const BODY = '{"id":"evt_1","event":"message.delivered","data":{"message":{"id":"msg_1"}}}';

/** The hex HMAC-SHA256 of `<t>.<body>`, computed here without the module under test. */
function hmacOf(
  secret: string,
  timestamp: number,
  body: string,
): string {
  return createHmac(
    'sha256',
    secret,
  ).update(`${timestamp}.${body}`).digest('hex');
}

describe('sign', () => {
  it('writes t and one v1 with the HMAC-SHA256 of the timestamp, a dot and the raw body', () => {
    expect(sign(
      [SECRET],
      BODY,
      NOW,
    )).toBe(`t=${NOW},v1=${hmacOf(
      SECRET,
      NOW,
      BODY,
    )}`);
  });

  it('writes one v1 per secret, in the order given', () => {
    expect(sign(
      [
        SECRET,
        PREVIOUS_SECRET,
      ],
      BODY,
      NOW,
    )).toBe(`t=${NOW},v1=${hmacOf(
      SECRET,
      NOW,
      BODY,
    )},v1=${hmacOf(
      PREVIOUS_SECRET,
      NOW,
      BODY,
    )}`);
  });

  it('signs the bytes of a body as it signs its text', () => {
    expect(sign(
      [SECRET],
      new TextEncoder().encode(BODY),
      NOW,
    )).toBe(sign(
      [SECRET],
      BODY,
      NOW,
    ));
  });

  it('throws a RangeError without a secret', () => {
    expect(() => sign(
      [],
      BODY,
      NOW,
    )).toThrow(RangeError);
  });
});

describe('verify', () => {
  const header = sign(
    [SECRET],
    BODY,
    NOW,
  );

  it('accepts its own signature', () => {
    expect(verify(
      SECRET,
      BODY,
      header,
      { nowSeconds: NOW },
    )).toBe(true);
  });

  it('accepts the body as bytes', () => {
    expect(verify(
      SECRET,
      new TextEncoder().encode(BODY),
      header,
      { nowSeconds: NOW },
    )).toBe(true);
  });

  it('accepts a signature in upper-case hex', () => {
    expect(verify(
      SECRET,
      BODY,
      header.toUpperCase().replace(
        'T=',
        't=',
      ).replace(
        'V1=',
        'v1=',
      ),
      { nowSeconds: NOW },
    )).toBe(true);
  });

  it('reads the system clock when none is given', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);

    expect(verify(
      SECRET,
      BODY,
      sign(
        [SECRET],
        BODY,
        nowSeconds,
      ),
    )).toBe(true);
  });

  it.each([
    -300,
    300,
  ])('accepts a timestamp exactly at the default tolerance (%i seconds)', (offset) => {
    expect(verify(
      SECRET,
      BODY,
      header,
      { nowSeconds: NOW + offset },
    )).toBe(true);
  });

  it.each([
    [
      'a stale timestamp',
      NOW + 301,
    ],
    [
      'a future timestamp',
      NOW - 301,
    ],
  ])('refuses %s', (
    _case,
    nowSeconds,
  ) => {
    expect(verify(
      SECRET,
      BODY,
      header,
      { nowSeconds },
    )).toBe(false);
  });

  it('honours a tolerance of its own', () => {
    expect(verify(
      SECRET,
      BODY,
      header,
      {
        nowSeconds: NOW + 61,
        toleranceSeconds: 60,
      },
    )).toBe(false);

    expect(verify(
      SECRET,
      BODY,
      header,
      {
        nowSeconds: NOW + 60,
        toleranceSeconds: 60,
      },
    )).toBe(true);
  });

  it('refuses a tampered body', () => {
    expect(verify(
      SECRET,
      BODY.replace(
        'delivered',
        'failed',
      ),
      header,
      { nowSeconds: NOW },
    )).toBe(false);
  });

  it('refuses a wrong secret', () => {
    expect(verify(
      `${SECRET}-other`,
      BODY,
      header,
      { nowSeconds: NOW },
    )).toBe(false);
  });

  it('refuses a timestamp changed after signing', () => {
    expect(verify(
      SECRET,
      BODY,
      header.replace(
        `t=${NOW}`,
        `t=${NOW + 1}`,
      ),
      { nowSeconds: NOW },
    )).toBe(false);
  });

  it('accepts when any v1 entry matches, and ignores unknown keys', () => {
    const other = hmacOf(
      PREVIOUS_SECRET,
      NOW,
      BODY,
    );

    const mine = hmacOf(
      SECRET,
      NOW,
      BODY,
    );

    expect(verify(
      SECRET,
      BODY,
      `v0=legacy,t=${NOW},v1=${other},v2=future-scheme,v1=${mine}`,
      { nowSeconds: NOW },
    )).toBe(true);
  });

  const signature = hmacOf(
    SECRET,
    NOW,
    BODY,
  );

  it.each([
    [
      'an empty header',
      '',
    ],
    [
      'no t',
      `v1=${signature}`,
    ],
    [
      'two t',
      `t=${NOW},t=${NOW},v1=${signature}`,
    ],
    [
      'a non-numeric t',
      `t=now,v1=${signature}`,
    ],
    [
      'a negative t',
      `t=-${NOW},v1=${signature}`,
    ],
    [
      'an empty t',
      `t=,v1=${signature}`,
    ],
    [
      'no v1',
      `t=${NOW}`,
    ],
    [
      'a v1 too short',
      `t=${NOW},v1=${signature.slice(1)}`,
    ],
    [
      'a v1 too long',
      `t=${NOW},v1=${signature}0`,
    ],
    [
      'a v1 that is not hex',
      `t=${NOW},v1=${'z'.repeat(64)}`,
    ],
    [
      'a matching v1 beside a malformed one',
      `t=${NOW},v1=${signature},v1=abc`,
    ],
    [
      'an entry without =',
      `t=${NOW},v1=${signature},garbage`,
    ],
    [
      'a trailing separator',
      `t=${NOW},v1=${signature},`,
    ],
  ])('refuses a malformed header: %s', (
    _case,
    malformed,
  ) => {
    expect(verify(
      SECRET,
      BODY,
      malformed,
      { nowSeconds: NOW },
    )).toBe(false);
  });

  it('never throws, even on values a typed caller cannot pass', () => {
    expect(verify(
      SECRET,
      BODY,
      undefined as unknown as string,
      { nowSeconds: NOW },
    )).toBe(false);

    expect(verify(
      undefined as unknown as string,
      BODY,
      header,
      { nowSeconds: NOW },
    )).toBe(false);
  });
});

describe('a secret rotation', () => {
  const ROTATED_AT = new Date('2026-12-16T12:00:00.000Z');
  const OVERLAP_ENDS_AT = new Date(ROTATED_AT.getTime() + 24 * 60 * 60 * 1000);

  const webhook = Webhook.restore({
    id: 'wh_1',
    accountId: 'acc_1',
    url: 'https://example.com/webhooks',
    events: null,
    enabled: true,
    secret: SECRET,
    previousSecret: PREVIOUS_SECRET,
    previousSecretExpiresAt: OVERLAP_ENDS_AT,
    version: 2,
    createdAt: ROTATED_AT,
    updatedAt: ROTATED_AT,
  });

  it('signs with both secrets during the overlap, and each verifies on its own', () => {
    const header = sign(
      webhook.secretsAt(ROTATED_AT),
      BODY,
      NOW,
    );

    expect(header.match(/v1=/g)).toHaveLength(2);

    for (const secret of [
      SECRET,
      PREVIOUS_SECRET,
    ]) {
      expect(verify(
        secret,
        BODY,
        header,
        { nowSeconds: NOW },
      )).toBe(true);
    }
  });

  it('signs with the current secret alone after it, and the old one no longer verifies', () => {
    const header = sign(
      webhook.secretsAt(OVERLAP_ENDS_AT),
      BODY,
      NOW,
    );

    expect(header.match(/v1=/g)).toHaveLength(1);

    expect(verify(
      SECRET,
      BODY,
      header,
      { nowSeconds: NOW },
    )).toBe(true);

    expect(verify(
      PREVIOUS_SECRET,
      BODY,
      header,
      { nowSeconds: NOW },
    )).toBe(false);
  });
});

describe('the standalone module', () => {
  it('imports nothing but node:crypto', async () => {
    const source = await readFile(
      new URL(
        '../../src/webhook-verify.ts',
        import.meta.url,
      ),
      'utf8',
    );

    const specifiers = [...source.matchAll(/ from '([^']+)'/g)].map((match) => match[1]);

    expect(specifiers).toEqual(['node:crypto']);
    expect(source).not.toMatch(/\b(?:import|require)\s*\(/);
    expect(source).not.toMatch(/^import\s+['"]/m);
  });
});
