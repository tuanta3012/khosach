import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONSECUTIVE_ERROR_DECAY_MS,
  DIALOGUE_MODEL,
  FALLBACK_TTS_MODEL,
  GEMINI_35_RPM_LIMIT,
  GEMINI_35_TPM_LIMIT,
  DISPATCH_JITTER_MIN_MS,
  DISPATCH_JITTER_MAX_MS,
  PRIMARY_TTS_MODEL,
  TTS_RPM_LIMIT,
  TTS_RPM_WINDOW_MS,
  TTS_TPM_LIMIT,
  ORDERED_TTS_MODELS,
  formatTtsModelName,
  formatTtsModelShortName,
  TtsApiCoordinator,
  classifyTtsApiError,
  getModelLimits,
  getNextPacificResetAt,
  getOrderedTtsModels,
  getPacificDateKey,
  getModelWorkerCount,
  isCopyrightRecitationError,
  setPreferFallbackTtsModel,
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

test('scales request workers for N=1, N=3, N=6, N=8, N=9, and N=12 key pools', () => {
  assert.deepEqual(
    [1, 2, 3, 6, 8, 9, 12].map((count) => getModelWorkerCount(PRIMARY_TTS_MODEL, count)),
    [1, 2, 3, 6, 7, 8, 10],
  );
  assert.deepEqual(
    [1, 3, 8].map((count) => getModelWorkerCount(DIALOGUE_MODEL, count)),
    [1, 3, 5],
  );
});

test('distributes eight concurrent requests over eight keys and releases every in-flight slot', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0,
  });
  const keys = Array.from({ length: 8 }, (_, index) => `pool-key-${index + 1}`);
  const startedKeys: string[] = [];
  const releases: Array<() => void> = [];
  const requests = keys.map(() => coordinator.executeAcrossModels({
    keys,
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 1_000,
    execute: async (key) => {
      startedKeys.push(key);
      await new Promise<void>((resolve) => releases.push(resolve));
      return key;
    },
  }));
  for (let attempt = 0; attempt < 100 && startedKeys.length < keys.length; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(startedKeys.length, keys.length);
  assert.equal(new Set(startedKeys).size, keys.length);
  assert.ok(keys.every((key) => coordinator.getChannelState(key, PRIMARY_TTS_MODEL, now).inFlight === 1));
  releases.forEach((release) => release());
  await Promise.all(requests);
  assert.ok(keys.every((key) => coordinator.getChannelState(key, PRIMARY_TTS_MODEL, now).inFlight === 0));
});

test('cools a 503 for an escalating jittered duration but does not penalize copyright or aborted requests', async () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  const events: Array<{ name: string; details: Record<string, unknown> }> = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    random: () => 0,
    onEvent: (name, details) => events.push({ name, details }),
  });
  assert.equal(
    classifyTtsApiError(503, { error: 'Daily request quota temporarily unavailable' }).quotaKind,
    'TRANSIENT',
  );
  coordinator.reportKeyFailure(
    'key-503',
    PRIMARY_TTS_MODEL,
    classifyTtsApiError(503, { error: 'Service unavailable' }),
    now,
  );
  const cooldownMs = coordinator.getChannelState('key-503', PRIMARY_TTS_MODEL, now).cooldownUntil - now;
  assert.ok(cooldownMs >= 8000 && cooldownMs <= 13000);

  const copyrightError = classifyTtsApiError(400, { error: 'Copyrighted content recitation' });
  assert.equal(isCopyrightRecitationError(copyrightError), true);
  assert.equal(copyrightError.quotaKind, 'NON_RETRYABLE');
  coordinator.reportKeyFailure('key-copyright', PRIMARY_TTS_MODEL, copyrightError, now);
  assert.equal(coordinator.getChannelState('key-copyright', PRIMARY_TTS_MODEL, now).cooldownUntil, 0);
  const copyrightFailureEvent = events.find((event) =>
    event.name === 'quota.key.updated-after-failure' &&
    event.details.quotaKind === 'NON_RETRYABLE',
  );
  assert.equal(copyrightFailureEvent?.details.cooldownRemainingMs, 0);

  const malformedPayload = classifyTtsApiError(400, { error: 'Invalid JSON payload' });
  const recitationBlockReason = classifyTtsApiError(400, { promptFeedback: { blockReason: 'RECITATION' } });
  const non400CopyrightMention = classifyTtsApiError(503, { error: 'Copyright service unavailable' });
  const dnsFailure = classifyTtsApiError(0, { error: 'DNS lookup failed' });
  assert.equal(isCopyrightRecitationError(malformedPayload), false);
  assert.equal(isCopyrightRecitationError(recitationBlockReason), true);
  assert.equal(isCopyrightRecitationError(non400CopyrightMention), false);
  assert.equal(malformedPayload.quotaKind, 'NON_RETRYABLE');
  assert.equal(recitationBlockReason.quotaKind, 'NON_RETRYABLE');
  assert.equal(non400CopyrightMention.quotaKind, 'TRANSIENT');
  assert.equal(dnsFailure.quotaKind, 'TRANSIENT');

  const controller = new AbortController();
  await assert.rejects(coordinator.executeAcrossModels({
    keys: ['key-aborted-health'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 1_000,
    signal: controller.signal,
    execute: async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    },
  }));
  const abortedState = coordinator.getChannelState('key-aborted-health', PRIMARY_TTS_MODEL, now);
  assert.equal(abortedState.inFlight, 0);
  assert.equal(abortedState.cooldownUntil, 0);
  assert.equal(abortedState.rpdBlockedUntil, 0);
});

test('stops at a copyright rejection without retrying another key or TTS model', async () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
  });
  let attempts = 0;
  await assert.rejects(coordinator.executeAcrossModels({
    keys: ['copyright-key', 'unused-key'],
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_000,
    execute: async () => {
      attempts += 1;
      throw classifyTtsApiError(400, { error: 'Copyright recitation blocked' });
    },
  }));
  assert.equal(attempts, 1);
  const state = coordinator.getChannelState('copyright-key', PRIMARY_TTS_MODEL, now);
  assert.equal(state.inFlight, 0);
  assert.equal(state.cooldownUntil, 0);
  assert.equal(state.rpdBlockedUntil, 0);
});

test('limits temporary 429 cooldowns to the reported retry window or one minute', () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({ storage: new MemoryStorage(), now: () => now });
  coordinator.reportKeyFailure(
    'key-retry-after',
    PRIMARY_TTS_MODEL,
    classifyTtsApiError(429, { error: 'Rate limit exceeded' }, { 'retry-after': '5' }),
    now,
  );
  assert.equal(coordinator.getChannelState('key-retry-after', PRIMARY_TTS_MODEL, now).cooldownUntil, now + 5_000);

  coordinator.reportKeyFailure(
    'key-default-cooldown',
    PRIMARY_TTS_MODEL,
    classifyTtsApiError(429, { error: 'Rate limit exceeded', failureKind: 'RPM' }),
    now,
  );
  assert.equal(coordinator.getChannelState('key-default-cooldown', PRIMARY_TTS_MODEL, now).cooldownUntil, now + 60_000);
});

test('skips all eight RPD-exhausted primary keys and immediately uses fallback', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });
  const keys = Array.from({ length: 8 }, (_, index) => `key-${index + 1}`);
  for (const key of keys) {
    coordinator.reportKeyFailure(
      key,
      PRIMARY_TTS_MODEL,
      classifyTtsApiError(429, { error: 'Requests per day quota exceeded', failureKind: 'RPD' }),
      now,
    );
  }
  const calls: Array<{ key: string; model: string }> = [];
  const result = await coordinator.executeAcrossModels({
    keys,
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_000,
    execute: async (key, model) => {
      calls.push({ key, model });
      return model;
    },
  });
  assert.equal(result.model, FALLBACK_TTS_MODEL);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, FALLBACK_TTS_MODEL);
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
  assert.equal(fallbackState.timestamps60s.length, 0);
  assert.equal(fallbackState.tokens60s.reduce((sum, event) => sum + event.tokens, 0), 0);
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

test('bounds global dispatch jitter to 150–350 ms', () => {
  assert.equal(DISPATCH_JITTER_MIN_MS, 150);
  assert.equal(DISPATCH_JITTER_MAX_MS, 350);
});

test('blocks RPD only until the next Pacific daily reset for that key-model pair', () => {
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
    getNextPacificResetAt(now),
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
  assert.equal(started.length, 5);
  assert.equal(maxActive, 5);

  releases[0]();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 5);
  releases[1]();
  releases[2]();
  releases[3]();
  releases[4]();
  await Promise.all([first, second, third, fourth, fifth]);
  assert.equal(maxActive, 5);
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
  assert.equal(availability.availableKeysCount, 1);
  assert.equal(availability.rpdBlockedKeysCount, 1);
  assert.equal(availability.cooldownKeysCount, 1);
  assert.equal(availability.rateLimitedKeysCount, 0);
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
  assert.equal(dialogueLimits.maxInFlightPerKey, 1);
  assert.equal(ttsLimits.maxInFlightPerKey, 1);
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

test('releases the API key slot immediately when an in-flight request is aborted', async () => {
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
  now += 1_000;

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
  await secondRequestStarted;
  assert.equal(secondRequestDidStart, true);
  releaseNativeRequest();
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

test('aborts sliding-window wait immediately when AbortSignal fires', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
  });

  // Fill the per-key RPM window so the next call waits for its oldest request to expire.
  for (let request = 0; request < TTS_RPM_LIMIT; request += 1) {
    coordinator.reserveRpmTpm('key-abort', PRIMARY_TTS_MODEL, 1_000, now);
  }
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

test('fails over immediately on 429 RPD without a long dispatch gap', async () => {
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

  assert.equal(formatTtsModelShortName('gemini-3.8-flash-tts'), 'Flash TTS');
  assert.equal(formatTtsModelShortName('gemini-3.8-flash-lite-tts'), 'Lite TTS');
  assert.equal(formatTtsModelShortName('models/gemini-3.8-flash-tts'), 'Flash TTS');
  assert.equal(formatTtsModelShortName('models/gemini-3.8-flash-lite-tts'), 'Lite TTS');
  assert.equal(formatTtsModelShortName(''), '');
  assert.equal(formatTtsModelShortName('custom-model'), 'custom-model');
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

test('detects nested cause/response 400 copyright/recitation without applying cooldown or key penalty', () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
  });

  const wrappedCauseError = Object.assign(new Error('TTS generation wrapped failure'), {
    status: 400,
    cause: {
      response: {
        status: 400,
        error: { message: 'Generation stopped due to RECITATION policy violation' },
      },
    },
  });
  const nestedResponseError = Object.assign(new Error('Bad Request'), {
    status: 400,
    response: { data: { error: 'Copyright material detected' } },
  });
  const plainBadPayload400 = Object.assign(new Error('Invalid speechConfig speaker name'), {
    status: 400,
  });

  assert.equal(isCopyrightRecitationError(wrappedCauseError), true);
  assert.equal(isCopyrightRecitationError(nestedResponseError), true);
  assert.equal(isCopyrightRecitationError(plainBadPayload400), false);

  coordinator.recordQuotaFailure('key-nested-400', PRIMARY_TTS_MODEL, wrappedCauseError, now);
  const state = coordinator.getChannelState('key-nested-400', PRIMARY_TTS_MODEL, now);
  assert.equal(state.cooldownUntil, 0);
  assert.equal(state.rpdBlockedUntil, 0);
});

test('falls back early after 2 transient 503 errors across different keys and skips overloaded primary briefly', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const events: Array<{ event: string; details: Record<string, unknown> }> = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
    onEvent: (event, details) => events.push({ event, details }),
  });
  const keys = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'];
  const trace: Array<{ key: string; model: string }> = [];

  const first = await coordinator.executeAcrossModels({
    keys,
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_500,
    requestId: 'req-503-early',
    execute: async (key, model) => {
      trace.push({ key, model });
      if (model === PRIMARY_TTS_MODEL) {
        throw classifyTtsApiError(503, {
          error: { message: 'This model is currently experiencing high demand.', status: 'UNAVAILABLE' },
        });
      }
      return 'lite-ok';
    },
  });

  assert.equal(first.model, FALLBACK_TTS_MODEL);
  assert.equal(first.result, 'lite-ok');
  const primaryAttempts = trace.filter((entry) => entry.model === PRIMARY_TTS_MODEL);
  assert.equal(primaryAttempts.length, 2);
  assert.notEqual(primaryAttempts[0].key, primaryAttempts[1].key);
  assert.ok(events.some((entry) => entry.event === 'quota.model.transient-overloaded' && entry.details.cached === false));

  // Subsequent chunk within 30s skips primary directly without wasting quota on remaining keys
  trace.length = 0;
  now += 2_000;
  const second = await coordinator.executeAcrossModels({
    keys,
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_500,
    requestId: 'req-503-cached',
    execute: async (key, model) => {
      trace.push({ key, model });
      return `ok-${model}`;
    },
  });
  assert.equal(second.model, FALLBACK_TTS_MODEL);
  assert.deepEqual(trace, [{ key: 'k2', model: FALLBACK_TTS_MODEL }]);
  assert.ok(events.some((entry) => entry.event === 'quota.model.transient-overloaded' && entry.details.cached === true));

  // After 65s (e.g. long WAV->OGG cycle), overloaded primary MUST still skip without firing model.primary.start
  trace.length = 0;
  events.length = 0;
  now += 65_000;
  const storageRef = (coordinator as unknown as { storage: MemoryStorage }).storage;
  const reloadedCoordinator = new TtsApiCoordinator({
    storage: storageRef,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    onEvent: (event, details) => events.push({ event, details }),
  });
  const stillSkipped = await reloadedCoordinator.executeAcrossModels({
    keys,
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_500,
    requestId: 'req-503-persisted',
    execute: async (key, model) => {
      trace.push({ key, model });
      return `ok-${model}`;
    },
  });
  assert.equal(stillSkipped.model, FALLBACK_TTS_MODEL);
  assert.equal(events.some((entry) => entry.event === 'model.primary.start'), false);
  assert.equal(events.some((entry) => entry.event === 'model.fallback.start' && entry.details.model === FALLBACK_TTS_MODEL), true);

  // Note: stillSkipped called reportKeySuccess on FALLBACK_TTS_MODEL only; primary overload remains until >120s total
  now += 60_000;
  trace.length = 0;
  const recovered = await reloadedCoordinator.executeAcrossModels({
    keys,
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_500,
    execute: async (key, model) => {
      trace.push({ key, model });
      return `recovered-${model}`;
    },
  });
  assert.equal(recovered.model, PRIMARY_TTS_MODEL);
  assert.equal(trace[0].model, PRIMARY_TTS_MODEL);
});

test('falls back to lite model when primary keys are mixed between RPD and AUTH or round-exhausted', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });
  const attempted: Array<{ key: string; model: string }> = [];

  const result = await coordinator.executeAcrossModels({
    keys: ['key-auth-bad', 'key-rpd-bad'],
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_000,
    execute: async (key, model) => {
      attempted.push({ key, model });
      if (model === PRIMARY_TTS_MODEL) {
        if (key === 'key-auth-bad') {
          throw classifyTtsApiError(403, { error: 'API key expired', failureKind: 'AUTH' });
        }
        throw classifyTtsApiError(429, { error: 'Daily limit reached', failureKind: 'RPD' });
      }
      return 'lite-recovered';
    },
  });

  assert.equal(result.model, FALLBACK_TTS_MODEL);
  assert.equal(result.result, 'lite-recovered');
  assert.equal(attempted.some((entry) => entry.model === FALLBACK_TTS_MODEL), true);
});

test('does not report RPM/TPM limit message when all keys fail with 503 transient errors', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });

  await assert.rejects(
    () => coordinator.executeAcrossModels({
      keys: ['k1', 'k2'],
      models: [FALLBACK_TTS_MODEL],
      estimatedTokens: 1_000,
      execute: async () => {
        throw classifyTtsApiError(503, {
          error: 'Service temporarily experiencing high demand',
          failureKind: 'TRANSIENT',
        });
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /giới hạn RPM\/TPM/i);
      assert.match(error.message, /high demand/i);
      assert.equal((error as { status?: number }).status, 503);
      return true;
    },
  );
  assert.equal(coordinator.getPoolExhaustionMessage(['k1', 'k2'], [FALLBACK_TTS_MODEL], now), '');
});

test('emits model.fallback.start for standalone fallback dispatch and rolls back RPM/TPM on AbortError', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const events: Array<{ event: string; details: Record<string, unknown> }> = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    onEvent: (event, details) => events.push({ event, details }),
  });

  const abortErr = new DOMException('Aborted in-flight', 'AbortError');
  await assert.rejects(
    () => coordinator.executeAcrossModels({
      keys: ['k-abort'],
      models: [FALLBACK_TTS_MODEL],
      estimatedTokens: 1_200,
      requestId: 'req-fallback-abort',
      isFallbackModel: true,
      execute: async () => {
        throw abortErr;
      },
    }),
    (err: unknown) => err === abortErr,
  );

  assert.equal(events.some((e) => e.event === 'model.primary.start'), false);
  assert.equal(events.some((e) => e.event === 'model.fallback.start' && e.details.model === FALLBACK_TTS_MODEL), true);
  const stateAfterAbort = coordinator.getChannelState('k-abort', FALLBACK_TTS_MODEL, now);
  assert.equal(stateAfterAbort.timestamps60s.length, 0);
  assert.equal(stateAfterAbort.tokens60s.length, 0);
});

test('recovers on final model after transient 503 without emitting no-slot-available', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const events: Array<{ event: string; details: Record<string, unknown> }> = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
    onEvent: (event, details) => events.push({ event, details }),
  });

  let callCount = 0;
  const result = await coordinator.executeAcrossModels({
    keys: ['k1', 'k2'],
    models: [FALLBACK_TTS_MODEL],
    estimatedTokens: 1_000,
    requestId: 'req-transient-recover',
    execute: async () => {
      callCount += 1;
      if (callCount <= 2) {
        throw classifyTtsApiError(503, { error: 'high demand', failureKind: 'TRANSIENT' });
      }
      return 'recovered-on-retry';
    },
  });

  assert.equal(result.result, 'recovered-on-retry');
  assert.equal(callCount, 3);
  assert.equal(events.some((e) => e.event === 'quota.no-key-available'), false);
});

test('wakes acquireKeySlot waiter immediately when anyBusy slot finishes despite another key cooldown', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    random: () => 0,
  });

  // k1 is cooling down for 45s; k2 is currently busy (inFlight)
  coordinator.setChannelCooldown('k1', FALLBACK_TTS_MODEL, 45_000, now);
  const busySlot = await coordinator.acquireKeySlot(FALLBACK_TTS_MODEL, 500, undefined, ['k1', 'k2']);
  assert.ok(busySlot);
  assert.equal(busySlot.key, 'k2');

  const startedAt = Date.now();
  const nextSlotPromise = coordinator.acquireKeySlot(FALLBACK_TTS_MODEL, 500, undefined, ['k1', 'k2']);
  setTimeout(() => {
    now += 200;
    coordinator.releaseKeySlot(busySlot);
  }, 15);

  const nextSlot = await nextSlotPromise;
  assert.ok(nextSlot);
  assert.equal(nextSlot.key, 'k2');
  assert.ok(Date.now() - startedAt < 500);
  coordinator.releaseKeySlot(nextSlot);
});

test('tracks concurrent pending dispatches in model.primary.start events without breaking getKeyPoolAvailability', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const startEvents: Array<{ requestId?: unknown; availableKeysCount?: unknown; activeConcurrency?: unknown }> = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0,
    onEvent: (event, details) => {
      if (event === 'model.primary.start') {
        startEvents.push(details);
      }
    },
  });
  const keys = ['k1', 'k2', 'k3', 'k4'];
  assert.equal(coordinator.getKeyPoolAvailability(keys, PRIMARY_TTS_MODEL, 500).availableKeysCount, 4);

  const [r1, r2, r3] = await Promise.all([
    coordinator.executeAcrossModels({
      keys,
      models: [PRIMARY_TTS_MODEL],
      estimatedTokens: 500,
      requestId: 'req-1',
      execute: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return 'ok-1';
      },
    }),
    coordinator.executeAcrossModels({
      keys,
      models: [PRIMARY_TTS_MODEL],
      estimatedTokens: 500,
      requestId: 'req-2',
      execute: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return 'ok-2';
      },
    }),
    coordinator.executeAcrossModels({
      keys,
      models: [PRIMARY_TTS_MODEL],
      estimatedTokens: 500,
      requestId: 'req-3',
      execute: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return 'ok-3';
      },
    }),
  ]);

  assert.equal(r1.result, 'ok-1');
  assert.equal(r2.result, 'ok-2');
  assert.equal(r3.result, 'ok-3');
  assert.deepEqual(
    startEvents.map((e) => ({ available: e.availableKeysCount, active: e.activeConcurrency })),
    [
      { available: 4, active: 0 },
      { available: 3, active: 1 },
      { available: 2, active: 2 },
    ],
  );
  // Pending reservation counter cleared completely after requests complete
  assert.equal(coordinator.getKeyPoolAvailability(keys, PRIMARY_TTS_MODEL, 500).availableKeysCount, 4);
  assert.equal(coordinator.getActiveRequestCount(PRIMARY_TTS_MODEL), 0);
});

test('getOrderedTtsModels honors preferred fallback model toggle and explicit model override', () => {
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  });
  try {
    assert.deepEqual(getOrderedTtsModels(), ORDERED_TTS_MODELS);
    setPreferFallbackTtsModel(true);
    assert.deepEqual(getOrderedTtsModels(), [FALLBACK_TTS_MODEL, PRIMARY_TTS_MODEL]);
    assert.deepEqual(getOrderedTtsModels([PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL]), [
      PRIMARY_TTS_MODEL,
      FALLBACK_TTS_MODEL,
    ]);
    setPreferFallbackTtsModel(false);
    assert.deepEqual(getOrderedTtsModels(), ORDERED_TTS_MODELS);
  } finally {
    if (previousStorage) {
      Object.defineProperty(globalThis, 'localStorage', previousStorage);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
});

test('skips DISPATCH_JITTER sleep for priority playback while enforcing it for prefetch', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const sleepCalls: number[] = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      sleepCalls.push(ms);
      now += ms;
    },
    random: () => 0.5,
  });

  // Two immediate playback requests on distinct keys -> zero dispatch jitter sleeps
  await coordinator.executeAcrossModels({
    keys: ['k1', 'k2'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 500,
    priority: 'playback',
    execute: async () => 'p1',
  });
  await coordinator.executeAcrossModels({
    keys: ['k1', 'k2'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 500,
    priority: 'playback',
    execute: async () => 'p2',
  });
  assert.equal(sleepCalls.length, 0);

  // Subsequent immediate prefetch request -> waits for dispatch jitter
  await coordinator.executeAcrossModels({
    keys: ['k1', 'k2'],
    models: [PRIMARY_TTS_MODEL],
    estimatedTokens: 500,
    priority: 'prefetch',
    execute: async () => 'prefetch-1',
  });
  assert.equal(sleepCalls.length, 1);
  assert.ok(sleepCalls[0] >= DISPATCH_JITTER_MIN_MS && sleepCalls[0] <= DISPATCH_JITTER_MAX_MS);
});

test('fails over immediately to fallback when primary hits RPD and only busy key remains', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    random: () => 0.5,
  });

  // Key k1 is busy in-flight on primary; k2 hits 429 RPD -> should immediately switch to fallback
  let releaseBusyKey!: () => void;
  let busyPromise!: Promise<unknown>;
  const busyStarted = new Promise<void>((resolve) => {
    busyPromise = coordinator.executeAcrossModels({
      keys: ['k1', 'k2'],
      models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
      estimatedTokens: 500,
      execute: async (key, model) => {
        if (key === 'k1' && model === PRIMARY_TTS_MODEL) {
          resolve();
          await new Promise<void>((done) => {
            releaseBusyKey = done;
          });
          return 'primary-busy-done';
        }
        return `${key}:${model}`;
      },
    });
  });
  await busyStarted;

  const events: string[] = [];
  const res = await coordinator.executeAcrossModels({
    keys: ['k1', 'k2'],
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 500,
    execute: async (key, model) => {
      events.push(`${key}:${model}`);
      if (model === PRIMARY_TTS_MODEL) {
        throw classifyTtsApiError(429, { error: 'Quota exceeded for requests per day', failureKind: 'RPD' });
      }
      return 'fallback-ok';
    },
  });

  assert.equal(res.model, FALLBACK_TTS_MODEL);
  assert.equal(res.result, 'fallback-ok');
  assert.ok(events.includes(`k2:${PRIMARY_TTS_MODEL}`));
  assert.ok(events.some((entry) => entry.endsWith(`:${FALLBACK_TTS_MODEL}`)));
  releaseBusyKey();
  await busyPromise;
});

test('decays stale consecutiveErrors after cooldown so idle keys are not permanently starved', async () => {
  let now = Date.parse('2026-12-26T06:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0,
  });

  // Key A previously hit a transient error, Key B is healthy
  coordinator.reportKeyFailure(
    'key-a',
    DIALOGUE_MODEL,
    classifyTtsApiError(503, { error: 'timeout' }),
    now,
  );
  coordinator.reserveRpmTpm('key-b', DIALOGUE_MODEL, 500, now);
  assert.equal(coordinator.getChannelState('key-a', DIALOGUE_MODEL, now).consecutiveErrors, 1);

  // Immediately after cooldown (30s), key-a still has consecutiveErrors=1 so key-b is preferred
  now += 30_000;
  assert.equal(coordinator.getChannelState('key-a', DIALOGUE_MODEL, now).consecutiveErrors, 1);
  assert.equal(coordinator.selectAvailableKey(['key-a', 'key-b'], DIALOGUE_MODEL, new Set(), 500, now), 'key-b');

  // After CONSECUTIVE_ERROR_DECAY_MS past failure/cooldown, key-a heals back to 0 errors and rotates fairly
  now += CONSECUTIVE_ERROR_DECAY_MS + 1_000;
  assert.equal(coordinator.getChannelState('key-a', DIALOGUE_MODEL, now).consecutiveErrors, 0);
  assert.equal(coordinator.getChannelState('key-a', DIALOGUE_MODEL, now).cooldownUntil, 0);
  assert.equal(coordinator.selectAvailableKey(['key-a', 'key-b'], DIALOGUE_MODEL, new Set(), 500, now), 'key-a');
});

test('caps pdf_ocr single-model transient retries to 1 attempt per key', async () => {
  let now = Date.parse('2026-12-26T06:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0,
  });

  const attemptedKeys: string[] = [];
  await assert.rejects(
    coordinator.executeAcrossModels({
      keys: ['ocr-k1', 'ocr-k2'],
      models: [DIALOGUE_MODEL],
      estimatedTokens: 1_000,
      taskType: 'pdf_ocr',
      execute: async (key) => {
        attemptedKeys.push(key);
        throw classifyTtsApiError(503, { error: 'timeout' });
      },
    }),
  );
  assert.deepEqual(attemptedKeys, ['ocr-k1', 'ocr-k2']);
});

test('caps pdf_ocr total transient retries to 5 keys across a large pool', async () => {
  let now = Date.parse('2026-12-26T06:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0,
  });

  const attemptedKeys: string[] = [];
  await assert.rejects(
    coordinator.executeAcrossModels({
      keys: ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8'],
      models: [DIALOGUE_MODEL],
      estimatedTokens: 1_000,
      taskType: 'pdf_ocr',
      execute: async (key) => {
        attemptedKeys.push(key);
        throw classifyTtsApiError(503, { error: 'timeout' });
      },
    }),
  );
  assert.equal(attemptedKeys.length, 5);
  assert.equal(new Set(attemptedKeys).size, 5);
});

test('caps playback pdf_ocr total transient retries to 3 keys on multi-key pool for fast band split fallback', async () => {
  let now = Date.parse('2026-12-26T06:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0,
  });

  const attemptedKeys: string[] = [];
  await assert.rejects(
    coordinator.executeAcrossModels({
      keys: ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8'],
      models: [DIALOGUE_MODEL],
      estimatedTokens: 1_000,
      taskType: 'pdf_ocr',
      priority: 'playback',
      execute: async (key) => {
        attemptedKeys.push(key);
        throw classifyTtsApiError(503, { error: 'timeout' });
      },
    }),
  );
  assert.equal(attemptedKeys.length, 3);
  assert.equal(new Set(attemptedKeys).size, 3);
});

test('allows split-band playback pdf_ocr to try up to 5 keys and logs ocr-max-attempts-reached', async () => {
  let now = Date.parse('2026-12-26T06:00:00Z');
  const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0,
    onEvent: (event, payload) => {
      events.push({ event, payload });
    },
  });

  const attemptedKeys: string[] = [];
  await assert.rejects(
    coordinator.executeAcrossModels({
      requestId: 'ocr:p279:section 1/2:para:test',
      keys: ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8'],
      models: [DIALOGUE_MODEL],
      estimatedTokens: 1_000,
      taskType: 'pdf_ocr',
      priority: 'playback',
      execute: async (key) => {
        attemptedKeys.push(key);
        throw classifyTtsApiError(503, { error: 'timeout' });
      },
    }),
  );
  assert.equal(attemptedKeys.length, 5);
  assert.equal(new Set(attemptedKeys).size, 5);
  const exhaustedEvent = events.find((e) => e.event === 'quota.no-key-available');
  assert.ok(exhaustedEvent);
  assert.equal(exhaustedEvent.payload.reason, 'ocr-max-attempts-reached');
});

test('fails fast on RPM cooldown for cover_grounding instead of looping infinitely', async () => {
  let now = Date.parse('2026-12-26T06:00:00Z');
  const sleepCalls: number[] = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      sleepCalls.push(ms);
      now += ms;
    },
    random: () => 0,
  });

  let attempts = 0;
  await assert.rejects(
    coordinator.executeAcrossModels({
      keys: ['ground-k1'],
      models: [DIALOGUE_MODEL],
      estimatedTokens: 2_000,
      taskType: 'cover_grounding',
      execute: async () => {
        attempts += 1;
        throw classifyTtsApiError(429, { error: 'Rate limit exceeded', failureKind: 'RPM' });
      },
    }),
    /RPM\/TPM|Rate limit/i,
  );

  assert.equal(attempts, 1);
  assert.equal(sleepCalls.length, 0);
});

test('does not trip model transient overload cooldown on local client socket aborts', async () => {
  let now = Date.parse('2027-01-01T12:56:40Z');
  const events: Array<{ event: string; details: Record<string, unknown> }> = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    random: () => 0,
    onEvent: (event, details) => {
      events.push({ event, details });
    },
  });

  const keys = ['k1', 'k2', 'k3'];
  const trace: Array<{ key: string; model: string }> = [];
  const res = await coordinator.executeAcrossModels({
    keys,
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 2_000,
    execute: async (key, model) => {
      trace.push({ key, model });
      if (model === PRIMARY_TTS_MODEL && key !== 'k3') {
        throw classifyTtsApiError(0, { message: 'Software caused connection abort' });
      }
      return `ok-${key}-${model}`;
    },
  });

  assert.equal(res.model, PRIMARY_TTS_MODEL);
  assert.equal(res.result, 'ok-k3-gemini-3.8-flash-tts');
  assert.equal(events.some((e) => e.event === 'quota.model.transient-overloaded'), false);
  assert.equal(coordinator.isModelTransientOverloaded(PRIMARY_TTS_MODEL, now), false);
});

test('deduplicates concurrent network probes across simultaneous socket failures and avoids duplicate success events', async () => {
  let now = Date.parse('2027-01-01T12:56:40Z');
  const events: Array<{ event: string; details: Record<string, unknown> }> = [];
  let probeCalls = 0;
  let resolveProbe!: (online: boolean) => void;

  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    random: () => 0,
    onEvent: (event, details) => {
      events.push({ event, details });
    },
    networkProbe: async () => {
      probeCalls += 1;
      return new Promise<boolean>((resolve) => {
        resolveProbe = resolve;
      });
    },
  });

  const keys = ['k1', 'k2', 'k3', 'k4'];
  let failedOnce = 0;
  const requests = ['req-a', 'req-b', 'req-c'].map((requestId) =>
    coordinator.executeAcrossModels({
      keys,
      models: [PRIMARY_TTS_MODEL],
      estimatedTokens: 1_000,
      priority: 'playback',
      requestId,
      execute: async () => {
        if (failedOnce < 3) {
          failedOnce += 1;
          throw classifyTtsApiError(0, { message: 'Software caused connection abort' });
        }
        return `ok-${requestId}`;
      },
    }),
  );

  for (let i = 0; i < 40 && probeCalls === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(probeCalls, 1);
  resolveProbe(true);

  const results = await Promise.all(requests);
  assert.equal(results.length, 3);
  assert.equal(probeCalls, 1);
  assert.equal(events.filter((e) => e.event === 'network.probe.completed').length, 1);
  assert.equal(events.filter((e) => e.event === 'api.request.success').length, 0);
});

test('emits lightweight quota.model.rpd-draining-fallback instead of quota.no-key-available when draining primary keys are busy', async () => {
  let now = Date.parse('2027-01-01T13:02:00Z');
  const events: Array<{ event: string; details: Record<string, unknown> }> = [];
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryStorage(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    random: () => 0,
    onEvent: (event, details) => {
      events.push({ event, details });
    },
  });

  coordinator.reportKeyFailure(
    'k1',
    PRIMARY_TTS_MODEL,
    classifyTtsApiError(429, { error: 'Requests per day exceeded', failureKind: 'RPD' }),
    now,
  );

  let releaseBusy!: () => void;
  const busyTask = coordinator.executeAcrossModels({
    keys: ['k1', 'k2'],
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_000,
    priority: 'playback',
    execute: async () =>
      new Promise<string>((resolve) => {
        releaseBusy = () => resolve('primary-ok');
      }),
  });

  for (let i = 0; i < 40 && !releaseBusy; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }

  const fallbackRes = await coordinator.executeAcrossModels({
    keys: ['k1', 'k2'],
    models: [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL],
    estimatedTokens: 1_000,
    priority: 'playback',
    execute: async (_key, model) => `ok-${model}`,
  });

  assert.equal(fallbackRes.model, FALLBACK_TTS_MODEL);
  assert.equal(events.some((e) => e.event === 'quota.model.rpd-draining-fallback'), true);
  assert.equal(events.some((e) => e.event === 'quota.no-key-available'), false);

  releaseBusy();
  await busyTask;
});

