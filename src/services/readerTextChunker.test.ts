import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkReaderText,
  chunkReaderTextForOnline,
  READER_CHUNK_MAX_LENGTH,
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

test('chunkReaderText splits long prose into bounded 1100-1300 word chunks on clean sentence boundaries', () => {
  // ~22 words/sentence * 350 sentences ≈ 7,700 words -> ~6 chunks within [1100..1300]
  const text = buildLongVietnameseProse(350);
  const chunks = chunkReaderText(text);

  assert.ok(chunks.length >= 5);
  for (const chunk of chunks) {
    const words = countWords(chunk.text);
    assert.ok(
      words >= READER_CHUNK_MIN_WORDS && words <= READER_CHUNK_MAX_WORDS,
      `Expected chunk word count in [${READER_CHUNK_MIN_WORDS}, ${READER_CHUNK_MAX_WORDS}], got ${words}`,
    );
    assert.ok(
      chunk.text.length <= READER_CHUNK_MAX_LENGTH,
      `Expected chunk character length <= ${READER_CHUNK_MAX_LENGTH}, got ${chunk.text.length}`,
    );
    assert.match(chunk.text.trim(), /[.!?]$/);
  }
});

test('chunkReaderTextForOnline starts with a fast 200-250 word first chunk followed by standard chunks', () => {
  // ~22 words/sentence * 300 sentences ≈ 6,600 words -> ~225 first chunk + standard chunks
  const text = buildLongVietnameseProse(300);
  const chunks = chunkReaderTextForOnline(text);

  assert.ok(chunks.length >= 5);
  const firstWords = countWords(chunks[0].text);
  assert.ok(
    firstWords >= 200 && firstWords <= 250,
    `Expected first online chunk word count in [200, 250], got ${firstWords}`,
  );
  assert.match(chunks[0].text.trim(), /[.!?]$/);

  for (const chunk of chunks.slice(1, -1)) {
    const words = countWords(chunk.text);
    assert.ok(
      words >= READER_CHUNK_MIN_WORDS && words <= READER_CHUNK_MAX_WORDS,
      `Expected subsequent online chunk word count in [${READER_CHUNK_MIN_WORDS}, ${READER_CHUNK_MAX_WORDS}], got ${words}`,
    );
  }
  const finalWords = countWords(chunks[chunks.length - 1].text);
  assert.ok(
    finalWords > 0 && finalWords <= READER_CHUNK_MAX_WORDS,
    `Expected final online chunk word count in (0, ${READER_CHUNK_MAX_WORDS}], got ${finalWords}`,
  );
});

test('reader chunkers omit punctuation-only chunks', () => {
  assert.deepEqual(chunkReaderText('-----'), []);
  assert.deepEqual(chunkReaderTextForOnline('………'), []);
});

test('reader chunker handles CJK prose with fullwidth punctuation boundaries', () => {
  const cjkSentence = '这是关于现代文学史的一段重要描述。我们应当在历史的长河中仔细审视每一个细节。';
  const cjkText = Array.from({ length: 60 }).fill(cjkSentence).join('');
  const chunks = chunkReaderText(cjkText);
  assert.ok(chunks.length >= 1);
  assert.ok(chunks[0].text.length <= READER_CHUNK_MAX_LENGTH);
  assert.match(chunks[0].text.trim(), /[。！？]$/);
});

test('chunkReaderTextForOnline absorbs a tiny trailing stub on single scanned pages', () => {
  const pageText = [
    Array.from({ length: 16 }, (_, i) => `Đoạn văn thứ ${i + 1} trình bày rõ phương pháp ghi nhớ hệ thống của người Do Thái xưa.`).join(' '),
    'Câu cuối cùng rất ngắn trên trang này.',
  ].join(' ');
  const chunks = chunkReaderTextForOnline(pageText);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].text.trim(), pageText.trim());
});

