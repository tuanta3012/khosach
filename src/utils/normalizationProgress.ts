import type { BookRecord, NormalizeFieldKey } from '../types';

function hasRequiredFields(
  book: Pick<BookRecord, NormalizeFieldKey>,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  return requiredFields.every((field) => {
    const value = book[field];
    if (typeof value !== 'string' || !value.trim()) return false;
    if (field === 'title' && value.trim().toLocaleUpperCase() === 'NONE') return false;
    return field !== 'category' || value.trim().toLocaleLowerCase() !== 'chung';
  });
}

export function countAiProcessedBooks(
  books: readonly Pick<BookRecord, 'id' | 'is_ai_normalized' | NormalizeFieldKey>[],
  requiredFields: readonly NormalizeFieldKey[],
  pendingReviewIds: ReadonlySet<string> = new Set(),
  processedIds: ReadonlySet<string> = new Set(),
): number {
  return books.filter((book) =>
    (book.is_ai_normalized || processedIds.has(book.id)) &&
    !pendingReviewIds.has(book.id) &&
    hasRequiredFields(book, requiredFields),
  ).length;
}

export function isAiNormalizationComplete(
  book: Pick<BookRecord, 'is_ai_normalized' | NormalizeFieldKey>,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  return Boolean(book.is_ai_normalized) && hasRequiredFields(book, requiredFields);
}

export function isAiNormalizationCompleteForPair(
  book: Pick<BookRecord, 'is_ai_normalized' | NormalizeFieldKey>,
  _pairedBook: Pick<BookRecord, 'is_ai_normalized'> | undefined,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  return isAiNormalizationComplete(book, requiredFields);
}
