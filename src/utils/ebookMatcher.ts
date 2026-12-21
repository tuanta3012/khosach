import { BookRecord } from '../types';
import { extractBookMetadata, normalizeForComparison, stringSimilarity } from './fuzzyMatcher';

const EBOOK_EXTENSIONS = new Set(['epub', 'pdf']);
const SOURCE_TAG_PATTERN = /[\[(][^)\]]*(?:z[\s._-]*library|1lib(?:\.sk)?|z[\s._-]*lib(?:\.sk)?)[^)\]]*[\])]/gi;
const BARE_SOURCE_TAG_PATTERN = /[_\s-](?:z[\s._-]*library(?:\.sk)?|1lib(?:\.sk)?|z[\s._-]*lib(?:\.sk)?)\b/gi;

export function isSupportedEbookFileName(fileName: string): boolean {
  const extension = fileName.split('.').pop()?.toLowerCase() || '';
  return EBOOK_EXTENSIONS.has(extension);
}

interface TitleVariant {
  text: string;
  baseTitle: string;
  volume: string | null;
  hasSeriesIndexMarker: boolean;
  isWholeFile: boolean;
}

function cleanEbookFileName(fileName: string): string {
  const baseName = fileName.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  const hadSourceTag = SOURCE_TAG_PATTERN.test(baseName) || BARE_SOURCE_TAG_PATTERN.test(baseName);
  SOURCE_TAG_PATTERN.lastIndex = 0;
  BARE_SOURCE_TAG_PATTERN.lastIndex = 0;

  let cleaned = baseName
    .replace(SOURCE_TAG_PATTERN, ' ')
    .replace(BARE_SOURCE_TAG_PATTERN, ' ')
    .replace(/\s*\[\s*nhl\s*\]/gi, ' ')
    .replace(/\s*[\[(]\s*(?:bản\s+)?dịch\s*[\])]/gi, ' ')
    .replace(/\s*[\[(]\s*bộ\s+\d+\s+tập\s*[\])]/gi, ' ')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (hadSourceTag) {
    cleaned = cleaned.replace(/\s*-\s*\d+\s*$/, '').trim();
  }
  return cleaned;
}

export interface ParsedEbookFilename {
  title: string;
  author?: string;
}

function looksLikeAuthorName(value: string): boolean {
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 5 || /\d/.test(value)) return false;
  const normalizedWords = words.map(normalizeForComparison);
  const excludedWords = new Set([
    'ban', 'bia', 'bo', 'cuon', 'dich', 'edition', 'nxb', 'phan', 'quyen', 'sach',
    'tap', 'tai', 'thuyet', 'truyen', 'vol', 'volume', 'year',
  ]);
  if (normalizedWords.some((word) => excludedWords.has(word))) return false;
  const capitalizedWords = words.filter((word) => /^\p{Lu}/u.test(word)).length;
  return capitalizedWords >= Math.ceil(words.length / 2);
}

export function parseEbookFilenameMetadata(fileName: string): ParsedEbookFilename {
  const cleaned = cleanEbookFileName(fileName);
  if (!cleaned) return { title: '' };

  const parts = cleaned.split(/\s+[-–—|]\s+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1) {
    const author = parts[parts.length - 1];
    const title = parts.slice(0, -1).join(' - ');
    if (title.split(/\s+/).length >= 2 && looksLikeAuthorName(author)) {
      return { title, author };
    }
  }

  const words = cleaned.split(/\s+/).filter(Boolean);
  for (let suffixLength = Math.min(4, words.length - 2); suffixLength >= 2; suffixLength--) {
    const author = words.slice(-suffixLength).join(' ');
    const title = words.slice(0, -suffixLength).join(' ');
    if (
      looksLikeAuthorName(author) &&
      extractBookMetadata(title).volume
    ) {
      return { title, author };
    }
  }

  return { title: cleaned };
}

function getFileTitleVariants(fileName: string): TitleVariant[] {
  const cleaned = cleanEbookFileName(fileName);
  const variants = [cleaned];
  const withoutTrailingNote = cleaned.replace(/\s*[\[(][^)\]]*[\])]\s*$/, '').trim();
  const trailingNoteVolume = withoutTrailingNote ? extractBookMetadata(withoutTrailingNote).volume : null;
  const fileVolume = extractBookMetadata(cleaned).volume || trailingNoteVolume;
  const hasSeriesIndexMarker = /(?:^|[\s(_])t\d{1,2}(?=$|[\s)._-])/i.test(cleaned);
  if (withoutTrailingNote && !extractBookMetadata(cleaned).volume) {
    variants.push(withoutTrailingNote);
  }

  const titleParts = cleaned.split(/\s+(?:-|–|—|\|)\s+/);
  for (let partCount = 1; partCount < titleParts.length; partCount++) {
    const titlePrefix = titleParts.slice(0, partCount).join(' ').trim();
    if (titlePrefix) variants.push(titlePrefix);
  }

  const uniqueVariants = new Map<string, string>();
  for (const variant of variants) {
    const text = normalizeForComparison(variant);
    if (text && !uniqueVariants.has(text)) uniqueVariants.set(text, variant);
  }

  return Array.from(uniqueVariants.entries()).map(([text, rawText]) => {
    const metadata = extractBookMetadata(rawText);
    const inferredMetadata = !metadata.volume && trailingNoteVolume
      ? extractBookMetadata(rawText.replace(/\s*[\[(][^)\]]*[\])]\s*$/, '').trim())
      : metadata;
    return {
      text,
      baseTitle: normalizeForComparison(inferredMetadata.cleanTitle),
      volume: metadata.volume || inferredMetadata.volume || fileVolume,
      hasSeriesIndexMarker,
      isWholeFile: rawText === cleaned,
    };
  });
}

export function getEbookFilenameTitleCandidates(fileName: string): string[] {
  const candidates = getFileTitleVariants(fileName).flatMap((variant) => {
    if (variant.volume) {
      return extractBookMetadata(variant.text).volume ? [variant.text] : [];
    }
    return [variant.text, variant.baseTitle];
  });
  return Array.from(new Set(candidates.filter(Boolean)));
}

function includesTitlePhrase(candidate: string, title: string): boolean {
  if (title.length < 6 && title.split(' ').length < 2) return false;
  return ` ${candidate} `.includes(` ${title} `);
}

function hasShortTrailingToken(candidate: string, title: string): boolean {
  const suffix = candidate.startsWith(`${title} `) ? candidate.slice(title.length).trim() : '';
  return title.length >= 12 && suffix.length > 0 && suffix.length <= 2 && !suffix.includes(' ');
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

function volumeIsCompatible(
  fileVariant: TitleVariant,
  bookBaseTitle: string,
  bookVolume: string | null
): boolean {
  if (fileVariant.volume && bookVolume) {
    return fileVariant.volume === bookVolume;
  }
  if (bookVolume && !fileVariant.volume) return false;
  if (!fileVariant.volume) return true;

  const sharedBaseTitle = fileVariant.baseTitle === bookBaseTitle;
  return (
    fileVariant.hasSeriesIndexMarker &&
    sharedBaseTitle &&
    bookBaseTitle.length >= 26 &&
    bookBaseTitle.split(' ').length >= 5
  );
}

function createBookMatcher(books: BookRecord[]): (fileName: string) => string | null {
  const candidates = books
    .map((book) => {
      const metadata = extractBookMetadata(book.title || '');
      return {
        book,
        title: normalizeForComparison(book.title || ''),
        baseTitle: normalizeForComparison(metadata.cleanTitle),
        volume: metadata.volume,
      };
    })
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
      for (const candidate of booksByInitial.get(variant.text[0]) || []) {
        possibleBooks.set(candidate.book.id, candidate);
      }

      const variantTokens = `${variant.text} ${variant.baseTitle}`.split(' ');
      for (const token of variantTokens) {
        for (const candidate of booksByToken.get(token) || []) {
          possibleBooks.set(candidate.book.id, candidate);
        }
      }

      for (const titleText of [variant.text, variant.baseTitle]) {
        const tolerance = Math.max(1, Math.ceil(titleText.length * 0.12));
        for (let length = titleText.length - tolerance; length <= titleText.length + tolerance; length++) {
          for (const candidate of booksByLength.get(length) || []) {
            possibleBooks.set(candidate.book.id, candidate);
          }
        }
      }
    }

    const ranked = Array.from(possibleBooks.values())
      .map(({ book, title, baseTitle, volume }) => {
        let score = 0;
        for (const variant of variants) {
          if (!volumeIsCompatible(variant, baseTitle, volume)) continue;

          if (variant.text === title) {
            score = Math.max(score, 1);
          } else if (!variant.isWholeFile && includesTitlePhrase(variant.text, title)) {
            score = Math.max(score, 0.98);
          } else if (variant.isWholeFile && hasShortTrailingToken(variant.text, title)) {
            score = Math.max(score, 0.92);
          } else if (
            !variant.isWholeFile &&
            Math.abs(title.length - variant.text.length) <= Math.max(2, Math.ceil(title.length * 0.12))
          ) {
            score = Math.max(score, titleSimilarity(title, variant.text));
          }

          if (variant.baseTitle && variant.baseTitle !== variant.text) {
            if (variant.baseTitle === baseTitle) {
              score = Math.max(score, 1);
            } else if (!variant.isWholeFile && includesTitlePhrase(variant.baseTitle, baseTitle)) {
              score = Math.max(score, 0.98);
            } else if (
              !variant.isWholeFile &&
              Math.abs(baseTitle.length - variant.baseTitle.length) <= Math.max(2, Math.ceil(baseTitle.length * 0.12))
            ) {
              score = Math.max(score, titleSimilarity(baseTitle, variant.baseTitle));
            }
          }
        }

        if (score >= 0.88 && variants.some((variant) => authorAppears(variant.text, book.author || ''))) {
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

export interface EbookFileMatch {
  bookId: string;
  filePaths: string[];
}

async function collectEbookFilePathsWithProgress(
  books: BookRecord[],
  fileNames: string[],
  onProgress: (completed: number, total: number) => void
): Promise<EbookFileMatch[]> {
  const matchFile = createBookMatcher(books);
  const filePathsByBookId = new Map<string, Set<string>>();
  onProgress(0, fileNames.length);

  for (let index = 0; index < fileNames.length; index++) {
    const bookId = matchFile(fileNames[index]);
    if (bookId) {
      const filePaths = filePathsByBookId.get(bookId) || new Set<string>();
      filePaths.add(fileNames[index]);
      filePathsByBookId.set(bookId, filePaths);
    }

    if ((index + 1) % 25 === 0 || index + 1 === fileNames.length) {
      onProgress(index + 1, fileNames.length);
    }
    if ((index + 1) % 5 === 0 && index + 1 < fileNames.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  return Array.from(filePathsByBookId.entries()).map(([bookId, filePaths]) => ({
    bookId,
    filePaths: Array.from(filePaths).sort((a, b) => {
      const priority = (path: string) => {
        const ext = path.split('.').pop()?.toLowerCase();
        return ext === 'epub' ? 0 : 1;
      };
      return priority(a) - priority(b);
    }),
  }));
}

export async function matchEbookFilesToBooksWithProgress(
  books: BookRecord[],
  fileNames: string[],
  onProgress: (completed: number, total: number) => void
): Promise<string[]> {
  const matches = await collectEbookFilePathsWithProgress(books, fileNames, onProgress);
  return matches.map((match) => match.bookId);
}

export async function matchEbookFilesToBookPathsWithProgress(
  books: BookRecord[],
  fileNames: string[],
  onProgress: (completed: number, total: number) => void
): Promise<EbookFileMatch[]> {
  return collectEbookFilePathsWithProgress(books, fileNames, onProgress);
}
