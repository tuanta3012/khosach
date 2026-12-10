export interface ReaderTextChunk {
  text: string;
  startOffset: number;
  endOffset: number;
}

const MIN_CHUNK_LENGTH = 2200;
const TARGET_CHUNK_LENGTH = 2600;
const MAX_CHUNK_LENGTH = 3000;

export function chunkReaderText(text: string, startOffset = 0): ReaderTextChunk[] {
  const chunks: ReaderTextChunk[] = [];
  let start = Math.max(0, Math.min(text.length, Math.floor(startOffset)));

  while (start < text.length) {
    let end = Math.min(start + TARGET_CHUNK_LENGTH, text.length);
    if (end < text.length) {
      const minimumBreak = start + MIN_CHUNK_LENGTH;
      let sentenceBreak = -1;
      for (let index = end - 1; index >= minimumBreak; index -= 1) {
        if (/[.!?\n]/.test(text[index]) && /\s/.test(text[index + 1] || ' ')) {
          sentenceBreak = index + 1;
          break;
        }
      }
      if (sentenceBreak >= minimumBreak) {
        end = sentenceBreak;
      } else {
        const wordBreak = text.lastIndexOf(' ', end);
        end = wordBreak >= minimumBreak ? wordBreak : Math.min(start + MAX_CHUNK_LENGTH, text.length);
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
