import { extractBookMetadata, normalizeForComparison } from './fuzzyMatcher';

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

export interface EbookFileMatch {
  bookId: string;
  filePaths: string[];
}
