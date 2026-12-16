import { describe, expect, it } from 'vitest';
import { ApplicationError } from '../../../src/application/errors.js';
import {
  providerCallbackUseCases,
  receiveProviderCallback,
  verifyProviderCallback,
  type ProviderCallback,
  type ProviderCallbackDependencies,
  type ProviderStatusReport,
} from '../../../src/application/provider-callbacks.js';
import type { Message } from '../../../src/domain/message.js';
import { hmacCallbackSignatures } from '../../../src/infrastructure/hmac-callback-signatures.js';
import { FakeClock, testWebhookFanOut } from '../../support/fakes.js';
import { InMemoryDeliveryUnitOfWork } from '../../support/in-memory-delivery.js';
import { newMessage } from '../../support/messages.js';

const SECRET = 'use-case-callback-secret-of-32-chars';
const NOW = new Date('2026-12-07T10:05:00.000Z');
const NOW_SECONDS = NOW.getTime() / 1000;
const TOLERANCE_SECONDS = 300;
const SENT_AT = new Date('2026-12-07T10:00:02.000Z');

function setup() {
  const unitOfWork = new InMemoryDeliveryUnitOfWork();
  const clock = new FakeClock(NOW);

  const fanOut = testWebhookFanOut();

  const dependencies: ProviderCallbackDependencies = {
    ...fanOut,
    unitOfWork,
    signatures: hmacCallbackSignatures,
    clock,
    callbackSecrets: new Map([
      [
        'sms_primary',
        SECRET,
      ],
      [
        'sms_backup',
        null,
      ],
    ]),
    timestampToleranceSeconds: TOLERANCE_SECONDS,
  };

  return {
    unitOfWork,
    clock,
    dependencies,
  };
}

/** A message sent through `sms_primary` under `providerMessageId`, stored in `unitOfWork`. */
function storeSent(
  unitOfWork: InMemoryDeliveryUnitOfWork,
  providerMessageId: string,
): Message {
  const message = newMessage('acct_1');

  message.startAttempt(
    SENT_AT,
    'sms_primary',
  );

  message.markSent(
    SENT_AT,
    providerMessageId,
  );

  unitOfWork.add(message);

  return message;
}

/** A callback of `sms_primary` signed with its secret at `timestamp`, reporting `report`. */
function signedCallback(
  report: ProviderStatusReport,
  timestamp = NOW_SECONDS,
): ProviderCallback {
  const rawBody = JSON.stringify(report);

  return {
    provider: 'sms_primary',
    timestamp: String(timestamp),
    signature: hmacCallbackSignatures.sign(
      SECRET,
      timestamp,
      rawBody,
    ),
    rawBody,
    report,
  };
}

const DELIVERED: ProviderStatusReport = {
  providerMessageId: 'sms_primary_1',
  status: 'delivered',
};

/**
 * Returns the code of the application error `run` throws, or `undefined` when it throws none.
 *
 * @throws Whatever else `run` throws.
 */
function codeOf(run: () => void): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ApplicationError) {
      return error.code;
    }

    throw error;
  }

  return undefined;
}

describe('verifyProviderCallback', () => {
  it('accepts a callback signed with the provider secret within the tolerance', () => {
    const { dependencies } = setup();

    expect(() => {
      verifyProviderCallback(
        dependencies,
        signedCallback(DELIVERED),
      );
    }).not.toThrow();
  });

  it.each([
    -TOLERANCE_SECONDS,
    TOLERANCE_SECONDS,
  ])('accepts a timestamp %i seconds from now, at the edge of the tolerance', (offset) => {
    const { dependencies } = setup();

    expect(codeOf(() => {
      verifyProviderCallback(
        dependencies,
        signedCallback(
          DELIVERED,
          NOW_SECONDS + offset,
        ),
      );
    })).toBeUndefined();
  });

  it('refuses an unknown provider as not_found', () => {
    const { dependencies } = setup();

    expect(codeOf(() => {
      verifyProviderCallback(
        dependencies,
        {
          ...signedCallback(DELIVERED),
          provider: 'carrier_pigeon',
        },
      );
    })).toBe('not_found');
  });

  it('refuses every callback of a provider without a secret', () => {
    const { dependencies } = setup();

    expect(codeOf(() => {
      verifyProviderCallback(
        dependencies,
        {
          ...signedCallback(DELIVERED),
          provider: 'sms_backup',
        },
      );
    })).toBe('invalid_signature');
  });

  it.each([
    [
      'a timestamp past the tolerance',
      signedCallback(
        DELIVERED,
        NOW_SECONDS - TOLERANCE_SECONDS - 1,
      ),
    ],
    [
      'a timestamp ahead of the tolerance',
      signedCallback(
        DELIVERED,
        NOW_SECONDS + TOLERANCE_SECONDS + 1,
      ),
    ],
    [
      'no timestamp',
      {
        ...signedCallback(DELIVERED),
        timestamp: undefined,
      },
    ],
    [
      'a timestamp that is not Unix seconds',
      {
        ...signedCallback(DELIVERED),
        timestamp: '2026-12-07T10:05:00Z',
      },
    ],
    [
      'no signature',
      {
        ...signedCallback(DELIVERED),
        signature: undefined,
      },
    ],
    [
      'a tampered body',
      {
        ...signedCallback(DELIVERED),
        rawBody: JSON.stringify({
          ...DELIVERED,
          status: 'failed',
        }),
      },
    ],
    [
      'a signature made with another secret',
      {
        ...signedCallback(DELIVERED),
        signature: hmacCallbackSignatures.sign(
          'another-callback-secret-of-32-chars',
          NOW_SECONDS,
          JSON.stringify(DELIVERED),
        ),
      },
    ],
  ])('refuses %s as invalid_signature', (
    _case,
    callback,
  ) => {
    const { dependencies } = setup();

    expect(codeOf(() => {
      verifyProviderCallback(
        dependencies,
        callback,
      );
    })).toBe('invalid_signature');
  });
});

describe('receiveProviderCallback', () => {
  it('moves a sent message to delivered, with one event at the clock time', async () => {
    const {
      unitOfWork,
      dependencies,
    } = setup();

    const message = storeSent(
      unitOfWork,
      'sms_primary_1',
    );

    await receiveProviderCallback(
      dependencies,
      signedCallback(DELIVERED),
    );

    const stored = unitOfWork.find(message.id);

    expect(stored?.snapshot.status).toBe('delivered');

    expect(stored?.events.slice(message.events.length)).toEqual([
      {
        type: 'delivered',
        at: NOW,
        attempt: 1,
        provider: 'sms_primary',
        reason: null,
      },
    ]);
  });

  it('moves a sent message to failed, with the reason the provider gave', async () => {
    const {
      unitOfWork,
      dependencies,
    } = setup();

    const message = storeSent(
      unitOfWork,
      'sms_primary_1',
    );

    await receiveProviderCallback(
      dependencies,
      signedCallback({
        providerMessageId: 'sms_primary_1',
        status: 'failed',
        reason: 'handset_unreachable',
      }),
    );

    expect(unitOfWork.find(message.id)?.snapshot.status).toBe('failed');
    expect(unitOfWork.find(message.id)?.events.at(-1)?.reason).toBe('handset_unreachable');
  });

  it('records provider_reported_failure when the failure comes without a reason', async () => {
    const {
      unitOfWork,
      dependencies,
    } = setup();

    const message = storeSent(
      unitOfWork,
      'sms_primary_1',
    );

    await receiveProviderCallback(
      dependencies,
      signedCallback({
        providerMessageId: 'sms_primary_1',
        status: 'failed',
      }),
    );

    expect(unitOfWork.find(message.id)?.events.at(-1)).toMatchObject({
      type: 'failed',
      reason: 'provider_reported_failure',
    });
  });

  it('changes nothing for a duplicate callback, nor for one that arrives after the message moved on', async () => {
    const {
      unitOfWork,
      dependencies,
    } = setup();

    const message = storeSent(
      unitOfWork,
      'sms_primary_1',
    );

    await receiveProviderCallback(
      dependencies,
      signedCallback(DELIVERED),
    );

    const afterFirst = unitOfWork.find(message.id);

    await receiveProviderCallback(
      dependencies,
      signedCallback(DELIVERED),
    );

    await receiveProviderCallback(
      dependencies,
      signedCallback({
        providerMessageId: 'sms_primary_1',
        status: 'failed',
      }),
    );

    expect(unitOfWork.find(message.id)).toEqual(afterFirst);
  });

  it('changes nothing for an unknown provider message id', async () => {
    const {
      unitOfWork,
      dependencies,
    } = setup();

    const message = storeSent(
      unitOfWork,
      'sms_primary_1',
    );

    const before = unitOfWork.find(message.id);

    await receiveProviderCallback(
      dependencies,
      signedCallback({
        providerMessageId: 'sms_primary_unknown',
        status: 'delivered',
      }),
    );

    expect(unitOfWork.find(message.id)).toEqual(before);
  });

  it('changes nothing for a message that is not sent yet', async () => {
    const {
      unitOfWork,
      dependencies,
    } = setup();

    const message = newMessage('acct_1');

    unitOfWork.add(message);

    await receiveProviderCallback(
      dependencies,
      signedCallback(DELIVERED),
    );

    expect(unitOfWork.find(message.id)?.snapshot.status).toBe('queued');
  });

  it('verifies before it reads anything, so a forged callback changes nothing', async () => {
    const {
      unitOfWork,
      dependencies,
    } = setup();

    const message = storeSent(
      unitOfWork,
      'sms_primary_1',
    );

    await expect(receiveProviderCallback(
      dependencies,
      {
        ...signedCallback(DELIVERED),
        signature: `sha256=${'0'.repeat(64)}`,
      },
    )).rejects.toMatchObject({ code: 'invalid_signature' });

    expect(unitOfWork.find(message.id)?.snapshot.status).toBe('sent');
    expect(unitOfWork.commits).toBe(0);
  });
});

describe('providerCallbackUseCases', () => {
  it('binds verify and receive to their dependencies', async () => {
    const {
      unitOfWork,
      dependencies,
    } = setup();

    const useCases = providerCallbackUseCases(dependencies);

    const message = storeSent(
      unitOfWork,
      'sms_primary_1',
    );

    expect(() => {
      useCases.verify(signedCallback(DELIVERED));
    }).not.toThrow();

    expect(() => {
      useCases.verify({
        ...signedCallback(DELIVERED),
        signature: undefined,
      });
    }).toThrow(ApplicationError);

    await useCases.receive(signedCallback(DELIVERED));

    expect(unitOfWork.find(message.id)?.snapshot.status).toBe('delivered');
  });
});
