/** The lowest HTTP status of a server fault. */
const HTTP_SERVER_ERROR = 500;

/** The error names of a call to AWS that ran out of time, its outcome unknown. */
const TIMEOUT_NAMES: ReadonlySet<string> = new Set([
  'TimeoutError',
  'RequestTimeout',
  'AbortError',
]);

/** The socket error codes of a call to AWS that ran out of time. */
const TIMEOUT_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
]);

/** The fields of an error the AWS SDK throws that the error mappings read. */
export interface AwsErrorFields {
  /** The exception's name, such as `ThrottlingException`, or a JavaScript error's. */
  readonly name?: unknown;
  /** The system error code of a socket error, such as `ECONNRESET`. */
  readonly code?: unknown;
  /** What the SDK knows of the answer; only a service exception carries it. */
  readonly $metadata?: { readonly httpStatusCode?: unknown };
}

/**
 * Returns whether an error the AWS SDK threw is a call that ran out of time, by its name or its socket
 * code: the service may have acted on it.
 */
export function isAwsTimeout(error: AwsErrorFields): boolean {
  return TIMEOUT_NAMES.has(String(error.name))
    || TIMEOUT_CODES.has(String(error.code));
}

/** Returns whether an HTTP status says the service failed rather than the request. */
export function isServerError(status: unknown): boolean {
  return typeof status === 'number' && status >= HTTP_SERVER_ERROR;
}
