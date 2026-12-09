import { describe, expect, it } from 'vitest';
import type { ProviderRequest, ProviderResponse, Timer } from '../../../src/application/ports.js';
import type { CallbackSender, ProviderCallback } from '../../../src/infrastructure/providers/callback-sender.js';
import {
  type SimulatedProviderOptions,
  SimulatedProvider,
} from '../../../src/infrastructure/providers/simulated-provider.js';
import { FakeClock, ManualTimer, nextTurn } from '../../support/fakes.js';

/** A timer that records each wait and ends it at once, so a test can read the drawn latencies. */
class RecordingTimer implements Timer {
  readonly waits: number[] = [];

  wait(ms: number): Promise<void> {
    this.waits.push(ms);

    return Promise.resolve();
  }
}

/** A sender that keeps every callback it is given. */
class RecordingSender implements CallbackSender {
  readonly callbacks: ProviderCallback[] = [];

  send(callback: ProviderCallback): Promise<void> {
    this.callbacks.push(callback);

    return Promise.resolve();
  }
}

const SECRET = 'email-primary-callback-secret-32-chars';

/** Options under which every accepted send calls back through `sender`, 1000 ms later, delivered at `deliveredRate`. */
function calledBack(
  sender: CallbackSender,
  deliveredRate = 0.5,
): Partial<SimulatedProviderOptions> {
  return {
    callback: {
      deliveredRate,
      delayMs: 1000,
    },
    callbackSecret: SECRET,
    callbackSender: sender,
  };
}

/** Options for an e-mail provider that always accepts at once and is never rate limited, unless overridden. */
function options(overrides: Partial<SimulatedProviderOptions> = {}): SimulatedProviderOptions {
  return {
    name: 'email_primary',
    channel: 'email',
    latency: {
      kind: 'fixed',
      ms: 50,
    },
    retryableRate: 0,
    permanentRate: 0,
    rateLimitPerSecond: 1_000_000,
    seed: 42,
    instance: 'test',
    clock: new FakeClock(),
    timer: new RecordingTimer(),
    ...overrides,
  };
}

/** An e-mail send under `idempotencyKey`. */
function request(idempotencyKey: string): ProviderRequest {
  return {
    messageId: `msg-${idempotencyKey}`,
    idempotencyKey,
    channel: 'email',
    recipient: 'ana@example.com',
    content: {
      subject: 'Hello',
      text: 'Hi Ana',
      html: null,
    },
  };
}

/** Sends `count` messages, each under a key of its own, one after the other. */
async function sendMany(
  provider: SimulatedProvider,
  count: number,
): Promise<ProviderResponse[]> {
  const responses: ProviderResponse[] = [];

  for (let index = 0; index < count; index += 1) {
    responses.push(await provider.send(request(`key-${index}`)));
  }

  return responses;
}

describe('SimulatedProvider', () => {
  it('waits the fixed latency, then accepts', async () => {
    const timer = new RecordingTimer();
    const provider = new SimulatedProvider(options({ timer }));

    await expect(provider.send(request('key-1'))).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'email_primary_test_1',
    });

    expect(timer.waits).toEqual([50]);
    expect(provider.name).toBe('email_primary');
    expect(provider.channel).toBe('email');
  });

  it('answers only once the latency has passed on the timer', async () => {
    const timer = new ManualTimer();
    const provider = new SimulatedProvider(options({ timer }));
    let settled = false;

    const sending = provider.send(request('key-1')).then((response) => {
      settled = true;

      return response;
    });

    await timer.waitingFor(50);
    expect(settled).toBe(false);

    timer.fire();

    await expect(sending).resolves.toMatchObject({ kind: 'accepted' });
  });

  it('draws latencies with the mean and the deviation of a normal distribution', async () => {
    const timer = new RecordingTimer();

    const provider = new SimulatedProvider(options({
      timer,
      latency: {
        kind: 'normal',
        meanMs: 200,
        deviationMs: 30,
      },
    }));

    await sendMany(
      provider,
      10_000,
    );

    const mean = timer.waits.reduce(
      (
        sum,
        wait,
      ) => sum + wait,
      0,
    ) / timer.waits.length;

    const variance = timer.waits.reduce(
      (
        sum,
        wait,
      ) => sum + (wait - mean) ** 2,
      0,
    ) / timer.waits.length;

    const withinOneDeviation = timer.waits.filter((wait) => Math.abs(wait - 200) <= 30).length / timer.waits.length;

    expect(mean).toBeGreaterThan(198);
    expect(mean).toBeLessThan(202);
    expect(Math.sqrt(variance)).toBeGreaterThan(29);
    expect(Math.sqrt(variance)).toBeLessThan(31);
    // About 68% of a normal distribution lies within one deviation of the mean.
    expect(withinOneDeviation).toBeGreaterThan(0.66);
    expect(withinOneDeviation).toBeLessThan(0.70);
    expect(timer.waits.every((wait) => Number.isInteger(wait))).toBe(true);
  });

  it('never waits a negative latency', async () => {
    const timer = new RecordingTimer();

    const provider = new SimulatedProvider(options({
      timer,
      latency: {
        kind: 'normal',
        meanMs: 5,
        deviationMs: 50,
      },
    }));

    await sendMany(
      provider,
      1000,
    );

    expect(Math.min(...timer.waits)).toBe(0);
  });

  it('answers transient and permanent errors at rates that converge on the configured ones', async () => {
    const provider = new SimulatedProvider(options({
      retryableRate: 0.2,
      permanentRate: 0.1,
    }));

    const responses = await sendMany(
      provider,
      20_000,
    );

    const share = (kind: ProviderResponse['kind']): number => responses.filter((response) => response.kind === kind).length / responses.length;

    expect(share('transient_error')).toBeCloseTo(
      0.2,
      1,
    );

    expect(Math.abs(share('transient_error') - 0.2)).toBeLessThan(0.01);
    expect(Math.abs(share('permanent_error') - 0.1)).toBeLessThan(0.01);
    expect(Math.abs(share('accepted') - 0.7)).toBeLessThan(0.01);

    expect(responses).toContainEqual({
      kind: 'transient_error',
      reason: 'simulated_transient_failure',
    });

    expect(responses).toContainEqual({
      kind: 'permanent_error',
      reason: 'simulated_permanent_failure',
    });
  });

  it('answers the same sequence for the same seed', async () => {
    const settings = {
      retryableRate: 0.3,
      permanentRate: 0.3,
      latency: {
        kind: 'normal',
        meanMs: 100,
        deviationMs: 40,
      },
    } as const;

    const firstTimer = new RecordingTimer();
    const secondTimer = new RecordingTimer();

    const first = await sendMany(
      new SimulatedProvider(options({
        ...settings,
        timer: firstTimer,
      })),
      50,
    );

    const second = await sendMany(
      new SimulatedProvider(options({
        ...settings,
        timer: secondTimer,
      })),
      50,
    );

    const otherSeed = await sendMany(
      new SimulatedProvider(options({
        ...settings,
        seed: 7,
      })),
      50,
    );

    expect(second).toEqual(first);
    expect(secondTimer.waits).toEqual(firstTimer.waits);
    expect(otherSeed).not.toEqual(first);
  });

  it('answers rate_limited past its rate, with the time the next send is taken', async () => {
    const clock = new FakeClock();
    const timer = new RecordingTimer();

    const provider = new SimulatedProvider(options({
      clock,
      timer,
      rateLimitPerSecond: 2,
    }));

    await expect(provider.send(request('key-1'))).resolves.toMatchObject({ kind: 'accepted' });
    await expect(provider.send(request('key-2'))).resolves.toMatchObject({ kind: 'accepted' });

    await expect(provider.send(request('key-3'))).resolves.toEqual({
      kind: 'rate_limited',
      retryAt: new Date(clock.now().getTime() + 500),
    });

    expect(timer.waits).toEqual([
      50,
      50,
    ]);

    clock.advance(499);
    await expect(provider.send(request('key-3'))).resolves.toMatchObject({ kind: 'rate_limited' });

    clock.advance(1);
    await expect(provider.send(request('key-3'))).resolves.toMatchObject({ kind: 'accepted' });
  });

  it('refills its bucket no higher than its rate', async () => {
    const clock = new FakeClock();

    const provider = new SimulatedProvider(options({
      clock,
      rateLimitPerSecond: 2,
    }));

    clock.advance(60_000);

    const responses = await sendMany(
      provider,
      3,
    );

    expect(responses.map((response) => response.kind)).toEqual([
      'accepted',
      'accepted',
      'rate_limited',
    ]);
  });

  it('answers a repeated idempotency key with the first result, without sending again', async () => {
    const timer = new RecordingTimer();

    const provider = new SimulatedProvider(options({
      timer,
      retryableRate: 0,
      permanentRate: 0.5,
    }));

    const first = await sendMany(
      provider,
      20,
    );

    const repeated = await sendMany(
      provider,
      20,
    );

    expect(repeated).toEqual(first);
    expect(first.map((response) => response.kind)).toContain('permanent_error');
    expect(first.map((response) => response.kind)).toContain('accepted');
    expect(timer.waits).toHaveLength(20);
  });

  it('answers a repeated key with the first result even when the rate limit is reached', async () => {
    const provider = new SimulatedProvider(options({ rateLimitPerSecond: 1 }));

    await expect(provider.send(request('key-1'))).resolves.toMatchObject({ kind: 'accepted' });
    await expect(provider.send(request('key-1'))).resolves.toMatchObject({ kind: 'accepted' });
  });

  it('sends once when two calls with the same key overlap', async () => {
    const timer = new ManualTimer();
    const provider = new SimulatedProvider(options({ timer }));

    const first = provider.send(request('key-1'));
    const second = provider.send(request('key-1'));

    await nextTurn();
    expect(timer.pending).toEqual([50]);

    timer.fire();

    await expect(Promise.all([
      first,
      second,
    ])).resolves.toEqual([
      {
        kind: 'accepted',
        providerMessageId: 'email_primary_test_1',
      },
      {
        kind: 'accepted',
        providerMessageId: 'email_primary_test_1',
      },
    ]);
  });

  it('tries again on a repeated key whose first answer was a transient error', async () => {
    const timer = new RecordingTimer();

    const provider = new SimulatedProvider(options({
      timer,
      retryableRate: 1,
    }));

    await expect(provider.send(request('key-1'))).resolves.toMatchObject({ kind: 'transient_error' });
    await expect(provider.send(request('key-1'))).resolves.toMatchObject({ kind: 'transient_error' });
    expect(timer.waits).toHaveLength(2);
  });

  it('keeps no result for a rate-limited key, so a later send goes through', async () => {
    const clock = new FakeClock();

    const provider = new SimulatedProvider(options({
      clock,
      rateLimitPerSecond: 1,
    }));

    await provider.send(request('key-1'));
    await expect(provider.send(request('key-2'))).resolves.toMatchObject({ kind: 'rate_limited' });

    clock.advance(1000);

    await expect(provider.send(request('key-2'))).resolves.toMatchObject({ kind: 'accepted' });
  });

  it('numbers the ids of its accepted sends from 1, after its own name', async () => {
    const responses = await sendMany(
      new SimulatedProvider(options()),
      3,
    );

    expect(responses).toEqual([
      {
        kind: 'accepted',
        providerMessageId: 'email_primary_test_1',
      },
      {
        kind: 'accepted',
        providerMessageId: 'email_primary_test_2',
      },
      {
        kind: 'accepted',
        providerMessageId: 'email_primary_test_3',
      },
    ]);
  });

  it('gives two instances of the same provider different ids when no instance is set', async () => {
    const instanceOptions = options();

    delete (instanceOptions as { instance?: string }).instance;

    const [first] = await sendMany(
      new SimulatedProvider(instanceOptions),
      1,
    );

    const [second] = await sendMany(
      new SimulatedProvider(instanceOptions),
      1,
    );

    const generated = /^email_primary_[0-9a-f]{8}_1$/u;

    expect(first?.kind === 'accepted' && generated.test(first.providerMessageId)).toBe(true);
    expect(second?.kind === 'accepted' && generated.test(second.providerMessageId)).toBe(true);
    expect(first).not.toEqual(second);
  });

  it('answers a repeated key with the id of its first acceptance, without counting it again', async () => {
    const provider = new SimulatedProvider(options());

    await provider.send(request('key-1'));

    await expect(provider.send(request('key-1'))).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'email_primary_test_1',
    });

    await expect(provider.send(request('key-2'))).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'email_primary_test_2',
    });
  });

  it('does not count a transient error or a rate-limited send', async () => {
    const clock = new FakeClock();

    // Seed 42 under these rates draws accepted, then a transient error, then accepted (pinned below).
    const provider = new SimulatedProvider(options({
      clock,
      retryableRate: 0.3,
      permanentRate: 0.3,
      rateLimitPerSecond: 1,
    }));

    await expect(provider.send(request('key-1'))).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'email_primary_test_1',
    });

    await expect(provider.send(request('key-2'))).resolves.toMatchObject({ kind: 'rate_limited' });

    clock.advance(1000);
    await expect(provider.send(request('key-2'))).resolves.toMatchObject({ kind: 'transient_error' });

    clock.advance(1000);

    await expect(provider.send(request('key-3'))).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'email_primary_test_2',
    });
  });

  it('answers the same seeded sequence of results as before the ids were added', async () => {
    const responses = await sendMany(
      new SimulatedProvider(options({
        retryableRate: 0.3,
        permanentRate: 0.3,
      })),
      12,
    );

    expect(responses.map((response) => response.kind)).toEqual([
      'accepted',
      'transient_error',
      'accepted',
      'accepted',
      'permanent_error',
      'transient_error',
      'permanent_error',
      'accepted',
      'accepted',
      'transient_error',
      'permanent_error',
      'accepted',
    ]);

    expect(responses.filter((response) => response.kind === 'accepted')).toEqual([
      1,
      2,
      3,
      4,
      5,
      6,
    ].map((count) => ({
      kind: 'accepted',
      providerMessageId: `email_primary_test_${count}`,
    })));
  });

  it('refuses for good a message of a channel it does not deliver, without waiting', async () => {
    const timer = new RecordingTimer();
    const provider = new SimulatedProvider(options({ timer }));

    await expect(provider.send({
      messageId: 'msg-1',
      idempotencyKey: 'key-1',
      channel: 'sms',
      recipient: '+5511999990000',
      content: {
        text: 'Hi',
        encoding: 'gsm7',
        segments: 1,
      },
    })).resolves.toEqual({
      kind: 'permanent_error',
      reason: 'unsupported_channel',
    });

    expect(timer.waits).toEqual([]);
  });
});

describe('SimulatedProvider callbacks', () => {
  it('calls back once, after the delay, without holding the answer of the send', async () => {
    const timer = new ManualTimer();
    const sender = new RecordingSender();

    const provider = new SimulatedProvider(options({
      timer,
      ...calledBack(
        sender,
        1,
      ),
    }));

    const sending = provider.send(request('key-1'));

    await timer.waitingFor(50);
    timer.fire();

    await expect(sending).resolves.toEqual({
      kind: 'accepted',
      providerMessageId: 'email_primary_test_1',
    });

    expect(timer.pending).toEqual([1000]);
    expect(sender.callbacks).toEqual([]);

    timer.fire();
    await nextTurn();

    expect(sender.callbacks).toEqual([
      {
        provider: 'email_primary',
        secret: SECRET,
        providerMessageId: 'email_primary_test_1',
        status: 'delivered',
      },
    ]);

    expect(timer.pending).toEqual([]);
  });

  it('reports delivered and failed at rates that converge on the delivered rate', async () => {
    const sender = new RecordingSender();

    await sendMany(
      new SimulatedProvider(options(calledBack(
        sender,
        0.8,
      ))),
      10_000,
    );

    await nextTurn();

    const delivered = sender.callbacks.filter((callback) => callback.status === 'delivered').length;

    expect(sender.callbacks).toHaveLength(10_000);
    expect(Math.abs(delivered / 10_000 - 0.8)).toBeLessThan(0.02);

    expect(sender.callbacks.find((callback) => callback.status === 'failed')).toMatchObject({
      provider: 'email_primary',
      secret: SECRET,
      reason: 'simulated_delivery_failure',
    });
  });

  it.each([
    [
      1,
      'delivered',
    ],
    [
      0,
      'failed',
    ],
  ] as const)('reports every send with delivered rate %s as %s', async (
    deliveredRate,
    status,
  ) => {
    const sender = new RecordingSender();

    await sendMany(
      new SimulatedProvider(options(calledBack(
        sender,
        deliveredRate,
      ))),
      200,
    );

    await nextTurn();

    expect(sender.callbacks).toHaveLength(200);
    expect(sender.callbacks.every((callback) => callback.status === status)).toBe(true);
  });

  it('draws the same statuses for the same seed', async () => {
    const first = new RecordingSender();
    const second = new RecordingSender();

    await sendMany(
      new SimulatedProvider(options(calledBack(first))),
      50,
    );

    await sendMany(
      new SimulatedProvider(options(calledBack(second))),
      50,
    );

    await nextTurn();

    expect(second.callbacks).toEqual(first.callbacks);
    expect(new Set(first.callbacks.map((callback) => callback.status)).size).toBe(2);
  });

  it('answers the sends of a fixed seed exactly as it does without callbacks', async () => {
    const settings = {
      retryableRate: 0.3,
      permanentRate: 0.3,
      latency: {
        kind: 'normal',
        meanMs: 100,
        deviationMs: 40,
      },
    } as const;

    const withoutTimer = new RecordingTimer();
    const withTimer = new RecordingTimer();
    const sender = new RecordingSender();

    const without = await sendMany(
      new SimulatedProvider(options({
        ...settings,
        timer: withoutTimer,
      })),
      50,
    );

    const withCallbacks = await sendMany(
      new SimulatedProvider(options({
        ...settings,
        timer: withTimer,
        ...calledBack(sender),
      })),
      50,
    );

    await nextTurn();

    expect(withCallbacks).toEqual(without);
    // Each accepted send adds one wait, the callback delay, after the latencies.
    expect(withTimer.waits.filter((wait) => wait !== 1000)).toEqual(withoutTimer.waits);
    expect(sender.callbacks).toHaveLength(without.filter((response) => response.kind === 'accepted').length);
  });

  it('never calls back after an error or a rate-limited send', async () => {
    const sender = new RecordingSender();

    const failing = new SimulatedProvider(options({
      retryableRate: 0.5,
      permanentRate: 0.5,
      ...calledBack(sender),
    }));

    const responses = await sendMany(
      failing,
      100,
    );

    const limited = new SimulatedProvider(options({
      rateLimitPerSecond: 1,
      ...calledBack(sender),
    }));

    await limited.send(request('key-1'));
    await expect(limited.send(request('key-2'))).resolves.toMatchObject({ kind: 'rate_limited' });

    await expect(failing.send({
      ...request('other-channel'),
      channel: 'sms',
    })).resolves.toMatchObject({ reason: 'unsupported_channel' });

    await nextTurn();

    expect(responses.map((response) => response.kind)).not.toContain('accepted');
    expect(sender.callbacks.map((callback) => callback.providerMessageId)).toEqual(['email_primary_test_1']);
  });

  it('calls back once for a repeated key', async () => {
    const sender = new RecordingSender();
    const provider = new SimulatedProvider(options(calledBack(sender)));

    await provider.send(request('key-1'));
    await provider.send(request('key-1'));
    await provider.send(request('key-1'));
    await nextTurn();

    expect(sender.callbacks).toHaveLength(1);
  });

  it.each([
    [
      'no secret',
      (sender: CallbackSender): Partial<SimulatedProviderOptions> => ({
        ...calledBack(sender),
        callbackSecret: null,
      }),
    ],
    [
      'no sender',
      (): Partial<SimulatedProviderOptions> => ({
        callback: {
          deliveredRate: 1,
          delayMs: 1000,
        },
        callbackSecret: SECRET,
      }),
    ],
    [
      'no callback settings',
      (sender: CallbackSender): Partial<SimulatedProviderOptions> => ({
        callbackSecret: SECRET,
        callbackSender: sender,
      }),
    ],
  ] as const)('does not call back with %s', async (
    _case,
    settings,
  ) => {
    const sender = new RecordingSender();
    const timer = new RecordingTimer();

    const provider = new SimulatedProvider(options({
      timer,
      ...settings(sender),
    }));

    await expect(provider.send(request('key-1'))).resolves.toMatchObject({ kind: 'accepted' });
    await nextTurn();

    expect(sender.callbacks).toEqual([]);
    expect(timer.waits).toEqual([50]);
  });
});
