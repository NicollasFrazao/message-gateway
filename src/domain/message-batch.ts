import { InvalidMessageBatchError } from './errors.js';
import { IDENTIFIER_MAX_LENGTH } from './message.js';

/** The most items a batch holds; the `message_batches.item_count` CHECK repeats it. */
export const BATCH_MAX_ITEMS = 1000;

/** The part of a batch item an invalid result points at, in camelCase; `null` for the item as a whole. */
export type BatchItemField = 'recipient' | 'content' | 'idempotencyKey' | 'expiresAt' | `webhookIds/${number}`;

/**
 * What became of one item of a batch.
 *
 * @remarks
 * - `accepted`: a new message, queued;
 * - `rejected`: a new message, refused at once because its recipient opted out;
 * - `replayed`: its idempotency key was used before for the same message, which is not created again;
 *   `messageId` is that message's, or `null` when the key was stored before keys recorded it;
 * - `invalid`: no message; `code` and `detail` say why, as a domain or application error does.
 */
export type BatchItemResult =
  | {
    readonly outcome: 'accepted' | 'rejected';
    readonly messageId: string;
  }
  | {
    readonly outcome: 'replayed';
    readonly messageId: string | null;
  }
  | {
    readonly outcome: 'invalid';
    readonly code: string;
    readonly detail: string;
    readonly field: BatchItemField | null;
  };

/** The four outcomes an item can have. */
type BatchItemOutcome = BatchItemResult['outcome'];

/** How many items of a batch had each outcome; they add up to the item count. */
export type BatchCounts = Readonly<Record<BatchItemOutcome, number>>;

/** What a batch is made of. */
interface MessageBatchInput {
  id: string;
  accountId: string;
  createdAt: Date;
  /** One result per item, in the order of the request. */
  results: readonly BatchItemResult[];
}

/** Checks that an id has 1 to {@link IDENTIFIER_MAX_LENGTH} characters. */
function isIdentifier(value: string): boolean {
  return value.length > 0
    && value.length <= IDENTIFIER_MAX_LENGTH;
}

/**
 * Checks that a batch of `itemCount` items is allowed: 1 to {@link BATCH_MAX_ITEMS}.
 *
 * @throws {@link InvalidMessageBatchError} When it is empty or too large.
 */
export function requireBatchSize(itemCount: number): void {
  if (
    itemCount === 0
    || itemCount > BATCH_MAX_ITEMS
  ) {
    throw new InvalidMessageBatchError(`a batch holds 1 to ${BATCH_MAX_ITEMS} messages`);
  }
}

/**
 * Messages submitted in one request, and what became of each of them.
 *
 * @remarks
 * Created only through {@link MessageBatch.create}, which checks the item count and derives the
 * counts from the results, so the counts always add up to the item count, as the database also
 * checks.
 */
export class MessageBatch {
  readonly id: string;

  readonly accountId: string;

  readonly createdAt: Date;

  /** One result per item, in the order of the request. */
  readonly results: readonly BatchItemResult[];

  /** How many items the batch held. */
  readonly itemCount: number;

  readonly counts: BatchCounts;

  private constructor(input: MessageBatchInput) {
    this.id = input.id;
    this.accountId = input.accountId;
    this.createdAt = input.createdAt;
    this.results = Object.freeze([...input.results]);
    this.itemCount = input.results.length;

    const counts = {
      accepted: 0,
      replayed: 0,
      rejected: 0,
      invalid: 0,
    };

    for (const result of input.results) {
      counts[result.outcome] += 1;
    }

    this.counts = Object.freeze(counts);
  }

  /**
   * Creates a batch from the result of each of its items.
   *
   * @throws {@link InvalidMessageBatchError} When the id or the account is not 1 to 128 characters, or
   * there are no results or more than {@link BATCH_MAX_ITEMS}.
   */
  static create(input: MessageBatchInput): MessageBatch {
    if (
      !isIdentifier(input.id)
      || !isIdentifier(input.accountId)
    ) {
      throw new InvalidMessageBatchError(`the batch id and the account id have 1 to ${IDENTIFIER_MAX_LENGTH} characters`);
    }

    requireBatchSize(input.results.length);

    return new MessageBatch(input);
  }
}
