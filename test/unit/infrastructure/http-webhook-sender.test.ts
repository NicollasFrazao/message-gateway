import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  type AddressInfo,
  getDefaultAutoSelectFamily,
  setDefaultAutoSelectFamily,
} from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostLookup } from '../../../src/infrastructure/blocked-addresses.js';
import {
  HttpWebhookSender,
  type HttpWebhookSenderOptions,
  WEBHOOK_MAX_RESPONSE_BYTES,
} from '../../../src/infrastructure/http-webhook-sender.js';
import { FakeClock } from '../../support/fakes.js';

/** A request the local server received. */
interface Received {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

type Handler = (
  request: IncomingMessage,
  response: ServerResponse,
) => void;

let server: Server | undefined;

afterEach(async () => {
  const open = server;

  server = undefined;

  if (open === undefined) {
    return;
  }

  open.closeAllConnections();

  await new Promise((resolve) => {
    open.close(resolve);
  });
});

/** Starts a local server on 127.0.0.1 that records every request, then lets `handler` answer it; gives its port. */
async function listen(
  received: Received[],
  handler: Handler,
): Promise<number> {
  const started = createServer((
    request,
    response,
  ) => {
    let body = '';

    request.setEncoding('utf8');

    request.on(
      'data',
      (chunk: string) => {
        body += chunk;
      },
    );

    request.on(
      'end',
      () => {
        received.push({
          method: request.method,
          url: request.url,
          headers: request.headers,
          body,
        });

        handler(
          request,
          response,
        );
      },
    );
  });

  server = started;

  await new Promise<void>((resolve) => {
    started.listen(
      0,
      '127.0.0.1',
      resolve,
    );
  });

  return (started.address() as AddressInfo).port;
}

/** Returns a port nothing listens on: one a server just let go of. */
async function closedPort(): Promise<number> {
  const probe = createServer();

  await new Promise<void>((resolve) => {
    probe.listen(
      0,
      '127.0.0.1',
      resolve,
    );
  });

  const { port } = probe.address() as AddressInfo;

  await new Promise((resolve) => {
    probe.close(resolve);
  });

  return port;
}

/** A lookup that answers `addresses` for every name, and records the names it was asked. */
function answering(addresses: readonly string[]): HostLookup & { readonly asked: string[] } {
  const asked: string[] = [];

  const lookup = (hostname: string): Promise<readonly string[]> => {
    asked.push(hostname);

    return Promise.resolve(addresses);
  };

  return Object.assign(
    lookup,
    { asked },
  );
}

/** A sender that may call `localhost`, resolved to the local server, unless `overrides` says otherwise. */
function sender(overrides: Partial<HttpWebhookSenderOptions> = {}): HttpWebhookSender {
  return new HttpWebhookSender({
    timeoutMs: 2000,
    allowLocalhostLoopback: true,
    lookup: answering(['127.0.0.1']),
    clock: new FakeClock(),
    ...overrides,
  });
}

const BODY = '{"type":"message.delivered","data":{"id":"msg-1"}}';

const HEADERS = {
  'content-type': 'application/json',
  'x-webhook-id': 'evt-1',
  'x-webhook-event': 'message.delivered',
  'x-webhook-attempt': '1',
  'x-webhook-signature': 't=1796032800,v1=abc',
};

describe('HttpWebhookSender', () => {
  it('posts the exact headers and body, and answers the receiver\'s status with the time it took', async () => {
    const received: Received[] = [];
    const clock = new FakeClock();

    const port = await listen(
      received,
      (
        _request,
        response,
      ) => {
        clock.advance(250);
        response.statusCode = 204;
        response.end();
      },
    );

    const result = await sender({ clock }).send({
      url: `http://localhost:${port}/hooks/events?source=gateway`,
      headers: HEADERS,
      body: BODY,
    });

    expect(result).toEqual({
      kind: 'response',
      statusCode: 204,
      retryAfter: null,
      durationMs: 250,
    });

    expect(received).toHaveLength(1);
    expect(received[0]?.method).toBe('POST');
    expect(received[0]?.url).toBe('/hooks/events?source=gateway');
    expect(received[0]?.body).toBe(BODY);

    expect(received[0]?.headers).toMatchObject({
      ...HEADERS,
      'content-length': String(Buffer.byteLength(BODY)),
    });
  });

  it('answers an error status as a response, with Retry-After as received', async () => {
    const port = await listen(
      [],
      (
        _request,
        response,
      ) => {
        response.writeHead(
          503,
          { 'retry-after': 'Wed, 16 Dec 2026 10:00:00 GMT' },
        );

        response.end('busy');
      },
    );

    const result = await sender().send({
      url: `http://localhost:${port}/`,
      headers: HEADERS,
      body: BODY,
    });

    expect(result).toMatchObject({
      kind: 'response',
      statusCode: 503,
      retryAfter: 'Wed, 16 Dec 2026 10:00:00 GMT',
    });
  });

  it('does not follow a redirect', async () => {
    const received: Received[] = [];

    const port = await listen(
      received,
      (
        _request,
        response,
      ) => {
        response.writeHead(
          302,
          { location: '/elsewhere' },
        );

        response.end();
      },
    );

    const result = await sender().send({
      url: `http://localhost:${port}/`,
      headers: HEADERS,
      body: BODY,
    });

    expect(result).toMatchObject({
      kind: 'response',
      statusCode: 302,
    });

    expect(received.map((request) => request.url)).toEqual(['/']);
  });

  it('cuts off a body past the cap and keeps the status', async () => {
    const port = await listen(
      [],
      (
        _request,
        response,
      ) => {
        response.writeHead(200);

        response.end(Buffer.alloc(
          WEBHOOK_MAX_RESPONSE_BYTES * 4,
          'a',
        ));
      },
    );

    const result = await sender({ maxResponseBytes: 1024 }).send({
      url: `http://localhost:${port}/`,
      headers: HEADERS,
      body: BODY,
    });

    expect(result).toMatchObject({
      kind: 'response',
      statusCode: 200,
    });
  });

  it('keeps the status of a body the receiver cuts short', async () => {
    const port = await listen(
      [],
      (
        _request,
        response,
      ) => {
        response.writeHead(
          200,
          { 'content-length': '1000' },
        );

        response.write('partial');

        setTimeout(
          () => {
            response.socket?.destroy();
          },
          20,
        );
      },
    );

    const result = await sender().send({
      url: `http://localhost:${port}/`,
      headers: HEADERS,
      body: BODY,
    });

    expect(result).toMatchObject({
      kind: 'response',
      statusCode: 200,
    });
  });

  it('keeps the status of a body that stalls past the timeout', async () => {
    const port = await listen(
      [],
      (
        _request,
        response,
      ) => {
        response.writeHead(201);
        response.write('never ends');
      },
    );

    const result = await sender({ timeoutMs: 100 }).send({
      url: `http://localhost:${port}/`,
      headers: HEADERS,
      body: BODY,
    });

    expect(result).toMatchObject({
      kind: 'response',
      statusCode: 201,
    });
  });

  it('ends as a timeout when the receiver does not answer in time', async () => {
    const port = await listen(
      [],
      () => {
        // Never answers.
      },
    );

    const result = await sender({ timeoutMs: 100 }).send({
      url: `http://localhost:${port}/`,
      headers: HEADERS,
      body: BODY,
    });

    expect(result).toEqual({
      kind: 'timeout',
      durationMs: 0,
    });
  });

  it('ends as a connection error on a closed port, over http and https', async () => {
    const port = await closedPort();

    for (const protocol of [
      'http',
      'https',
    ]) {
      const result = await sender().send({
        url: `${protocol}://localhost:${port}/`,
        headers: HEADERS,
        body: BODY,
      });

      expect(result).toEqual({
        kind: 'connection_error',
        reason: 'ECONNREFUSED',
        durationMs: 0,
      });
    }
  });

  it('ends as a connection error when the name resolves to nothing, or the lookup fails', async () => {
    const empty = await sender({ lookup: answering([]) }).send({
      url: 'https://hooks.example.com/',
      headers: HEADERS,
      body: BODY,
    });

    expect(empty).toMatchObject({
      kind: 'connection_error',
      reason: 'ENOTFOUND',
    });

    const failing = await sender({
      lookup: () => Promise.reject(Object.assign(
        new Error('no such host'),
        { code: 'EAI_AGAIN' },
      )),
    }).send({
      url: 'https://hooks.example.com/',
      headers: HEADERS,
      body: BODY,
    });

    expect(failing).toMatchObject({
      kind: 'connection_error',
      reason: 'EAI_AGAIN',
    });
  });

  it('ends as a connection error on a URL it cannot send to', async () => {
    for (const url of [
      'not a url',
      'ftp://hooks.example.com/',
    ]) {
      const result = await sender().send({
        url,
        headers: HEADERS,
        body: BODY,
      });

      expect(result.kind).toBe('connection_error');
    }
  });

  it('reaches localhost on loopback when the loopback exception is allowed, with Node asking for one address', async () => {
    const isAutoSelecting = getDefaultAutoSelectFamily();

    // Without the family autoselection, Node asks the lookup for a single address.
    setDefaultAutoSelectFamily(false);

    try {
      const received: Received[] = [];

      const port = await listen(
        received,
        (
          _request,
          response,
        ) => {
          response.end();
        },
      );

      const result = await sender().send({
        url: `http://localhost:${port}/`,
        headers: HEADERS,
        body: BODY,
      });

      expect(result).toMatchObject({
        kind: 'response',
        statusCode: 200,
      });

      expect(received).toHaveLength(1);
    } finally {
      setDefaultAutoSelectFamily(isAutoSelecting);
    }
  });

  describe('refuses without connecting', () => {
    it.each([
      [
        'a name the DNS now points at loopback',
        'hooks.example.com',
        ['127.0.0.1'],
      ],
      [
        'a name the DNS now points at a private address, among public ones',
        'hooks.example.com',
        [
          '93.184.215.14',
          '10.0.0.7',
        ],
      ],
      [
        'a name the DNS now points at the metadata endpoint',
        'hooks.example.com',
        ['169.254.169.254'],
      ],
      [
        'a name the DNS now points at an IPv4-mapped loopback',
        'hooks.example.com',
        ['::ffff:127.0.0.1'],
      ],
    ])('%s', async (
      _case,
      host,
      addresses,
    ) => {
      const received: Received[] = [];

      const port = await listen(
        received,
        (
          _request,
          response,
        ) => {
          response.end();
        },
      );

      const result = await sender({ lookup: answering(addresses) }).send({
        url: `http://${host}:${port}/`,
        headers: HEADERS,
        body: BODY,
      });

      expect(result).toEqual({
        kind: 'blocked_address',
        durationMs: 0,
      });

      expect(received).toHaveLength(0);
    });

    it.each([
      [
        'an IPv4 loopback literal',
        '127.0.0.1',
      ],
      [
        'an IPv4-mapped IPv6 literal',
        '[::ffff:127.0.0.1]',
      ],
      [
        'an IPv6 loopback literal',
        '[::1]',
      ],
    ])('%s, without asking the lookup', async (
      _case,
      host,
    ) => {
      const received: Received[] = [];
      const lookup = answering(['93.184.215.14']);

      const port = await listen(
        received,
        (
          _request,
          response,
        ) => {
          response.end();
        },
      );

      const result = await sender({ lookup }).send({
        url: `http://${host}:${port}/`,
        headers: HEADERS,
        body: BODY,
      });

      expect(result).toEqual({
        kind: 'blocked_address',
        durationMs: 0,
      });

      expect(received).toHaveLength(0);
      expect(lookup.asked).toEqual([]);
    });

    it('localhost when the loopback exception is not allowed', async () => {
      const received: Received[] = [];

      const port = await listen(
        received,
        (
          _request,
          response,
        ) => {
          response.end();
        },
      );

      const result = await sender({ allowLocalhostLoopback: false }).send({
        url: `http://localhost:${port}/`,
        headers: HEADERS,
        body: BODY,
      });

      expect(result).toEqual({
        kind: 'blocked_address',
        durationMs: 0,
      });

      expect(received).toHaveLength(0);
    });
  });
});
