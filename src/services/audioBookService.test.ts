import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUDIOBOOK_SPEECH_PROFILE,
  AudioPackager,
  base64ToUint8Array,
  createMonoWavBytesFromPcm16,
  normalizeWavBytesToCompactMono,
  uint8ArrayToBase64,
  type AudioCompressor,
} from './audioPackager';
import {
  AUDIOBOOK_MANIFEST_FILE,
  AUDIOBOOK_SCRIPTS_FILE,
  buildBlueprintFromExtractedChapters,
  deleteAudioBookPackageData,
  estimateRemainingDownloadMs,
  formatEtaVietnamese,
  getAudioBookAvailability,
  inspectAudioBookPackage,
  mapSpineOffsetToManifestChunk,
  readOfflineAudioChunk,
  runAudioBookDownload,
  updateMovingAvgDurationMs,
  type AudioBookManifest,
  type AudioBookVoiceConfig,
} from './audioBookService';
import { sanitizeAudioBookFolderName, type AudioBookStorageBackend } from './audioBookStorage';
import type { ExtractedEpubChapter } from './epubContentExtractor';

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
        'Nhân vật chính bước xuống thuyền gỗ nhỏ mang theo chiếc va li da sờn cũ cùng cuốn sổ tay ghi chép hành trình dài suốt ba năm qua. '.repeat(8),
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
        'Người dân nơi đây vẫn giữ thói quen nhóm bếp củi từ tờ mờ sáng để hong khô từng mẻ lá thuốc hái vội chiều hôm trước. '.repeat(8),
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
  const failingCompressor: AudioCompressor = {
    name: 'failing',
    async compress() {
      throw new Error('codec unavailable');
    },
  };
  const fallbackPackager = new AudioPackager(failingCompressor);
  const fallbackChunk = await fallbackPackager.packageBlob(stereoBlob);
  assert.equal(fallbackChunk.extension, 'wav');
  assert.equal(fallbackChunk.mimeType, 'audio/wav');
  assert.equal(fallbackChunk.audioFormat.channels, 1);
  assert.equal(fallbackChunk.durationMs, 1000);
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
