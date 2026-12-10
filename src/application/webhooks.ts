import { Webhook, WEBHOOKS_PER_ACCOUNT_MAX, type WebhookChanges, type WebhookUrlRules } from '../domain/webhook.js';
import { ApplicationError } from './errors.js';
import type {
  Clock,
  IdGenerator,
  KeyGenerator,
  WebhookCursor,
  WebhookDestinationGuard,
  WebhookListQuery,
  WebhookRepository,
} from './ports.js';

/** The prefix of every webhook signing secret, so one is told apart from an API key at a glance. */
const WEBHOOK_SECRET_PREFIX = 'whsec_';

/**
 * The versions a write is conditional on: `any` current one, or one of those listed.
 *
 * @remarks
 * The HTTP layer reads it from `If-Match`; an empty list matches no version, so the write fails its
 * precondition.
 */
export type VersionPrecondition = 'any' | readonly number[];

/** What the webhook use cases need. */
export interface WebhookDependencies {
  webhooks: WebhookRepository;
  guard: WebhookDestinationGuard;
  clock: Clock;
  ids: IdGenerator;
  /** The source of the signing secrets. */
  keys: KeyGenerator;
  /** Whether a webhook may point at `http://localhost`, as only development allows. */
  urlRules: WebhookUrlRules;
}

/** The webhook to create; the URL and the events as the client wrote them. */
export interface CreateWebhookInput {
  accountId: string;
  url: string;
  /** The event types to receive, or `null` for every one, those added later included. */
  events: readonly string[] | null;
  enabled?: boolean;
}

/** What {@link updateWebhook} changes, and the version it must find. */
export interface UpdateWebhookInput {
  accountId: string;
  id: string;
  changes: WebhookChanges;
  expected: VersionPrecondition;
}

/** Which webhook a delete or a rotation acts on, and the version it must find. */
export interface WebhookTarget {
  accountId: string;
  id: string;
  expected: VersionPrecondition;
}

/** A webhook together with its signing secret, which only a create and a rotation reveal. */
export interface RevealedWebhook {
  webhook: Webhook;
  /** The secret deliveries are signed with from now on. */
  secret: string;
}

/** A page of webhooks and where the next one starts. */
export interface WebhookPage {
  webhooks: Webhook[];
  /** Where the next page starts, or `null` when this is the last one. */
  next: WebhookCursor | null;
}

/** Tells whether a version satisfies a precondition. */
function satisfies(
  expected: VersionPrecondition,
  version: number,
): boolean {
  return expected === 'any' || expected.includes(version);
}

function notFound(): ApplicationError {
  return new ApplicationError(
    'not_found',
    'the webhook does not exist',
  );
}

function preconditionFailed(): ApplicationError {
  return new ApplicationError(
    'precondition_failed',
    'the webhook has another version; read it again and retry with its ETag',
  );
}

/** Makes a new signing secret. */
function newSecret(keys: KeyGenerator): string {
  return `${WEBHOOK_SECRET_PREFIX}${keys.randomSecret()}`;
}

/**
 * Asks the guard whether the gateway may call `url`.
 *
 * @throws {@link ApplicationError} `webhook_url_not_allowed` When its host is or resolves to a private
 * or reserved address, or resolves to nothing.
 */
async function requireAllowedDestination(
  guard: WebhookDestinationGuard,
  url: string,
): Promise<void> {
  const verdict = await guard.check(url);

  if (verdict === 'blocked') {
    throw new ApplicationError(
      'webhook_url_not_allowed',
      'the url points at a private or reserved address',
    );
  }

  if (verdict === 'unresolvable') {
    throw new ApplicationError(
      'webhook_url_not_allowed',
      'the host of the url resolves to no address',
    );
  }
}

/**
 * Finds the account's webhook and checks its version against `expected`.
 *
 * @throws {@link ApplicationError} `not_found` When the account has no such webhook.
 * @throws {@link ApplicationError} `precondition_failed` When the webhook has another version.
 */
async function findAtVersion(
  webhooks: WebhookRepository,
  target: WebhookTarget,
): Promise<Webhook> {
  const webhook = await webhooks.findById(
    target.accountId,
    target.id,
  );

  if (webhook === null) {
    throw notFound();
  }

  if (!satisfies(
    target.expected,
    webhook.version,
  )) {
    throw preconditionFailed();
  }

  return webhook;
}

/**
 * Turns a write the repository refused into the error it means: the webhook is gone, or it changed
 * since it was read.
 */
async function lostWrite(
  webhooks: WebhookRepository,
  target: Pick<WebhookTarget, 'accountId' | 'id'>,
): Promise<ApplicationError> {
  const current = await webhooks.findById(
    target.accountId,
    target.id,
  );

  return current === null ? notFound() : preconditionFailed();
}

/**
 * Registers a webhook for an account, with a new signing secret, and returns it with that secret.
 *
 * @remarks
 * The URL passes the domain's rules first, then the destination guard, so a URL that reaches a private
 * or reserved address is never stored. The secret is answered here and by a rotation only: no read
 * returns it.
 *
 * @throws {@link InvalidWebhookUrlError} When the URL breaks a rule of `parseWebhookUrl`.
 * @throws {@link InvalidWebhookError} When the events are invalid.
 * @throws {@link ApplicationError} `webhook_url_not_allowed` When the guard refuses the URL.
 * @throws {@link ApplicationError} `webhook_limit_reached` When the account already has
 * {@link WEBHOOKS_PER_ACCOUNT_MAX} webhooks.
 */
export async function createWebhook(
  dependencies: WebhookDependencies,
  input: CreateWebhookInput,
): Promise<RevealedWebhook> {
  const secret = newSecret(dependencies.keys);

  const webhook = Webhook.create({
    id: dependencies.ids.next(),
    accountId: input.accountId,
    url: input.url,
    events: input.events,
    ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
    secret,
    now: dependencies.clock.now(),
    allowLocalhost: dependencies.urlRules.allowLocalhost,
  });

  await requireAllowedDestination(
    dependencies.guard,
    webhook.url,
  );

  const creation = await dependencies.webhooks.create(
    webhook,
    WEBHOOKS_PER_ACCOUNT_MAX,
  );

  if (creation === 'limit_reached') {
    throw new ApplicationError(
      'webhook_limit_reached',
      `an account has at most ${WEBHOOKS_PER_ACCOUNT_MAX} webhooks; delete one first`,
    );
  }

  return {
    webhook,
    secret,
  };
}

/**
 * Returns the account's webhook with this id.
 *
 * @throws {@link ApplicationError} `not_found` When the account has none, including when another account does.
 */
export async function getWebhook(
  webhooks: WebhookRepository,
  accountId: string,
  id: string,
): Promise<Webhook> {
  const webhook = await webhooks.findById(
    accountId,
    id,
  );

  if (webhook === null) {
    throw notFound();
  }

  return webhook;
}

/**
 * Lists a page of the account's webhooks, oldest first.
 *
 * @remarks
 * One more webhook than the page holds is read, so `next` is `null` exactly when nothing follows.
 */
export async function listWebhooks(
  webhooks: WebhookRepository,
  query: WebhookListQuery,
): Promise<WebhookPage> {
  const found = await webhooks.list({
    ...query,
    limit: query.limit + 1,
  });

  const page = found.slice(
    0,
    query.limit,
  );

  const last = page.at(-1);

  return {
    webhooks: page,
    next: found.length > query.limit && last !== undefined
      ? {
          createdAt: last.createdAt,
          id: last.id,
        }
      : null,
  };
}

/**
 * Changes the account's webhook, if it is still at a version `expected` accepts, and returns it.
 *
 * @remarks
 * A change to the values the fields already have writes nothing and keeps the version. A new URL is
 * checked by the destination guard before it is stored.
 *
 * @throws {@link ApplicationError} `not_found` When the account has no such webhook.
 * @throws {@link ApplicationError} `precondition_failed` When the webhook has another version, read
 * or changed concurrently.
 * @throws {@link InvalidWebhookUrlError} When the new URL breaks a rule of `parseWebhookUrl`.
 * @throws {@link InvalidWebhookError} When the new events are invalid.
 * @throws {@link ApplicationError} `webhook_url_not_allowed` When the guard refuses the new URL.
 */
export async function updateWebhook(
  dependencies: WebhookDependencies,
  input: UpdateWebhookInput,
): Promise<Webhook> {
  const current = await findAtVersion(
    dependencies.webhooks,
    input,
  );

  const {
    webhook,
    changed,
  } = current.withChanges(
    input.changes,
    dependencies.clock.now(),
    dependencies.urlRules,
  );

  if (!changed) {
    return current;
  }

  if (webhook.url !== current.url) {
    await requireAllowedDestination(
      dependencies.guard,
      webhook.url,
    );
  }

  const isWritten = await dependencies.webhooks.update(
    webhook,
    current.version,
  );

  if (!isWritten) {
    throw await lostWrite(
      dependencies.webhooks,
      input,
    );
  }

  return webhook;
}

/**
 * Deletes the account's webhook, if it is still at a version `expected` accepts.
 *
 * @throws {@link ApplicationError} `not_found` When the account has no such webhook.
 * @throws {@link ApplicationError} `precondition_failed` When the webhook has another version, read
 * or changed concurrently.
 */
export async function deleteWebhook(
  dependencies: Pick<WebhookDependencies, 'webhooks' | 'clock'>,
  target: WebhookTarget,
): Promise<void> {
  const current = await findAtVersion(
    dependencies.webhooks,
    target,
  );

  const isDeleted = await dependencies.webhooks.delete({
    accountId: target.accountId,
    id: target.id,
    expectedVersion: current.version,
    now: dependencies.clock.now(),
  });

  if (!isDeleted) {
    throw await lostWrite(
      dependencies.webhooks,
      target,
    );
  }
}

/**
 * Gives the account's webhook a new signing secret and returns it with that secret; the replaced one
 * keeps signing for 24 hours.
 *
 * @throws {@link ApplicationError} `not_found` When the account has no such webhook.
 * @throws {@link ApplicationError} `precondition_failed` When the webhook has another version, read
 * or changed concurrently.
 */
export async function rotateWebhookSecret(
  dependencies: Pick<WebhookDependencies, 'webhooks' | 'clock' | 'keys'>,
  target: WebhookTarget,
): Promise<RevealedWebhook> {
  const current = await findAtVersion(
    dependencies.webhooks,
    target,
  );

  const secret = newSecret(dependencies.keys);

  const webhook = current.rotateSecret(
    secret,
    dependencies.clock.now(),
  );

  const isWritten = await dependencies.webhooks.update(
    webhook,
    current.version,
  );

  if (!isWritten) {
    throw await lostWrite(
      dependencies.webhooks,
      target,
    );
  }

  return {
    webhook,
    secret,
  };
}

/** The webhook use cases, bound to their dependencies. */
export interface WebhookUseCases {
  /** {@inheritDoc createWebhook} */
  create(input: CreateWebhookInput): Promise<RevealedWebhook>;

  /** {@inheritDoc getWebhook} */
  get(
    accountId: string,
    id: string,
  ): Promise<Webhook>;

  /** {@inheritDoc listWebhooks} */
  list(query: WebhookListQuery): Promise<WebhookPage>;

  /** {@inheritDoc updateWebhook} */
  update(input: UpdateWebhookInput): Promise<Webhook>;

  /** {@inheritDoc deleteWebhook} */
  delete(target: WebhookTarget): Promise<void>;

  /** {@inheritDoc rotateWebhookSecret} */
  rotateSecret(target: WebhookTarget): Promise<RevealedWebhook>;
}

/** Builds the webhook use cases over one repository, guard, clock, id and secret source, as a composition root hands them out. */
export function webhookUseCases(dependencies: WebhookDependencies): WebhookUseCases {
  return {
    create: (input) => createWebhook(
      dependencies,
      input,
    ),
    get: (
      accountId,
      id,
    ) => getWebhook(
      dependencies.webhooks,
      accountId,
      id,
    ),
    list: (query) => listWebhooks(
      dependencies.webhooks,
      query,
    ),
    update: (input) => updateWebhook(
      dependencies,
      input,
    ),
    delete: (target) => deleteWebhook(
      dependencies,
      target,
    ),
    rotateSecret: (target) => rotateWebhookSecret(
      dependencies,
      target,
    ),
  };
}
