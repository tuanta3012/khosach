import { isChapterHeadingLine } from './textSanitizer';

export interface ReaderTextChunk {
  text: string;
  startOffset: number;
  endOffset: number;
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

export const READER_CHUNK_MIN_LENGTH = 2200;
export const READER_CHUNK_TARGET_LENGTH = 2500;
export const READER_CHUNK_MAX_LENGTH = 2800;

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

  // 2. Nếu chưa thấy trong [MIN .. TARGET], tiến từ TARGET đến trần MAX (2800)
  for (let index = Math.max(start, targetEnd); index < maxEnd; index += 1) {
    if (!isCompleteSentenceEnd(text, index)) continue;
    const candidateEnd = resolveSentenceBreakEnd(text, index);
    if (accepts(candidateEnd)) return candidateEnd;
  }

  return -1;
}

/**
 * Chia văn bản sạch thành các chunk 2.200 – 2.800 ký tự, ngắt theo ranh giới chương và dấu kết câu hoàn chỉnh,
 * bảo toàn cấu trúc hội thoại trong ngoặc kép ("...") và gạch đầu dòng (- , – ).
 */
export function chunkReaderText(text: string, startOffset = 0): ReaderTextChunk[] {
  const chunks: ReaderTextChunk[] = [];
  let start = Math.max(0, Math.min(text.length, Math.floor(startOffset)));

  while (start < text.length) {
    while (start < text.length && /\s/.test(text[start])) start += 1;
    if (start >= text.length) break;

    const maxEnd = Math.min(start + READER_CHUNK_MAX_LENGTH, text.length);
    const chapterBreak = findNextChapterHeadingBreak(text, start, maxEnd);

    let end: number;
    if (chapterBreak > start) {
      // Bắt buộc đóng gói chunk tại điểm kết thúc chương hiện tại trước khi sang chương kế tiếp
      end = chapterBreak;
    } else if (text.length - start <= READER_CHUNK_MAX_LENGTH) {
      end = text.length;
    } else {
      const targetEnd = Math.min(start + READER_CHUNK_TARGET_LENGTH, text.length);
      const minimumBreak = Math.min(start + READER_CHUNK_MIN_LENGTH, text.length);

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
    const chapterChunks = chunkReaderText(chapter.text, 0);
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
  chunkReaderText,
  chunkEpubChapters,
};
