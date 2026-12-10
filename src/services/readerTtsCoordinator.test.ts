import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FALLBACK_TTS_MODEL,
  PRIMARY_TTS_MODEL,
  TTS_RPM_LIMIT,
  TTS_RPM_WINDOW_MS,
  TTS_TPM_LIMIT,
  TtsApiCoordinator,
  classifyTtsApiError,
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
