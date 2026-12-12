import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_NORMALIZE_FIELDS } from '../types';
import {
  loadLocalSettings,
  sanitizeBookRecord,
  saveLocalSettings,
  SETTINGS_STORAGE_KEY,
} from './localBooksStorage';

function withLocalStorage(values: Map<string, string>, run: () => void): void {
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });

  try {
    run();
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
}

test('ebook normalization fields default to all fields for older saved settings', () => {
  const values = new Map([
    [SETTINGS_STORAGE_KEY, JSON.stringify({ normalizeFields: ['title', 'author'] })],
  ]);

  withLocalStorage(values, () => {
    const settings = loadLocalSettings();
    assert.deepEqual(settings.normalizeFields, ['title', 'author']);
    assert.deepEqual(settings.normalizeEbookFields, DEFAULT_NORMALIZE_FIELDS);
  });
});

test('paper and ebook normalization field selections persist independently', () => {
  const values = new Map<string, string>();

  withLocalStorage(values, () => {
    const settings = loadLocalSettings();
    saveLocalSettings({
      ...settings,
      normalizeFields: ['title', 'author'],
      normalizeEbookFields: ['publisher', 'cover_url'],
    });

    test('paper-book sanitization preserves field-level AI completion markers', () => {
      const saved = sanitizeBookRecord({
        id: 'paper-ai-fields',
        title: 'Title',
        author: 'Author',
        is_ai_normalized: true,
        ai_normalized_fields: ['title', 'author'],
      });

      assert.deepEqual(saved.ai_normalized_fields, ['title', 'author']);
    });

    const savedSettings = loadLocalSettings();
    assert.deepEqual(savedSettings.normalizeFields, ['title', 'author']);
    assert.deepEqual(savedSettings.normalizeEbookFields, ['publisher', 'cover_url']);
  });
});
