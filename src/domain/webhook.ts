import { InvalidWebhookError, InvalidWebhookUrlError } from './errors.js';
import { IDENTIFIER_MAX_LENGTH, MESSAGE_STATUSES, type MessageStatus } from './message.js';

/** A kind of event a webhook may receive: a message reaching one status. */
export type WebhookEventType = `message.${MessageStatus}`;

/**
 * Every event type a webhook may subscribe to, one per message status, in the order of the statuses.
 *
 * @remarks
 * Derived from {@link MESSAGE_STATUSES}, so a new status is a new event type without a second list to keep.
 */
export const WEBHOOK_EVENT_TYPES: readonly WebhookEventType[] = MESSAGE_STATUSES.map((status) => `message.${status}` as const);

/** The most live webhooks one account may have; a deleted webhook frees its slot. */
export const WEBHOOKS_PER_ACCOUNT_MAX = 10;

/** How long, in milliseconds, the secret a rotation replaced still signs deliveries: 24 hours. */
export const SECRET_ROTATION_OVERLAP_MS = 86_400_000;

/** The longest webhook URL, in characters, once normalised. */
export const WEBHOOK_URL_MAX_LENGTH = 2048;

const HTTPS_PROTOCOL = 'https:';
const HTTP_PROTOCOL = 'http:';
const LOCALHOST = 'localhost';

/** Whether a webhook URL may use plain `http` to reach `localhost`, as only development allows. */
export interface WebhookUrlRules {
  readonly allowLocalhost: boolean;
}

/**
 * Parses a webhook URL and returns it normalised, as the WHATWG URL parser serialises it.
 *
 * @remarks
 * Plain `http` is refused so deliveries and their signatures never travel in clear, except to
 * `http://localhost` when `rules.allowLocalhost` is set, for development. User info would put a
 * credential in a stored URL, and a fragment is never sent to a server, so both are refused.
 *
 * @param raw - The URL as the client wrote it.
 * @param rules - Whether `http://localhost` is allowed.
 *
 * @returns The normalised URL, at most {@link WEBHOOK_URL_MAX_LENGTH} characters.
 *
 * @throws {@link InvalidWebhookUrlError} When the URL does not parse or breaks one of the rules.
 */
export function parseWebhookUrl(
  raw: string,
  rules: WebhookUrlRules,
): string {
  if (raw.length > WEBHOOK_URL_MAX_LENGTH) {
    throw new InvalidWebhookUrlError(`the url has at most ${WEBHOOK_URL_MAX_LENGTH} characters`);
  }

  const url = toUrl(raw);

  requireScheme(
    url,
    rules,
  );

  if (
    url.username !== ''
    || url.password !== ''
  ) {
    throw new InvalidWebhookUrlError('the url carries no user name or password');
  }

  if (url.href.includes('#')) {
    throw new InvalidWebhookUrlError('the url has no fragment');
  }

  if (url.href.length > WEBHOOK_URL_MAX_LENGTH) {
    throw new InvalidWebhookUrlError(`the url has at most ${WEBHOOK_URL_MAX_LENGTH} characters`);
  }

  return url.href;
}

/**
 * Parses `raw` as an absolute URL.
 *
 * @throws {@link InvalidWebhookUrlError} When it does not parse.
 */
function toUrl(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new InvalidWebhookUrlError('the url is not an absolute URL');
  }
}

/**
 * Checks that the URL is `https`, or `http` to `localhost` when the rules allow it.
 *
 * @throws {@link InvalidWebhookUrlError} When it is neither.
 */
function requireScheme(
  url: URL,
  rules: WebhookUrlRules,
): void {
  if (url.protocol === HTTPS_PROTOCOL) {
    return;
  }

  const isLocalHttp = url.protocol === HTTP_PROTOCOL
    && url.hostname === LOCALHOST;

  if (
    !isLocalHttp
    || !rules.allowLocalhost
  ) {
    throw new InvalidWebhookUrlError('the url uses https');
  }
}

/** Whether `value` is one of the {@link WEBHOOK_EVENT_TYPES}. */
function isEventType(value: string): value is WebhookEventType {
  return (WEBHOOK_EVENT_TYPES as readonly string[]).includes(value);
}

/**
 * Validates the event types a webhook subscribes to and returns them without duplicates, sorted.
 *
 * @remarks
 * `null` means every event type, those added later included, so it stays `null` rather than becoming
 * today's full list.
 *
 * @throws {@link InvalidWebhookError} When the list is empty or names an unknown event type.
 */
export function normalizeWebhookEvents(events: readonly string[] | null): WebhookEventType[] | null {
  if (events === null) {
    return null;
  }

  if (events.length === 0) {
    throw new InvalidWebhookError('the events list at least one event type, or is null for every event type');
  }

  const unknown = events.find((event) => !isEventType(event));

  if (unknown !== undefined) {
    throw new InvalidWebhookError(`unknown event type ${unknown}; the event types are ${WEBHOOK_EVENT_TYPES.join(', ')}`);
  }

  return [...new Set(events as readonly WebhookEventType[])].toSorted((
    left,
    right,
  ) => left.localeCompare(right));
}

/**
 * Checks that an id has 1 to {@link IDENTIFIER_MAX_LENGTH} characters and no surrounding whitespace.
 *
 * @throws {@link InvalidWebhookError} When it does not.
 */
function requireIdentifier(
  field: string,
  value: string,
): string {
  if (
    value.length === 0
    || value.length > IDENTIFIER_MAX_LENGTH
    || value.trim() !== value
  ) {
    throw new InvalidWebhookError(`the ${field} has 1 to ${IDENTIFIER_MAX_LENGTH} characters and no surrounding whitespace`);
  }

  return value;
}

/**
 * Checks that a date is valid.
 *
 * @throws {@link InvalidWebhookError} When it is not.
 */
function requireDate(
  field: string,
  value: Date,
): Date {
  if (Number.isNaN(value.getTime())) {
    throw new InvalidWebhookError(`${field} is not a valid date`);
  }

  return value;
}

/**
 * Checks that a signing secret is not empty.
 *
 * @throws {@link InvalidWebhookError} When it is.
 */
function requireSecret(secret: string): string {
  if (secret.length === 0) {
    throw new InvalidWebhookError('a webhook secret is not empty');
  }

  return secret;
}

/** Every field of a webhook, as a repository stores it. */
export interface WebhookSnapshot {
  readonly id: string;
  readonly accountId: string;
  /** The normalised URL deliveries are posted to. */
  readonly url: string;
  /** The event types the webhook receives, sorted and unique, or `null` for every event type. */
  readonly events: readonly WebhookEventType[] | null;
  readonly enabled: boolean;
  /** The secret deliveries are signed with. */
  readonly secret: string;
  /** The secret the last rotation replaced, still valid until `previousSecretExpiresAt`, or `null`. */
  readonly previousSecret: string | null;
  readonly previousSecretExpiresAt: Date | null;
  /** Starts at 1 and grows by one with every write: the fence of conditional updates. */
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** What a new webhook is created from; the URL and the events as the client wrote them. */
export interface WebhookInput {
  readonly id: string;
  readonly accountId: string;
  readonly url: string;
  readonly events: readonly string[] | null;
  /** `true` when left out. */
  readonly enabled?: boolean;
  readonly secret: string;
  readonly now: Date;
  readonly allowLocalhost: boolean;
}

/** The fields of a webhook a client may change; a field left out stays as it is. */
export interface WebhookChanges {
  readonly url?: string;
  readonly events?: readonly string[] | null;
  readonly enabled?: boolean;
}

/** A webhook after {@link Webhook.withChanges}, and whether any field differs from before. */
export interface ChangedWebhook {
  readonly webhook: Webhook;
  readonly changed: boolean;
}

/** Whether two event lists, both normalised, hold the same event types. */
function sameEvents(
  left: readonly WebhookEventType[] | null,
  right: readonly WebhookEventType[] | null,
): boolean {
  if (
    left === null
    || right === null
  ) {
    return left === right;
  }

  return left.length === right.length
    && left.every((
      event,
      index,
    ) => event === right[index]);
}

/**
 * An endpoint of an account that receives the status events of its messages, signed with a secret.
 *
 * @remarks
 * Immutable: every change returns a new webhook with the next `version`. Its rules repeat the `CHECK`
 * constraints of `migrations/013_webhooks.sql`. A rotated secret keeps signing for
 * {@link SECRET_ROTATION_OVERLAP_MS}, so a receiver can switch to the new one without losing deliveries.
 */
export class Webhook {
  readonly id: string;

  readonly accountId: string;

  /** The normalised URL deliveries are posted to. */
  readonly url: string;

  /** The event types the webhook receives, sorted and unique, or `null` for every event type. */
  readonly events: readonly WebhookEventType[] | null;

  readonly enabled: boolean;

  /** The secret deliveries are signed with. */
  readonly secret: string;

  /** The secret the last rotation replaced, or `null`. */
  readonly previousSecret: string | null;

  /** When {@link Webhook.previousSecret} stops being valid, or `null` without one. */
  readonly previousSecretExpiresAt: Date | null;

  /** Starts at 1 and grows by one with every write: the fence of conditional updates. */
  readonly version: number;

  readonly createdAt: Date;

  readonly updatedAt: Date;

  private constructor(snapshot: WebhookSnapshot) {
    this.id = snapshot.id;
    this.accountId = snapshot.accountId;
    this.url = snapshot.url;
    this.events = snapshot.events;
    this.enabled = snapshot.enabled;
    this.secret = snapshot.secret;
    this.previousSecret = snapshot.previousSecret;
    this.previousSecretExpiresAt = snapshot.previousSecretExpiresAt;
    this.version = snapshot.version;
    this.createdAt = snapshot.createdAt;
    this.updatedAt = snapshot.updatedAt;
  }

  /**
   * Validates a new webhook, normalises its URL and events, and gives it version 1.
   *
   * @throws {@link InvalidWebhookUrlError} When the URL breaks a rule of {@link parseWebhookUrl}.
   * @throws {@link InvalidWebhookError} When the id, the account id, the events, the secret or the time is invalid.
   */
  static create(input: WebhookInput): Webhook {
    const now = requireDate(
      'now',
      input.now,
    );

    return new Webhook({
      id: requireIdentifier(
        'webhook id',
        input.id,
      ),
      accountId: requireIdentifier(
        'account id',
        input.accountId,
      ),
      url: parseWebhookUrl(
        input.url,
        { allowLocalhost: input.allowLocalhost },
      ),
      events: normalizeWebhookEvents(input.events),
      enabled: input.enabled ?? true,
      secret: requireSecret(input.secret),
      previousSecret: null,
      previousSecretExpiresAt: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
  }

  /**
   * Rebuilds a stored webhook, checking the rules a row could still break.
   *
   * @remarks
   * The URL is not parsed again: a `http://localhost` webhook saved in development stays readable.
   *
   * @throws {@link InvalidWebhookError} When a field breaks its rule, or only one of the previous secret and its expiry is set.
   */
  static restore(snapshot: WebhookSnapshot): Webhook {
    if ((snapshot.previousSecret === null) !== (snapshot.previousSecretExpiresAt === null)) {
      throw new InvalidWebhookError('the previous secret and its expiry are both set or both absent');
    }

    if (
      !Number.isInteger(snapshot.version)
      || snapshot.version < 1
    ) {
      throw new InvalidWebhookError('the version is an integer of at least 1');
    }

    if (
      snapshot.url.length === 0
      || snapshot.url.length > WEBHOOK_URL_MAX_LENGTH
    ) {
      throw new InvalidWebhookError(`the url has 1 to ${WEBHOOK_URL_MAX_LENGTH} characters`);
    }

    return new Webhook({
      ...snapshot,
      id: requireIdentifier(
        'webhook id',
        snapshot.id,
      ),
      accountId: requireIdentifier(
        'account id',
        snapshot.accountId,
      ),
      events: normalizeWebhookEvents(snapshot.events),
      secret: requireSecret(snapshot.secret),
      createdAt: requireDate(
        'createdAt',
        snapshot.createdAt,
      ),
      updatedAt: requireDate(
        'updatedAt',
        snapshot.updatedAt,
      ),
    });
  }

  /**
   * Applies the changes a client asked for and returns the result, with the next version only when a
   * field differs.
   *
   * @remarks
   * A change to the value a field already has is no change: the same webhook comes back with
   * `changed: false`, so the caller can skip the write and keep the version.
   *
   * @param changes - The fields to change; a field left out stays as it is.
   * @param now - When the change is made.
   * @param rules - Whether a `http://localhost` URL is allowed.
   *
   * @throws {@link InvalidWebhookUrlError} When the new URL breaks a rule of {@link parseWebhookUrl}.
   * @throws {@link InvalidWebhookError} When the new events are invalid.
   */
  withChanges(
    changes: WebhookChanges,
    now: Date,
    rules: WebhookUrlRules,
  ): ChangedWebhook {
    const url = changes.url === undefined
      ? this.url
      : parseWebhookUrl(
          changes.url,
          rules,
        );

    const events = changes.events === undefined ? this.events : normalizeWebhookEvents(changes.events);
    const enabled = changes.enabled ?? this.enabled;

    const changed = url !== this.url
      || enabled !== this.enabled
      || !sameEvents(
        events,
        this.events,
      );

    if (!changed) {
      return {
        webhook: this,
        changed: false,
      };
    }

    return {
      webhook: this.#next(
        {
          url,
          events,
          enabled,
        },
        now,
      ),
      changed: true,
    };
  }

  /**
   * Replaces the secret with `newSecret` and keeps the current one valid for
   * {@link SECRET_ROTATION_OVERLAP_MS}.
   *
   * @remarks
   * Only one previous secret is kept: a second rotation drops the oldest, even within its overlap.
   *
   * @throws {@link InvalidWebhookError} When `newSecret` is empty or `now` is not a valid date.
   */
  rotateSecret(
    newSecret: string,
    now: Date,
  ): Webhook {
    return this.#next(
      {
        secret: requireSecret(newSecret),
        previousSecret: this.secret,
        previousSecretExpiresAt: new Date(requireDate(
          'now',
          now,
        ).getTime() + SECRET_ROTATION_OVERLAP_MS),
      },
      now,
    );
  }

  /**
   * Returns the secrets valid at `now`: the current one, then the previous one until it expires.
   *
   * @remarks
   * A delivery is signed with each of them, so a receiver that still holds the old secret keeps
   * verifying during the overlap.
   */
  secretsAt(now: Date): readonly string[] {
    if (
      this.previousSecret === null
      || this.previousSecretExpiresAt === null
      || now.getTime() >= this.previousSecretExpiresAt.getTime()
    ) {
      return [this.secret];
    }

    return [
      this.secret,
      this.previousSecret,
    ];
  }

  /** Returns every field of the webhook, as {@link Webhook.restore} takes them back. */
  toSnapshot(): WebhookSnapshot {
    return {
      id: this.id,
      accountId: this.accountId,
      url: this.url,
      events: this.events,
      enabled: this.enabled,
      secret: this.secret,
      previousSecret: this.previousSecret,
      previousSecretExpiresAt: this.previousSecretExpiresAt,
      version: this.version,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }

  /** Returns a copy with `fields` changed, the next version and `updatedAt` set to `now`. */
  #next(
    fields: Partial<WebhookSnapshot>,
    now: Date,
  ): Webhook {
    return new Webhook({
      ...this.toSnapshot(),
      ...fields,
      version: this.version + 1,
      updatedAt: now,
    });
  }
}
