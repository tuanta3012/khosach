import { isChapterHeadingLine } from './textSanitizer';

export interface ReaderTextChunk {
  text: string;
  startOffset: number;
  endOffset: number;
}

export interface ReaderTextChunkOptions {
  respectChapterHeadings?: boolean;
  balanceToMinimumWords?: boolean;
}

export interface ChapterChunkInput {
  chapterIndex?: number;
  spineIndex?: number;
  title?: string;
  text: string;
}

export interface ChapterReaderTextChunk extends ReaderTextChunk {
  chapterIndex: number;
  chapterTitle?: string;
  chunkIndexInChapter: number;
  isChapterEnd: boolean;
}

export const READER_CHUNK_MIN_LENGTH = 5200;
export const READER_CHUNK_TARGET_LENGTH = 5800;
export const READER_CHUNK_MAX_LENGTH = 6400;
export const READER_CHUNK_MIN_WORDS = 800;
export const READER_CHUNK_TARGET_WORDS = 1100;
export const READER_CHUNK_MAX_WORDS = 1200;

function countWordsFrom(text: string, start: number): number {
  const words = /\S+/g;
  words.lastIndex = start;
  let wordCount = 0;
  let match: RegExpExecArray | null;
  while ((match = words.exec(text)) !== null) {
    if (/[\p{L}\p{N}]/u.test(match[0])) wordCount += 1;
  }
  return wordCount;
}

function findWordBoundary(
  text: string,
  start: number,
  wordLimit: number,
): { end: number; exceeded: boolean } {
  const words = /\S+/g;
  words.lastIndex = start;
  let wordCount = 0;
  let lastWordEnd = start;
  let match: RegExpExecArray | null;

  while ((match = words.exec(text)) !== null) {
    if (!/[\p{L}\p{N}]/u.test(match[0])) continue;
    wordCount += 1;
    if (wordCount > wordLimit) {
      return { end: lastWordEnd, exceeded: true };
    }
    lastWordEnd = words.lastIndex;
  }

  return { end: text.length, exceeded: false };
}

function countWordsBetween(text: string, start: number, end: number): number {
  const words = text.slice(start, end).match(/\S+/g) || [];
  return words.filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

function isCompleteSentenceEnd(text: string, index: number): boolean {
  const ch = text[index];
  const next = text[index + 1] ?? '';

  if (/[.!?\u2026]/.test(ch)) {
    if (!next || /\s/.test(next)) return true;
    if (/["”’»\)\]]/.test(next)) {
      let j = index + 2;
      while (j < text.length && /["”’»\)\]]/.test(text[j])) {
        j += 1;
      }
      return j >= text.length || /\s/.test(text[j]);
    }
    return false;
  }

  // Hỗ trợ ngoặc kép đóng đoạn hội thoại kết thúc câu
  if (ch === '”' && (index === text.length - 1 || next === '\n')) {
    return true;
  }

  return false;
}

function resolveSentenceBreakEnd(text: string, index: number): number {
  const ch = text[index];
  if (/[.!?\u2026]/.test(ch)) {
    let end = index + 1;
    while (end < text.length && /["”’»\)\]]/.test(text[end])) {
      end += 1;
    }
    return end;
  }
  return index + 1;
}

function isQuoteBalancedSlice(slice: string): boolean {
  let straightQuotes = 0;
  let curlyBalance = 0;
  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i];
    if (ch === '"') {
      straightQuotes += 1;
    } else if (ch === '“') {
      curlyBalance += 1;
    } else if (ch === '”') {
      curlyBalance = Math.max(0, curlyBalance - 1);
    }
  }
  return straightQuotes % 2 === 0 && curlyBalance === 0;
}

function findNextChapterHeadingBreak(text: string, start: number, maxEnd: number): number {
  let cursor = start;
  while (cursor < maxEnd) {
    const nlIndex = text.indexOf('\n', cursor);
    if (nlIndex < 0 || nlIndex >= maxEnd) break;

    let lineStart = nlIndex + 1;
    while (lineStart < maxEnd && (text[lineStart] === '\n' || text[lineStart] === ' ' || text[lineStart] === '\t')) {
      lineStart += 1;
    }
    if (lineStart >= maxEnd) break;

    const lineEndRaw = text.indexOf('\n', lineStart);
    const lineEnd = lineEndRaw >= 0 ? lineEndRaw : text.length;
    const line = text.slice(lineStart, lineEnd).trim();

    if (line && lineStart > start + 24 && isChapterHeadingLine(line)) {
      let breakPos = nlIndex;
      while (breakPos > start && /\s/.test(text[breakPos - 1])) {
        breakPos -= 1;
      }
      if (breakPos > start) {
        return breakPos;
      }
    }

    cursor = nlIndex + 1;
  }
  return -1;
}

function findSentenceBreakCandidate(
  text: string,
  start: number,
  minimumBreak: number,
  targetEnd: number,
  maxEnd: number,
  options: { requireParagraphEnd: boolean; requireBalancedQuotes: boolean },
): number {
  const accepts = (candidateEnd: number): boolean => {
    if (candidateEnd < minimumBreak || candidateEnd > maxEnd) return false;
    if (options.requireParagraphEnd) {
      const hasParagraphBreakAfter = candidateEnd >= text.length || text[candidateEnd] === '\n';
      if (!hasParagraphBreakAfter) return false;
    }
    if (options.requireBalancedQuotes) {
      if (!isQuoteBalancedSlice(text.slice(start, candidateEnd))) return false;
    }
    return true;
  };

  // 1. Ưu tiên lùi từ TARGET về MIN
  for (let index = Math.min(targetEnd - 1, text.length - 1); index >= start; index -= 1) {
    if (!isCompleteSentenceEnd(text, index)) continue;
    const candidateEnd = resolveSentenceBreakEnd(text, index);
    if (accepts(candidateEnd)) return candidateEnd;
  }

  // 2. Nếu chưa thấy trong [MIN .. TARGET], tiến từ TARGET đến trần MAX (6400)
  for (let index = Math.max(start, targetEnd); index < maxEnd; index += 1) {
    if (!isCompleteSentenceEnd(text, index)) continue;
    const candidateEnd = resolveSentenceBreakEnd(text, index);
    if (accepts(candidateEnd)) return candidateEnd;
  }

  return -1;
}

function chunkChapterTextBalanced(text: string): ReaderTextChunk[] | null {
  let firstStart = 0;
  while (firstStart < text.length && /\s/.test(text[firstStart])) firstStart += 1;
  if (firstStart >= text.length) return [];

  const totalWords = countWordsFrom(text, firstStart);
  const initialChunkCount = Math.max(
    1,
    Math.ceil(totalWords / READER_CHUNK_TARGET_WORDS),
    Math.ceil((text.length - firstStart) / READER_CHUNK_MAX_LENGTH),
  );
  const maximumChunkCount = Math.floor(totalWords / READER_CHUNK_MIN_WORDS);
  if (initialChunkCount > maximumChunkCount && totalWords > READER_CHUNK_MAX_WORDS) {
    return null;
  }

  for (
    let chunkCount = initialChunkCount;
    chunkCount <= Math.max(1, maximumChunkCount);
    chunkCount += 1
  ) {
    const result: ReaderTextChunk[] = [];
    let start = firstStart;
    let failed = false;

    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      while (start < text.length && /\s/.test(text[start])) start += 1;
      if (start >= text.length) {
        failed = true;
        break;
      }

      const chunksLeft = chunkCount - chunkIndex;
      const remainingWords = countWordsFrom(text, start);
      const remainingCharacters = text.length - start;
      let end = text.length;

      if (chunksLeft === 1) {
        if (
          remainingWords > READER_CHUNK_MAX_WORDS ||
          remainingCharacters > READER_CHUNK_MAX_LENGTH ||
          (chunkCount > 1 && remainingWords < READER_CHUNK_MIN_WORDS)
        ) {
          failed = true;
          break;
        }
      } else {
        const minWords = Math.max(
          READER_CHUNK_MIN_WORDS,
          remainingWords - (chunksLeft - 1) * READER_CHUNK_MAX_WORDS,
        );
        const maxWords = Math.min(
          READER_CHUNK_MAX_WORDS,
          remainingWords - (chunksLeft - 1) * READER_CHUNK_MIN_WORDS,
        );
        if (minWords > maxWords) {
          failed = true;
          break;
        }

        const minWordEnd = findWordBoundary(text, start, minWords).end;
        const maxWordEnd = findWordBoundary(text, start, maxWords).end;
        const minimumCharsToFitRemainder = Math.max(
          0,
          remainingCharacters - (chunksLeft - 1) * READER_CHUNK_MAX_LENGTH,
        );
        const minEnd = Math.max(minWordEnd, start + minimumCharsToFitRemainder);
        const maxEnd = Math.min(start + READER_CHUNK_MAX_LENGTH, maxWordEnd);
        if (minEnd > maxEnd) {
          failed = true;
          break;
        }

        const targetWords = Math.ceil(remainingWords / chunksLeft);
        const targetCharacters = Math.ceil(remainingCharacters / chunksLeft);
        let bestBalancedEnd = -1;
        let bestBalancedScore = Number.POSITIVE_INFINITY;
        let bestAnyEnd = -1;
        let bestAnyScore = Number.POSITIVE_INFINITY;

        for (let index = start; index < maxEnd; index += 1) {
          if (!isCompleteSentenceEnd(text, index)) continue;
          const candidateEnd = resolveSentenceBreakEnd(text, index);
          if (candidateEnd < minEnd || candidateEnd > maxEnd) continue;

          const candidateWords = countWordsBetween(text, start, candidateEnd);
          if (candidateWords < minWords || candidateWords > maxWords) continue;

          const score =
            Math.abs(candidateWords - targetWords) * 10 +
            Math.abs(candidateEnd - start - targetCharacters) / 10;
          if (score < bestAnyScore) {
            bestAnyEnd = candidateEnd;
            bestAnyScore = score;
          }
          if (
            isQuoteBalancedSlice(text.slice(start, candidateEnd)) &&
            score < bestBalancedScore
          ) {
            bestBalancedEnd = candidateEnd;
            bestBalancedScore = score;
          }
        }

        end = bestBalancedEnd > 0 ? bestBalancedEnd : bestAnyEnd;
        if (end < 0) {
          const targetEnd = Math.min(
            maxEnd,
            findWordBoundary(text, start, targetWords).end,
          );
          let bestWordEnd = -1;
          let bestWordScore = Number.POSITIVE_INFINITY;
          for (let index = minEnd; index <= targetEnd; index += 1) {
            if (index < text.length && !/\s/.test(text[index])) continue;
            const candidateWords = countWordsBetween(text, start, index);
            if (candidateWords < minWords || candidateWords > maxWords) continue;
            const score =
              Math.abs(candidateWords - targetWords) * 10 +
              Math.abs(index - start - targetCharacters) / 10;
            if (score < bestWordScore) {
              bestWordEnd = index;
              bestWordScore = score;
            }
          }
          end = bestWordEnd;
        }

        if (end < minEnd || end > maxEnd) {
          failed = true;
          break;
        }
      }

      while (end > start && /\s/.test(text[end - 1])) end -= 1;
      const chunkText = text.slice(start, end);
      const chunkWords = countWordsBetween(text, start, end);
      if (
        !chunkText.trim() ||
        chunkWords > READER_CHUNK_MAX_WORDS ||
        chunkText.length > READER_CHUNK_MAX_LENGTH ||
        (chunkCount > 1 && chunkWords < READER_CHUNK_MIN_WORDS)
      ) {
        failed = true;
        break;
      }
      result.push({ text: chunkText, startOffset: start, endOffset: end });
      start = end;
    }

    while (start < text.length && /\s/.test(text[start])) start += 1;
    if (!failed && start >= text.length && result.length === chunkCount) {
      return result;
    }
  }

  return null;
}

/**
 * Chia văn bản sạch, nhắm 1.100 từ, giữ tối thiểu 800 từ khi đủ nội dung và giới hạn 1.200 từ/6.400 ký tự,
 * ngắt theo ranh giới chương và câu hoàn chỉnh, đồng thời giữ cấu trúc hội thoại.
 */
export function chunkReaderText(
  text: string,
  startOffset = 0,
  options: ReaderTextChunkOptions = {},
): ReaderTextChunk[] {
  if (options.balanceToMinimumWords) {
    const balancedChunks = chunkChapterTextBalanced(text);
    if (balancedChunks) return balancedChunks;
  }

  const chunks: ReaderTextChunk[] = [];
  let start = Math.max(0, Math.min(text.length, Math.floor(startOffset)));

  while (start < text.length) {
    while (start < text.length && /\s/.test(text[start])) start += 1;
    if (start >= text.length) break;

    const minWordBoundary = findWordBoundary(text, start, READER_CHUNK_MIN_WORDS);
    const targetWordBoundary = findWordBoundary(text, start, READER_CHUNK_TARGET_WORDS);
    const maxWordBoundary = findWordBoundary(text, start, READER_CHUNK_MAX_WORDS);
    const maxEnd = Math.min(start + READER_CHUNK_MAX_LENGTH, maxWordBoundary.end);
    const chapterBreak =
      options.respectChapterHeadings === false
        ? -1
        : findNextChapterHeadingBreak(text, start, maxEnd);

    let end: number;
    if (chapterBreak > start) {
      // Bắt buộc đóng gói chunk tại điểm kết thúc chương hiện tại trước khi sang chương kế tiếp
      end = chapterBreak;
    } else if (text.length - start <= READER_CHUNK_MAX_LENGTH && !maxWordBoundary.exceeded) {
      end = text.length;
    } else {
      const targetEnd = Math.min(
        start + READER_CHUNK_TARGET_LENGTH,
        targetWordBoundary.end,
        maxEnd,
      );
      const minimumBreak = Math.min(
        start + READER_CHUNK_MIN_LENGTH,
        minWordBoundary.end,
        maxEnd,
      );

      let chosen = findSentenceBreakCandidate(text, start, minimumBreak, targetEnd, maxEnd, {
        requireParagraphEnd: true,
        requireBalancedQuotes: true,
      });

      if (chosen < 0) {
        chosen = findSentenceBreakCandidate(text, start, minimumBreak, targetEnd, maxEnd, {
          requireParagraphEnd: false,
          requireBalancedQuotes: true,
        });
      }

      if (chosen < 0) {
        chosen = findSentenceBreakCandidate(text, start, minimumBreak, targetEnd, maxEnd, {
          requireParagraphEnd: false,
          requireBalancedQuotes: false,
        });
      }

      if (chosen >= minimumBreak) {
        end = chosen;
      } else {
        // Fallback: ngắt tại dấu xuống dòng (giữ trọn câu thoại/đoạn), rồi mới tới dấu phẩy/chấm phẩy hoặc khoảng trắng
        let lineBreak = -1;
        for (let index = Math.min(targetEnd, maxEnd - 1); index >= minimumBreak; index -= 1) {
          if (text[index] === '\n') {
            lineBreak = index;
            break;
          }
        }
        if (lineBreak >= minimumBreak) {
          end = lineBreak;
        } else {
          let clauseOrWordBreak = -1;
          for (let index = Math.min(targetEnd, maxEnd - 1); index >= minimumBreak; index -= 1) {
            if (/[,;:]/.test(text[index]) && /\s/.test(text[index + 1] || ' ')) {
              clauseOrWordBreak = index + 1;
              break;
            }
          }
          if (clauseOrWordBreak < minimumBreak) {
            for (let index = Math.min(targetEnd, maxEnd - 1); index >= minimumBreak; index -= 1) {
              if (/\s/.test(text[index])) {
                clauseOrWordBreak = index;
                break;
              }
            }
          }
          end = clauseOrWordBreak >= minimumBreak ? clauseOrWordBreak : maxEnd;
        }
      }
    }

    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    const chunkText = text.slice(start, end);
    if (chunkText.trim()) {
      chunks.push({
        text: chunkText,
        startOffset: start,
        endOffset: end,
      });
    }
    start = end;
    while (start < text.length && /\s/.test(text[start])) start += 1;
  }

  return chunks;
}

/**
 * Đóng gói chunk theo ranh giới Chương/Hồi:
 * mỗi chương được gom độc lập để luôn kết thúc chunk đúng cuối chương và mở chương mới ở chunk mới.
 */
export function chunkEpubChapters(
  chapters: ChapterChunkInput[],
): ChapterReaderTextChunk[] {
  const result: ChapterReaderTextChunk[] = [];
  for (let i = 0; i < chapters.length; i += 1) {
    const chapter = chapters[i];
    const chapterIndex = chapter.chapterIndex ?? i;
    const chapterChunks = chunkReaderText(chapter.text, 0, {
      balanceToMinimumWords: true,
      respectChapterHeadings: false,
    });
    for (let c = 0; c < chapterChunks.length; c += 1) {
      result.push({
        ...chapterChunks[c],
        chapterIndex,
        ...(chapter.title ? { chapterTitle: chapter.title } : {}),
        chunkIndexInChapter: c,
        isChapterEnd: c === chapterChunks.length - 1,
      });
    }
  }
  return result;
}

export const TextChunker = {
  READER_CHUNK_MIN_LENGTH,
  READER_CHUNK_TARGET_LENGTH,
  READER_CHUNK_MAX_LENGTH,
  READER_CHUNK_MIN_WORDS,
  READER_CHUNK_TARGET_WORDS,
  READER_CHUNK_MAX_WORDS,
  chunkReaderText,
  chunkEpubChapters,
};
