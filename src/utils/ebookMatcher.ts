import { BookRecord } from '../types';
import { normalizeForComparison, stringSimilarity } from './fuzzyMatcher';

const EBOOK_EXTENSIONS = new Set(['epub', 'pdf', 'mobi', 'azw', 'azw3', 'fb2', 'txt', 'djvu', 'cbz', 'cbr']);

export function isSupportedEbookFileName(fileName: string): boolean {
  const extension = fileName.split('.').pop()?.toLowerCase() || '';
  return EBOOK_EXTENSIONS.has(extension);
}

function getFileTitleVariants(fileName: string): string[] {
  const baseName = fileName.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  const variants = [baseName.replace(/[_]+/g, ' ')];

  for (const part of baseName.split(/\s+(?:-|–|—|\|)\s+/)) {
    if (part.trim()) variants.push(part.replace(/[_]+/g, ' '));
  }

  return Array.from(new Set(variants.map(normalizeForComparison).filter(Boolean)));
}

function includesTitlePhrase(candidate: string, title: string): boolean {
  if (title.length < 6 && title.split(' ').length < 2) return false;
  return ` ${candidate} `.includes(` ${title} `);
}

function authorAppears(candidate: string, author: string): boolean {
  const normalizedAuthor = normalizeForComparison(author);
  return normalizedAuthor.length >= 4 && ` ${candidate} `.includes(` ${normalizedAuthor} `);
}

function titleSimilarity(title: string, candidate: string): number {
  const similarity = stringSimilarity(title, candidate);
  if (title.length !== candidate.length || title.length < 2) return similarity;

  const mismatches: number[] = [];
  for (let index = 0; index < title.length; index++) {
    if (title[index] !== candidate[index]) mismatches.push(index);
    if (mismatches.length > 2) return similarity;
  }

  if (
    mismatches.length === 2 &&
    mismatches[1] === mismatches[0] + 1 &&
    title[mismatches[0]] === candidate[mismatches[1]] &&
    title[mismatches[1]] === candidate[mismatches[0]]
  ) {
    return Math.max(similarity, 1 - 1 / title.length);
  }
  return similarity;
}

function createBookMatcher(books: BookRecord[]): (fileName: string) => string | null {
  const candidates = books
    .map((book) => ({ book, title: normalizeForComparison(book.title || '') }))
    .filter((candidate) => candidate.title);
  const booksByInitial = new Map<string, typeof candidates>();
  const booksByToken = new Map<string, typeof candidates>();
  const booksByLength = new Map<number, typeof candidates>();

  for (const candidate of candidates) {
    const initial = candidate.title[0];
    const initialBucket = booksByInitial.get(initial) || [];
    initialBucket.push(candidate);
    booksByInitial.set(initial, initialBucket);

    const lengthBucket = booksByLength.get(candidate.title.length) || [];
    lengthBucket.push(candidate);
    booksByLength.set(candidate.title.length, lengthBucket);

    for (const token of new Set(candidate.title.split(' ').filter((word) => word.length >= 3))) {
      const tokenBucket = booksByToken.get(token) || [];
      tokenBucket.push(candidate);
      booksByToken.set(token, tokenBucket);
    }
  }

  return (fileName: string): string | null => {
    if (!isSupportedEbookFileName(fileName)) return null;

    const variants = getFileTitleVariants(fileName);
    if (variants.length === 0) return null;

    const possibleBooks = new Map<string, (typeof candidates)[number]>();
    for (const variant of variants) {
      for (const candidate of booksByInitial.get(variant[0]) || []) {
        possibleBooks.set(candidate.book.id, candidate);
      }

      const variantTokens = variant.split(' ');
      for (const token of variantTokens) {
        for (const candidate of booksByToken.get(token) || []) {
          possibleBooks.set(candidate.book.id, candidate);
        }
      }

      if (variantTokens.length === 1) {
        const tolerance = Math.max(1, Math.ceil(variant.length * 0.12));
        for (let length = variant.length - tolerance; length <= variant.length + tolerance; length++) {
          for (const candidate of booksByLength.get(length) || []) {
            possibleBooks.set(candidate.book.id, candidate);
          }
        }
      }
    }

    const ranked = Array.from(possibleBooks.values())
      .map(({ book, title }) => {
        let score = 0;
        for (const variant of variants) {
          if (variant === title) {
            score = Math.max(score, 1);
          } else if (includesTitlePhrase(variant, title)) {
            score = Math.max(score, 0.98);
          } else if (Math.abs(title.length - variant.length) <= Math.max(2, Math.ceil(title.length * 0.12))) {
            score = Math.max(score, titleSimilarity(title, variant));
          }
        }

        if (score >= 0.88 && variants.some((variant) => authorAppears(variant, book.author || ''))) {
          score += 0.08;
        }
        return { id: book.id, score };
      })
      .sort((a, b) => b.score - a.score);

    const best = ranked[0];
    const runnerUp = ranked[1];
    if (
      best &&
      best.score >= 0.88 &&
      (!runnerUp || best.score - runnerUp.score >= 0.06)
    ) {
      return best.id;
    }
    return null;
  };
}

export function matchEbookFilesToBooks(books: BookRecord[], fileNames: string[]): string[] {
  const matchFile = createBookMatcher(books);
  const matchedIds = new Set<string>();
  for (const fileName of fileNames) {
    const bookId = matchFile(fileName);
    if (bookId) matchedIds.add(bookId);
  }
  return Array.from(matchedIds);
}

export async function matchEbookFilesToBooksWithProgress(
  books: BookRecord[],
  fileNames: string[],
  onProgress: (completed: number, total: number) => void
): Promise<string[]> {
  const matchFile = createBookMatcher(books);
  const matchedIds = new Set<string>();
  onProgress(0, fileNames.length);

  for (let index = 0; index < fileNames.length; index++) {
    const bookId = matchFile(fileNames[index]);
    if (bookId) matchedIds.add(bookId);

    if ((index + 1) % 10 === 0 || index + 1 === fileNames.length) {
      onProgress(index + 1, fileNames.length);
      if (index + 1 < fileNames.length) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  }

  return Array.from(matchedIds);
}
