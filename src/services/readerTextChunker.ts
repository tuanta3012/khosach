import { hasSpeakableCharacters, isChapterHeadingLine } from './textSanitizer';

export interface ReaderTextChunk {
  text: string;
  startOffset: number;
  endOffset: number;
}

export interface ReaderTextChunkOptions {
  respectChapterHeadings?: boolean;
  minLength?: number;
  targetLength?: number;
  maxLength?: number;
  minWords?: number;
  targetWords?: number;
  maxWords?: number;
}

export interface ChapterChunkInput {
  chapterIndex?: number;
  spineIndex?: number;
  title?: string;
  text: string;
}

export interface ChapterReaderTextChunk extends ReaderTextChunk {
  chapterIndex: number;
  spineIndex: number;
  chapterTitle?: string;
  chunkIndexInChapter: number;
  isChapterEnd: boolean;
  sourceSpans: ChapterChunkSourceSpan[];
}

export interface ChapterChunkSourceSpan {
  chapterIndex: number;
  spineIndex: number;
  chapterTitle?: string;
  sourceStart: number;
  sourceEnd: number;
  chunkStart: number;
  chunkEnd: number;
  chapterTextLength: number;
}

export const READER_CHUNK_MIN_LENGTH = 6600;
export const READER_CHUNK_TARGET_LENGTH = 8000;
export const READER_CHUNK_MAX_LENGTH = 24000;
export const READER_CHUNK_MIN_WORDS = 1100;
export const READER_CHUNK_TARGET_WORDS = 1200;
export const READER_CHUNK_MAX_WORDS = 1300;

const CJK_SCRIPT_CHAR_REGEX = /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const WORD_UNIT_REGEX =
  /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]|[^\s\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]+/g;

function createWordUnitRegex(): RegExp {
  return new RegExp(WORD_UNIT_REGEX.source, 'g');
}

function countWordsFrom(text: string, start: number): number {
  const words = createWordUnitRegex();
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
  const words = createWordUnitRegex();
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
  const words = text.slice(start, end).match(createWordUnitRegex()) || [];
  return words.filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

interface WordRange {
  start: number;
  end: number;
}

function buildWordRanges(text: string): WordRange[] {
  const ranges: WordRange[] = [];
  const words = createWordUnitRegex();
  let match: RegExpExecArray | null;
  while ((match = words.exec(text)) !== null) {
    if (/[\p{L}\p{N}]/u.test(match[0])) {
      ranges.push({ start: match.index, end: words.lastIndex });
    }
  }
  return ranges;
}

function countIndexedWordsBetween(
  text: string,
  ranges: WordRange[],
  start: number,
  end: number,
): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle].end <= start) low = middle + 1;
    else high = middle;
  }
  const first = low;
  low = first;
  high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle].start < end) low = middle + 1;
    else high = middle;
  }
  const afterLast = low;
  if (first >= afterLast) return 0;

  let count = afterLast - first;
  const firstRange = ranges[first];
  if (firstRange.start < start && !/[\p{L}\p{N}]/u.test(text.slice(start, Math.min(end, firstRange.end)))) {
    count -= 1;
  }
  const lastRange = ranges[afterLast - 1];
  if (
    afterLast - 1 !== first &&
    lastRange.end > end &&
    !/[\p{L}\p{N}]/u.test(text.slice(Math.max(start, lastRange.start), end))
  ) {
    count -= 1;
  }
  return Math.max(0, count);
}

function isCompleteSentenceEnd(text: string, index: number): boolean {
  const ch = text[index];
  const next = text[index + 1] ?? '';

  if (/[。！？]/.test(ch)) {
    return true;
  }

  if (/[.!?\u2026]/.test(ch)) {
    if (!next || /\s/.test(next)) return true;
    if (/["”’»\)\]」』》]/.test(next)) {
      let j = index + 2;
      while (j < text.length && /["”’»\)\]」』》]/.test(text[j])) {
        j += 1;
      }
      return j >= text.length || /\s/.test(text[j]);
    }
    return false;
  }

  // Hỗ trợ ngoặc kép đóng đoạn hội thoại kết thúc câu
  if ((ch === '”' || ch === '」' || ch === '』') && (index === text.length - 1 || next === '\n')) {
    return true;
  }

  return false;
}

function resolveSentenceBreakEnd(text: string, index: number): number {
  const ch = text[index];
  if (/[.!?\u2026。！？]/.test(ch)) {
    let end = index + 1;
    while (end < text.length && /["”’»\)\]」』》]/.test(text[end])) {
      end += 1;
    }
    return end;
  }
  return index + 1;
}

function isQuoteBalancedSlice(slice: string): boolean {
  let straightQuotes = 0;
  let curlyBalance = 0;
  let cjkCornerBalance = 0;
  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i];
    if (ch === '"') {
      straightQuotes += 1;
    } else if (ch === '“') {
      curlyBalance += 1;
    } else if (ch === '”') {
      curlyBalance = Math.max(0, curlyBalance - 1);
    } else if (ch === '「' || ch === '『') {
      cjkCornerBalance += 1;
    } else if (ch === '」' || ch === '』') {
      cjkCornerBalance = Math.max(0, cjkCornerBalance - 1);
    }
  }
  return straightQuotes % 2 === 0 && curlyBalance === 0 && cjkCornerBalance === 0;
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

  // 2. Nếu chưa thấy trong [MIN .. TARGET], tiến từ TARGET đến giới hạn MAX
  for (let index = Math.max(start, targetEnd); index < maxEnd; index += 1) {
    if (!isCompleteSentenceEnd(text, index)) continue;
    const candidateEnd = resolveSentenceBreakEnd(text, index);
    if (accepts(candidateEnd)) return candidateEnd;
  }

  return -1;
}

function chunkChapterTextBalanced(
  text: string,
  startOffset: number,
  options: ReaderTextChunkOptions,
): ReaderTextChunk[] | null {
  const minLength = Math.max(1, options.minLength ?? READER_CHUNK_MIN_LENGTH);
  const targetLength = Math.max(minLength, options.targetLength ?? READER_CHUNK_TARGET_LENGTH);
  const maxLength = Math.max(targetLength, options.maxLength ?? READER_CHUNK_MAX_LENGTH);
  const minWords = Math.max(1, options.minWords ?? READER_CHUNK_MIN_WORDS);
  const targetWords = Math.max(minWords, options.targetWords ?? READER_CHUNK_TARGET_WORDS);
  const maxWords = Math.max(targetWords, options.maxWords ?? READER_CHUNK_MAX_WORDS);
  let firstStart = Math.max(0, Math.min(text.length, Math.floor(startOffset)));
  while (firstStart < text.length && /\s/.test(text[firstStart])) firstStart += 1;
  if (firstStart >= text.length) return [];

  const totalWords = countWordsFrom(text, firstStart);
  const wordRanges = buildWordRanges(text);
  const initialChunkCount = Math.max(
    1,
    Math.ceil(totalWords / maxWords),
    Math.ceil((text.length - firstStart) / maxLength),
  );
  const maximumChunkCount = Math.max(initialChunkCount, Math.floor(totalWords / minWords));

  for (
    let chunkCount = initialChunkCount;
    chunkCount <= Math.max(1, maximumChunkCount);
    chunkCount += 1
  ) {
    const result: ReaderTextChunk[] = [];
    let start = firstStart;
    let remainingWords = totalWords;
    let failed = false;

    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      while (start < text.length && /\s/.test(text[start])) start += 1;
      if (start >= text.length) {
        failed = true;
        break;
      }

      const chunksLeft = chunkCount - chunkIndex;
      const remainingCharacters = text.length - start;
      let end = text.length;

      if (chunksLeft === 1) {
        if (
          remainingWords > maxWords ||
          remainingCharacters > maxLength ||
          (chunkCount > 1 && totalWords >= chunkCount * minWords && remainingWords < minWords)
        ) {
          failed = true;
          break;
        }
      } else {
        const chunkMinWords = Math.max(
          minWords,
          remainingWords - (chunksLeft - 1) * maxWords,
        );
        const trailingMinWords = totalWords >= chunkCount * minWords
          ? (chunksLeft - 1) * minWords
          : chunksLeft === 2
            ? 1
            : (chunksLeft - 2) * minWords + 1;
        const chunkMaxWords = Math.min(
          maxWords,
          remainingWords - trailingMinWords,
        );
        if (chunkMinWords > chunkMaxWords) {
          failed = true;
          break;
        }

        const minWordEnd = findWordBoundary(text, start, chunkMinWords).end;
        const maxWordEnd = findWordBoundary(text, start, chunkMaxWords).end;
        const minimumCharsToFitRemainder = Math.max(
          0,
          remainingCharacters - (chunksLeft - 1) * maxLength,
        );
        const minEnd = Math.max(minWordEnd, start + minimumCharsToFitRemainder);
        const maxEnd = Math.min(start + maxLength, maxWordEnd);
        if (minEnd > maxEnd) {
          failed = true;
          break;
        }

        const chunkTargetWords = Math.min(
          chunkMaxWords,
          Math.max(
            chunkMinWords,
            Math.ceil(remainingWords / chunksLeft),
          ),
        );
        const targetCharacters = Math.min(
          maxLength,
          Math.max(minLength, Math.ceil(remainingCharacters / chunksLeft)),
        );
        let bestBalancedEnd = -1;
        let bestBalancedScore = Number.POSITIVE_INFINITY;
        let bestAnyEnd = -1;
        let bestAnyScore = Number.POSITIVE_INFINITY;

        for (let index = start; index < maxEnd; index += 1) {
          if (!isCompleteSentenceEnd(text, index)) continue;
          const candidateEnd = resolveSentenceBreakEnd(text, index);
          if (candidateEnd < minEnd || candidateEnd > maxEnd) continue;

          const candidateWords = countIndexedWordsBetween(text, wordRanges, start, candidateEnd);
          if (candidateWords < chunkMinWords || candidateWords > chunkMaxWords) continue;

          const score =
            Math.abs(candidateWords - chunkTargetWords) * 10 +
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
            findWordBoundary(text, start, chunkTargetWords).end,
          );
          let bestWordEnd = -1;
          let bestWordScore = Number.POSITIVE_INFINITY;
          for (let index = minEnd; index <= targetEnd; index += 1) {
            if (index < text.length && !/\s/.test(text[index]) && !CJK_SCRIPT_CHAR_REGEX.test(text[index])) continue;
            const candidateWords = countIndexedWordsBetween(text, wordRanges, start, index);
            if (candidateWords < chunkMinWords || candidateWords > chunkMaxWords) continue;
            const score =
              Math.abs(candidateWords - chunkTargetWords) * 10 +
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
        chunkWords > maxWords ||
        chunkText.length > maxLength ||
        (chunkCount > 1 &&
          totalWords >= chunkCount * minWords &&
          chunkIndex === chunkCount - 1 &&
          chunkWords < minWords)
      ) {
        failed = true;
        break;
      }
      result.push({ text: chunkText, startOffset: start, endOffset: end });
      remainingWords -= chunkWords;
      start = end;
    }

    while (start < text.length && /\s/.test(text[start])) start += 1;
    if (!failed && start >= text.length && result.length === chunkCount) {
      return result.filter((chunk) => hasSpeakableCharacters(chunk.text));
    }
  }

  return null;
}

/**
 * Chia văn bản sạch theo khoảng 1.100–1.300 từ, ưu tiên ranh giới câu và giữ cấu trúc hội thoại.
 */
export function chunkReaderText(
  text: string,
  startOffset = 0,
  options: ReaderTextChunkOptions = {},
): ReaderTextChunk[] {
  const balancedChunks = chunkChapterTextBalanced(text, startOffset, options);
  if (balancedChunks) return balancedChunks;

  const chunks: ReaderTextChunk[] = [];
  let start = Math.max(0, Math.min(text.length, Math.floor(startOffset)));

  while (start < text.length) {
    while (start < text.length && /\s/.test(text[start])) start += 1;
    if (start >= text.length) break;

    const minWords = options.minWords ?? READER_CHUNK_MIN_WORDS;
    const targetWords = options.targetWords ?? READER_CHUNK_TARGET_WORDS;
    const maxWords = options.maxWords ?? READER_CHUNK_MAX_WORDS;
    const minLength = options.minLength ?? READER_CHUNK_MIN_LENGTH;
    const targetLength = options.targetLength ?? READER_CHUNK_TARGET_LENGTH;
    const maxLength = options.maxLength ?? READER_CHUNK_MAX_LENGTH;
    const minWordBoundary = findWordBoundary(text, start, minWords);
    const targetWordBoundary = findWordBoundary(text, start, targetWords);
    const maxWordBoundary = findWordBoundary(text, start, maxWords);
    const maxEnd = Math.min(start + maxLength, maxWordBoundary.end);
    const chapterBreak =
      options.respectChapterHeadings === true
        ? findNextChapterHeadingBreak(text, start, maxEnd)
        : -1;

    let end: number;
    if (chapterBreak > start) {
      // Bắt buộc đóng gói chunk tại điểm kết thúc chương hiện tại trước khi sang chương kế tiếp
      end = chapterBreak;
    } else if (text.length - start <= maxLength && !maxWordBoundary.exceeded) {
      end = text.length;
    } else {
      const targetEnd = Math.min(
        start + targetLength,
        targetWordBoundary.end,
        maxEnd,
      );
      const minimumBreak = Math.min(
        start + minLength,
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
            if (/[,;:，、；：]/.test(text[index]) && (/\s/.test(text[index + 1] || ' ') || /[,，、]/.test(text[index]))) {
              clauseOrWordBreak = index + 1;
              break;
            }
          }
          if (clauseOrWordBreak < minimumBreak) {
            for (let index = Math.min(targetEnd, maxEnd - 1); index >= minimumBreak; index -= 1) {
              if (/\s/.test(text[index]) || CJK_SCRIPT_CHAR_REGEX.test(text[index])) {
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

  return chunks.filter((chunk) => hasSpeakableCharacters(chunk.text));
}

/**
 * Gộp nội dung liên tiếp qua các chương và lưu các đoạn nguồn để khôi phục vị trí spine.
 */
export function chunkEpubChapters(
  chapters: ChapterChunkInput[],
): ChapterReaderTextChunk[] {
  const sourceChapters = chapters.map((chapter, index) => ({
    ...chapter,
    chapterIndex: chapter.chapterIndex ?? index,
    spineIndex: chapter.spineIndex ?? chapter.chapterIndex ?? index,
  }));
  const chapterRanges: Array<{
    chapter: (typeof sourceChapters)[number];
    start: number;
    end: number;
  }> = [];
  let combinedText = '';

  for (const chapter of sourceChapters) {
    if (combinedText.length > 0) combinedText += '\n\n';
    const start = combinedText.length;
    combinedText += chapter.text;
    chapterRanges.push({ chapter, start, end: combinedText.length });
  }

  const chunks = chunkReaderText(combinedText);
  const chunkIndexes = new Map<number, number>();
  let firstOverlappingChapter = 0;

  return chunks.map((chunk) => {
    const sourceSpans: ChapterChunkSourceSpan[] = [];
    while (
      firstOverlappingChapter < chapterRanges.length &&
      chapterRanges[firstOverlappingChapter].end <= chunk.startOffset
    ) {
      firstOverlappingChapter += 1;
    }
    for (let rangeIndex = firstOverlappingChapter; rangeIndex < chapterRanges.length; rangeIndex += 1) {
      const range = chapterRanges[rangeIndex];
      if (range.start >= chunk.endOffset) break;
      const overlapStart = Math.max(chunk.startOffset, range.start);
      const overlapEnd = Math.min(chunk.endOffset, range.end);
      if (overlapStart >= overlapEnd) continue;

      sourceSpans.push({
        chapterIndex: range.chapter.chapterIndex,
        spineIndex: range.chapter.spineIndex,
        ...(range.chapter.title ? { chapterTitle: range.chapter.title } : {}),
        sourceStart: overlapStart - range.start,
        sourceEnd: overlapEnd - range.start,
        chunkStart: overlapStart - chunk.startOffset,
        chunkEnd: overlapEnd - chunk.startOffset,
        chapterTextLength: range.chapter.text.length,
      });
    }

    const firstSpan = sourceSpans[0];
    const lastSpan = sourceSpans[sourceSpans.length - 1];
    if (!firstSpan || !lastSpan) {
      throw new Error('Generated audiobook chunk has no source chapter span.');
    }
    const chunkIndexInChapter = chunkIndexes.get(firstSpan.chapterIndex) ?? 0;
    chunkIndexes.set(firstSpan.chapterIndex, chunkIndexInChapter + 1);

    return {
      ...chunk,
      chapterIndex: firstSpan.chapterIndex,
      spineIndex: firstSpan.spineIndex,
      ...(firstSpan.chapterTitle ? { chapterTitle: firstSpan.chapterTitle } : {}),
      chunkIndexInChapter,
      isChapterEnd: lastSpan.sourceEnd === lastSpan.chapterTextLength,
      sourceSpans,
    };
  });
}

export const ONLINE_FIRST_CHUNK_MIN_WORDS = 300;
export const ONLINE_FIRST_CHUNK_TARGET_WORDS = 325;
export const ONLINE_FIRST_CHUNK_MAX_WORDS = 350;
const ONLINE_FIRST_CHUNK_FALLBACK_MIN_WORDS = 240;

export function chunkReaderTextForOnline(
  text: string,
  startOffset = 0,
): ReaderTextChunk[] {
  let start = Math.max(0, Math.min(text.length, Math.floor(startOffset)));
  while (start < text.length && /\s/.test(text[start])) start += 1;
  if (start >= text.length) return [];

  const minWordEnd = findWordBoundary(text, start, ONLINE_FIRST_CHUNK_MIN_WORDS).end;
  const fallbackMinWordEnd = findWordBoundary(text, start, ONLINE_FIRST_CHUNK_FALLBACK_MIN_WORDS).end;
  const targetWordEnd = findWordBoundary(text, start, ONLINE_FIRST_CHUNK_TARGET_WORDS).end;
  const maxWordEnd = findWordBoundary(text, start, ONLINE_FIRST_CHUNK_MAX_WORDS).end;
  let end = findSentenceBreakCandidate(text, start, minWordEnd, targetWordEnd, maxWordEnd, {
    requireParagraphEnd: true,
    requireBalancedQuotes: true,
  });
  if (end < 0) {
    end = findSentenceBreakCandidate(text, start, minWordEnd, targetWordEnd, maxWordEnd, {
      requireParagraphEnd: false,
      requireBalancedQuotes: true,
    });
  }
  if (end < 0) {
    end = findSentenceBreakCandidate(text, start, minWordEnd, targetWordEnd, maxWordEnd, {
      requireParagraphEnd: false,
      requireBalancedQuotes: false,
    });
  }
  if (end < 0) {
    end = findSentenceBreakCandidate(text, start, fallbackMinWordEnd, targetWordEnd, maxWordEnd, {
      requireParagraphEnd: false,
      requireBalancedQuotes: true,
    });
  }
  if (end < 0) {
    end = findSentenceBreakCandidate(text, start, fallbackMinWordEnd, targetWordEnd, maxWordEnd, {
      requireParagraphEnd: false,
      requireBalancedQuotes: false,
    });
  }
  if (end < 0) end = maxWordEnd;
  while (end > start && /\s/.test(text[end - 1])) end -= 1;

  if (end < text.length) {
    const remainingText = text.slice(end).trim();
    const remainingWordCount = remainingText ? countWordsFrom(text, end) : 0;
    const mergedWordCount = countWordsBetween(text, start, text.length);
    if (
      remainingText.length > 0 &&
      remainingText.length <= 420 &&
      remainingWordCount <= 75 &&
      mergedWordCount <= 425 &&
      text.length - start <= 2600
    ) {
      end = text.length;
      while (end > start && /\s/.test(text[end - 1])) end -= 1;
    }
  }

  const firstChunk = {
    text: text.slice(start, end),
    startOffset: start,
    endOffset: end,
  };
  const remainingChunks = chunkReaderText(text, end);
  return [firstChunk, ...remainingChunks].filter((chunk) => hasSpeakableCharacters(chunk.text));
}

export const TextChunker = {
  READER_CHUNK_MIN_LENGTH,
  READER_CHUNK_TARGET_LENGTH,
  READER_CHUNK_MAX_LENGTH,
  READER_CHUNK_MIN_WORDS,
  READER_CHUNK_TARGET_WORDS,
  READER_CHUNK_MAX_WORDS,
  ONLINE_FIRST_CHUNK_MIN_WORDS,
  ONLINE_FIRST_CHUNK_TARGET_WORDS,
  ONLINE_FIRST_CHUNK_MAX_WORDS,
  chunkReaderText,
  chunkReaderTextForOnline,
  chunkEpubChapters,
};
