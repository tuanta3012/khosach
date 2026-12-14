import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIALOGUE_MODEL,
  FALLBACK_TTS_MODEL,
  GEMINI_35_MIN_REQUEST_INTERVAL_MS,
  GEMINI_35_RPM_LIMIT,
  GEMINI_35_TPM_LIMIT,
  PRIMARY_TTS_MODEL,
  TTS_RPM_LIMIT,
  TTS_RPM_WINDOW_MS,
  TTS_MIN_REQUEST_INTERVAL_MS,
  TTS_TPM_LIMIT,
  ORDERED_TTS_MODELS,
  formatTtsModelName,
  TtsApiCoordinator,
  calculateGeminiMinGapMs,
  classifyTtsApiError,
  getModelLimits,
  getNextPacificResetAt,
  getPacificDateKey,
  type TtsCoordinatorStorage,
} from './readerTtsCoordinator';

class MemoryStorage implements TtsCoordinatorStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

test('does not enforce any local RPD counter across 15+ requests when RPM/TPM are respected', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const storage = new MemoryStorage();
  const coordinator = new TtsApiCoordinator({
    storage,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });

  const calls: Array<{ key: string; model: string }> = [];
  for (let i = 0; i < 15; i += 1) {
    const res = await coordinator.executeAcrossModels({
      keys: ['key-alpha'],
      models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
      estimatedTokens: 1_800,
      execute: async (key, model) => {
        calls.push({ key, model });
        return `ok-${i}`;
      },
    });
    assert.equal(res.model, PRIMARY_TTS_MODEL);
    now += 25_000;
  }

  assert.equal(calls.length, 15);
  assert.equal(coordinator.isChannelRpdBlocked('key-alpha', PRIMARY_TTS_MODEL, now), false);
});

test('enforces RPM (3) and TPM (10,000) sliding windows by rotating keys or waiting without premature fallback', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  let waitedMs = 0;
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      waitedMs += ms;
      now += ms;
    },
  });

  // 1) 3 requests in same minute on single key -> 4th must wait for 62s window, staying on PRIMARY_TTS_MODEL
  const usedModels: string[] = [];
  for (let i = 0; i < TTS_RPM_LIMIT + 1; i += 1) {
    const res = await coordinator.executeAcrossModels({
      keys: ['key-1'],
      models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
      estimatedTokens: 1_500,
      execute: async (_key, model) => {
        usedModels.push(model);
        return i;
      },
    });
    assert.equal(res.model, PRIMARY_TTS_MODEL);
    now += 2_100;
  }
  assert.equal(usedModels.length, 4);
  assert.ok(waitedMs >= TTS_RPM_WINDOW_MS - 3 * 2_100);

  // 2) TPM limit: two 4,500-token calls on key-1 (=9,000), 3rd 2,500-token call rotates immediately to key-2
  now += 70_000;
  const tpmKeys: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const tokens = i < 2 ? 4_500 : 2_500;
    const res = await coordinator.executeAcrossModels({
      keys: ['key-1', 'key-2'],
      models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
      estimatedTokens: tokens,
      execute: async (key) => {
        tpmKeys.push(key);
        return key;
      },
    });
    assert.equal(res.model, PRIMARY_TTS_MODEL);
    now += 2_100;
  }
  assert.ok(tpmKeys.includes('key-1') && tpmKeys.includes('key-2'));
  assert.ok(4_500 + 4_500 + 2_500 > TTS_TPM_LIMIT);
});

test('keeps rate limits independent per key-model lane', () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
  });

  coordinator.reserveRpmTpm('key-shared', PRIMARY_TTS_MODEL, 2_400, now);
  const fallbackState = coordinator.getChannelState('key-shared', FALLBACK_TTS_MODEL, now);
  assert.equal(fallbackState.events.length, 0);
  assert.equal(fallbackState.events.reduce((sum, event) => sum + event.tokens, 0), 0);
  assert.equal(
    coordinator.selectAvailableKey(['key-shared'], FALLBACK_TTS_MODEL, new Set(), 1_000, now + 20_999),
    'key-shared',
  );
  assert.equal(
    coordinator.selectAvailableKey(['key-shared'], FALLBACK_TTS_MODEL, new Set(), 1_000, now + 21_000),
    'key-shared',
  );

  coordinator.recordQuotaFailure(
    'key-shared',
    PRIMARY_TTS_MODEL,
    classifyTtsApiError(429, { error: 'rate limit exceeded', failureKind: 'RPM' }),
    now,
  );
  assert.equal(coordinator.getChannelState('key-shared', FALLBACK_TTS_MODEL, now).cooldownUntil, 0);
  assert.equal(
    coordinator.selectAvailableKey(['key-shared'], FALLBACK_TTS_MODEL, new Set(), 1_000, now + 30_000),
    'key-shared',
  );
});

test('calculates the model-wide dispatch gap from the currently eligible key count', () => {
  assert.equal(calculateGeminiMinGapMs(DIALOGUE_MODEL, 6), 767);
  assert.equal(calculateGeminiMinGapMs(PRIMARY_TTS_MODEL, 6), 3_667);
  assert.equal(calculateGeminiMinGapMs(PRIMARY_TTS_MODEL, 1), 22_000);
});

test('honors RPD retry-after for the exact key-model pair', () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
  });
  const rpdError = classifyTtsApiError(
    429,
    { error: 'Daily request quota exceeded', failureKind: 'RPD' },
    { 'retry-after': '3600' },
  );
  coordinator.recordQuotaFailure('key-rpd', PRIMARY_TTS_MODEL, rpdError, now);
  assert.equal(
    coordinator.getChannelState('key-rpd', PRIMARY_TTS_MODEL, now).rpdBlockedUntil,
    now + 3_600_000,
  );
  assert.equal(coordinator.isChannelRpdBlocked('key-rpd', FALLBACK_TTS_MODEL, now), false);
});

test('caps model-wide in-flight requests and dispatches again when a lane is released', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  const releases: Array<() => void> = [];
  const started: string[] = [];
  let active = 0;
  let maxActive = 0;
  const run = () => coordinator.executeAcrossModels({
    keys: ['key-a', 'key-b', 'key-c', 'key-d', 'key-e'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 1_000,
    execute: async (key) => {
      started.push(key);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return key;
    },
  });
  const first = run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const second = run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const third = run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const fourth = run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const fifth = run();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 4);
  assert.equal(maxActive, 4);

  releases[0]();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 5);
  releases[1]();
  releases[2]();
  releases[3]();
  releases[4]();
  await Promise.all([first, second, third, fourth, fifth]);
  assert.equal(maxActive, 4);
});

test('reports only keys that are ready for a model at dispatch time', () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
  });
  const keys = ['key-1', 'key-2', 'key-3'];
  assert.equal(
    coordinator.getKeyPoolAvailability(keys, PRIMARY_TTS_MODEL, 1_000, now).availableKeysCount,
    3,
  );

  coordinator.reserveRpmTpm('key-1', PRIMARY_TTS_MODEL, 1_000, now);
  coordinator.recordQuotaFailure(
    'key-2',
    PRIMARY_TTS_MODEL,
    classifyTtsApiError(429, { error: 'Quota exceeded for requests per day', failureKind: 'RPD' }),
    now,
  );
  coordinator.recordQuotaFailure(
    'key-3',
    PRIMARY_TTS_MODEL,
    classifyTtsApiError(429, { error: 'Rate limit exceeded', failureKind: 'RPM' }),
    now,
  );
  const availability = coordinator.getKeyPoolAvailability(keys, PRIMARY_TTS_MODEL, 1_000, now);
  assert.equal(availability.totalKeys, 3);
  assert.equal(availability.availableKeysCount, 0);
  assert.equal(availability.rpdBlockedKeysCount, 1);
  assert.equal(availability.cooldownKeysCount, 1);
  assert.equal(availability.rateLimitedKeysCount, 1);
});

test('caches full model-pool RPD exhaustion and invalidates it when the key pool changes', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const events: Array<{ event: string; details: Record<string, unknown> }> = [];
  const storage = new MemoryStorage();
  const coordinator = new TtsApiCoordinator({
    storage,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    onEvent: (event, details) => events.push({ event, details }),
  });
  const trace: Array<{ key: string; model: string }> = [];
  const keys = ['key-a', 'key-b'];
  const rpdError = () =>
    classifyTtsApiError(429, { error: 'Quota exceeded for requests per day', failureKind: 'RPD' });

  const first = await coordinator.executeAcrossModels({
    keys,
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_000,
    execute: async (key, model) => {
      trace.push({ key, model });
      if (model === PRIMARY_TTS_MODEL) throw rpdError();
      return 'fallback';
    },
  });
  assert.equal(first.model, FALLBACK_TTS_MODEL);
  assert.equal(trace.filter(({ model }) => model === PRIMARY_TTS_MODEL).length, 2);
  const restoredCoordinator = new TtsApiCoordinator({ storage, now: () => now });
  assert.equal(restoredCoordinator.isModelRpdBlocked(PRIMARY_TTS_MODEL, keys, now), true);

  trace.length = 0;
  now += 1_000;
  const second = await coordinator.executeAcrossModels({
    keys,
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_000,
    execute: async (key, model) => {
      trace.push({ key, model });
      return 'fallback';
    },
  });
  assert.equal(second.model, FALLBACK_TTS_MODEL);
  assert.equal(trace.length, 1);
  assert.equal(trace[0].model, FALLBACK_TTS_MODEL);
  assert.ok(events.some(({ event, details }) =>
    event === 'quota.model.rpd-pool-blocked' && details.cached === true));

  trace.length = 0;
  const expandedPool = [...keys, 'key-c'];
  const third = await coordinator.executeAcrossModels({
    keys: expandedPool,
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_000,
    execute: async (key, model) => {
      trace.push({ key, model });
      return 'primary';
    },
  });
  assert.equal(third.model, PRIMARY_TTS_MODEL);
  assert.deepEqual(trace, [{ key: 'key-c', model: PRIMARY_TTS_MODEL }]);
  now = getNextPacificResetAt(now) + 1_000;
  assert.equal(restoredCoordinator.isModelRpdBlocked(PRIMARY_TTS_MODEL, keys, now), false);
});

test('uses the 3.5 Flash Lite RPM/TPM profile independently from TTS models', () => {
  const dialogueLimits = getModelLimits('gemini-3.5-flash-lite');
  const ttsLimits = getModelLimits(PRIMARY_TTS_MODEL);

  assert.equal(dialogueLimits.rpmLimit, GEMINI_35_RPM_LIMIT);
  assert.equal(dialogueLimits.tpmLimit, GEMINI_35_TPM_LIMIT);
  assert.equal(dialogueLimits.minIntervalMs, GEMINI_35_MIN_REQUEST_INTERVAL_MS);
  assert.equal(ttsLimits.rpmLimit, TTS_RPM_LIMIT);
  assert.equal(ttsLimits.tpmLimit, TTS_TPM_LIMIT);
});

test('enforces the 3.5 Flash Lite rolling RPM and TPM caps per key', () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
  });
  for (let request = 0; request < GEMINI_35_RPM_LIMIT; request += 1) {
    coordinator.reserveRpmTpm('key-35', 'gemini-3.5-flash-lite', 1_000, now);
  }
  assert.equal(
    coordinator.selectAvailableKey(['key-35'], 'gemini-3.5-flash-lite', new Set(), 1_000, now),
    null,
  );
  assert.equal(
    coordinator.selectAvailableKey(
      ['key-35'],
      'gemini-3.5-flash-lite',
      new Set(),
      1_000,
      now + TTS_RPM_WINDOW_MS,
    ),
    'key-35',
  );
  coordinator.reserveRpmTpm('key-35', 'gemini-3.5-flash-lite', GEMINI_35_TPM_LIMIT, now);
  assert.equal(
    coordinator.selectAvailableKey(
      ['key-35'],
      'gemini-3.5-flash-lite',
      new Set(),
      1,
      now + 1,
    ),
    null,
  );
});

test('runs independent model lanes concurrently for the same key', async () => {
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    sleep: async () => undefined,
  });
  const active = new Set<string>();
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = (model: string) => coordinator.executeAcrossModels({
    keys: ['key-parallel'],
    models: [model],
    estimatedTokens: 1_000,
    execute: async (_key, selectedModel) => {
      active.add(selectedModel);
      started.push(selectedModel);
      await gate;
      active.delete(selectedModel);
      return selectedModel;
    },
  });
  const primary = run(PRIMARY_TTS_MODEL);
  const fallback = run(FALLBACK_TTS_MODEL);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(new Set(started), new Set([PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL]));
  assert.equal(active.size, 2);
  release();
  await Promise.all([primary, fallback]);
});

test('wakes playback requests before background work waiting on the same lane', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  let releaseActive!: () => void;
  let markStarted!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const order: string[] = [];
  const active = coordinator.executeAcrossModels({
    keys: ['key-priority'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 1_000,
    priority: 'background',
    execute: async () => {
      markStarted();
      await activeGate;
      return 'active';
    },
  });
  await started;
  const background = coordinator.executeAcrossModels({
    keys: ['key-priority'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 1_000,
    priority: 'background',
    execute: async () => {
      order.push('background');
      return 'background';
    },
  });
  const playback = coordinator.executeAcrossModels({
    keys: ['key-priority'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 1_000,
    priority: 'playback',
    execute: async () => {
      order.push('playback');
      return 'playback';
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  releaseActive();
  await Promise.all([active, background, playback]);
  assert.deepEqual(order, ['playback', 'background']);
});

test('keeps an aborted native HTTP lane reserved until the underlying request settles', async () => {
  let now = Date.now();
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });
  const controller = new AbortController();
  let releaseNativeRequest!: () => void;
  const nativeRequest = new Promise<void>((resolve) => {
    releaseNativeRequest = resolve;
  });
  const laneReleasePromise = nativeRequest.then(() => undefined, () => undefined);
  let markSecondRequestStarted!: () => void;
  const secondRequestStarted = new Promise<void>((resolve) => {
    markSecondRequestStarted = resolve;
  });
  let secondRequestDidStart = false;
  const firstRequest = coordinator.executeAcrossModels({
    keys: ['key-aborted-native'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 1_000,
    signal: controller.signal,
    execute: async () => new Promise((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => {
        const error = new DOMException('Aborted', 'AbortError');
        Object.defineProperty(error, 'laneReleasePromise', { value: laneReleasePromise });
        reject(error);
      }, { once: true });
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  await assert.rejects(firstRequest, (error: unknown) =>
    error instanceof DOMException && error.name === 'AbortError');
  now += TTS_MIN_REQUEST_INTERVAL_MS + 1_000;

  const secondRequest = coordinator.executeAcrossModels({
    keys: ['key-aborted-native'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 1_000,
    execute: async () => {
      secondRequestDidStart = true;
      markSecondRequestStarted();
      return 'second';
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(secondRequestDidStart, false);
  releaseNativeRequest();
  await secondRequestStarted;
  await secondRequest;
});

test('blocks key+model until next Pacific reset on RPD error, switches to 3.8-flash-lite-tts, and reopens next day', async () => {
  // 2026-12-10 23:30:00 PST (America/Los_Angeles) = 2026-12-11T07:30:00Z
  let now = Date.parse('2026-12-11T07:30:00Z');
  const storage = new MemoryStorage();
  const coordinator = new TtsApiCoordinator({
    storage,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });

  const trace: Array<{ key: string; model: string }> = [];

  // Request 1: Primary returns 429 daily quota -> blocks key-1 on primary and falls back to 3.8-flash-lite-tts immediately
  const first = await coordinator.executeAcrossModels({
    keys: ['key-1'],
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 2_000,
    execute: async (key, model) => {
      trace.push({ key, model });
      if (model === PRIMARY_TTS_MODEL) {
        throw classifyTtsApiError(429, {
          error: 'Quota exceeded for requests per day',
          failureKind: 'RPD',
        });
      }
      return 'fallback-audio';
    },
  });

  assert.equal(first.model, FALLBACK_TTS_MODEL);
  assert.equal(first.result, 'fallback-audio');
  assert.deepEqual(trace, [
    { key: 'key-1', model: PRIMARY_TTS_MODEL },
    { key: 'key-1', model: FALLBACK_TTS_MODEL },
  ]);
  assert.equal(coordinator.isChannelRpdBlocked('key-1', PRIMARY_TTS_MODEL, now), true);
  assert.equal(coordinator.isChannelRpdBlocked('key-1', FALLBACK_TTS_MODEL, now), false);

  // Request 2 (same day): Skips primary directly and goes to fallback, then fallback ALSO returns RPD error
  trace.length = 0;
  now += 5_000;
  await assert.rejects(
    () =>
      coordinator.executeAcrossModels({
        keys: ['key-1'],
        models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
        estimatedTokens: 2_000,
        execute: async (key, model) => {
          trace.push({ key, model });
          throw classifyTtsApiError(429, {
            error: {
              message: 'You exceeded your current quota.',
              details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }],
            },
          });
        },
      }),
    /hết hạn mức ngày/i,
  );
  assert.deepEqual(trace, [{ key: 'key-1', model: FALLBACK_TTS_MODEL }]);
  assert.equal(coordinator.isChannelRpdBlocked('key-1', FALLBACK_TTS_MODEL, now), true);

  // Advance clock just before Pacific midnight (23:59 PST = 07:59Z) -> still blocked
  const resetAt = getNextPacificResetAt(now);
  assert.equal(getPacificDateKey(resetAt), '2026-12-11');
  now = resetAt - 60_000;
  assert.equal(coordinator.isChannelRpdBlocked('key-1', PRIMARY_TTS_MODEL, now), true);
  assert.equal(coordinator.isChannelRpdBlocked('key-1', FALLBACK_TTS_MODEL, now), true);

  // Advance clock past Pacific midnight (00:00:01 PST next day) -> both primary and fallback reopen automatically!
  now = resetAt + 1_000;
  assert.equal(coordinator.isChannelRpdBlocked('key-1', PRIMARY_TTS_MODEL, now), false);
  assert.equal(coordinator.isChannelRpdBlocked('key-1', FALLBACK_TTS_MODEL, now), false);

  // Recreate coordinator from persisted storage to verify reset works across app restarts too
  const restarted = new TtsApiCoordinator({
    storage,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  const reopened = await restarted.executeAcrossModels({
    keys: ['key-1'],
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 2_000,
    execute: async (_key, model) => `reopened-${model}`,
  });
  assert.equal(reopened.model, PRIMARY_TTS_MODEL);
  assert.equal(reopened.result, `reopened-${PRIMARY_TTS_MODEL}`);
});

test('classifies proxy RPD, Google raw QuotaFailure RPD, TPM, and RPM errors accurately', () => {
  const proxyRpd = classifyTtsApiError(429, { error: 'Quota limit reached', failureKind: 'RPD' });
  assert.equal(proxyRpd.quotaKind, 'RPD');
  assert.equal(proxyRpd.message, 'Quota limit reached');

  const rawGoogleRpd = classifyTtsApiError(429, {
    error: {
      code: 429,
      message: 'You exceeded your current quota.',
      details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }],
    },
  });
  assert.equal(rawGoogleRpd.quotaKind, 'RPD');

  const tpmErr = classifyTtsApiError(429, {
    error: {
      message: 'Quota exceeded for quota metric InputTokensPerMinute',
    },
  });
  assert.equal(tpmErr.quotaKind, 'TPM');

  const rpmErr = classifyTtsApiError(429, {
    error: {
      message: 'Quota exceeded for metric RequestsPerMinute. Please retry in 22s.',
    },
  });
  assert.equal(rpmErr.quotaKind, 'RPM');
  assert.equal(rpmErr.retryAfterMs, 22_000);
});

test('aborts RPM cooldown sleep immediately when AbortSignal fires', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
  });

  // Saturate min interval on key-abort so next call enters sleepWithAbort
  coordinator.reserveRpmTpm('key-abort', PRIMARY_TTS_MODEL, 1_000, now);
  now += 500;

  const controller = new AbortController();
  const pending = coordinator.executeAcrossModels({
    keys: ['key-abort'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 1_000,
    signal: controller.signal,
    execute: async () => 'unexpected',
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  const abortStartedAt = Date.now();
  controller.abort();

  await assert.rejects(
    pending,
    (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
  );
  assert.ok(Date.now() - abortStartedAt < 100);
});

test('distributes sequential 65s-spaced requests evenly across all 6 keys via LRU', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });

  const keys = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'];
  const selectedKeys: string[] = [];

  for (let i = 0; i < 12; i += 1) {
    const res = await coordinator.executeAcrossModels({
      keys,
      models: [PRIMARY_TTS_MODEL],
      estimatedTokens: 2_000,
      execute: async (key) => {
        selectedKeys.push(key);
        return key;
      },
    });
    assert.equal(res.model, PRIMARY_TTS_MODEL);
    // Advance > 60s between chunks so rolling RPM/TPM windows expire just like real TTS calls
    now += 65_000;
  }

  assert.deepEqual(selectedKeys, [...keys, ...keys]);
});

test('fails over immediately on 429 RPD without waiting for dispatch.waiting-for-pace and logs exact activeConcurrency', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const events: Array<{ event: string; details: Record<string, unknown> }> = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    onEvent: (event, details) => events.push({ event, details }),
  });

  const keys = ['k-rpd', 'k-healthy'];
  const attempts: string[] = [];

  const result = await coordinator.executeAcrossModels({
    keys,
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 2_000,
    execute: async (key) => {
      attempts.push(key);
      if (key === 'k-rpd') {
        now += 200;
        throw classifyTtsApiError(429, { error: 'Quota exceeded for requests per day', failureKind: 'RPD' });
      }
      return 'ok';
    },
  });

  assert.equal(result.result, 'ok');
  assert.deepEqual(attempts, ['k-rpd', 'k-healthy']);
  assert.equal(events.some((entry) => entry.event === 'dispatch.waiting-for-pace'), false);
  const selectedEvents = events.filter((entry) => entry.event === 'api.request.selected');
  assert.ok(selectedEvents.every((entry) => entry.details.activeConcurrency === 1));
});

test('formats TTS model names cleanly for display', () => {
  assert.equal(formatTtsModelName('gemini-3.8-flash-tts'), '3.8 Flash TTS');
  assert.equal(formatTtsModelName('gemini-3.8-flash-lite-tts'), '3.8 Flash Lite TTS');
  assert.equal(formatTtsModelName('models/gemini-3.8-flash-tts'), '3.8 Flash TTS');
  assert.equal(formatTtsModelName(''), '');
  assert.equal(formatTtsModelName('unknown-model'), 'unknown-model');
});

test('falls back from 3.8 flash to 3.8 flash lite on RPD errors', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });

  const attemptedModels: string[] = [];
  const result = await coordinator.executeAcrossModels({
    keys: ['key-single'],
    models: [...ORDERED_TTS_MODELS],
    estimatedTokens: 1_000,
    execute: async (_key, model) => {
      attemptedModels.push(model);
      if (model === PRIMARY_TTS_MODEL) {
        throw classifyTtsApiError(429, { error: 'Quota exceeded for requests per day', failureKind: 'RPD' });
      }
      return 'success-on-lite';
    },
  });

  assert.equal(result.result, 'success-on-lite');
  assert.equal(result.model, FALLBACK_TTS_MODEL);
  assert.deepEqual(attemptedModels, [
    PRIMARY_TTS_MODEL,
    FALLBACK_TTS_MODEL,
  ]);
});




