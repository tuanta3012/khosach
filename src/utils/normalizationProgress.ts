import type { BookRecord, NormalizeFieldKey } from '../types';

export function isAiNormalizationComplete(
  book: Pick<BookRecord, 'is_ai_normalized' | NormalizeFieldKey>,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  if (!book.is_ai_normalized) return false;
  if (requiredFields.includes('title') && !book.title?.trim()) return false;
  if (requiredFields.includes('author') && !book.author?.trim()) return false;
  if (requiredFields.includes('publisher') && !book.publisher?.trim()) return false;
  if (requiredFields.includes('summary') && !book.summary?.trim()) return false;
  if (requiredFields.includes('cover_url') && !book.cover_url?.trim()) return false;
  if (
    requiredFields.includes('category') &&
    (!book.category?.trim() || book.category.trim() === 'Chung')
  ) return false;
  return true;
}

export function isAiNormalizationCompleteForPair(
  book: Pick<BookRecord, 'is_ai_normalized' | NormalizeFieldKey>,
  pairedBook: Pick<BookRecord, 'is_ai_normalized'> | undefined,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  if (book.is_ai_normalized && pairedBook?.is_ai_normalized) return true;
  return isAiNormalizationComplete(book, requiredFields);
}
