import test from 'node:test';
import assert from 'node:assert/strict';
import {
  disconnectLocalEbookLibrary,
  hasAttachedEbookLibrary,
  LOCAL_EBOOK_LIBRARY_CACHE_KEY,
} from './localEbookStorage';

test('disconnecting the ebook library clears active app state and fast cache but preserves the folder JSON catalog', () => {
  const values = new Map<string, string>([
    ['local_ebook_selection_v1', JSON.stringify({
      folderName: 'Library',
      fileNames: ['Book.epub'],
      folderUri: 'content://library',
    })],
    ['local_ebook_book_ids_v1', JSON.stringify(['ebook-1'])],
    ['local_ebook_file_paths_v1', JSON.stringify({ 'paper-1': ['Library/Book.epub'] })],
    ['local_ebook_last_scan_at_v1', '123'],
    ['ebook_library_web_v1', '{"books":[{"id":"ebook-1"}]}'],
    [LOCAL_EBOOK_LIBRARY_CACHE_KEY, JSON.stringify({ selectionKey: 'content://library', books: [{ id: 'ebook-1' }] })],
  ]);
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
    assert.equal(hasAttachedEbookLibrary(), true);
    assert.equal(hasAttachedEbookLibrary({ folderName: 'Library', fileNames: [], folderUri: 'content://library' }), true);
    assert.equal(hasAttachedEbookLibrary({ folderName: '', fileNames: [] }), false);

    disconnectLocalEbookLibrary();

    assert.equal(hasAttachedEbookLibrary(), false);
    assert.deepEqual(JSON.parse(values.get('local_ebook_selection_v1') || '{}'), {
      folderName: '',
      fileNames: [],
    });
    assert.deepEqual(JSON.parse(values.get('local_ebook_book_ids_v1') || 'null'), []);
    assert.deepEqual(JSON.parse(values.get('local_ebook_file_paths_v1') || 'null'), {});
    assert.equal(values.has('local_ebook_last_scan_at_v1'), false);
    assert.equal(values.has(LOCAL_EBOOK_LIBRARY_CACHE_KEY), false);
    assert.equal(values.get('ebook_library_web_v1'), '{"books":[{"id":"ebook-1"}]}');
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
});
