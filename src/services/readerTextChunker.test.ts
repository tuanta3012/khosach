import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkReaderText,
  chunkReaderTextForOnline,
  READER_CHUNK_MAX_WORDS,
  READER_CHUNK_MIN_WORDS,
} from './readerTextChunker';

function countWords(text: string): number {
  return (text.match(/\S+/g) || []).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

function buildLongVietnameseProse(sentenceCount: number): string {
  const sentences: string[] = [];
  for (let i = 0; i < sentenceCount; i += 1) {
    sentences.push(
      `Câu văn số ${i + 1} kể về hành trình lặng lẽ vượt qua những con dốc cao của mùa đông miền Bắc Việt Nam.`,
    );
  }
  return sentences.join(' ');
}

test('chunkReaderText splits long prose into 1100-1300 word chunks on clean sentence boundaries', () => {
  // ~22 words/sentence * 160 sentences ≈ 3,520 words -> 3 chunks in [1100..1300]
  const text = buildLongVietnameseProse(160);
  const chunks = chunkReaderText(text);

  assert.equal(chunks.length, 3);
  for (const chunk of chunks) {
    const words = countWords(chunk.text);
    assert.ok(
      words >= READER_CHUNK_MIN_WORDS && words <= READER_CHUNK_MAX_WORDS,
      `Expected chunk word count in [${READER_CHUNK_MIN_WORDS}, ${READER_CHUNK_MAX_WORDS}], got ${words}`,
    );
    assert.match(chunk.text.trim(), /[.!?]$/);
  }
});

test('chunkReaderTextForOnline starts with a fast 300-500 word first chunk followed by 1100-1300 word chunks', () => {
  // ~22 words/sentence * 130 sentences ≈ 2,860 words -> ~440 first chunk + 2 chunks of ~1210 words each
  const text = buildLongVietnameseProse(130);
  const chunks = chunkReaderTextForOnline(text);

  assert.ok(chunks.length >= 3);
  const firstWords = countWords(chunks[0].text);
  assert.ok(
    firstWords >= 300 && firstWords <= 500,
    `Expected first online chunk word count in [300, 500], got ${firstWords}`,
  );
  assert.match(chunks[0].text.trim(), /[.!?]$/);

  for (const chunk of chunks.slice(1)) {
    const words = countWords(chunk.text);
    assert.ok(
      words >= READER_CHUNK_MIN_WORDS && words <= READER_CHUNK_MAX_WORDS,
      `Expected subsequent online chunk word count in [${READER_CHUNK_MIN_WORDS}, ${READER_CHUNK_MAX_WORDS}], got ${words}`,
    );
  }
});
