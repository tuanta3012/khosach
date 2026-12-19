import { extractEpubFromBuffer } from './epubContentExtractor';
import { chunkEpubChapters } from './readerTextChunker';
import type {
  AudioBookEpubChapterMetadata,
  AudioBookEpubWorkerResponse,
} from './audioBookEpubProcessor';

interface AudioBookEpubWorkerScope {
  onmessage: ((event: MessageEvent<ArrayBuffer>) => void) | null;
  postMessage(message: AudioBookEpubWorkerResponse, transfer: Transferable[]): void;
}

const workerScope = globalThis as unknown as AudioBookEpubWorkerScope;

workerScope.onmessage = async (event) => {
  const sourceBuffer = event.data;
  if (typeof DOMParser === 'undefined') {
    const response: AudioBookEpubWorkerResponse = {
      success: false,
      failureCode: 'DOM_PARSER_UNAVAILABLE',
      message: 'DOMParser không khả dụng trong Worker.',
      sourceBuffer,
    };
    workerScope.postMessage(response, [sourceBuffer]);
    return;
  }
  const extractionStartedAt = performance.now();
  try {
    const extracted = await extractEpubFromBuffer(sourceBuffer);
    const extractionMs = Math.round(performance.now() - extractionStartedAt);
    if (extracted.chapters.length === 0) {
      throw new Error('Không trích xuất được nội dung chương nào từ tệp EPUB này.');
    }

    const chunkingStartedAt = performance.now();
    const chunks = chunkEpubChapters(extracted.chapters);
    const chunkingMs = Math.round(performance.now() - chunkingStartedAt);
    const chapters: AudioBookEpubChapterMetadata[] = extracted.chapters.map((chapter) => ({
      chapterIndex: chapter.chapterIndex,
      spineIndex: chapter.spineIndex,
      href: chapter.href,
      locator: chapter.locator,
      title: chapter.title,
      ...(chapter.partLabel ? { partLabel: chapter.partLabel } : {}),
      textLength: chapter.text.length,
    }));
    const response: AudioBookEpubWorkerResponse = {
      success: true,
      prepared: {
        title: extracted.title,
        firstMainSpineIndex: extracted.firstMainSpineIndex,
        skippedSpineItems: extracted.skippedSpineItems,
        chapters,
        chunks,
        extractionMs,
        chunkingMs,
      },
      sourceBuffer,
    };
    workerScope.postMessage(response, [sourceBuffer]);
  } catch (error) {
    const response: AudioBookEpubWorkerResponse = {
      success: false,
      message: error instanceof Error ? error.message : String(error),
      sourceBuffer,
    };
    workerScope.postMessage(response, [sourceBuffer]);
  }
};
