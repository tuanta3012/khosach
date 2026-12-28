import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AMBIENT_CHAPTER_TRANSITION_PAUSE_MS,
  AMBIENT_COPYRIGHT_SPLIT_PAUSE_MS,
  AMBIENT_INTER_CHUNK_PAUSE_MS,
  CHAPTER_TRANSITION_PAUSE_MS,
  chunkEpubChapters,
  chunkReaderText,
  chunkReaderTextForOnline,
  COPYRIGHT_SPLIT_PAUSE_MS,
  INTER_CHUNK_PAUSE_MS,
  READER_CHUNK_MAX_LENGTH,
  READER_CHUNK_MAX_WORDS,
  READER_CHUNK_MIN_WORDS,
  READER_CHUNK_PARAGRAPH_MAX_WORDS,
  READER_CHUNK_PARAGRAPH_MIN_WORDS,
  resolveInterChunkPauseMsForAmbient,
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

function buildParagraph(index: number, sentenceCount: number): string {
  const sentences: string[] = [];
  for (let i = 0; i < sentenceCount; i += 1) {
    sentences.push(
      `Đoạn ${index} câu ${i + 1} mô tả nhịp bước thong thả qua khu vườn ngập nắng mai.`,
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

test('chunkReaderTextForOnline uses standard default chunk size for all chunks including first chunk', () => {
  // ~22 words/sentence * 300 sentences ≈ 6,600 words -> ~5 chunks within standard [1100..1300] words
  const text = buildLongVietnameseProse(300);
  const chunks = chunkReaderTextForOnline(text);

  assert.ok(chunks.length >= 4);
  for (const chunk of chunks.slice(0, -1)) {
    const words = countWords(chunk.text);
    assert.ok(
      words >= READER_CHUNK_MIN_WORDS && words <= READER_CHUNK_MAX_WORDS,
      `Expected online chunk word count in [${READER_CHUNK_MIN_WORDS}, ${READER_CHUNK_MAX_WORDS}], got ${words}`,
    );
    assert.match(chunk.text.trim(), /[.!?]$/);
  }
  const finalWords = countWords(chunks[chunks.length - 1].text);
  assert.ok(
    finalWords > 0 && finalWords <= READER_CHUNK_MAX_WORDS,
    `Expected final online chunk word count in (0, ${READER_CHUNK_MAX_WORDS}], got ${finalWords}`,
  );
});

test('reader chunkers snap to full paragraph boundaries within [900..1450] words instead of breaking mid-paragraph', () => {
  // Each paragraph is ~330 words; 4 paragraphs = ~1320 words, or 3 paragraphs = ~990 words.
  // Total = 12 paragraphs (~3,960 words), so chunker can cleanly break at paragraph ends within [900..1450].
  const paragraphs = Array.from({ length: 12 }, (_, idx) => buildParagraph(idx + 1, 22));
  const text = paragraphs.join('\n\n');
  const chunks = chunkReaderText(text);

  assert.ok(chunks.length >= 3);
  for (const chunk of chunks.slice(0, -1)) {
    const words = countWords(chunk.text);
    assert.ok(
      words >= READER_CHUNK_PARAGRAPH_MIN_WORDS && words <= READER_CHUNK_PARAGRAPH_MAX_WORDS,
      `Expected paragraph-aligned chunk word count in [${READER_CHUNK_PARAGRAPH_MIN_WORDS}, ${READER_CHUNK_PARAGRAPH_MAX_WORDS}], got ${words}`,
    );
    assert.equal(chunk.endsAtParagraph, true);
    assert.match(chunk.text.trim(), /[.!?]$/);
    // Chunk should never stop inside a paragraph before the last sentence (câu 22)
    assert.ok(chunk.text.includes('câu 22'), 'Chunk broke mid-paragraph instead of waiting for paragraph end');
  }
});

test('chunkEpubChapters marks isChapterEnd accurately across combined chapters', () => {
  const chapter1 = Array.from({ length: 4 }, (_, idx) => buildParagraph(idx + 1, 20)).join('\n\n');
  const chapter2 = Array.from({ length: 4 }, (_, idx) => buildParagraph(idx + 10, 20)).join('\n\n');
  const chunks = chunkEpubChapters([
    { chapterIndex: 0, spineIndex: 0, title: 'Chương 1', text: chapter1 },
    { chapterIndex: 1, spineIndex: 1, title: 'Chương 2', text: chapter2 },
  ]);

  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].chapterIndex, 0);
  assert.equal(chunks[0].isChapterEnd, true);
  assert.equal(chunks[1].chapterIndex, 1);
  assert.equal(chunks[1].isChapterEnd, true);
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

test('chunkReaderText keeps a paragraph-structured ~1600 word unit intact instead of cutting a tiny trailing stub', () => {
  // 16 words/sentence * 25 sentences = 400 words/para; 4 paras = 1600 words (<= 1650)
  const text = Array.from({ length: 4 }, (_, idx) => buildParagraph(idx + 1, 25)).join('\n\n');
  const words = countWords(text);
  assert.ok(words > READER_CHUNK_PARAGRAPH_MAX_WORDS && words <= 1650, `Expected ~1600 words, got ${words}`);
  const chunks = chunkReaderText(text);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].endsAtParagraph, true);
});

test('chunkReaderText widens paragraph-only window to avoid cutting inside long paragraphs', () => {
  // 4 long paragraphs of 800 words each (total 3200 words):
  // No break exists inside [900..1450] (breaks are at 800, 1600, 2400, 3200).
  const paragraphs = Array.from({ length: 4 }, (_, idx) => buildParagraph(idx + 1, 50));
  const text = paragraphs.join('\n\n');
  const chunks = chunkReaderText(text);
  assert.equal(chunks.length, 2);
  for (const chunk of chunks) {
    assert.equal(chunk.endsAtParagraph, true);
    assert.ok(chunk.text.includes('câu 50'), 'Chunk cut inside a long paragraph instead of waiting for paragraph end');
  }
});

test('resolveInterChunkPauseMsForAmbient preserves snappy default gaps and expands ambient breathing gaps when enabled', () => {
  assert.equal(resolveInterChunkPauseMsForAmbient(0, true), 0);
  assert.equal(resolveInterChunkPauseMsForAmbient(INTER_CHUNK_PAUSE_MS, false), 500);
  assert.equal(resolveInterChunkPauseMsForAmbient(CHAPTER_TRANSITION_PAUSE_MS, false), 900);
  assert.equal(resolveInterChunkPauseMsForAmbient(COPYRIGHT_SPLIT_PAUSE_MS, false), 300);

  assert.equal(resolveInterChunkPauseMsForAmbient(INTER_CHUNK_PAUSE_MS, true), AMBIENT_INTER_CHUNK_PAUSE_MS);
  assert.equal(resolveInterChunkPauseMsForAmbient(CHAPTER_TRANSITION_PAUSE_MS, true), AMBIENT_CHAPTER_TRANSITION_PAUSE_MS);
  assert.equal(resolveInterChunkPauseMsForAmbient(COPYRIGHT_SPLIT_PAUSE_MS, true), AMBIENT_COPYRIGHT_SPLIT_PAUSE_MS);
});


test('resolveInterChunkPauseMsForAmbient preserves snappy default gaps and expands ambient breathing gaps when enabled', () => {
  assert.equal(resolveInterChunkPauseMsForAmbient(0, true), 0);
  assert.equal(resolveInterChunkPauseMsForAmbient(INTER_CHUNK_PAUSE_MS, false), 500);
  assert.equal(resolveInterChunkPauseMsForAmbient(CHAPTER_TRANSITION_PAUSE_MS, false), 900);
  assert.equal(resolveInterChunkPauseMsForAmbient(COPYRIGHT_SPLIT_PAUSE_MS, false), 300);

  assert.equal(resolveInterChunkPauseMsForAmbient(INTER_CHUNK_PAUSE_MS, true), AMBIENT_INTER_CHUNK_PAUSE_MS);
  assert.equal(resolveInterChunkPauseMsForAmbient(CHAPTER_TRANSITION_PAUSE_MS, true), AMBIENT_CHAPTER_TRANSITION_PAUSE_MS);
  assert.equal(resolveInterChunkPauseMsForAmbient(COPYRIGHT_SPLIT_PAUSE_MS, true), AMBIENT_COPYRIGHT_SPLIT_PAUSE_MS);
});

