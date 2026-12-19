import type { ChapterReaderTextChunk } from './readerTextChunker';
import type { ExtractedEpubChapter } from './epubContentExtractor';

export type AudioBookEpubChapterMetadata = Omit<ExtractedEpubChapter, 'text' | 'wordCount'> & {
  textLength: number;
};

export interface PreparedAudioBookEpub {
  title: string;
  firstMainSpineIndex: number;
  skippedSpineItems: Array<{ spineIndex: number; href: string; reason: string }>;
  chapters: AudioBookEpubChapterMetadata[];
  chunks: ChapterReaderTextChunk[];
  extractionMs: number;
  chunkingMs: number;
}

export type AudioBookEpubWorkerResponse =
  | {
      success: true;
      prepared: PreparedAudioBookEpub;
      sourceBuffer: ArrayBuffer;
    }
  | {
      success: false;
      failureCode?: 'DOM_PARSER_UNAVAILABLE';
      message: string;
      sourceBuffer: ArrayBuffer;
    };

export async function processAudioBookEpubInWorker(
  sourceBuffer: ArrayBuffer,
  onSourceBufferReturned?: (buffer: ArrayBuffer) => void,
): Promise<PreparedAudioBookEpub | null> {
  if (
    typeof Worker === 'undefined' ||
    !onSourceBufferReturned ||
    sourceBuffer.byteLength < 512 * 1024
  ) {
    return null;
  }

  const worker = new Worker(new URL('./audioBookEpub.worker.ts', import.meta.url), {
    type: 'module',
  });

  return new Promise<PreparedAudioBookEpub | null>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, prepared?: PreparedAudioBookEpub | null) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      if (error) reject(error);
      else resolve(prepared ?? null);
    };

    worker.onmessage = (event: MessageEvent<AudioBookEpubWorkerResponse>) => {
      onSourceBufferReturned(event.data.sourceBuffer);
      if (!event.data.success) {
        if (event.data.failureCode === 'DOM_PARSER_UNAVAILABLE') {
          finish(undefined, null);
          return;
        }
        finish(new Error(event.data.message));
        return;
      }
      finish(undefined, event.data.prepared);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      finish(new Error(event.message || 'Không thể xử lý EPUB trong Web Worker.'));
    };
    worker.onmessageerror = () => {
      finish(new Error('Không thể nhận kết quả xử lý EPUB từ Web Worker.'));
    };

    try {
      worker.postMessage(sourceBuffer, [sourceBuffer]);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
