import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getStorageItem,
  isQuotaExceededError,
  readStorageJson,
  removeStorageItem,
  setStorageItem,
  writeStorageJson,
} from './safeStorage';

test('safeStorage reads, writes, validates JSON, and removes items cleanly', () => {
  const key = '__safe_storage_test_key__';
  removeStorageItem(key);
  assert.equal(getStorageItem(key), null);

  assert.equal(setStorageItem(key, 'hello'), true);
  assert.equal(getStorageItem(key), 'hello');

  assert.equal(writeStorageJson(key, { count: 3, ok: true }), true);
  const parsed = readStorageJson(
    key,
    { count: 0, ok: false },
    (v): v is { count: number; ok: boolean } =>
      Boolean(v && typeof v === 'object' && typeof (v as { count?: unknown }).count === 'number'),
  );
  assert.deepEqual(parsed, { count: 3, ok: true });

  setStorageItem(key, '{bad json');
  assert.deepEqual(readStorageJson(key, { count: 9 }), { count: 9 });

  setStorageItem(key, '"not-an-object"');
  const fallback = readStorageJson(
    key,
    { count: 7 },
    (v): v is { count: number } => Boolean(v && typeof v === 'object' && 'count' in v),
  );
  assert.deepEqual(fallback, { count: 7 });

  assert.equal(removeStorageItem(key), true);
  assert.equal(getStorageItem(key), null);
});

test('isQuotaExceededError recognizes standard browser quota errors', () => {
  assert.equal(isQuotaExceededError({ name: 'QuotaExceededError' }), true);
  assert.equal(isQuotaExceededError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' }), true);
  assert.equal(isQuotaExceededError({ code: 22 }), true);
  assert.equal(isQuotaExceededError(new Error('network error')), false);
  assert.equal(isQuotaExceededError(null), false);
});
