import type { BookRecord, EbookRecord } from '../types';

export function shuffleBookIds(
  ids: readonly string[],
  random: () => number = Math.random,
  previousOrder: readonly string[] = [],
): string[] {
  const shuffled = [...ids];
  for (let index = shuffled.length - 1; index > 0; index--) {
    const randomIndex = Math.min(index, Math.max(0, Math.floor(random() * (index + 1))));
    [shuffled[index], shuffled[randomIndex]] = [shuffled[randomIndex], shuffled[index]];
  }

  if (
    shuffled.length > 1 &&
    shuffled.length === previousOrder.length &&
    shuffled.every((id, index) => id === previousOrder[index])
  ) {
    [shuffled[0], shuffled[1]] = [shuffled[1], shuffled[0]];
  }
  return shuffled;
}

function isEbookRecord(book: BookRecord): book is EbookRecord {
  return 'filePath' in book && 'format' in book && book.format === 'epub';
}

function getRecentTimestamp(
  book: BookRecord,
  ebookLastOpenedAt: Readonly<Record<string, number>>,
): number {
  if (isEbookRecord(book)) return ebookLastOpenedAt[book.id] || 0;
  if (typeof book.updated_at === 'number' && book.updated_at > 0) return book.updated_at;
  if (typeof book.created_at === 'number' && book.created_at > 0) return book.created_at;
  return 0;
}

export function compareBooksByRecent(
  left: BookRecord,
  right: BookRecord,
  ebookLastOpenedAt: Readonly<Record<string, number>>,
): number {
  const timestampDifference =
    getRecentTimestamp(right, ebookLastOpenedAt) -
    getRecentTimestamp(left, ebookLastOpenedAt);
  if (timestampDifference !== 0) return timestampDifference;
  return (left.title || '').localeCompare(right.title || '', 'vi', { sensitivity: 'base' });
}
