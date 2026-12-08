import type { Channel } from '../domain/channel.js';
import { OptOut } from '../domain/opt-out.js';
import { ApplicationError } from './errors.js';
import type { Clock, IdGenerator, OptOutCursor, OptOutListQuery, OptOutRepository, StoredOptOut } from './ports.js';

/** What creating an opt-out needs. */
export interface CreateOptOutDependencies {
  optOuts: OptOutRepository;
  clock: Clock;
  ids: IdGenerator;
}

/** The opt-out to create; the recipient as the client wrote it. */
export interface CreateOptOutInput {
  accountId: string;
  channel: Channel;
  recipient: string;
}

/** A page of opt-outs and where the next one starts. */
export interface OptOutPage {
  optOuts: OptOut[];
  /** Where the next page starts, or `null` when this is the last one. */
  next: OptOutCursor | null;
}

/**
 * Opts a recipient out of a channel for an account; doing it again changes nothing.
 *
 * @remarks
 * The recipient is normalised first, so two spellings of one phone number are one opt-out. When the
 * account already has it, the stored opt-out comes back with `created: false`, its id and creation
 * time unchanged, so a client can retry safely.
 *
 * @throws {@link InvalidRecipientError} When the recipient does not parse for the channel.
 * @throws {@link InvalidOptOutError} When the account id or the channel breaks its rule.
 */
export async function createOptOut(
  dependencies: CreateOptOutDependencies,
  input: CreateOptOutInput,
): Promise<StoredOptOut> {
  const optOut = OptOut.create({
    id: dependencies.ids.next(),
    accountId: input.accountId,
    channel: input.channel,
    recipient: input.recipient,
    createdAt: dependencies.clock.now(),
  });

  return dependencies.optOuts.insertOrGet(optOut);
}

/**
 * Returns the account's opt-out with this id.
 *
 * @throws {@link ApplicationError} `not_found` when the account has none, including when another account does.
 */
export async function getOptOut(
  optOuts: OptOutRepository,
  accountId: string,
  id: string,
): Promise<OptOut> {
  const optOut = await optOuts.findById(
    accountId,
    id,
  );

  if (optOut === null) {
    throw notFound();
  }

  return optOut;
}

/**
 * Lists a page of the account's opt-outs, oldest first.
 *
 * @remarks
 * One more opt-out than the page holds is read, so the last page is known without a second query and
 * `next` is `null` exactly when nothing follows.
 */
export async function listOptOuts(
  optOuts: OptOutRepository,
  query: OptOutListQuery,
): Promise<OptOutPage> {
  const found = await optOuts.list({
    ...query,
    limit: query.limit + 1,
  });

  const page = found.slice(
    0,
    query.limit,
  );

  const last = page.at(-1);

  return {
    optOuts: page,
    next: found.length > query.limit && last !== undefined
      ? {
          createdAt: last.createdAt,
          id: last.id,
        }
      : null,
  };
}

/**
 * Deletes the account's opt-out with this id, so the recipient may be sent to again.
 *
 * @throws {@link ApplicationError} `not_found` when the account has none, including when another account does.
 */
export async function deleteOptOut(
  optOuts: OptOutRepository,
  accountId: string,
  id: string,
): Promise<void> {
  const deleted = await optOuts.delete(
    accountId,
    id,
  );

  if (!deleted) {
    throw notFound();
  }
}

function notFound(): ApplicationError {
  return new ApplicationError(
    'not_found',
    'the opt-out does not exist',
  );
}

/** The opt-out use cases, bound to their dependencies. */
export interface OptOutUseCases {
  /** {@inheritDoc createOptOut} */
  create(input: CreateOptOutInput): Promise<StoredOptOut>;

  /** {@inheritDoc getOptOut} */
  get(
    accountId: string,
    id: string,
  ): Promise<OptOut>;

  /** {@inheritDoc listOptOuts} */
  list(query: OptOutListQuery): Promise<OptOutPage>;

  /** {@inheritDoc deleteOptOut} */
  delete(
    accountId: string,
    id: string,
  ): Promise<void>;
}

/** Builds the opt-out use cases over one repository, clock and id source, as a composition root hands them out. */
export function optOutUseCases(dependencies: CreateOptOutDependencies): OptOutUseCases {
  return {
    create: (input) => createOptOut(
      dependencies,
      input,
    ),
    get: (
      accountId,
      id,
    ) => getOptOut(
      dependencies.optOuts,
      accountId,
      id,
    ),
    list: (query) => listOptOuts(
      dependencies.optOuts,
      query,
    ),
    delete: (
      accountId,
      id,
    ) => deleteOptOut(
      dependencies.optOuts,
      accountId,
      id,
    ),
  };
}
