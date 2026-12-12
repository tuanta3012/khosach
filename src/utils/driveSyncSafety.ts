import type { BookRecord } from '../types';
import type { BookMutation } from './localBooksStorage';

function normalizeAiFieldsSignature(book: Pick<BookRecord, 'ai_normalized_fields'>): string {
  return Array.from(new Set(book.ai_normalized_fields || [])).sort().join(',');
}

export function arePaperBookFieldsEquivalent(left: BookRecord, right: BookRecord): boolean {
  return (
    (left.title || '').trim() === (right.title || '').trim() &&
    (left.author || '').trim() === (right.author || '').trim() &&
    (left.category || '').trim() === (right.category || '').trim() &&
    (left.publisher || '').trim() === (right.publisher || '').trim() &&
    (left.summary || '').trim() === (right.summary || '').trim() &&
    (left.cover_url || '').trim() === (right.cover_url || '').trim() &&
    normalizeAiFieldsSignature(left) === normalizeAiFieldsSignature(right) &&
    Boolean(left.is_ai_normalized) === Boolean(right.is_ai_normalized)
  );
}

export function arePaperBookListsEquivalent(
  left: readonly BookRecord[],
  right: readonly BookRecord[],
): boolean {
  if (left.length !== right.length) return false;
  const rightById = new Map(right.map((book) => [book.id, book]));
  for (const leftBook of left) {
    const rightBook = rightById.get(leftBook.id);
    if (!rightBook || !arePaperBookFieldsEquivalent(leftBook, rightBook)) {
      return false;
    }
  }
  return true;
}

export function shouldRejectEmptyDriveSnapshot({
  remoteBookCount,
  localBookCount,
  previouslySynced,
  pendingMutations,
  restoreRequired,
}: {
  remoteBookCount: number;
  localBookCount: number;
  previouslySynced: boolean;
  pendingMutations: readonly Pick<BookMutation, 'type'>[];
  restoreRequired: boolean;
}): boolean {
  if (remoteBookCount !== 0 || !previouslySynced) return false;

  const isExplicitDeleteAll =
    localBookCount === 0 &&
    !restoreRequired &&
    pendingMutations.length > 0 &&
    pendingMutations.every((mutation) => mutation.type === 'DELETE');

  return !isExplicitDeleteAll;
}

export function isExplicitDeletionOfRemoteBooks(
  remoteBookIds: readonly string[],
  pendingMutations: readonly Pick<BookMutation, 'type' | 'bookId'>[],
): boolean {
  if (remoteBookIds.length === 0 || pendingMutations.length === 0) return false;
  if (!pendingMutations.every((mutation) => mutation.type === 'DELETE')) return false;

  const deletedBookIds = new Set(pendingMutations.map((mutation) => mutation.bookId));
  return remoteBookIds.every((bookId) => deletedBookIds.has(bookId));
}
