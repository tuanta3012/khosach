import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUDIOBOOK_COMPRESSION_PRESETS,
  AUDIOBOOK_SPEECH_PROFILE,
  AudioPackager,
  base64ToUint8Array,
  createMonoWavBytesFromPcm16,
  getAudioBookCompressionPreset,
  loadAudioBookCompressionMode,
  normalizeWavBytesToCompactMono,
  readOggOpusDurationMs,
  saveAudioBookCompressionMode,
  uint8ArrayToBase64,
  type AudioCompressor,
} from './audioPackager';
import {
  AUDIOBOOK_MANIFEST_FILE,
  AUDIOBOOK_SCRIPTS_FILE,
  buildBlueprintFromExtractedChapters,
  deleteAudioBookPackageData,
  estimateRemainingDownloadMs,
  extractChunkTextHintAtFraction,
  findNormalizedExcerptMatchOffset,
  formatAudioBookChunkEntryId,
  formatAudioBookChunkFileName,
  formatEtaVietnamese,
  getAudioBookAvailability,
  inspectAudioBookPackage,
  MAX_AUDIOBOOK_SPLIT_DEPTH,
  mapSpineOffsetToManifestChunk,
  mapViewportAnchorToManifestChunk,
  readOfflineAudioChunk,
  reconcileEbookAudioBookStatus,
  resolveAudioBookPackage,
  runAudioBookDownload,
  toAudioBookVoiceConfig,
  isVoiceConfigEqual,
  mapAudioBookChunkFractionToSource,
  updateMovingAvgDurationMs,
  voiceConfigToReaderTtsSettings,
  readCachedAudioBookManifest,
  writeCachedAudioBookManifest,
  deleteCachedAudioBookManifest,
  type AudioBookManifest,
  type AudioBookChunkEntry,
  type AudioBookVoiceConfig,
  type AudioBookDownloadProgressSnapshot,
} from './audioBookService';
import { sanitizeAudioBookFolderName, type AudioBookStorageBackend } from './audioBookStorage';
import type { ExtractedEpubChapter } from './epubContentExtractor';
import { clearStoredLogs, getStoredLogsText } from '../utils/logger';
import type { EbookRecord } from '../types';

class MemoryAudioBookStorage implements AudioBookStorageBackend {
  readonly files = new Map<string, { type: 'text' | 'binary'; content: string; mimeType: string }>();

  private key(folderUri: string | undefined, bookDir: string, fileName: string): string {
    return `${folderUri || 'local'}::${bookDir}::${fileName}`;
  }

  async readTextFile(folderUri: string | undefined, bookDir: string, fileName: string): Promise<string | null> {
    const rec = this.files.get(this.key(folderUri, bookDir, fileName));
    return rec && rec.type === 'text' ? rec.content : null;
  }

  async writeTextFile(folderUri: string | undefined, bookDir: string, fileName: string, text: string): Promise<void> {
    this.files.set(this.key(folderUri, bookDir, fileName), {
      type: 'text',
      content: text,
      mimeType: 'application/json',
    });
  }

  async readBinaryFile(
    folderUri: string | undefined,
    bookDir: string,
    fileName: string,
  ): Promise<{ blob: Blob; mimeType: string } | null> {
    const rec = this.files.get(this.key(folderUri, bookDir, fileName));
    if (!rec || rec.type !== 'binary') return null;
    const bytes = base64ToUint8Array(rec.content);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return {
      blob: new Blob([buffer], { type: rec.mimeType }),
      mimeType: rec.mimeType,
    };
  }

  async writeBinaryFile(
    folderUri: string | undefined,
    bookDir: string,
    fileName: string,
    base64: string,
    mimeType: string,
  ): Promise<void> {
    this.files.set(this.key(folderUri, bookDir, fileName), {
      type: 'binary',
      content: base64,
      mimeType,
    });
  }

  async scanPackages(folderUri: string | undefined, bookDirs: string[]) {
    return bookDirs.map((bookDir) => {
      const prefix = `${folderUri || 'local'}::${bookDir}::`;
      const files: Array<{ fileName: string; sizeBytes: number }> = [];
      let manifestContent: string | undefined;
      for (const [key, record] of this.files) {
        if (!key.startsWith(prefix)) continue;
        const fileName = key.slice(prefix.length);
        const sizeBytes = record.type === 'binary'
          ? base64ToUint8Array(record.content).byteLength
          : new TextEncoder().encode(record.content).byteLength;
        files.push({ fileName, sizeBytes });
        if (fileName === 'manifest.json' && record.type === 'text') {
          manifestContent = record.content;
        }
      }
      return {
        bookDir,
        files,
        ...(manifestContent !== undefined ? { manifestContent } : {}),
      };
    });
  }

  async deleteFile(folderUri: string | undefined, bookDir: string, fileName: string): Promise<void> {
    this.files.delete(this.key(folderUri, bookDir, fileName));
  }

  async deletePackage(folderUri: string | undefined, bookDir: string): Promise<void> {
    const prefix = `${folderUri || 'local'}::${bookDir}::`;
    for (const k of [...this.files.keys()]) {
      if (k.startsWith(prefix)) {
        this.files.delete(k);
      }
    }
  }
}

function makeStereoWavBlob(sampleCount: number, sampleRate = 24_000): Blob {
  // Build valid 16-bit stereo RIFF/WAV (L=+1000, R=+3000 -> mono average=+2000)
  const pcmBytesLen = sampleCount * 4;
  const wav = new Uint8Array(44 + pcmBytesLen);
  const view = new DataView(wav.buffer);
  wav.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, 36 + pcmBytesLen, true);
  wav.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  wav.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true); // stereo
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  wav.set([0x64, 0x61, 0x74, 0x61], 36); // data
  view.setUint32(40, pcmBytesLen, true);
  for (let i = 0; i < sampleCount; i += 1) {
    view.setInt16(44 + i * 4, 1000, true);
    view.setInt16(44 + i * 4 + 2, 3000, true);
  }
  return new Blob([wav], { type: 'audio/wav' });
}

const DEFAULT_VOICE_CONFIG: AudioBookVoiceConfig = {
  mode: 'single',
  singleVoice: 'Charon',
  narratorVoice: 'Charon',
  characterVoice: 'Sulafat',
  stylePreset: 'night-vov',
};

test('preserves preset style and all dialogue voices in offline voice configuration', () => {
  const settings = {
    mode: 'dialogue' as const,
    region: 'north' as const,
    presetId: 'literature',
    presetManuallySelected: true,
    stylePrompt: 'Giọng Hà Nội miền Bắc chuẩn, văn học.',
    singleVoice: 'Achernar',
    narratorVoice: 'Charon',
    characterVoice: 'Aoede',
    character1Voice: 'Aoede',
    character2Voice: 'Algieba',
    stylePreset: 'reflective',
    style: 'legacy style',
  };
  const config = toAudioBookVoiceConfig(settings);
  const restored = voiceConfigToReaderTtsSettings(config);

  assert.equal(restored.presetId, settings.presetId);
  assert.equal(restored.stylePrompt, settings.stylePrompt);
  assert.equal(restored.character1Voice, settings.character1Voice);
  assert.equal(restored.character2Voice, settings.character2Voice);
  assert.equal(restored.narratorVoice, settings.narratorVoice);
});

function makeSampleChapters(): ExtractedEpubChapter[] {
  return [
    {
      chapterIndex: 0,
      spineIndex: 2,
      href: 'Text/ch1.xhtml',
      locator: 'epubcfi(/6/6!/4/2)',
      title: 'Chương 1: Khởi hành',
      text:
        'Buổi sáng hôm ấy sương mù phủ kín bến sông Hồng, tiếng mái chèo khua nhẹ mặt nước yên tĩnh. ' +
        'Nhân vật chính bước xuống thuyền gỗ nhỏ mang theo chiếc va li da sờn cũ cùng cuốn sổ tay ghi chép hành trình dài suốt ba năm qua. '.repeat(40),
      wordCount: 280,
    },
    {
      chapterIndex: 1,
      spineIndex: 3,
      href: 'Text/ch2.xhtml',
      locator: 'epubcfi(/6/8!/4/2)',
      title: 'Chương 2: Thị trấn sương mù',
      text:
        'Con đường đất đỏ uốn lượn qua những đồi chè xanh ngát dẫn vào thị trấn nhỏ nằm khuất sau dãy núi đá vôi cao vút. ' +
        'Người dân nơi đây vẫn giữ thói quen nhóm bếp củi từ tờ mờ sáng để hong khô từng mẻ lá thuốc hái vội chiều hôm trước. '.repeat(40),
      wordCount: 300,
    },
  ];
}

test('sanitizeAudioBookFolderName strips unsafe characters and distinguishes book IDs', () => {
  const dirA = sanitizeAudioBookFolderName('Đất Rừng Phương Nam: Bản Đặc Biệt / Tập 1?', 'book-1');
  const dirB = sanitizeAudioBookFolderName('Đất Rừng Phương Nam: Bản Đặc Biệt / Tập 1?', 'book-2');

  assert.ok(!/[<>:"/\\|?*]/.test(dirA));
  assert.ok(dirA.startsWith('Đất_Rừng_Phương_Nam'));
  assert.notEqual(dirA, dirB);
  assert.equal(sanitizeAudioBookFolderName('...   ///   ...', 'id-9').startsWith('AudioBook_'), true);
});

test('ebook AudioBook flag requires a complete manifest and every referenced audio file', async () => {
  const storage = new MemoryAudioBookStorage();
  const book: EbookRecord = {
    id: 'ebook-audio-1',
    title: 'Sách có audiobook',
    author: 'Tác giả',
    filePath: 'Sach co audiobook.epub',
    format: 'epub',
    fileAvailable: true,
  };
  const bookDir = sanitizeAudioBookFolderName(book.title, book.id);
  const manifest = {
    bookId: book.id,
    totalChunks: 1,
    chunks: [{ status: 'done', filePath: 'chunk-000.ogg' }],
  };
  await storage.writeTextFile('tree://root', bookDir, 'manifest.json', JSON.stringify(manifest));
  await storage.writeBinaryFile('tree://root', bookDir, 'chunk-000.ogg', 'AQID', 'audio/ogg');

  const completed = await reconcileEbookAudioBookStatus([book], 'tree://root', storage);
  assert.equal(completed[0].hasAudioBook, true);

  await storage.deleteFile('tree://root', bookDir, 'chunk-000.ogg');
  const missingAudio = await reconcileEbookAudioBookStatus(completed, 'tree://root', storage);
  assert.equal(missingAudio[0].hasAudioBook, false);

  await storage.writeBinaryFile('tree://root', bookDir, 'chunk-000.ogg', 'AQID', 'audio/ogg');
  await storage.writeTextFile(
    'tree://root',
    bookDir,
    'manifest.json',
    JSON.stringify({ ...manifest, chunks: [{ status: 'pending', filePath: 'chunk-000.ogg' }] }),
  );
  const incomplete = await reconcileEbookAudioBookStatus(missingAudio, 'tree://root', storage);
  assert.equal(incomplete[0].hasAudioBook, false);
});

test('AudioPackager downmixes stereo WAV to compact mono and supports AAC compressor with fallback', async () => {
  // 24,000 samples @ 24kHz = exactly 1000ms
  const stereoBlob = makeStereoWavBlob(24_000, 24_000);
  const rawBytes = new Uint8Array(await stereoBlob.arrayBuffer());
  const normalized = normalizeWavBytesToCompactMono(rawBytes, 'audio/wav');

  assert.equal(normalized.isPcmWav, true);
  assert.equal(normalized.sampleRate, 24_000);
  assert.equal(normalized.durationMs, 1000);

  const wavView = new DataView(normalized.wavBytes.buffer);
  assert.equal(wavView.getUint16(22, true), 1); // mono channel
  assert.equal(wavView.getInt16(44, true), 2000); // average of 1000 and 3000

  // Raw L16 PCM stream handling
  const pcmRaw = new Uint8Array(48_000); // 24000 mono samples = 1000ms
  const pcmWrapped = createMonoWavBytesFromPcm16(pcmRaw, 24_000, 1);
  assert.equal(pcmWrapped.durationMs, 1000);
  assert.equal(pcmWrapped.wavBytes.byteLength, 44 + 48_000);
  const rawPcmWav = normalizeWavBytesToCompactMono(pcmRaw, 'audio/wav');
  assert.equal(rawPcmWav.isPcmWav, true);
  assert.equal(rawPcmWav.durationMs, 1000);

  // Compressor produces .m4a package
  const mockAacCompressor: AudioCompressor = {
    name: 'mock-aac',
    async compress(input) {
      const encoded = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
      return {
        blob: new Blob([encoded], { type: 'audio/mp4' }),
        base64: uint8ArrayToBase64(encoded),
        mimeType: 'audio/mp4',
        extension: 'm4a',
        durationMs: input.durationMs,
        sizeBytes: encoded.byteLength,
        audioFormat: {
          container: 'm4a',
          mimeType: 'audio/mp4',
          codec: 'aac-lc',
          channels: 1,
          sampleRate: input.sampleRate,
          bitrateKbps: input.targetBitrateKbps,
        },
      };
    },
  };

  const aacPackager = new AudioPackager(mockAacCompressor);
  const compressedChunk = await aacPackager.packageBlob(stereoBlob);
  assert.equal(compressedChunk.extension, 'm4a');
  assert.equal(compressedChunk.mimeType, 'audio/mp4');
  assert.equal(compressedChunk.durationMs, 1000);
  assert.equal(compressedChunk.audioFormat.bitrateKbps, AUDIOBOOK_SPEECH_PROFILE.bitrateKbps);

  // Failing compressor safely falls back to compact mono WAV
  let failedTargetCodec: 'opus' | 'aac' | undefined;
  let failedTargetBitrate = 0;
  let failedFallbackBitrate = 0;
  const failingCompressor: AudioCompressor = {
    name: 'failing',
    async compress(input) {
      failedTargetCodec = input.targetCodec;
      failedTargetBitrate = input.targetBitrateKbps;
      failedFallbackBitrate = input.fallbackBitrateKbps || 0;
      throw new Error('codec unavailable');
    },
  };
  const fallbackPackager = new AudioPackager(failingCompressor);
  const fallbackChunk = await fallbackPackager.packageBlob(stereoBlob);
  assert.equal(fallbackChunk.extension, 'wav');
  assert.equal(fallbackChunk.mimeType, 'audio/wav');
  assert.equal(fallbackChunk.audioFormat.channels, 1);
  assert.equal(fallbackChunk.durationMs, 1000);
  assert.equal(failedTargetCodec, 'opus');
  assert.equal(failedTargetBitrate, 24);
  assert.equal(failedFallbackBitrate, 24);
});

test('AudioPackager propagates cancellation instead of saving a fallback WAV', async () => {
  const controller = new AbortController();
  let markCompressionStarted: () => void = () => undefined;
  const compressionStarted = new Promise<void>((resolve) => {
    markCompressionStarted = resolve;
  });
  const packager = new AudioPackager({
    name: 'abortable-aac',
    compress: async ({ signal }) =>
      new Promise((_resolve, reject) => {
        markCompressionStarted();
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      }),
  });
  const packaging = packager.packageBlob(makeStereoWavBlob(12_000, 24_000), {
    signal: controller.signal,
  });
  await compressionStarted;
  controller.abort();

  await assert.rejects(
    packaging,
    (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
  );
});

test('buildBlueprintFromExtractedChapters & mapSpineOffsetToManifestChunk align chapter anchors and intra-chunk offsets', () => {
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-42',
    bookTitle: 'Hành Trình Sông Hồng',
    sourceFilePath: 'Sách hay/hanh-trinh.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: makeSampleChapters(),
  });

  assert.ok(blueprint.manifest.totalChunks >= 2);
  assert.equal(blueprint.manifest.totalChunks, blueprint.scripts.length);
  assert.equal(blueprint.manifest.completedChunks, 0);
  assert.equal(getAudioBookAvailability(blueprint.manifest), 'none');

  // Front-matter spine (0 or 1) should snap cleanly to first content chunk (spineIndex=2)
  const frontSnap = mapSpineOffsetToManifestChunk(blueprint.manifest, 0, 0);
  assert.ok(frontSnap);
  assert.equal(frontSnap.chunk.spineIndex, 2);
  assert.equal(frontSnap.intraChunkFraction, 0);

  // Midpoint inside first chunk calculates exact intra-chunk fraction
  const first = blueprint.manifest.chunks[0];
  const midpoint = Math.floor((first.charStart + first.charEnd) / 2);
  const midMapped = mapSpineOffsetToManifestChunk(blueprint.manifest, first.spineIndex, midpoint);
  assert.ok(midMapped);
  assert.equal(midMapped.chunk.index, first.index);
  assert.ok(midMapped.intraChunkFraction > 0.3 && midMapped.intraChunkFraction < 0.7);
});

test('runAudioBookDownload supports Pause, partial inspection, Resume, offline reads, and Delete', async () => {
  const storage = new MemoryAudioBookStorage();
  const chapters = makeSampleChapters();
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-resume-test',
    bookTitle: 'Thử Nghiệm AudioBook',
    sourceFilePath: 'thunghiem.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters,
  });

  // Save initial pending manifest + scripts as if starting fresh download from extracted blueprint
  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(blueprint.manifest));
  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

  // Add a failing/mono WAV packager
  const packager = new AudioPackager(null);
  const synthCalls: number[] = [];

  // Phase 1: Download 1st chunk then abort (simulate user pressing Tạm dừng during chunk 2)
  const abort1 = new AbortController();
  let callIndex = 0;
  await assert.rejects(
    runAudioBookDownload({
      folderUri: 'tree://root',
      bookId: blueprint.manifest.bookId,
      bookTitle: blueprint.manifest.bookTitle,
      sourceFilePath: blueprint.manifest.sourceFilePath,
      bookDir: blueprint.manifest.bookDir,
      voiceConfig: DEFAULT_VOICE_CONFIG,
      existingManifest: blueprint.manifest,
      signal: abort1.signal,
      onProgress: () => undefined,
      storage,
      packager,
      synthesizeChunk: async () => {
        const current = callIndex;
        callIndex += 1;
        synthCalls.push(current);
        if (current === 1) {
          abort1.abort();
          throw new DOMException('Paused', 'AbortError');
        }
        return {
          blob: makeStereoWavBlob(12_000, 24_000), // 500ms chunk
          model: 'mock-tts',
          cached: false,
        };
      },
    }),
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
  );

  // Inspect package after Pause -> must be partial with chunk 0 done and remaining pending
  const afterPause = await inspectAudioBookPackage('tree://root', blueprint.manifest.bookDir, storage);
  assert.equal(afterPause.status, 'partial');
  assert.ok(afterPause.manifest);
  assert.equal(afterPause.manifest.completedChunks, 1);
  assert.equal(afterPause.manifest.chunks[0].status, 'done');
  assert.equal(afterPause.manifest.chunks[1].status, 'pending');

  // Offline read works for chunk 0 and returns null for pending chunk 1
  const chunk0Audio = await readOfflineAudioChunk('tree://root', afterPause.manifest, 0, storage);
  const chunk1Audio = await readOfflineAudioChunk('tree://root', afterPause.manifest, 1, storage);
  assert.ok(chunk0Audio);
  assert.equal(chunk1Audio, null);

  // Phase 2: Resume -> must NOT re-synthesize chunk 0, only remaining chunks
  const resumedSynthIndices: number[] = [];
  const abort2 = new AbortController();
  const completedManifest: AudioBookManifest = await runAudioBookDownload({
    folderUri: 'tree://root',
    bookId: blueprint.manifest.bookId,
    bookTitle: blueprint.manifest.bookTitle,
    sourceFilePath: blueprint.manifest.sourceFilePath,
    bookDir: blueprint.manifest.bookDir,
    voiceConfig: DEFAULT_VOICE_CONFIG,
    existingManifest: afterPause.manifest,
    signal: abort2.signal,
    onProgress: () => undefined,
    storage,
    packager,
    synthesizeChunk: async (text) => {
      const idx = blueprint.scripts.indexOf(text);
      resumedSynthIndices.push(idx);
      return {
        blob: makeStereoWavBlob(12_000, 24_000),
        model: 'mock-tts',
        cached: false,
      };
    },
  });

  assert.equal(resumedSynthIndices.includes(0), false);
  assert.equal(completedManifest.completedChunks, completedManifest.totalChunks);
  assert.equal(getAudioBookAvailability(completedManifest), 'complete');

  const afterComplete = await inspectAudioBookPackage('tree://root', blueprint.manifest.bookDir, storage);
  assert.equal(afterComplete.status, 'complete');

  // Phase 3: Delete AudioBook package -> cleanly removed
  await deleteAudioBookPackageData('tree://root', blueprint.manifest.bookDir, storage);
  const afterDelete = await inspectAudioBookPackage('tree://root', blueprint.manifest.bookDir, storage);
  assert.equal(afterDelete.status, 'none');
  assert.equal(afterDelete.manifest, null);
});

test('runAudioBookDownload interrupts active compression on pause and preserves the pending manifest', async () => {
  const storage = new MemoryAudioBookStorage();
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-compression-pause',
    bookTitle: 'Tạm dừng khi nén',
    sourceFilePath: 'tam-dung.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: makeSampleChapters(),
  });
  await storage.writeTextFile(
    'tree://root',
    blueprint.manifest.bookDir,
    AUDIOBOOK_MANIFEST_FILE,
    JSON.stringify(blueprint.manifest),
  );
  await storage.writeTextFile(
    'tree://root',
    blueprint.manifest.bookDir,
    AUDIOBOOK_SCRIPTS_FILE,
    JSON.stringify(blueprint.scripts),
  );

  let markCompressionStarted: () => void = () => undefined;
  const compressionStarted = new Promise<void>((resolve) => {
    markCompressionStarted = resolve;
  });
  const packager = new AudioPackager({
    name: 'abortable-aac',
    compress: async ({ signal }) => new Promise((_resolve, reject) => {
      markCompressionStarted();
      signal?.addEventListener(
        'abort',
        () => reject(new DOMException('Aborted', 'AbortError')),
        { once: true },
      );
    }),
  });
  const controller = new AbortController();
  const states: string[] = [];
  const download = runAudioBookDownload({
    folderUri: 'tree://root',
    bookId: blueprint.manifest.bookId,
    bookTitle: blueprint.manifest.bookTitle,
    sourceFilePath: blueprint.manifest.sourceFilePath,
    bookDir: blueprint.manifest.bookDir,
    voiceConfig: DEFAULT_VOICE_CONFIG,
    existingManifest: blueprint.manifest,
    signal: controller.signal,
    onProgress: (snapshot) => states.push(snapshot.state),
    storage,
    packager,
    synthesizeChunk: async () => ({
      blob: makeStereoWavBlob(12_000, 24_000),
      model: 'mock-tts',
      cached: false,
    }),
  });

  await compressionStarted;
  controller.abort();
  await assert.rejects(
    download,
    (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
  );

  assert.ok(states.includes('pausing'));
  assert.ok(states.includes('paused'));
  const saved = await inspectAudioBookPackage('tree://root', blueprint.manifest.bookDir, storage);
  assert.equal(saved.status, 'none');
  assert.equal(saved.manifest?.chunks[0].status, 'pending');
});

test('runAudioBookDownload migrates completed WAV chunks to M4A and persists the new path', async () => {
  const storage = new MemoryAudioBookStorage();
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-wav-migration',
    bookTitle: 'Nén bù WAV',
    sourceFilePath: 'migration.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: makeSampleChapters(),
  });
  const wavName = 'chunk_000.wav';
  const m4aName = 'chunk_000.m4a';
  const wavBase64 = uint8ArrayToBase64(new Uint8Array(await makeStereoWavBlob(240, 24_000).arrayBuffer()));
  await storage.writeBinaryFile('tree://root', blueprint.manifest.bookDir, wavName, wavBase64, 'audio/wav');

  const manifest: AudioBookManifest = {
    ...blueprint.manifest,
    chunks: blueprint.manifest.chunks.map((chunk, index) => {
      const filePath = index === 0 ? wavName : formatAudioBookChunkFileName(index, 'm4a');
      if (index > 0) {
        storage.files.set(`tree://root::${blueprint.manifest.bookDir}::${filePath}`, {
          type: 'binary',
          content: uint8ArrayToBase64(new Uint8Array([0x00, index])),
          mimeType: 'audio/mp4',
        });
      }
      return { ...chunk, status: 'done', filePath };
    }),
  };
  await storage.writeTextFile('tree://root', manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(manifest));
  await storage.writeTextFile('tree://root', manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

  const compressor: AudioCompressor = {
    name: 'migration-aac',
    async compress(input) {
      const bytes = new Uint8Array([0x4d, 0x34, 0x41]);
      return {
        blob: new Blob([bytes], { type: 'audio/mp4' }),
        base64: uint8ArrayToBase64(bytes),
        mimeType: 'audio/mp4',
        extension: 'm4a',
        durationMs: input.durationMs,
        sizeBytes: bytes.byteLength,
        audioFormat: {
          container: 'm4a',
          mimeType: 'audio/mp4',
          codec: 'aac-lc',
          channels: 1,
          sampleRate: input.sampleRate,
          bitrateKbps: input.targetBitrateKbps,
        },
      };
    },
  };
  const migrated = await runAudioBookDownload({
    folderUri: 'tree://root',
    bookId: manifest.bookId,
    bookTitle: manifest.bookTitle,
    sourceFilePath: manifest.sourceFilePath,
    bookDir: manifest.bookDir,
    voiceConfig: DEFAULT_VOICE_CONFIG,
    existingManifest: manifest,
    signal: new AbortController().signal,
    onProgress: () => undefined,
    storage,
    packager: new AudioPackager(compressor),
    synthesizeChunk: async () => {
      throw new Error('All chunks are already downloaded.');
    },
  });

  assert.equal(migrated.chunks[0].filePath, m4aName);
  assert.equal(migrated.chunks[0].status, 'done');
  assert.equal(migrated.audioFormat.container, 'm4a');
  assert.equal(storage.files.has(`tree://root::${manifest.bookDir}::${wavName}`), false);
  assert.equal(
    (await storage.readBinaryFile('tree://root', manifest.bookDir, m4aName))?.mimeType,
    'audio/mp4',
  );
});

test('runAudioBookDownload respects dispatcher concurrency and records the model for each chunk', async () => {
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const keys = ['key-a', 'key-b', 'key-c', 'key-d', 'key-e', 'key-f'];
  const values = new Map<string, string>([['gemini_api_keys_v1', JSON.stringify(keys)]]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });

  try {
    const storage = new MemoryAudioBookStorage();
    const longChapter: ExtractedEpubChapter = {
      ...makeSampleChapters()[0],
      text: 'Đây là câu văn thử nghiệm. '.repeat(1_200),
    };
    const blueprint = buildBlueprintFromExtractedChapters({
      bookId: 'book-parallel-workers',
      bookTitle: 'Tải song song',
      sourceFilePath: 'parallel.epub',
      voiceConfig: DEFAULT_VOICE_CONFIG,
      chapters: [
        longChapter,
        { ...longChapter, title: 'Chương 2', href: 'ch2.xhtml' },
      ],
    });
    await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(blueprint.manifest));
    await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

    let activeWorkers = 0;
    let maxActiveWorkers = 0;
    const cacheOwnerIds = new Set<string | undefined>();
    const completed = await runAudioBookDownload({
      folderUri: 'tree://root',
      bookId: blueprint.manifest.bookId,
      bookTitle: blueprint.manifest.bookTitle,
      sourceFilePath: blueprint.manifest.sourceFilePath,
      bookDir: blueprint.manifest.bookDir,
      voiceConfig: DEFAULT_VOICE_CONFIG,
      existingManifest: blueprint.manifest,
      signal: new AbortController().signal,
      onProgress: () => undefined,
      storage,
      packager: new AudioPackager(null),
      synthesizeChunk: async (_text, _settings, _signal, options) => {
        activeWorkers += 1;
        maxActiveWorkers = Math.max(maxActiveWorkers, activeWorkers);
        cacheOwnerIds.add(options?.bookId);
        await new Promise((resolve) => setTimeout(resolve, 60));
        activeWorkers -= 1;
        return { blob: makeStereoWavBlob(240, 24_000), model: 'test-model', cached: false };
      },
    });

    assert.ok(blueprint.manifest.totalChunks > 4);
    assert.equal(maxActiveWorkers, 2);
    assert.deepEqual([...cacheOwnerIds], [blueprint.manifest.bookId]);
    assert.equal(completed.completedChunks, completed.totalChunks);
    assert.ok(completed.chunks.every((chunk) => chunk.modelUsed === 'test-model'));
  } finally {
    if (previousStorage) {
      Object.defineProperty(globalThis, 'localStorage', previousStorage);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
});

test('runAudioBookDownload handles 400 copyright via Split -> Rewrite -> TTS -> paused_400 without aborting sibling workers', async () => {
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>([['gemini_api_keys_v1', JSON.stringify(['key-a', 'key-b'])]]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  try {
    clearStoredLogs();
    const storage = new MemoryAudioBookStorage();
    const longTextA = Array.from({ length: 85 }, (_, i) => `Câu bản quyền số ${i + 1} cần chia nhỏ để viết lại mượt mà.`).join(' ');
    const longTextB = Array.from({ length: 85 }, (_, i) => `Câu bình thường số ${i + 1} của phần sau không bị chặn.`).join(' ');
    const blueprint = buildBlueprintFromExtractedChapters({
      bookId: 'book-copyright-split-pause',
      bookTitle: 'Chia nhỏ và tạm dừng 400',
      sourceFilePath: 'split400.epub',
      voiceConfig: DEFAULT_VOICE_CONFIG,
      chapters: [
        { ...makeSampleChapters()[0], text: longTextA, wordCount: longTextA.split(/\s+/).length },
        { ...makeSampleChapters()[1], text: longTextB, wordCount: longTextB.split(/\s+/).length },
      ],
    });
    assert.ok(blueprint.manifest.totalChunks >= 2);
    await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(blueprint.manifest));
    await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

    const copyrightError = Object.assign(new Error('Copyright recitation blocked'), { status: 400 });
    const snapshots: AudioBookDownloadProgressSnapshot[] = [];
    const callOptions: Array<{
      splitDepth?: number;
      subIndex?: number;
      forceRewriteOnStart?: boolean;
      skipWholeChunkRewriteOn400?: boolean;
      speechOptions?: { stripChapterHeaders?: boolean };
    }> = [];
    let siblingSignalAborted = false;
    let siblingCompleted = false;

    const resultManifest = await runAudioBookDownload({
      folderUri: 'tree://root',
      bookId: blueprint.manifest.bookId,
      bookTitle: blueprint.manifest.bookTitle,
      sourceFilePath: blueprint.manifest.sourceFilePath,
      bookDir: blueprint.manifest.bookDir,
      voiceConfig: DEFAULT_VOICE_CONFIG,
      existingManifest: blueprint.manifest,
      signal: new AbortController().signal,
      onProgress: (snapshot) => {
        snapshots.push(snapshot);
      },
      storage,
      packager: new AudioPackager(null),
      maxConcurrency: 2,
      synthesizeChunk: async (_text, _settings, signal, options) => {
        callOptions.push({
          splitDepth: options?.splitDepth,
          subIndex: options?.subIndex,
          forceRewriteOnStart: options?.forceRewriteOnStart,
          skipWholeChunkRewriteOn400: options?.skipWholeChunkRewriteOn400,
          speechOptions: options?.speechOptions,
        });
        const isTargetChunkZero =
          options?.entryId === 'c0000' || Boolean(options?.entryId?.startsWith('c0000_'));
        // Sibling non-blocked chunk stays alive & finishes even while chunk 0 splits once (maxSplitDepth = 1)
        if (!isTargetChunkZero) {
          signal?.addEventListener('abort', () => {
            siblingSignalAborted = true;
          }, { once: true });
          await new Promise((resolve) => setTimeout(resolve, 40));
          siblingCompleted = true;
          return { blob: makeStereoWavBlob(240, 24_000), model: 'mock-tts', cached: false };
        }
        // Depth 0 -> 400 triggers split to depth 1 (s0, s1)
        if ((options?.splitDepth ?? 0) === 0) {
          throw copyrightError;
        }
        // Depth 1, subIndex 0 succeeds via forceRewriteOnStart; Depth 1, subIndex 1 hits 400 -> paused_400 directly (NO depth 2)
        if (options?.splitDepth === 1 && options?.subIndex === 0) {
          return { blob: makeStereoWavBlob(200, 24_000), model: 'mock-tts', cached: false, isCopyrightRewrite: true };
        }
        throw copyrightError;
      },
    });

    // Must enforce MAX_AUDIOBOOK_SPLIT_DEPTH = 1 and NOT abort sibling worker
    assert.equal(MAX_AUDIOBOOK_SPLIT_DEPTH, 1);
    assert.equal(siblingSignalAborted, false);
    assert.equal(siblingCompleted, true);
    const logsText = getStoredLogsText();
    assert.equal(logsText.includes('audiobook.queue.aborted'), false);
    assert.match(logsText, /audiobook\.copyright\.split/);
    assert.match(logsText, /"status":400/);
    assert.match(logsText, /"message":"Copyright recitation blocked"/);

    // Split sub-chunks must be dispatched ONLY at depth 1 with forceRewriteOnStart=true (no depth 2 recursion, no raw TTS retry on halves)
    const splitCalls = callOptions.filter((c) => (c.splitDepth ?? 0) >= 1);
    assert.equal(splitCalls.length, 2);
    assert.ok(splitCalls.every((c) => c.splitDepth === 1 && c.forceRewriteOnStart === true));
    assert.ok(callOptions.filter((c) => (c.splitDepth ?? 0) === 0).every((c) => c.skipWholeChunkRewriteOn400 === true));
    assert.ok(callOptions.every((c) => c.speechOptions?.stripChapterHeaders === true));

    // Returned manifest preserves 'done' chunks, immutable entryId/parentEntryId, and marks depth-1 s1 as 'paused_400'
    assert.ok(resultManifest.chunks.some((c) => c.status === 'done'));
    const paused400 = resultManifest.chunks.filter((c) => c.status === 'paused_400');
    assert.equal(paused400.length, 1);
    assert.equal(paused400[0].splitDepth, 1);
    assert.equal(paused400[0].subIndex, 1);
    assert.equal(paused400[0].entryId, 'c0000_d1_s1');
    assert.equal(paused400[0].parentEntryId, 'c0000');

    // Manifest and scripts.json stay strictly aligned 1:1 with sequential index 0..totalChunks-1
    const savedScripts = JSON.parse(
      (await storage.readTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE)) || '[]',
    ) as string[];
    assert.equal(resultManifest.chunks.length, savedScripts.length);
    assert.equal(resultManifest.totalChunks, savedScripts.length);
    assert.deepEqual(
      resultManifest.chunks.map((c) => c.index),
      Array.from({ length: resultManifest.totalChunks }, (_, idx) => idx),
    );

    // Final progress snapshot is 'paused_needs_retry' (NOT 'error')
    const lastSnapshot = snapshots[snapshots.length - 1];
    assert.equal(lastSnapshot?.state, 'paused_needs_retry');
    assert.ok((lastSnapshot?.paused400Chunks?.length || 0) >= 1);

    // Inspect & Resume: preserves all 'done' chunks, retries only paused_400/pending chunks and completes
    const inspected = await inspectAudioBookPackage('tree://root', blueprint.manifest.bookDir, storage);
    assert.equal(inspected.status, 'partial');
    const doneIndicesBeforeResume = new Set(
      resultManifest.chunks.filter((c) => c.status === 'done').map((c) => c.index),
    );
    const resumedIndices: number[] = [];
    const resumed = await runAudioBookDownload({
      folderUri: 'tree://root',
      bookId: blueprint.manifest.bookId,
      bookTitle: blueprint.manifest.bookTitle,
      sourceFilePath: blueprint.manifest.sourceFilePath,
      bookDir: blueprint.manifest.bookDir,
      voiceConfig: DEFAULT_VOICE_CONFIG,
      existingManifest: inspected.manifest!,
      signal: new AbortController().signal,
      onProgress: () => undefined,
      storage,
      packager: new AudioPackager(null),
      synthesizeChunk: async (_text, _settings, _signal, options) => {
        if (options?.chunkIndex !== undefined) resumedIndices.push(options.chunkIndex);
        return { blob: makeStereoWavBlob(180, 24_000), model: 'mock-tts', cached: false };
      },
    });
    assert.ok(resumedIndices.every((idx) => !doneIndicesBeforeResume.has(idx)));
    assert.equal(resumed.completedChunks, resumed.totalChunks);
    assert.equal(getAudioBookAvailability(resumed), 'complete');
  } finally {
    clearStoredLogs();
    if (previousStorage) {
      Object.defineProperty(globalThis, 'localStorage', previousStorage);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
});

test('runAudioBookDownload emits an estimated percentage while a chunk is still being synthesized', async () => {
  const storage = new MemoryAudioBookStorage();
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-chunk-progress',
    bookTitle: 'Tiến độ chunk',
    sourceFilePath: 'progress.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: makeSampleChapters(),
  });
  await storage.writeTextFile(
    'tree://root',
    blueprint.manifest.bookDir,
    AUDIOBOOK_MANIFEST_FILE,
    JSON.stringify(blueprint.manifest),
  );
  await storage.writeTextFile(
    'tree://root',
    blueprint.manifest.bookDir,
    AUDIOBOOK_SCRIPTS_FILE,
    JSON.stringify(blueprint.scripts),
  );

  const inFlightProgress: number[] = [];
  const manifest = await runAudioBookDownload({
    folderUri: 'tree://root',
    bookId: blueprint.manifest.bookId,
    bookTitle: blueprint.manifest.bookTitle,
    sourceFilePath: blueprint.manifest.sourceFilePath,
    bookDir: blueprint.manifest.bookDir,
    voiceConfig: DEFAULT_VOICE_CONFIG,
    existingManifest: blueprint.manifest,
    signal: new AbortController().signal,
    onProgress: (snapshot) => {
      if (snapshot.state === 'downloading' && snapshot.currentChunkPercent !== undefined) {
        inFlightProgress.push(snapshot.currentChunkPercent);
      }
    },
    storage,
    packager: new AudioPackager(null),
    synthesizeChunk: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      return { blob: makeStereoWavBlob(240, 24_000), model: 'test-model', cached: false };
    },
  });

  assert.ok(inFlightProgress.some((percent) => percent > 0 && percent < 100));
  assert.equal(manifest.completedChunks, manifest.totalChunks);
});

test('ETA helpers compute moving average and Vietnamese formatting cleanly', () => {
  const avg1 = updateMovingAvgDurationMs(0, 0, 4000);
  assert.equal(avg1, 4000);
  const avg2 = updateMovingAvgDurationMs(avg1, 1, 6000);
  assert.equal(avg2, 5000);

  const etaMs = estimateRemainingDownloadMs(
    {
      completedChunks: 2,
      totalChunks: 12,
      avgChunkDurationMs: 6000,
      voiceConfig: DEFAULT_VOICE_CONFIG,
    },
    2,
  );
  assert.equal(etaMs, 60_000);
  assert.equal(formatEtaVietnamese(45_000), 'Còn ~45 giây');
  assert.equal(formatEtaVietnamese(125_000), 'Còn ~2 phút');
  assert.equal(formatEtaVietnamese(3_900_000), 'Còn ~1 giờ 5 phút');
  assert.equal(formatEtaVietnamese(0), '');
});

test('AudioPackager preserves fallbackReason on codec error and skips copying already-mono PCM WAVs', async () => {
  const monoPcm = new Uint8Array(48_000);
  const { wavBytes } = createMonoWavBytesFromPcm16(monoPcm, 24_000, 1);
  const normalized = normalizeWavBytesToCompactMono(wavBytes, 'audio/wav');
  assert.equal(normalized.wavBytes, wavBytes);
  assert.equal(normalized.durationMs, 1000);

  const packager = new AudioPackager({
    name: 'timeout-simulator',
    async compress() {
      throw new Error('IllegalStateException: aac-encoder-timeout');
    },
  });
  const monoBuffer = wavBytes.buffer.slice(wavBytes.byteOffset, wavBytes.byteOffset + wavBytes.byteLength) as ArrayBuffer;
  const packaged = await packager.packageBlob(new Blob([monoBuffer], { type: 'audio/wav' }));
  assert.equal(packaged.extension, 'wav');
  assert.equal(packaged.fallbackReason, 'IllegalStateException: aac-encoder-timeout');
});

test('runAudioBookDownload marks WAV fallback chunks so Resume never re-compresses failed chunks endlessly', async () => {
  const storage = new MemoryAudioBookStorage();
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-no-retry-loop',
    bookTitle: 'Không lặp lại nén lỗi',
    sourceFilePath: 'no-loop.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: makeSampleChapters(),
  });
  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

  const wavBase64 = uint8ArrayToBase64(new Uint8Array(await makeStereoWavBlob(240, 24_000).arrayBuffer()));
  await storage.writeBinaryFile('tree://root', blueprint.manifest.bookDir, 'chunk_000.wav', wavBase64, 'audio/wav');
  const initialManifest: AudioBookManifest = {
    ...blueprint.manifest,
    chunks: blueprint.manifest.chunks.map((chunk, idx) =>
      idx === 0 ? { ...chunk, status: 'done', filePath: 'chunk_000.wav' } : chunk,
    ),
  };
  await storage.writeTextFile('tree://root', initialManifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(initialManifest));

  let compressAttempts = 0;
  const failingPackager = new AudioPackager({
    name: 'failing-aac',
    async compress() {
      compressAttempts += 1;
      throw new Error('IllegalStateException: aac-encoder-timeout');
    },
  });

  // Pause right on chunk 1 after chunk 0 migration falls back to WAV
  const controller1 = new AbortController();
  await assert.rejects(
    runAudioBookDownload({
      folderUri: 'tree://root',
      bookId: initialManifest.bookId,
      bookTitle: initialManifest.bookTitle,
      sourceFilePath: initialManifest.sourceFilePath,
      bookDir: initialManifest.bookDir,
      voiceConfig: DEFAULT_VOICE_CONFIG,
      existingManifest: initialManifest,
      signal: controller1.signal,
      onProgress: () => undefined,
      storage,
      packager: failingPackager,
      synthesizeChunk: async () => {
        controller1.abort();
        throw new DOMException('Paused', 'AbortError');
      },
    }),
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
  );
  assert.equal(compressAttempts, 1);

  const afterPause = await inspectAudioBookPackage('tree://root', initialManifest.bookDir, storage);
  assert.ok(afterPause.manifest);
  assert.equal(
    afterPause.manifest.chunks[0].compressionFallbackReason,
    'IllegalStateException: aac-encoder-timeout',
  );

  // Resume: chunk 0 already recorded compressionFallbackReason, so compressor is NOT called again for chunk 0!
  compressAttempts = 0;
  const completed = await runAudioBookDownload({
    folderUri: 'tree://root',
    bookId: initialManifest.bookId,
    bookTitle: initialManifest.bookTitle,
    sourceFilePath: initialManifest.sourceFilePath,
    bookDir: initialManifest.bookDir,
    voiceConfig: DEFAULT_VOICE_CONFIG,
    existingManifest: afterPause.manifest,
    signal: new AbortController().signal,
    onProgress: () => undefined,
    storage,
    packager: failingPackager,
    synthesizeChunk: async () => ({
      blob: makeStereoWavBlob(240, 24_000),
      model: 'mock-tts',
      cached: false,
    }),
  });
  // Only remaining pending chunks (totalChunks - 1) triggered compression
  assert.equal(compressAttempts, completed.totalChunks - 1);
  assert.equal(completed.completedChunks, completed.totalChunks);
});

test('runAudioBookDownload settles pause immediately without stale downloading events or redundant manifest writes', async () => {
  const storage = new MemoryAudioBookStorage();
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-fast-pause',
    bookTitle: 'Dừng tức thì',
    sourceFilePath: 'fast-pause.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: makeSampleChapters(),
  });
  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(blueprint.manifest));
  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

  let manifestWritesAfterStart = 0;
  const origWriteText = storage.writeTextFile.bind(storage);
  storage.writeTextFile = async (folderUri, bookDir, fileName, text) => {
    if (fileName === AUDIOBOOK_MANIFEST_FILE) manifestWritesAfterStart += 1;
    return origWriteText(folderUri, bookDir, fileName, text);
  };

  const controller = new AbortController();
  const observedStates: string[] = [];
  let markSynthWaiting!: () => void;
  const synthWaiting = new Promise<void>((resolve) => {
    markSynthWaiting = resolve;
  });

  const downloadPromise = runAudioBookDownload({
    folderUri: 'tree://root',
    bookId: blueprint.manifest.bookId,
    bookTitle: blueprint.manifest.bookTitle,
    sourceFilePath: blueprint.manifest.sourceFilePath,
    bookDir: blueprint.manifest.bookDir,
    voiceConfig: DEFAULT_VOICE_CONFIG,
    existingManifest: blueprint.manifest,
    signal: controller.signal,
    onProgress: (snapshot) => observedStates.push(snapshot.state),
    storage,
    packager: new AudioPackager(null),
    synthesizeChunk: async (_text, _settings, signal) =>
      new Promise((_resolve, reject) => {
        markSynthWaiting();
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Paused', 'AbortError')),
          { once: true },
        );
      }),
  });

  await synthWaiting;
  const startedAt = Date.now();
  controller.abort();
  await assert.rejects(
    downloadPromise,
    (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
  );
  const pauseLatencyMs = Date.now() - startedAt;

  assert.ok(pauseLatencyMs < 100);
  const pausingIndex = observedStates.indexOf('pausing');
  const pausedIndex = observedStates.indexOf('paused');
  assert.ok(pausingIndex >= 0);
  assert.ok(pausedIndex > pausingIndex);
  assert.equal(observedStates.slice(pausingIndex).includes('downloading'), false);
  assert.equal(manifestWritesAfterStart, 0);
});

test('mapViewportAnchorToManifestChunk matches Vietnamese visible excerpts despite punctuation/footnote DOM drift', () => {
  const places = ['bến sông Hồng', 'đồi chè Mộc Châu', 'cảng Hải Phòng', 'phố cổ Hội An', 'thung lũng Đà Lạt'];
  const actions = ['gỡ dây neo thuyền gỗ', 'mở cuốn sổ tay cũ', 'pha ấm trà sen nóng', 'soi đèn pin qua cửa sổ', 'đọc lại bức thư tay'];
  const times = ['rạng sáng', 'giữa trưa nắng', 'chiều muộn', 'đêm khuya tĩnh mịch', 'chập choạng tối'];
  const longText = Array.from({ length: 65 }, (_, idx) => {
    const place = places[idx % places.length];
    const action = actions[(idx * 2) % actions.length];
    const time = times[(idx * 3) % times.length];
    return `Chương bốn mục ${idx + 1}: Vào lúc ${time} tại vùng ${place} năm ${1950 + idx}, nhân vật Minh ${action} rồi bước tiếp ${idx * 17 + 11} thước dọc bờ đá. `;
  }).join(' ');

  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-excerpt-sync',
    bookTitle: 'Kiểm Thử Đồng Bộ Trang',
    sourceFilePath: 'sync.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: [
      {
        chapterIndex: 0,
        spineIndex: 4,
        href: 'Text/ch4.xhtml',
        locator: 'epubcfi(/6/10!/4/2)',
        title: 'Chương 4: Bến đò ngang',
        text: longText,
        wordCount: longText.split(/\s+/).length,
      },
    ],
  });

  assert.ok(blueprint.manifest.chunks.length >= 2);
  const targetChunk = blueprint.manifest.chunks[blueprint.manifest.chunks.length - 1];
  const targetScript = blueprint.scripts[targetChunk.index];
  const rawSlice = targetScript.slice(Math.floor(targetScript.length * 0.45), Math.floor(targetScript.length * 0.45) + 120);
  const domVisibleExcerpt = `[1] ${rawSlice.replace(/,/g, '; —').replace(/\s+/g, ' \u00AD ').trim()}`;

  // Even when charOffset / textLength from raw iframe DOM is significantly skewed, excerpt match pins exact chunk & fraction
  const mapped = mapViewportAnchorToManifestChunk(
    blueprint.manifest,
    {
      spineIndex: 4,
      charOffset: 100,
      textLength: Math.round(longText.length * 1.4),
      visibleExcerpt: domVisibleExcerpt,
    },
    blueprint.scripts,
  );

  assert.ok(mapped);
  assert.equal(mapped.matchedBy, 'text');
  assert.equal(mapped.chunk.index, targetChunk.index);
  assert.ok(mapped.intraChunkFraction > 0.3 && mapped.intraChunkFraction < 0.65);

  // Reverse direction: extract hint at fraction inside script and match back against noisy text
  const hint = extractChunkTextHintAtFraction(targetScript, 0.5);
  assert.ok(hint.length >= 16);
  const reverseMatchedOffset = findNormalizedExcerptMatchOffset(
    `Phần tiêu đề phụ [ghi chú 1]. ${targetScript}`,
    hint,
    Math.floor(targetScript.length * 0.5),
  );
  assert.ok(reverseMatchedOffset !== null && reverseMatchedOffset > 20);
});

test('cross-chapter audiobook chunks map playback fractions to the corresponding source spine', () => {
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-cross-chapter',
    bookTitle: 'Chunk Xuyên Chương',
    sourceFilePath: 'cross-chapter.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: [
      {
        chapterIndex: 0,
        spineIndex: 4,
        href: 'Text/ch1.xhtml',
        locator: 'chapter-1',
        title: 'Chương 1',
        text: 'Nội dung chương đầu. '.repeat(60),
        wordCount: 240,
      },
      {
        chapterIndex: 1,
        spineIndex: 5,
        href: 'Text/ch2.xhtml',
        locator: 'chapter-2',
        title: 'Chương 2',
        text: 'Nội dung chương tiếp theo. '.repeat(280),
        wordCount: 1120,
      },
    ],
  });
  const crossingChunk = blueprint.manifest.chunks.find((chunk) =>
    chunk.sourceSpans?.some((span) => span.spineIndex === 4) &&
    chunk.sourceSpans.some((span) => span.spineIndex === 5),
  );
  assert.ok(crossingChunk, 'Expected one chunk to span both EPUB chapters');

  const midpoint = mapAudioBookChunkFractionToSource(
    crossingChunk,
    0.75,
    blueprint.scripts[crossingChunk.index].length,
  );
  assert.equal(midpoint.spineIndex, 5);
  assert.ok(midpoint.charOffset > 0);
});

test('cross-chapter chunk fractions map to the exact chapter and never leak into adjacent source spans', () => {
  const chunk: AudioBookChunkEntry = {
    index: 4,
    chapterIndex: 1,
    spineIndex: 4,
    cfiOrAnchor: 'chapter-4',
    charStart: 80,
    charEnd: 720,
    chapterTextLength: 1000,
    sourceSpans: [
      {
        chapterIndex: 1,
        spineIndex: 4,
        sourceStart: 80,
        sourceEnd: 500,
        chunkStart: 0,
        chunkEnd: 420,
        chapterTextLength: 1000,
      },
      {
        chapterIndex: 2,
        spineIndex: 5,
        sourceStart: 0,
        sourceEnd: 220,
        chunkStart: 420,
        chunkEnd: 640,
        chapterTextLength: 220,
      },
    ],
    durationMs: 6400,
    status: 'done',
    filePath: 'chunk_0004.ogg',
  };

  const chapter1Start = mapAudioBookChunkFractionToSource(chunk, 0);
  assert.equal(chapter1Start.spineIndex, 4);
  assert.equal(chapter1Start.charOffset, 80);

  const chapter1Middle = mapAudioBookChunkFractionToSource(chunk, 420 / 640);
  assert.equal(chapter1Middle.spineIndex, 5);
  assert.ok(chapter1Middle.charOffset >= 0);
  assert.ok(chapter1Middle.charOffset <= 220);

  const chapter2End = mapAudioBookChunkFractionToSource(chunk, 1);
  assert.equal(chapter2End.spineIndex, 5);
  assert.equal(chapter2End.charOffset, 220);

  const atChapter4 = mapViewportAnchorToManifestChunk(
    {
      version: 1,
      chunkingPlanVersion: 2,
      bookId: 'cross-chapter-sync',
      bookTitle: 'Cross Chapter Sync',
      sourceFilePath: 'cross-chapter.epub',
      bookDir: 'cross-chapter',
      createdAt: 1,
      updatedAt: 1,
      audioFormat: {
        container: 'ogg',
        mimeType: 'audio/ogg',
        codec: 'opus',
        channels: 1,
        sampleRate: 24000,
        bitrateKbps: 24,
      },
      voiceConfig: DEFAULT_VOICE_CONFIG,
      totalChunks: 1,
      completedChunks: 1,
      avgChunkDurationMs: 6400,
      chunks: [chunk],
    },
    { spineIndex: 4, charOffset: 300, textLength: 1000 },
  );
  assert.equal(atChapter4?.chunk.index, 4);
  assert.ok((atChapter4?.intraChunkFraction || 0) > 0.2);
  assert.ok((atChapter4?.intraChunkFraction || 0) < 0.5);
});

test('copyright rewrite chunks stay synchronized within their original source chunk bounds', () => {
  const chunk: AudioBookChunkEntry = {
    index: 3,
    chapterIndex: 0,
    spineIndex: 2,
    cfiOrAnchor: 'chapter-2',
    charStart: 100,
    charEnd: 300,
    chapterTextLength: 500,
    sourceSpans: [{
      chapterIndex: 0,
      spineIndex: 2,
      sourceStart: 100,
      sourceEnd: 300,
      chunkStart: 0,
      chunkEnd: 200,
      chapterTextLength: 500,
    }],
    durationMs: 1000,
    status: 'done',
    filePath: 'chunk_0003.ogg',
    isCopyrightRewrite: true,
    rewriteSourceCharStart: 100,
    rewriteSourceCharEnd: 300,
  };

  for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
    const position = mapAudioBookChunkFractionToSource(chunk, fraction, 80);
    assert.equal(position.spineIndex, 2);
    assert.ok(position.charOffset >= 100);
    assert.ok(position.charOffset <= 300);
  }
});

test('mapViewportAnchorToManifestChunk scales proportional DOM textLength drift and clamps tail offsets', () => {
  const chapterText = 'Câu chuyện mùa hạ bên bờ sông lộng gió thổi qua hàng phi lao xanh rì rào. '.repeat(90);
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-scale-sync',
    bookTitle: 'Tỷ Lệ Văn Bản',
    sourceFilePath: 'scale.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: [
      {
        chapterIndex: 0,
        spineIndex: 2,
        href: 'Text/ch1.xhtml',
        locator: 'epubcfi(/6/6!/4/2)',
        title: 'Chương 1',
        text: chapterText,
        wordCount: chapterText.split(/\s+/).length,
      },
    ],
  });

  const lastChunk = blueprint.manifest.chunks[blueprint.manifest.chunks.length - 1];
  const simulatedDomLength = Math.round((lastChunk.chapterTextLength || chapterText.length) * 1.25);

  // Mid-last-chunk without excerpt -> scales cleanly via textLength
  const scaledMidOffset = Math.round(((lastChunk.charStart + lastChunk.charEnd) / 2) * 1.25);
  const mappedScaled = mapViewportAnchorToManifestChunk(blueprint.manifest, {
    spineIndex: 2,
    charOffset: scaledMidOffset,
    textLength: simulatedDomLength,
  });
  assert.ok(mappedScaled);
  assert.equal(mappedScaled.matchedBy, 'offset');
  assert.equal(mappedScaled.chunk.index, lastChunk.index);
  assert.ok(mappedScaled.intraChunkFraction > 0.35 && mappedScaled.intraChunkFraction < 0.7);

  // Beyond charEnd -> clamps tailFraction instead of jumping back to 0
  const mappedTail = mapViewportAnchorToManifestChunk(blueprint.manifest, {
    spineIndex: 2,
    charOffset: Math.round(lastChunk.charEnd * 1.25) + 40,
    textLength: simulatedDomLength,
  });
  assert.ok(mappedTail);
  assert.equal(mappedTail.chunk.index, lastChunk.index);
  assert.ok(mappedTail.intraChunkFraction > 0.8 && mappedTail.intraChunkFraction <= 0.92);
});

test('runAudioBookDownload schedules manifest saves asynchronously without stalling workers', async () => {
  const storage = new MemoryAudioBookStorage();
  const longText = Array.from(
    { length: 220 },
    (_, i) => `Câu thử nghiệm số ${i + 1} để kiểm tra ghi manifest không chặn luồng tải.`,
  ).join(' ');
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-async-manifest',
    bookTitle: 'Không nghẽn manifest',
    sourceFilePath: 'async-manifest.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: [
      {
        chapterIndex: 0,
        spineIndex: 1,
        href: 'ch1.xhtml',
        locator: 'epubcfi(/6/4!/4/2)',
        title: 'Chương 1',
        text: longText,
        wordCount: longText.split(/\s+/).length,
      },
      {
        chapterIndex: 1,
        spineIndex: 2,
        href: 'ch2.xhtml',
        locator: 'epubcfi(/6/6!/4/2)',
        title: 'Chương 2',
        text: longText,
        wordCount: longText.split(/\s+/).length,
      },
    ],
  });
  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(blueprint.manifest));
  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

  const origWriteText = storage.writeTextFile.bind(storage);
  let manifestWriteCount = 0;
  let releaseSlowManifest!: () => void;
  let markFirstManifestWriteStarted!: () => void;
  const firstManifestWriteStarted = new Promise<void>((resolve) => {
    markFirstManifestWriteStarted = resolve;
  });

  storage.writeTextFile = async (folderUri, bookDir, fileName, text) => {
    if (fileName === AUDIOBOOK_MANIFEST_FILE) {
      manifestWriteCount += 1;
      if (manifestWriteCount === 1) {
        markFirstManifestWriteStarted();
        await new Promise<void>((resolve) => {
          releaseSlowManifest = resolve;
        });
      }
    }
    return origWriteText(folderUri, bookDir, fileName, text);
  };

  let synthCallCount = 0;
  let markSecondChunkStarted!: () => void;
  const secondChunkStarted = new Promise<void>((resolve) => {
    markSecondChunkStarted = resolve;
  });

  const downloadPromise = runAudioBookDownload({
    folderUri: 'tree://root',
    bookId: blueprint.manifest.bookId,
    bookTitle: blueprint.manifest.bookTitle,
    sourceFilePath: blueprint.manifest.sourceFilePath,
    bookDir: blueprint.manifest.bookDir,
    voiceConfig: DEFAULT_VOICE_CONFIG,
    existingManifest: blueprint.manifest,
    signal: new AbortController().signal,
    onProgress: () => undefined,
    storage,
    packager: new AudioPackager(null),
    maxConcurrency: 1,
    synthesizeChunk: async () => {
      synthCallCount += 1;
      if (synthCallCount === 2) {
        markSecondChunkStarted();
      }
      return { blob: makeStereoWavBlob(120, 24_000), model: 'test-model', cached: false };
    },
  });

  // Worker must move to chunk #2 while chunk #1's manifest write is still paused
  await firstManifestWriteStarted;
  await secondChunkStarted;
  assert.ok(synthCallCount >= 2);

  releaseSlowManifest();
  const completed = await downloadPromise;
  assert.equal(completed.completedChunks, completed.totalChunks);
  const inspected = await inspectAudioBookPackage('tree://root', blueprint.manifest.bookDir, storage);
  assert.equal(inspected.manifest?.completedChunks, completed.totalChunks);
});

test('compression presets map Light/Medium/Max modes, persist preference, and parse Ogg Opus duration', () => {
  assert.equal(AUDIOBOOK_COMPRESSION_PRESETS.light.opusBitrateKbps, 32);
  assert.equal(AUDIOBOOK_COMPRESSION_PRESETS.medium.opusBitrateKbps, 24);
  assert.equal(AUDIOBOOK_COMPRESSION_PRESETS.max.opusBitrateKbps, 16);
  assert.equal(getAudioBookCompressionPreset(undefined).id, 'medium');

  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  });
  try {
    assert.equal(loadAudioBookCompressionMode(), 'medium');
    saveAudioBookCompressionMode('max');
    assert.equal(loadAudioBookCompressionMode(), 'max');
    saveAudioBookCompressionMode('light');
    assert.equal(loadAudioBookCompressionMode(), 'light');
  } finally {
    if (previousStorage) {
      Object.defineProperty(globalThis, 'localStorage', previousStorage);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }

  // Construct minimal Ogg Opus stream with OpusHead preSkip=312 and final OggS page granulePos = 48000*2 + 312 -> 2000ms
  const oggBytes = new Uint8Array(96);
  const view = new DataView(oggBytes.buffer);
  oggBytes.set([0x4f, 0x67, 0x67, 0x53], 0); // OggS header page
  oggBytes[26] = 1; // 1 segment
  oggBytes[27] = 19;
  oggBytes.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 28); // OpusHead
  view.setUint16(28 + 10, 312, true);
  // Final OggS page at offset 56
  oggBytes.set([0x4f, 0x67, 0x67, 0x53, 0x00], 56);
  view.setUint32(56 + 6, 48_000 * 2 + 312, true);
  view.setUint32(56 + 10, 0, true);
  assert.equal(readOggOpusDurationMs(oggBytes, 32), 2000);
});

test('runAudioBookDownload threads chosen Opus compression preset into packaging and manifest format', async () => {
  const storage = new MemoryAudioBookStorage();
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-opus-preset',
    bookTitle: 'Kiểm thử nén Opus',
    sourceFilePath: 'opus.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: makeSampleChapters(),
    compressionMode: 'max',
  });
  assert.equal(blueprint.manifest.audioFormat.container, 'ogg');
  assert.equal(blueprint.manifest.audioFormat.codec, 'opus');
  assert.equal(blueprint.manifest.audioFormat.bitrateKbps, 16);

  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(blueprint.manifest));
  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

  const seenTargets: Array<{ codec?: string; bitrate: number; fallback?: number }> = [];
  const mockOpusCompressor: AudioCompressor = {
    name: 'mock-opus',
    async compress(input) {
      seenTargets.push({
        codec: input.targetCodec,
        bitrate: input.targetBitrateKbps,
        fallback: input.fallbackBitrateKbps,
      });
      const oggHeader = new Uint8Array(32);
      oggHeader.set([0x4f, 0x67, 0x67, 0x53], 0);
      return {
        blob: new Blob([oggHeader], { type: 'audio/ogg' }),
        base64: uint8ArrayToBase64(oggHeader),
        mimeType: 'audio/ogg',
        extension: 'ogg',
        durationMs: input.durationMs,
        sizeBytes: oggHeader.byteLength,
        audioFormat: {
          container: 'ogg',
          mimeType: 'audio/ogg',
          codec: 'opus',
          channels: 1,
          sampleRate: input.sampleRate,
          bitrateKbps: input.targetBitrateKbps,
        },
      };
    },
  };

  const completed = await runAudioBookDownload({
    folderUri: 'tree://root',
    bookId: blueprint.manifest.bookId,
    bookTitle: blueprint.manifest.bookTitle,
    sourceFilePath: blueprint.manifest.sourceFilePath,
    bookDir: blueprint.manifest.bookDir,
    voiceConfig: DEFAULT_VOICE_CONFIG,
    compressionMode: 'max',
    existingManifest: blueprint.manifest,
    signal: new AbortController().signal,
    onProgress: () => undefined,
    storage,
    packager: new AudioPackager(mockOpusCompressor),
    synthesizeChunk: async () => ({
      blob: makeStereoWavBlob(12_000, 24_000),
      model: 'mock-tts',
      cached: false,
    }),
  });

  assert.ok(seenTargets.length > 0);
  assert.ok(seenTargets.every((entry) => entry.codec === 'opus' && entry.bitrate === 16 && entry.fallback === 24));
  assert.equal(completed.audioFormat.container, 'ogg');
  assert.equal(completed.audioFormat.codec, 'opus');
  assert.equal(completed.audioFormat.bitrateKbps, 16);
  assert.ok(completed.chunks.every((chunk) => chunk.filePath.endsWith('.ogg')));
});

test('isVoiceConfigEqual compares voice configurations accurately', () => {
  const base: AudioBookVoiceConfig = {
    mode: 'single',
    singleVoice: 'Charon',
    narratorVoice: 'Charon',
    characterVoice: 'Sulafat',
    stylePreset: 'default',
    presetId: 'default',
  };

  assert.equal(isVoiceConfigEqual(base, { ...base }), true);
  assert.equal(isVoiceConfigEqual(base, { ...base, singleVoice: 'Kore' }), false);
  assert.equal(isVoiceConfigEqual(base, { ...base, narratorVoice: 'Puck' }), false);
  assert.equal(isVoiceConfigEqual(base, { ...base, characterVoice: 'Fenrir' }), false);
  assert.equal(isVoiceConfigEqual(base, { ...base, mode: 'dialogue' }), false);
  assert.equal(isVoiceConfigEqual(base, { ...base, stylePreset: 'night-vov' }), false);
  assert.equal(isVoiceConfigEqual(base, { ...base, presetId: 'literature' }), false);
});

test('runAudioBookDownload dynamically syncs updated voiceConfig and emits currentModel', async () => {
  const storage = new MemoryAudioBookStorage();
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'test-sync-voice',
    bookTitle: 'Test Voice Sync',
    sourceFilePath: '/books/sync.epub',
    chapters: [
      {
        chapterIndex: 0,
        spineIndex: 0,
        href: 'ch1.xhtml',
        locator: 'epubcfi(/6/2)',
        title: 'Ch 1',
        text: 'Đoạn một. '.repeat(600),
        wordCount: 1200,
      },
      {
        chapterIndex: 1,
        spineIndex: 1,
        href: 'ch2.xhtml',
        locator: 'epubcfi(/6/4)',
        title: 'Ch 2',
        text: 'Đoạn hai. '.repeat(600),
        wordCount: 1200,
      },
    ],
    voiceConfig: DEFAULT_VOICE_CONFIG,
  });

  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(blueprint.manifest));
  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

  let liveVoice: AudioBookVoiceConfig = { ...DEFAULT_VOICE_CONFIG };
  const modelsSeenInSnapshots: string[] = [];
  const syntheticVoicesUsed: string[] = [];

  const completed = await runAudioBookDownload({
    folderUri: 'tree://root',
    bookId: blueprint.manifest.bookId,
    bookTitle: blueprint.manifest.bookTitle,
    sourceFilePath: blueprint.manifest.sourceFilePath,
    bookDir: blueprint.manifest.bookDir,
    voiceConfig: liveVoice,
    getVoiceConfig: () => liveVoice,
    existingManifest: blueprint.manifest,
    signal: new AbortController().signal,
    onProgress: (snapshot: AudioBookDownloadProgressSnapshot) => {
      if (snapshot.currentModel) {
        modelsSeenInSnapshots.push(snapshot.currentModel);
      }
    },
    storage,
    synthesizeChunk: async (text, settings, _signal, options) => {
      syntheticVoicesUsed.push(settings.singleVoice);
      const usedModel = 'gemini-3.8-flash-lite-tts';
      if (options?.onModelSelected) {
        options.onModelSelected(usedModel);
      }
      // After first chunk, user updates voice in settings
      if (text.includes('một')) {
        liveVoice = {
          ...DEFAULT_VOICE_CONFIG,
          singleVoice: 'Kore',
          stylePreset: 'calm',
        };
      }
      return {
        blob: makeStereoWavBlob(10_000, 24_000),
        model: usedModel,
        cached: false,
      };
    },
  });

  // First chunk uses Charon; subsequent chunks synthesized after voice update must pick up Kore
  assert.equal(syntheticVoicesUsed[0], 'Charon');
  assert.ok(syntheticVoicesUsed.length >= 2);
  assert.ok(syntheticVoicesUsed.slice(1).every((voice) => voice === 'Kore'));
  // Manifest should have updated its voiceConfig to the new one
  assert.equal(completed.voiceConfig.singleVoice, 'Kore');
  assert.equal(completed.voiceConfig.stylePreset, 'calm');
  // Snapshot reported the active TTS model
  assert.ok(modelsSeenInSnapshots.includes('gemini-3.8-flash-lite-tts'));
});

test('runAudioBookDownload lets healthy sibling worker finish on non-copyright error and preserves failedChunkIndex', async () => {
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>([['gemini_api_keys_v1', JSON.stringify(['key-a', 'key-b'])]]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  try {
    const storage = new MemoryAudioBookStorage();
    const longChapter: ExtractedEpubChapter = {
      ...makeSampleChapters()[0],
      text: 'Nội dung kiểm tra lỗi đơn lẻ. '.repeat(1_200),
    };
    const blueprint = buildBlueprintFromExtractedChapters({
      bookId: 'book-isolated-worker-error',
      bookTitle: 'Giữ luồng khỏe',
      sourceFilePath: 'isolated.epub',
      voiceConfig: DEFAULT_VOICE_CONFIG,
      chapters: [
        longChapter,
        { ...longChapter, title: 'Chương 2', href: 'ch2.xhtml' },
      ],
    });
    await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(blueprint.manifest));
    await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

    const networkError = Object.assign(new Error('This model is currently experiencing high demand.'), { status: 503 });
    let siblingAborted = false;
    let siblingCompleted = false;
    const snapshots: AudioBookDownloadProgressSnapshot[] = [];

    let markBothStarted!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      markBothStarted = resolve;
    });
    let startedCount = 0;

    await assert.rejects(
      () => runAudioBookDownload({
        folderUri: 'tree://root',
        bookId: blueprint.manifest.bookId,
        bookTitle: blueprint.manifest.bookTitle,
        sourceFilePath: blueprint.manifest.sourceFilePath,
        bookDir: blueprint.manifest.bookDir,
        voiceConfig: DEFAULT_VOICE_CONFIG,
        existingManifest: blueprint.manifest,
        signal: new AbortController().signal,
        onProgress: (s) => snapshots.push(s),
        storage,
        packager: new AudioPackager(null),
        maxConcurrency: 2,
        synthesizeChunk: async (_text, _settings, signal, options) => {
          startedCount += 1;
          if (startedCount === 2) markBothStarted();
          if (options?.chunkIndex === 0) {
            await bothStarted;
            throw networkError;
          }
          signal?.addEventListener('abort', () => {
            siblingAborted = true;
          }, { once: true });
          await new Promise((resolve) => setTimeout(resolve, 25));
          siblingCompleted = true;
          return { blob: makeStereoWavBlob(240, 24_000), model: 'gemini-3.8-flash-lite-tts', cached: false };
        },
      }),
      (err: unknown) => err === networkError,
    );

    assert.equal(siblingAborted, false);
    assert.equal(siblingCompleted, true);
    const errorSnapshot = snapshots.find((s) => s.state === 'error');
    assert.equal(errorSnapshot?.currentChunkIndex, 0);
    assert.equal(errorSnapshot?.abortReason, 'error');
    assert.equal(errorSnapshot?.completedChunks, 1);
  } finally {
    if (previousStorage) {
      Object.defineProperty(globalThis, 'localStorage', previousStorage);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
});

test('manifest cache makes completed AudioBook state available immediately and delete clears it', () => {
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });

  try {
    const manifest: AudioBookManifest = {
      version: 1,
      chunkingPlanVersion: 2,
      bookId: 'cached-audio',
      bookTitle: 'Cached Audio',
      sourceFilePath: 'cached.epub',
      bookDir: 'Cached_Audio',
      createdAt: 1,
      updatedAt: 2,
      avgChunkDurationMs: 5000,
      audioFormat: {
        container: 'ogg',
        mimeType: 'audio/ogg',
        codec: 'opus',
        channels: 1,
        sampleRate: 24000,
        bitrateKbps: 16,
      },
      voiceConfig: DEFAULT_VOICE_CONFIG,
      totalChunks: 1,
      completedChunks: 1,
      chunks: [{
        index: 0,
        entryId: 'c0000',
        parentChunkIndex: 0,
        splitDepth: 0,
        subIndex: 0,
        rewriteVersion: 0,
        chapterIndex: 0,
        spineIndex: 2,
        cfiOrAnchor: 'cached.xhtml',
        charStart: 0,
        charEnd: 100,
        chapterTextLength: 100,
        durationMs: 5000,
        status: 'done',
        filePath: 'chunk_000.ogg',
      }],
    };

    writeCachedAudioBookManifest('tree://root', manifest);
    const cached = readCachedAudioBookManifest('tree://root', 'Cached_Audio');
    assert.equal(cached?.completedChunks, 1);
    assert.equal(cached?.totalChunks, 1);
    assert.equal(getAudioBookAvailability(cached), 'complete');

    deleteCachedAudioBookManifest('tree://root', 'Cached_Audio');
    assert.equal(readCachedAudioBookManifest('tree://root', 'Cached_Audio'), null);
  } finally {
    if (previousStorage) {
      Object.defineProperty(globalThis, 'localStorage', previousStorage);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
});

test('fast manifest-only inspection preserves complete status before physical verification', async () => {
  const storage = new MemoryAudioBookStorage();
  const manifest: AudioBookManifest = {
    version: 1,
    chunkingPlanVersion: 2,
    bookId: 'fast-status',
    bookTitle: 'Fast Status',
    sourceFilePath: 'fast-status.epub',
    bookDir: 'Fast_Status',
    createdAt: 1,
    updatedAt: 2,
    avgChunkDurationMs: 5000,
    audioFormat: {
      container: 'ogg',
      mimeType: 'audio/ogg',
      codec: 'opus',
      channels: 1,
      sampleRate: 24000,
      bitrateKbps: 24,
    },
    voiceConfig: DEFAULT_VOICE_CONFIG,
    totalChunks: 1,
    completedChunks: 1,
    chunks: [{
      index: 0,
      entryId: 'c0000',
      parentChunkIndex: 0,
      splitDepth: 0,
      subIndex: 0,
      rewriteVersion: 0,
      chapterIndex: 0,
      spineIndex: 2,
      cfiOrAnchor: 'fast.xhtml',
      charStart: 0,
      charEnd: 100,
      chapterTextLength: 100,
      durationMs: 5000,
      status: 'done',
      filePath: 'chunk_000.ogg',
    }],
  };
  await storage.writeTextFile('tree://root', manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(manifest));

  const fast = await inspectAudioBookPackage('tree://root', manifest.bookDir, storage, false);
  assert.equal(fast.status, 'complete');
  assert.equal(fast.manifest?.completedChunks, 1);
  assert.equal(fast.manifest?.chunks[0].status, 'done');
});

test('inspectAudioBookPackage downgrades done chunks with missing physical files', async () => {
  const storage = new MemoryAudioBookStorage();
  const manifest: AudioBookManifest = {
    version: 1,
    chunkingPlanVersion: 2,
    bookId: 'missing-files',
    bookTitle: 'Missing Files',
    sourceFilePath: 'missing.epub',
    bookDir: 'Missing_Files',
    createdAt: 1,
    updatedAt: 1,
    avgChunkDurationMs: 1000,
    audioFormat: {
      container: 'ogg',
      mimeType: 'audio/ogg',
      codec: 'opus',
      channels: 1,
      sampleRate: 24000,
      bitrateKbps: 16,
    },
    voiceConfig: DEFAULT_VOICE_CONFIG,
    totalChunks: 1,
    completedChunks: 1,
    chunks: [{
      index: 0,
      entryId: 'c0000',
      parentChunkIndex: 0,
      splitDepth: 0,
      subIndex: 0,
      rewriteVersion: 0,
      chapterIndex: 0,
      spineIndex: 2,
      cfiOrAnchor: 'missing.xhtml',
      charStart: 0,
      charEnd: 100,
      chapterTextLength: 100,
      durationMs: 1000,
      status: 'done',
      filePath: 'chunk_000.ogg',
    }],
  };
  await storage.writeTextFile('tree://root', manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(manifest));

  const inspected = await inspectAudioBookPackage('tree://root', manifest.bookDir, storage);
  assert.equal(inspected.status, 'none');
  assert.equal(inspected.manifest?.completedChunks, 0);
  assert.equal(inspected.manifest?.chunks[0].status, 'pending');
});

test('inspectAudioBookPackage preserves legacy manifest backward compatibility and supports paused_400 status', async () => {
  const storage = new MemoryAudioBookStorage();
  const bookDir = 'Legacy_Book_dir';
  const legacyManifest = {
    bookId: 'legacy-1',
    bookTitle: 'Sách cũ',
    sourceFilePath: 'legacy.epub',
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    audioFormat: {
      container: 'ogg',
      mimeType: 'audio/ogg',
      codec: 'opus',
      channels: 1,
      sampleRate: 24000,
      bitrateKbps: 24,
    },
    voiceConfig: DEFAULT_VOICE_CONFIG,
    totalChunks: 2,
    completedChunks: 1,
    totalDurationMs: 5000,
    chunks: [
      {
        index: 0,
        chapterIndex: 0,
        spineIndex: 1,
        cfiOrAnchor: 'ch1.xhtml',
        charStart: 0,
        charEnd: 400,
        chapterTextLength: 800,
        durationMs: 5000,
        status: 'done',
        filePath: 'chunk_000.ogg',
      },
      {
        index: 1,
        chapterIndex: 0,
        spineIndex: 1,
        cfiOrAnchor: 'ch1.xhtml',
        charStart: 400,
        charEnd: 800,
        chapterTextLength: 800,
        durationMs: 0,
        status: 'paused_400',
        filePath: '',
        lastError: 'Blocked after depth 2',
      },
    ],
  };

  await storage.writeTextFile('tree://root', bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(legacyManifest));
  await storage.writeBinaryFile('tree://root', bookDir, 'chunk_000.ogg', uint8ArrayToBase64(new Uint8Array([0x4f, 0x67, 0x67, 0x53])), 'audio/ogg');

  const inspected = await inspectAudioBookPackage('tree://root', bookDir, storage);
  assert.equal(inspected.status, 'partial');
  assert.equal(inspected.manifest?.chunks[0].status, 'done');
  assert.equal(inspected.manifest?.chunks[1].status, 'paused_400');
  assert.equal(inspected.manifest?.chunks[1].lastError, 'Blocked after depth 2');
});

test('mapViewportAnchorToManifestChunk snaps inter-chunk gaps cleanly and handles split rewritten chunks', () => {
  const manifest: AudioBookManifest = {
    version: 1,
    bookId: 'book-split-map',
    bookTitle: 'Split Map',
    sourceFilePath: 'split.epub',
    bookDir: 'Split_Map',
    createdAt: 1,
    updatedAt: 1,
    audioFormat: { container: 'ogg', mimeType: 'audio/ogg', codec: 'opus', channels: 1, sampleRate: 24000, bitrateKbps: 24 },
    voiceConfig: DEFAULT_VOICE_CONFIG,
    totalChunks: 2,
    completedChunks: 2,
    avgChunkDurationMs: 5000,
    chunks: [
      {
        index: 0,
        chapterIndex: 0,
        spineIndex: 2,
        cfiOrAnchor: 'ch1.xhtml',
        charStart: 0,
        charEnd: 290,
        chapterTextLength: 600,
        durationMs: 5000,
        status: 'done',
        filePath: 'chunk_000_d1_s0.ogg',
        parentChunkIndex: 0,
        splitDepth: 1,
        subIndex: 0,
        sourceStartOffset: 0,
        sourceEndOffset: 290,
      },
      {
        index: 1,
        chapterIndex: 0,
        spineIndex: 2,
        cfiOrAnchor: 'ch1.xhtml',
        charStart: 310,
        charEnd: 600,
        chapterTextLength: 600,
        durationMs: 5000,
        status: 'done',
        filePath: 'chunk_000_d1_s1.ogg',
        parentChunkIndex: 0,
        splitDepth: 1,
        subIndex: 1,
        sourceStartOffset: 310,
        sourceEndOffset: 600,
        isCopyrightRewrite: true,
        rewriteSourceCharStart: 310,
        rewriteSourceCharEnd: 600,
      },
    ],
  };

  // Offset 298 lies in the whitespace gap between chunk 0 (0..290) and chunk 1 (310..600)
  const gapMapped = mapViewportAnchorToManifestChunk(manifest, {
    spineIndex: 2,
    charOffset: 298,
    textLength: 600,
  });
  assert.ok(gapMapped);
  assert.equal(gapMapped.chunk.index, 0);
  assert.ok(gapMapped.intraChunkFraction >= 0.9);

  // Reverse mapping inside rewritten split chunk stays strictly inside [310..600]
  const reverseMid = mapAudioBookChunkFractionToSource(manifest.chunks[1], 0.5, 420);
  assert.equal(reverseMid.spineIndex, 2);
  assert.ok(reverseMid.charOffset >= 310 && reverseMid.charOffset <= 600);
});

test('runAudioBookDownload synchronizes entryId, live chunkIndex, bounded OGG queue (<=2) and skipCompression without duplicate compression', async () => {
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>([['gemini_api_keys_v1', JSON.stringify(['key-1', 'key-2', 'key-3'])]]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  try {
    const storage = new MemoryAudioBookStorage();
    const chText = (label: string) => Array.from({ length: 60 }, (_, i) => `${label} câu số ${i + 1} mượt mà.`).join(' ');
    const blueprint = buildBlueprintFromExtractedChapters({
      bookId: 'book-live-sync-ogg',
      bookTitle: 'Đồng bộ ID và nén OGG',
      sourceFilePath: 'sync.epub',
      voiceConfig: DEFAULT_VOICE_CONFIG,
      chapters: [
        { ...makeSampleChapters()[0], text: chText('Đoạn đầu bản quyền'), wordCount: 540 },
        { ...makeSampleChapters()[1], text: chText('Đoạn hai an toàn'), wordCount: 540 },
        { ...makeSampleChapters()[1], chapterIndex: 2, spineIndex: 3, href: 'ch3.xhtml', text: chText('Đoạn ba an toàn'), wordCount: 540 },
      ],
    });
    await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(blueprint.manifest));
    await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

    let activeCompressions = 0;
    let maxConcurrentCompressions = 0;
    const boundedMockCompressor: AudioCompressor = {
      name: 'mock-bounded-opus',
      async compress(input) {
        activeCompressions += 1;
        maxConcurrentCompressions = Math.max(maxConcurrentCompressions, activeCompressions);
        await new Promise((r) => setTimeout(r, 15));
        activeCompressions -= 1;
        const oggHeader = new Uint8Array(24);
        oggHeader.set([0x4f, 0x67, 0x67, 0x53], 0);
        return {
          blob: new Blob([oggHeader], { type: 'audio/ogg' }),
          base64: uint8ArrayToBase64(oggHeader),
          mimeType: 'audio/ogg',
          extension: 'ogg',
          durationMs: input.durationMs,
          sizeBytes: oggHeader.byteLength,
          audioFormat: {
            container: 'ogg',
            mimeType: 'audio/ogg',
            codec: 'opus',
            channels: 1,
            sampleRate: input.sampleRate,
            bitrateKbps: input.targetBitrateKbps,
          },
        };
      },
    };

    const packager = new AudioPackager(boundedMockCompressor);
    const skipCompressionFlags: Array<boolean | undefined> = [];
    const liveIndicesObservedAfterSplit: Array<{ entryId?: string; before: number; after?: number; total?: number }> = [];

    const completed = await runAudioBookDownload({
      folderUri: 'tree://root',
      bookId: blueprint.manifest.bookId,
      bookTitle: blueprint.manifest.bookTitle,
      sourceFilePath: blueprint.manifest.sourceFilePath,
      bookDir: blueprint.manifest.bookDir,
      voiceConfig: DEFAULT_VOICE_CONFIG,
      existingManifest: blueprint.manifest,
      signal: new AbortController().signal,
      onProgress: () => undefined,
      storage,
      packager,
      maxConcurrency: 3,
      synthesizeChunk: async (_text, _settings, _signal, options) => {
        skipCompressionFlags.push(options?.skipCompression);
        if (options?.entryId === 'c0000' && (options?.splitDepth ?? 0) === 0) {
          await new Promise((r) => setTimeout(r, 10));
          throw Object.assign(new Error('RECITATION'), { status: 400 });
        }
        // Sibling worker waits long enough for chunk 0 split to shift chunk indices +1
        if (options?.entryId === 'c0001') {
          const beforeIdx = options?.chunkIndex ?? -1;
          await new Promise((r) => setTimeout(r, 40));
          liveIndicesObservedAfterSplit.push({
            entryId: options?.entryId,
            before: beforeIdx,
            after: options?.getChunkIndex?.(),
            total: options?.getTotalChunks?.(),
          });
        }
        return {
          blob: makeStereoWavBlob(1200, 24_000),
          model: 'mock-tts',
          cached: false,
        };
      },
    });

    // 1. skipCompression was always true -> no double compression inside synthesize
    assert.ok(skipCompressionFlags.length > 0 && skipCompressionFlags.every((flag) => flag === true));
    // 2. Bounded compression queue never exceeded 2 concurrent jobs despite maxConcurrency=3
    assert.ok(maxConcurrentCompressions >= 1 && maxConcurrentCompressions <= 2);
    // 3. Live chunkIndex & totalChunks updated immediately when chunk 0 split shifted chunk 1 -> 2
    assert.equal(liveIndicesObservedAfterSplit.length, 1);
    assert.equal(liveIndicesObservedAfterSplit[0].entryId, 'c0001');
    assert.equal(liveIndicesObservedAfterSplit[0].before, 1);
    assert.equal(liveIndicesObservedAfterSplit[0].after, 2);
    assert.equal(liveIndicesObservedAfterSplit[0].total, completed.totalChunks);
    assert.equal(completed.chunks[0].entryId, 'c0000_d1_s0');
    assert.equal(completed.chunks[1].entryId, 'c0000_d1_s1');
    assert.equal(completed.chunks[2].entryId, 'c0001');
    assert.equal(formatAudioBookChunkEntryId(1, 0, 0), 'c0001');
  } finally {
    clearStoredLogs();
    if (previousStorage) {
      Object.defineProperty(globalThis, 'localStorage', previousStorage);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }
});

test('mapViewportAnchorToManifestChunk and mapAudioBookChunkFractionToSource stay proportional on short chunk 0 vs longer chunk 1', () => {
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-short-first',
    bookTitle: 'Chunk đầu ngắn',
    sourceFilePath: 'short0.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: [
      {
        chapterIndex: 0,
        spineIndex: 1,
        href: 'ch1.xhtml',
        locator: 'ch1.xhtml',
        title: 'Mở đầu',
        // ~400 words short chunk followed by ~1,000 words chunk
        text: 'Đây là đoạn mở đầu ngắn gọn đọc nhanh trong phần giới thiệu. '.repeat(35) +
          'Còn đây là nội dung chính dài hơn nhiều nằm ở phần tiếp theo của chương một. '.repeat(65),
        wordCount: 1500,
      },
    ],
  });
  const ch0 = blueprint.manifest.chunks[0];
  const mapped0 = mapViewportAnchorToManifestChunk(
    blueprint.manifest,
    { spineIndex: 1, charOffset: Math.floor((ch0.charStart + ch0.charEnd) / 2), textLength: ch0.chapterTextLength },
    blueprint.scripts,
  );
  assert.ok(mapped0);
  assert.equal(mapped0.chunk.index, 0);
  assert.ok(mapped0.intraChunkFraction > 0.35 && mapped0.intraChunkFraction < 0.65);

  const reverse = mapAudioBookChunkFractionToSource(
    ch0,
    0.5,
    blueprint.scripts[0].length,
  );
  assert.equal(reverse.spineIndex, 1);
  assert.ok(reverse.charOffset > ch0.charStart && reverse.charOffset < ch0.charEnd);
});

test('mapViewportAnchorToManifestChunk snaps front-matter/TOC anchors (spineIndex 0/1) directly to chunk 0 start', () => {
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-frontmatter-snap',
    bookTitle: 'Thời xa vắng',
    sourceFilePath: 'thoi-xa-vang.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: [
      {
        chapterIndex: 0,
        spineIndex: 2,
        href: 'OEBPS/1.html',
        locator: 'OEBPS/1.html',
        title: 'Chương 1',
        text: 'Nội dung chương một bắt đầu tại spine số 2 sau trang bìa và mục lục. '.repeat(80),
        wordCount: 1200,
      },
      {
        chapterIndex: 1,
        spineIndex: 3,
        href: 'OEBPS/2.html',
        locator: 'OEBPS/2.html',
        title: 'Chương 2',
        text: 'Nội dung chương hai tiếp nối sau đó. '.repeat(80),
        wordCount: 800,
      },
    ],
  });

  for (const frontMatterSpine of [0, 1]) {
    const mapped = mapViewportAnchorToManifestChunk(
      blueprint.manifest,
      { spineIndex: frontMatterSpine, charOffset: 0, textLength: 0 },
      blueprint.scripts,
    );
    assert.ok(mapped);
    assert.equal(mapped.chunk.index, 0);
    assert.equal(mapped.intraChunkFraction, 0);
    assert.equal(mapped.matchedBy, 'spine-snap');
  }
});

test('runAudioBookDownload batches manifest checkpoint writes every 4 chunks and flushes on completion', async () => {
  const storage = new MemoryAudioBookStorage();
  const chapterText = Array.from(
    { length: 90 },
    (_, i) => `Câu thử nghiệm batch manifest số ${i + 1} giúp kiểm chứng ghi gộp bốn đoạn.`,
  ).join(' ');
  const blueprint = buildBlueprintFromExtractedChapters({
    bookId: 'book-batch-manifest',
    bookTitle: 'Ghi gộp manifest',
    sourceFilePath: 'batch-manifest.epub',
    voiceConfig: DEFAULT_VOICE_CONFIG,
    chapters: Array.from({ length: 5 }, (_, idx) => ({
      chapterIndex: idx,
      spineIndex: idx + 1,
      href: `ch${idx + 1}.xhtml`,
      locator: `epubcfi(/6/${(idx + 1) * 2}!/4/2)`,
      title: `Chương ${idx + 1}`,
      text: chapterText,
      wordCount: chapterText.split(/\s+/).length,
    })),
  });
  assert.ok(blueprint.manifest.totalChunks >= 5, `expected >=5 chunks, got ${blueprint.manifest.totalChunks}`);

  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(blueprint.manifest));
  await storage.writeTextFile('tree://root', blueprint.manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(blueprint.scripts));

  const origWriteText = storage.writeTextFile.bind(storage);
  const manifestWritesAtSynthCall: Array<{ synthCall: number; completedChunks: number }> = [];
  let synthCalls = 0;

  storage.writeTextFile = async (folderUri, bookDir, fileName, text) => {
    if (fileName === AUDIOBOOK_MANIFEST_FILE) {
      const parsed = JSON.parse(text) as { completedChunks: number };
      manifestWritesAtSynthCall.push({ synthCall: synthCalls, completedChunks: parsed.completedChunks });
    }
    return origWriteText(folderUri, bookDir, fileName, text);
  };

  const completed = await runAudioBookDownload({
    folderUri: 'tree://root',
    bookId: blueprint.manifest.bookId,
    bookTitle: blueprint.manifest.bookTitle,
    sourceFilePath: blueprint.manifest.sourceFilePath,
    bookDir: blueprint.manifest.bookDir,
    voiceConfig: DEFAULT_VOICE_CONFIG,
    existingManifest: blueprint.manifest,
    signal: new AbortController().signal,
    onProgress: () => undefined,
    storage,
    packager: new AudioPackager(null),
    maxConcurrency: 1,
    synthesizeChunk: async () => {
      synthCalls += 1;
      return { blob: makeStereoWavBlob(120, 24_000), model: 'test-model', cached: false };
    },
  });

  assert.equal(completed.completedChunks, completed.totalChunks);
  assert.ok(
    manifestWritesAtSynthCall.length < completed.totalChunks,
    `expected batched manifest writes (< ${completed.totalChunks}), got ${manifestWritesAtSynthCall.length}`,
  );
  assert.equal(manifestWritesAtSynthCall[0]?.completedChunks, 4);
  assert.equal(manifestWritesAtSynthCall[manifestWritesAtSynthCall.length - 1]?.completedChunks, completed.totalChunks);
});

test('resolveAudioBookPackage and reconcileEbookAudioBookStatus match copied AudioBook packages across devices', async () => {
  const storage = new MemoryAudioBookStorage();
  const device1BookId = 'ebook_0131dea3-d8fb-45ee-aa20-45fdf4920af5';
  const device1BookDir = sanitizeAudioBookFolderName('Tắt đèn', device1BookId);
  const nfdCopiedBookDir = device1BookDir.normalize('NFD');
  const manifest: AudioBookManifest = {
    version: 1,
    chunkingPlanVersion: 2,
    bookId: device1BookId,
    bookTitle: 'Tắt đèn',
    sourceFilePath: 'eBooks/Tắt Đèn - Ngô Tất Tố.epub',
    bookDir: device1BookDir,
    voiceConfig: DEFAULT_VOICE_CONFIG,
    totalChunks: 1,
    completedChunks: 1,
    avgChunkDurationMs: 423160,
    audioFormat: {
      container: 'ogg',
      mimeType: 'audio/ogg',
      codec: 'opus',
      channels: 1,
      sampleRate: 24000,
      bitrateKbps: 16,
    },
    createdAt: 1000,
    updatedAt: 2000,
    chunks: [
      {
        index: 0,
        chapterIndex: 0,
        spineIndex: 2,
        cfiOrAnchor: 'OEBPS/1.html',
        charStart: 0,
        charEnd: 100,
        chapterTextLength: 100,
        durationMs: 423160,
        status: 'done',
        filePath: 'chunk_000.ogg',
      },
    ],
  };

  await storage.writeTextFile('tree://phone2', nfdCopiedBookDir, AUDIOBOOK_MANIFEST_FILE, JSON.stringify(manifest));
  await storage.writeBinaryFile('tree://phone2', nfdCopiedBookDir, 'chunk_000.ogg', 'AAAA', 'audio/ogg');

  let scanAllCalls = 0;
  const portableStorage: AudioBookStorageBackend = {
    readTextFile: (folderUri, bookDir, fileName) => storage.readTextFile(folderUri, bookDir, fileName),
    writeTextFile: (folderUri, bookDir, fileName, text) => storage.writeTextFile(folderUri, bookDir, fileName, text),
    readBinaryFile: (folderUri, bookDir, fileName) => storage.readBinaryFile(folderUri, bookDir, fileName),
    writeBinaryFile: (folderUri, bookDir, fileName, base64, mimeType) =>
      storage.writeBinaryFile(folderUri, bookDir, fileName, base64, mimeType),
    scanPackages: (folderUri, bookDirs) => storage.scanPackages(folderUri, bookDirs),
    scanAllPackages: async (folderUri) => {
      scanAllCalls += 1;
      return storage.scanPackages(folderUri, [nfdCopiedBookDir]);
    },
    deleteFile: (folderUri, bookDir, fileName) => storage.deleteFile(folderUri, bookDir, fileName),
    deletePackage: (folderUri, bookDir) => storage.deletePackage(folderUri, bookDir),
  };

  // Phone 2 has a different bookId, renamed root folder, and capitalized title
  const device2Book: EbookRecord = {
    id: 'ebook_99999999-aaaa-bbbb-cccc-111111111111',
    title: 'Tắt Đèn',
    author: 'Ngô Tất Tố',
    publisher: '',
    category: 'Văn học',
    summary: '',
    filePath: 'KhoEbookCopy/Tắt Đèn - Ngô Tất Tố.epub',
    format: 'epub',
    fileAvailable: true,
    hasAudioBook: false,
  };

  const reconciled = await reconcileEbookAudioBookStatus([device2Book], 'tree://phone2', portableStorage);
  assert.equal(scanAllCalls, 1);
  assert.equal(reconciled[0].hasAudioBook, true);

  const resolved = await resolveAudioBookPackage(
    'tree://phone2',
    {
      bookId: device2Book.id,
      bookTitle: device2Book.title,
      filePath: device2Book.filePath,
      expectedBookDir: sanitizeAudioBookFolderName(device2Book.title, device2Book.id),
    },
    portableStorage,
    true,
  );
  assert.equal(resolved.status, 'complete');
  assert.equal(resolved.bookDir, nfdCopiedBookDir);
  assert.equal(resolved.manifest?.completedChunks, 1);
  assert.equal(resolved.manifest?.bookDir, nfdCopiedBookDir);
});









