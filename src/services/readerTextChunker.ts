export interface ReaderTextChunk {
  text: string;
  startOffset: number;
  endOffset: number;
}

export const READER_CHUNK_MIN_LENGTH = 2200;
export const READER_CHUNK_TARGET_LENGTH = 2600;
export const READER_CHUNK_MAX_LENGTH = 3000;

function isSentenceBoundary(text: string, index: number): boolean {
  const ch = text[index];
  const next = text[index + 1] || ' ';
  if (ch === '\n') return true;
  if (/[.!?\u2026]/.test(ch)) {
    if (/\s/.test(next)) return true;
    if (/["”’»\)\]]/.test(next) && /\s/.test(text[index + 2] || ' ')) return true;
  }
  return false;
}

function resolveSentenceBreakEnd(text: string, index: number): number {
  const ch = text[index];
  if (/[.!?\u2026]/.test(ch) && /["”’»\)\]]/.test(text[index + 1] || '')) {
    return index + 2;
  }
  return index + 1;
}

export function chunkReaderText(text: string, startOffset = 0): ReaderTextChunk[] {
  const chunks: ReaderTextChunk[] = [];
  let start = Math.max(0, Math.min(text.length, Math.floor(startOffset)));

  while (start < text.length) {
    while (start < text.length && /\s/.test(text[start])) start += 1;
    if (start >= text.length) break;

    const maxEnd = Math.min(start + READER_CHUNK_MAX_LENGTH, text.length);
    let end = Math.min(start + READER_CHUNK_TARGET_LENGTH, text.length);

    if (end < text.length) {
      const minimumBreak = Math.min(start + READER_CHUNK_MIN_LENGTH, text.length);
      let sentenceBreak = -1;

      // 1. Ưu tiên ngắt tại cuối câu hoàn chỉnh trong khoảng [MIN .. TARGET]
      for (let index = end - 1; index >= minimumBreak - 1 && index >= start; index -= 1) {
        if (isSentenceBoundary(text, index)) {
          const candidateEnd = resolveSentenceBreakEnd(text, index);
          if (candidateEnd >= minimumBreak && candidateEnd <= maxEnd) {
            sentenceBreak = candidateEnd;
            break;
          }
        }
      }

      // 2. Nếu chưa thấy trong [MIN .. TARGET], dò tiếp đến trần MAX (3000) để không cắt giữa câu
      if (sentenceBreak < 0) {
        for (let index = end; index < maxEnd; index += 1) {
          if (isSentenceBoundary(text, index)) {
            const candidateEnd = resolveSentenceBreakEnd(text, index);
            if (candidateEnd <= maxEnd) {
              sentenceBreak = candidateEnd;
              break;
            }
          }
        }
      }

      if (sentenceBreak >= minimumBreak) {
        end = sentenceBreak;
      } else {
        // Fallback: ngắt theo ranh giới từ gần nhất
        let wordBreak = -1;
        for (let index = end; index >= minimumBreak; index -= 1) {
          if (/\s/.test(text[index])) {
            wordBreak = index;
            break;
          }
        }
        end = wordBreak >= minimumBreak ? wordBreak : maxEnd;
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
