import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearStoredLogs,
  getStoredLogsText,
  getStoredLogsTextAsync,
  initDiagnosticLogger,
  isVerboseDebugEnabled,
  log,
  LOG_RETENTION_MS,
} from './logger';

function installMockLocalStorage() {
  const store = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    get length() {
      return store.size;
    },
  };
  return store;
}

test('records detailed debug and ttsDebug logs by default and respects explicit opt-out', () => {
  const store = installMockLocalStorage();
  clearStoredLogs();
  initDiagnosticLogger('1.1.80');

  assert.equal(isVerboseDebugEnabled(), true);
  log.debug('detailed-debug-line');
  log.ttsDebug('detailed.tts.debug', { requestId: 'r-1' });
  log.info('actionable-info-line');

  const defaultLogs = getStoredLogsText('1.1.80');
  assert.match(defaultLogs, /detailed-debug-line/);
  assert.match(defaultLogs, /detailed\.tts\.debug/);
  assert.match(defaultLogs, /actionable-info-line/);

  store.set('app_debug_verbose', '0');
  assert.equal(isVerboseDebugEnabled(), false);
  log.debug('muted-debug-line');
  log.ttsDebug('muted.tts.debug', { requestId: 'r-2' });

  const mutedLogs = getStoredLogsText('1.1.80');
  assert.doesNotMatch(mutedLogs, /muted-debug-line/);
  assert.doesNotMatch(mutedLogs, /muted\.tts\.debug/);

  clearStoredLogs();
});

test('resets logs cleanly when app version upgrades and records PreviousVersion', async () => {
  installMockLocalStorage();
  clearStoredLogs();

  initDiagnosticLogger('1.1.79');
  log.info('old-version-entry');
  const v79Logs = await getStoredLogsTextAsync('1.1.79');
  assert.match(v79Logs, /old-version-entry/);

  initDiagnosticLogger('1.1.80');
  log.info('new-version-entry');
  const v80Logs = await getStoredLogsTextAsync('1.1.80');
  assert.doesNotMatch(v80Logs, /old-version-entry/);
  assert.match(v80Logs, /new-version-entry/);
  assert.match(v80Logs, /^AppVersion: 1\.1\.80$/m);
  assert.match(v80Logs, /^PreviousVersion: 1\.1\.79$/m);
  assert.match(v80Logs, /\[VersionUpgrade\]/);

  clearStoredLogs();
});

test('protected lane keeps ERROR and WARN entries even when detail lane overflows', () => {
  installMockLocalStorage();
  clearStoredLogs();
  initDiagnosticLogger('1.1.80');

  log.error('[ReaderTTS] critical.error.marker', { status: 503 });
  log.warn('[AudioBook] important.warn.marker', { reason: 'timeout' });

  // Flood the detail lane beyond its ~1.2MB ceiling
  const largePayload = 'x'.repeat(3000);
  for (let i = 0; i < 450; i += 1) {
    log.info(`noise-entry-${i}`, largePayload);
  }

  const report = getStoredLogsText('1.1.80');
  assert.match(report, /critical\.error\.marker/);
  assert.match(report, /important\.warn\.marker/);
  assert.doesNotMatch(report, /noise-entry-0\s/);

  clearStoredLogs();
});

test('coalesces consecutive identical log lines and generates summary table with latency percentiles', () => {
  installMockLocalStorage();
  clearStoredLogs();
  initDiagnosticLogger('1.1.80');

  for (let i = 0; i < 5; i += 1) {
    log.tts('quota.waiting-for-slot', { reason: 'all_keys_in_flight' });
  }
  log.tts('pdf.ocr.request.success', { pageNumber: 1, durationMs: 2000 });
  log.tts('pdf.ocr.request.success', { pageNumber: 2, durationMs: 4000 });
  log.tts('pdf.ocr.request.success', { pageNumber: 3, durationMs: 12000 });
  log.error('[ReaderTTS] tts.api.http429', { status: 429, message: 'rate limit' });

  const report = getStoredLogsText('1.1.80');
  assert.match(report, /\[x5\]/);
  assert.match(report, /TÓM TẮT CHẨN ĐOÁN/);
  assert.match(report, /429=1/);
  assert.match(report, /OCR\s+\|.*n=3, avg=6000ms, p50=4000ms, p95=12000ms, max=12000ms/);
  assert.match(report, /LỖI & CẢNH BÁO GOM NHÓM/);

  clearStoredLogs();
});

test('expires entries older than 24 hours automatically', () => {
  installMockLocalStorage();
  clearStoredLogs();
  const originalNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  try {
    initDiagnosticLogger('1.1.80');
    log.info('ancient-log-line');

    fakeNow += LOG_RETENTION_MS + 10_000;
    log.info('fresh-log-line');

    const report = getStoredLogsText('1.1.80');
    assert.doesNotMatch(report, /ancient-log-line/);
    assert.match(report, /fresh-log-line/);
  } finally {
    Date.now = originalNow;
    clearStoredLogs();
  }
});

test('splits ActiveChatModel and ActiveTtsModel in diagnostic log header', () => {
  const store = installMockLocalStorage();
  clearStoredLogs();

  const defaultHeader = getStoredLogsText('1.1.21');
  assert.doesNotMatch(defaultHeader, /^ActiveModel:/m);
  assert.match(defaultHeader, /^ActiveChatModel: gemini-3\.5-flash-lite$/m);
  assert.match(
    defaultHeader,
    /^ActiveTtsModel: primary=gemini-3\.8-flash-tts, fallback=gemini-3\.8-flash-lite-tts$/m,
  );

  store.set('khosach_tts_prefer_fallback_model_v1', 'true');
  const fallbackHeader = getStoredLogsText('1.1.21');
  assert.match(
    fallbackHeader,
    /^ActiveTtsModel: primary=gemini-3\.8-flash-lite-tts, fallback=gemini-3\.8-flash-tts$/m,
  );

  clearStoredLogs();
});

test('redacts Z-Library session credentials and API keys from diagnostic logs', () => {
  installMockLocalStorage();
  clearStoredLogs();

  log.info('[ZLibrary] request headers', {
    remixUserId: 'private-user-id',
    remixUserKey: 'private-user-key',
    Cookie: 'remix_userid=private-cookie-id; remix_userkey=private-cookie-key',
    apiKey: 'AIzaSyTestFakeKeyValue1234567890abcdef',
  });
  log.info('[ZLibrary] raw response', 'remix_userkey=private-inline-key');

  const logs = getStoredLogsText();
  assert.doesNotMatch(
    logs,
    /private-user-id|private-user-key|private-cookie-id|private-cookie-key|private-inline-key|AIzaSyTestFakeKeyValue/,
  );
  assert.match(logs, /\[REDACTED\]/);

  clearStoredLogs();
});

test('high-volume burst logging preserves ERROR entries, redacts secrets, and completes quickly', () => {
  installMockLocalStorage();
  clearStoredLogs();
  initDiagnosticLogger('1.1.81');

  const start = Date.now();
  log.error('[Reader] burst.error.sentinel', { apiKey: 'AIzaSySecretBurstKey1234567890abcdef' });
  for (let i = 0; i < 3000; i += 1) {
    log.info('[Burst] tick', { i, durationMs: i % 50 });
  }
  const elapsedMs = Date.now() - start;

  assert.ok(elapsedMs < 3000, `Expected 3000 logs to finish quickly, took ${elapsedMs}ms`);
  const logs = getStoredLogsText('1.1.81');
  assert.match(logs, /burst\.error\.sentinel/);
  assert.doesNotMatch(logs, /AIzaSySecretBurstKey1234567890abcdef/);
  assert.match(logs, /\[REDACTED\]/);

  clearStoredLogs();
});

test('does not miscount false boolean flags as recitation, fallback, or 429 anomalies while still catching genuine ones', () => {
  installMockLocalStorage();
  clearStoredLogs();
  initDiagnosticLogger('1.1.88');

  log.tts('translation.chunk.success', { usedCopyrightRewrite: false, model: 'gemini-3.5-flash-lite' });
  log.debug('[ReaderProgress] load event=success found=false primary=false fallback=false durationMs=36');
  log.tts('api.request.failover', { rpmUsed: 1, tpmUsed: 2048, timeoutMs: 5000, usedFallback: false });

  const cleanReport = getStoredLogsText('1.1.88');
  assert.match(
    cleanReport,
    /Bất thường API\/Hệ thống: 429=0, 503=0, 400=0, timeout=0, recitation=0, no-slot=0, fallback=0/,
  );

  log.tts('translation.chunk.success', { usedCopyrightRewrite: true });
  log.tts('model.fallback.start', { model: 'gemini-3.8-flash-lite-tts' });

  const flaggedReport = getStoredLogsText('1.1.88');
  assert.match(
    flaggedReport,
    /Bất thường API\/Hệ thống: 429=0, 503=0, 400=0, timeout=0, recitation=1, no-slot=0, fallback=1/,
  );

  clearStoredLogs();
});

