import assert from 'node:assert/strict';
import test from 'node:test';
import type { BookRecord } from '../types';
import {
  arePaperBookFieldsEquivalent,
  arePaperBookListsEquivalent,
  isExplicitDeletionOfRemoteBooks,
  shouldRejectEmptyDriveSnapshot,
} from './driveSyncSafety';

function makePaperBook(overrides: Partial<BookRecord> = {}): BookRecord {
  return {
    id: 'book-1',
    title: 'Dế mèn phiêu lưu ký',
    author: 'Tô Hoài',
    category: 'Văn học',
    publisher: 'NXB Kim Đồng',
    summary: 'Tóm tắt ngắn gọn',
    cover_url: 'https://example.test/cover.jpg',
    is_ai_normalized: true,
    ai_normalized_fields: ['title', 'author'],
    updated_at: 1000,
    ...overrides,
  };
}

test('protects a previously synced library when Drive returns no books', () => {
  assert.equal(shouldRejectEmptyDriveSnapshot({
    remoteBookCount: 0,
    localBookCount: 0,
    previouslySynced: true,
    pendingMutations: [],
    restoreRequired: false,
  }), true);
});

test('allows an intentionally empty new spreadsheet', () => {
  assert.equal(shouldRejectEmptyDriveSnapshot({
    remoteBookCount: 0,
    localBookCount: 3,
    previouslySynced: false,
    pendingMutations: [],
    restoreRequired: false,
  }), false);
});

test('allows an explicit deletion of every local book', () => {
  assert.equal(shouldRejectEmptyDriveSnapshot({
    remoteBookCount: 0,
    localBookCount: 0,
    previouslySynced: true,
    pendingMutations: [{ type: 'DELETE' }, { type: 'DELETE' }],
    restoreRequired: false,
  }), false);
});

test('protects a pending master restore even when local books were cleared', () => {
  assert.equal(shouldRejectEmptyDriveSnapshot({
    remoteBookCount: 0,
    localBookCount: 0,
    previouslySynced: true,
    pendingMutations: [],
    restoreRequired: true,
  }), true);
});

test('allows an empty Drive write only when every remote book has an explicit delete', () => {
  assert.equal(isExplicitDeletionOfRemoteBooks(
    ['book-1', 'book-2'],
    [{ type: 'DELETE', bookId: 'book-1' }, { type: 'DELETE', bookId: 'book-2' }],
  ), true);
  assert.equal(isExplicitDeletionOfRemoteBooks(
    ['book-1', 'book-2'],
    [{ type: 'DELETE', bookId: 'book-1' }],
  ), false);
  assert.equal(isExplicitDeletionOfRemoteBooks(
    ['book-1'],
    [{ type: 'UPDATE', bookId: 'book-1' }],
  ), false);
});

test('treats paper books with identical semantic metadata and different timestamps or ai_normalized_fields ordering as equivalent', () => {
  const local = makePaperBook({
    updated_at: 1000,
    ai_normalized_fields: ['title', 'author', 'title'],
  });
  const remote = makePaperBook({
    title: ' Dế mèn phiêu lưu ký ',
    updated_at: 999999,
    ai_normalized_fields: ['author', 'title'],
  });

  assert.equal(arePaperBookFieldsEquivalent(local, remote), true);
  assert.equal(
    arePaperBookListsEquivalent(
      [local, makePaperBook({ id: 'book-2', title: 'Số đỏ' })],
      [makePaperBook({ id: 'book-2', title: 'Số đỏ', updated_at: 555 }), remote],
    ),
    true,
  );
});

test('detects real semantic changes across paper book lists', () => {
  const base = makePaperBook();
  assert.equal(
    arePaperBookFieldsEquivalent(base, makePaperBook({ summary: 'Bản tóm tắt đã sửa' })),
    false,
  );
  assert.equal(
    arePaperBookFieldsEquivalent(base, makePaperBook({ is_ai_normalized: false })),
    false,
  );
  assert.equal(
    arePaperBookListsEquivalent([base], [base, makePaperBook({ id: 'book-2' })]),
    false,
  );
});
