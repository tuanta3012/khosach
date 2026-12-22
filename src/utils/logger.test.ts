import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearStoredLogs,
  getStoredLogsText,
  isVerboseDebugEnabled,
  log,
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
  };
  return store;
}

test('gates debug and ttsDebug logs behind verbose flag in release mode', () => {
  const store = installMockLocalStorage();
  clearStoredLogs();

  assert.equal(isVerboseDebugEnabled(), false);
  log.debug('silent-debug-line');
  log.ttsDebug('silent.tts.debug', { requestId: 'r-1' });
  log.info('actionable-info-line');

  const releaseLogs = getStoredLogsText('1.1.7');
  assert.doesNotMatch(releaseLogs, /silent-debug-line/);
  assert.doesNotMatch(releaseLogs, /silent\.tts\.debug/);
  assert.match(releaseLogs, /actionable-info-line/);

  store.set('app_debug_verbose', '1');
  assert.equal(isVerboseDebugEnabled(), true);
  log.debug('enabled-debug-line');
  log.ttsDebug('enabled.tts.debug', { requestId: 'r-2' });

  const verboseLogs = getStoredLogsText('1.1.7');
  assert.match(verboseLogs, /enabled-debug-line/);
  assert.match(verboseLogs, /enabled\.tts\.debug/);

  clearStoredLogs();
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

test('redacts Z-Library session credentials from diagnostic logs', () => {
  installMockLocalStorage();
  clearStoredLogs();

  log.info('[ZLibrary] request headers', {
    remixUserId: 'private-user-id',
    remixUserKey: 'private-user-key',
    Cookie: 'remix_userid=private-cookie-id; remix_userkey=private-cookie-key',
  });
  log.info('[ZLibrary] raw response', 'remix_userkey=private-inline-key');

  const logs = getStoredLogsText();
  assert.doesNotMatch(logs, /private-user-id|private-user-key|private-cookie-id|private-cookie-key|private-inline-key/);
  assert.match(logs, /\[REDACTED\]/);

  clearStoredLogs();
});

