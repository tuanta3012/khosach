import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEpubChunks,
  EPUB_TRANSLATION_CHUNK_MAX_WORDS,
  EPUB_TRANSLATION_CHUNK_MIN_WORDS,
} from './epubService';
import type { EpubTranslatableSegment } from '../types';

test('buildEpubChunks targets 1,200–1,800 words across EPUB spine files', () => {
  const paragraph = Array.from({ length: 100 }, () => 'từ').join(' ');
  const segments: EpubTranslatableSegment[] = Array.from({ length: 38 }, (_, index) => ({
    segId: index,
    filePath: index % 2 === 0 ? 'chapter-a.xhtml' : 'chapter-b.xhtml',
    kind: 'html-block',
    tokenText: paragraph,
    tagRegistry: [],
    charLength: paragraph.length,
  }));
  const chunks = buildEpubChunks(segments);
  const wordCounts = chunks.map((chunk) =>
    chunk.segmentIds.reduce((total, segmentId) => total + segments[segmentId].tokenText.split(/\s+/u).length, 0),
  );

  assert.deepEqual(wordCounts, [1_800, 1_800, 200]);
  assert.ok(wordCounts.slice(0, -1).every((count) =>
    count >= EPUB_TRANSLATION_CHUNK_MIN_WORDS && count <= EPUB_TRANSLATION_CHUNK_MAX_WORDS,
  ));
  assert.equal(chunks[0].filePath, 'chapter-a.xhtml');
  assert.equal(chunks[0].segmentIds.length, 18);
});
