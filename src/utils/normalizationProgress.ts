import { NORMALIZE_FIELD_KEYS, type BookRecord, type NormalizeFieldKey } from '../types';

export function getAiNormalizedFields(book: Pick<BookRecord, 'ai_normalized_fields'>): NormalizeFieldKey[] {
  if (!Array.isArray(book.ai_normalized_fields)) return [];
  return Array.from(new Set(book.ai_normalized_fields.filter(
    (field): field is NormalizeFieldKey =>
      typeof field === 'string' && NORMALIZE_FIELD_KEYS.includes(field as NormalizeFieldKey),
  )));
}

export function markAiFieldsComplete<T extends Pick<BookRecord, 'ai_normalized_fields' | 'is_ai_normalized'>>(
  book: T,
  fields: readonly NormalizeFieldKey[],
): T {
  return {
    ...book,
    ai_normalized_fields: Array.from(new Set([...getAiNormalizedFields(book), ...fields])),
    is_ai_normalized: true,
  };
}

export function isAiFieldComplete(
  book: Pick<BookRecord, 'ai_normalized_fields' | NormalizeFieldKey>,
  field: NormalizeFieldKey,
): boolean {
  if (!getAiNormalizedFields(book).includes(field)) return false;
  const value = book[field];
  if (typeof value !== 'string' || !value.trim()) return false;
  if (field === 'title' && value.trim().toLocaleUpperCase() === 'NONE') return false;
  return field !== 'category' || value.trim().toLocaleLowerCase() !== 'chung';
}

export function getMissingAiFields(
  book: Pick<BookRecord, 'ai_normalized_fields' | NormalizeFieldKey>,
  selectedFields: readonly NormalizeFieldKey[],
): NormalizeFieldKey[] {
  return selectedFields.filter((field) => !isAiFieldComplete(book, field));
}

export function groupBooksByMissingAiFields<T extends BookRecord>(
  books: readonly T[],
  selectedFields: readonly NormalizeFieldKey[],
): Array<{ fields: NormalizeFieldKey[]; books: T[] }> {
  const groups = new Map<string, { fields: NormalizeFieldKey[]; books: T[] }>();
  for (const book of books) {
    const fields = getMissingAiFields(book, selectedFields);
    if (fields.length === 0) continue;
    const key = fields.join(',');
    const group = groups.get(key) || { fields, books: [] };
    group.books.push(book);
    groups.set(key, group);
  }
  return Array.from(groups.values());
}

function hasRequiredFields(
  book: Pick<BookRecord, 'ai_normalized_fields' | NormalizeFieldKey>,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  return requiredFields.every((field) => isAiFieldComplete(book, field));
}

export function countAiProcessedBooks(
  books: readonly Pick<BookRecord, 'id' | 'is_ai_normalized' | 'ai_normalized_fields' | NormalizeFieldKey>[],
  requiredFields: readonly NormalizeFieldKey[],
  pendingReviewIds: ReadonlySet<string> = new Set(),
): number {
  return books.filter((book) =>
    !pendingReviewIds.has(book.id) &&
    hasRequiredFields(book, requiredFields),
  ).length;
}

export function isAiNormalizationComplete(
  book: Pick<BookRecord, 'is_ai_normalized' | 'ai_normalized_fields' | NormalizeFieldKey>,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  return hasRequiredFields(book, requiredFields);
}

export function isAiNormalizationCompleteForPair(
  book: Pick<BookRecord, 'is_ai_normalized' | 'ai_normalized_fields' | NormalizeFieldKey>,
  _pairedBook: Pick<BookRecord, 'is_ai_normalized'> | undefined,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  return isAiNormalizationComplete(book, requiredFields);
}
