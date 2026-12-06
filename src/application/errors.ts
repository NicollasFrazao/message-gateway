/** The machine-readable reason a use case refused a request. */
export type ApplicationErrorCode =
  | 'unauthenticated'
  | 'not_found';

/**
 * An error a use case throws for a request it refuses, as opposed to a broken domain rule or a bug.
 *
 * @remarks
 * `code` is stable and meant for callers to branch on (the HTTP layer maps it to a status); the
 * message is for people and may change.
 */
export class ApplicationError extends Error {
  readonly code: ApplicationErrorCode;

  constructor(
    code: ApplicationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}
