import type { LookupAddress, LookupOptions } from 'node:dns';
import {
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
  request as httpRequest,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type {
  Clock,
  WebhookRequest,
  WebhookSender,
  WebhookSendResult,
} from '../application/ports.js';
import {
  type HostLookup,
  hostOf,
  isBlocked,
  isRefusedHost,
  systemLookup,
} from './blocked-addresses.js';

/** The most bytes of a response body read before the connection is cut, 64 KiB: the body is discarded anyway. */
export const WEBHOOK_MAX_RESPONSE_BYTES = 65_536;

/** The error code the custom lookup fails with when a host resolves to a blocked address. */
const BLOCKED_ADDRESS_CODE = 'EWEBHOOKBLOCKED';

/** The error code the custom lookup fails with when a host resolves to no usable address. */
const NOT_FOUND_CODE = 'ENOTFOUND';

/** A {@link WebhookSendResult} before its duration is known. */
type Outcome<Result = WebhookSendResult> = Result extends unknown
  ? Omit<Result, 'durationMs'>
  : never;

/** A function that opens a request, `http.request` or `https.request`. */
type Transport = (
  url: URL,
  options: RequestOptions,
) => ClientRequest;

/** The transport of each protocol a webhook URL may use. */
const TRANSPORTS: Readonly<Record<string, Transport>> = {
  'http:': httpRequest,
  'https:': httpsRequest,
};

/** How long a {@link HttpWebhookSender} waits, which names it resolves and how, and what it measures time with. */
export interface HttpWebhookSenderOptions {
  /** The most a request may take, from connecting to the response's status line, in milliseconds. */
  readonly timeoutMs: number;
  /** Allows `localhost` when every address it resolves to is loopback, for development, as the guard does. */
  readonly allowLocalhostLoopback: boolean;
  /** Resolves host names; the system resolver when left out. */
  readonly lookup?: HostLookup;
  /** The most response body bytes read; {@link WEBHOOK_MAX_RESPONSE_BYTES} when left out. */
  readonly maxResponseBytes?: number;
  /** What `durationMs` is measured with. */
  readonly clock: Clock;
}

/** Returns an error with a `code`, as Node's network errors carry one. */
function codedError(
  code: string,
  hostname: string,
): NodeJS.ErrnoException {
  return Object.assign(
    new Error(`${code} ${hostname}`),
    { code },
  );
}

/** Returns the reason of a failed connection: its code when it has one, its message otherwise. */
function reasonOf(error: NodeJS.ErrnoException): string {
  return error.code ?? error.message;
}

/** The facts gathered about one exchange while it runs. */
interface Exchange {
  statusCode: number | null;
  retryAfter: string | null;
}

/**
 * Sends webhook deliveries with `node:http` and `node:https`, checking the address it connects to
 * against the destination guard's blocklist.
 *
 * @remarks
 * Every request resolves its host through a custom `lookup`, which refuses the connection when any
 * address is blocked, so the address connected to is the one checked and a DNS change after the
 * guard's check cannot point inside the network. Node skips `lookup` for an address literal, which is
 * checked before the request opens. Each request has a connection of its own (`agent: false`), so no
 * pooled socket skips the check.
 *
 * One `timeoutMs` covers connecting and the status line. Redirects are not followed: a 3xx is a
 * `response`. The body is read and discarded up to `maxResponseBytes`; past it, or when it stalls
 * past the timeout, the connection is cut and the status already received is kept.
 */
export class HttpWebhookSender implements WebhookSender {
  readonly #timeoutMs: number;

  readonly #allowLocalhostLoopback: boolean;

  readonly #lookup: HostLookup;

  readonly #maxResponseBytes: number;

  readonly #clock: Clock;

  constructor(options: HttpWebhookSenderOptions) {
    this.#timeoutMs = options.timeoutMs;
    this.#allowLocalhostLoopback = options.allowLocalhostLoopback;
    this.#lookup = options.lookup ?? systemLookup;
    this.#maxResponseBytes = options.maxResponseBytes ?? WEBHOOK_MAX_RESPONSE_BYTES;
    this.#clock = options.clock;
  }

  /** {@inheritDoc WebhookSender.send} */
  async send(request: WebhookRequest): Promise<WebhookSendResult> {
    const startedAt = this.#clock.now().getTime();
    const outcome = await this.#attempt(request);

    return {
      ...outcome,
      durationMs: this.#clock.now().getTime() - startedAt,
    };
  }

  /** Checks the URL, then exchanges the request with the receiver. */
  async #attempt(request: WebhookRequest): Promise<Outcome> {
    const host = hostOf(request.url);

    if (
      host === null
      || host === ''
    ) {
      return {
        kind: 'connection_error',
        reason: 'invalid url',
      };
    }

    const url = new URL(request.url);
    const transport = TRANSPORTS[url.protocol];

    if (transport === undefined) {
      return {
        kind: 'connection_error',
        reason: `unsupported protocol ${url.protocol}`,
      };
    }

    if (
      isIP(host) !== 0
      && isBlocked(host)
    ) {
      return { kind: 'blocked_address' };
    }

    return await this.#exchange(
      request,
      url,
      transport,
    );
  }

  /** Sends the request and settles on the first of: the body read, a failure, the timeout. */
  #exchange(
    request: WebhookRequest,
    url: URL,
    transport: Transport,
  ): Promise<Outcome> {
    return new Promise((resolve) => {
      const exchange: Exchange = {
        statusCode: null,
        retryAfter: null,
      };

      let isSettled = false;

      const responded = (): Outcome => ({
        kind: 'response',
        statusCode: exchange.statusCode ?? 0,
        retryAfter: exchange.retryAfter,
      });

      const outgoing = transport(
        url,
        {
          method: 'POST',
          // The given headers come last: `setHeader` is case-insensitive, so a given length wins.
          headers: {
            'content-length': String(Buffer.byteLength(request.body)),
            ...request.headers,
          },
          agent: false,
          lookup: this.#connectLookup,
        },
      );

      const settle = (outcome: Outcome): void => {
        if (isSettled) {
          return;
        }

        isSettled = true;
        clearTimeout(timer);
        outgoing.destroy();
        resolve(outcome);
      };

      const timer = setTimeout(
        () => {
          settle(exchange.statusCode === null ? { kind: 'timeout' } : responded());
        },
        this.#timeoutMs,
      );

      outgoing.on(
        'response',
        (response) => {
          this.#readResponse(
            response,
            exchange,
            () => {
              settle(responded());
            },
          );
        },
      );

      outgoing.on(
        'error',
        (error: NodeJS.ErrnoException) => {
          settle(this.#failed(
            error,
            exchange,
            responded,
          ));
        },
      );

      outgoing.end(request.body);
    });
  }

  /** Records the status and `Retry-After`, then reads and discards the body, calling `done` at its end or cap. */
  #readResponse(
    response: IncomingMessage,
    exchange: Exchange,
    done: () => void,
  ): void {
    exchange.statusCode = response.statusCode ?? 0;
    exchange.retryAfter = response.headers['retry-after'] ?? null;

    let received = 0;

    response.on(
      'data',
      (chunk: Buffer) => {
        received += chunk.length;

        if (received > this.#maxResponseBytes) {
          done();
        }
      },
    );

    response.on(
      'end',
      done,
    );

    // A body cut short by the receiver keeps the status already received.
    response.on(
      'error',
      done,
    );

    response.on(
      'close',
      done,
    );
  }

  /** Returns the outcome of a request that failed: blocked, or a response cut short, or a connection error. */
  #failed(
    error: NodeJS.ErrnoException,
    exchange: Exchange,
    responded: () => Outcome,
  ): Outcome {
    if (error.code === BLOCKED_ADDRESS_CODE) {
      return { kind: 'blocked_address' };
    }

    if (exchange.statusCode !== null) {
      return responded();
    }

    return {
      kind: 'connection_error',
      reason: reasonOf(error),
    };
  }

  /**
   * Resolves a host for `net.connect` and refuses it when any of its addresses is blocked, in both
   * forms Node calls it: every address (`options.all`) or the first one.
   */
  readonly #connectLookup: LookupFunction = (
    hostname: string,
    options: LookupOptions,
    callback: (
      error: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    this.#resolve(
      hostname,
      options,
    ).then(
      (addresses) => {
        const [first] = addresses;

        if (options.all === true) {
          callback(
            null,
            addresses,
          );
        } else if (first !== undefined) {
          callback(
            null,
            first.address,
            first.family,
          );
        }
      },
      (error: unknown) => {
        callback(
          error as NodeJS.ErrnoException,
          '',
        );
      },
    );
  };

  /**
   * Returns the addresses of `hostname` of the family asked for.
   *
   * @throws {@link Error} With the code `EWEBHOOKBLOCKED` when any address is blocked, `ENOTFOUND`
   * when none is left, or the lookup's own error.
   */
  async #resolve(
    hostname: string,
    options: LookupOptions,
  ): Promise<LookupAddress[]> {
    const addresses = await this.#lookup(hostname);

    if (isRefusedHost(
      hostname,
      addresses,
      this.#allowLocalhostLoopback,
    )) {
      throw codedError(
        BLOCKED_ADDRESS_CODE,
        hostname,
      );
    }

    const wanted = typeof options.family === 'number' ? options.family : 0;

    const usable = addresses
      .map((address) => ({
        address,
        family: isIP(address),
      }))
      .filter((entry) => wanted === 0 || entry.family === wanted);

    if (usable.length === 0) {
      throw codedError(
        NOT_FOUND_CODE,
        hostname,
      );
    }

    return usable;
  }
}
