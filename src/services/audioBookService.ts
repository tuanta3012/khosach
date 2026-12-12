import { extractEpubFromBuffer, type ExtractedEpubChapter } from './epubContentExtractor';
import { chunkEpubChapters } from './readerTextChunker';
import {
  AUDIOBOOK_SPEECH_PROFILE,
  AudioPackager,
  defaultAudioPackager,
  type AudioBookAudioFormat,
} from './audioPackager';
import {
  defaultAudioBookStorage,
  sanitizeAudioBookFolderName,
  type AudioBookStorageBackend,
} from './audioBookStorage';
import {
  READER_TTS_STYLE_PRESETS,
  generateReaderTtsAudio,
  type ReaderTtsSettings,
} from './readerTtsService';
import { isAbortLikeError } from './readerTtsCoordinator';

export const AUDIOBOOK_MANIFEST_FILE = 'manifest.json';
export const AUDIOBOOK_SCRIPTS_FILE = 'scripts.json';

export interface AudioBookVoiceConfig {
  mode: 'single' | 'dialogue';
  singleVoice: string;
  narratorVoice: string;
  characterVoice: string;
  stylePreset: string;
}

export type AudioBookChunkStatus = 'pending' | 'done';

export interface AudioBookChunkEntry {
  index: number;
  chapterIndex: number;
  spineIndex: number;
  chapterTitle?: string;
  cfiOrAnchor: string;
  charStart: number;
  charEnd: number;
  chapterTextLength: number;
  durationMs: number;
  status: AudioBookChunkStatus;
  filePath: string;
}

export interface AudioBookManifest {
  version: 1;
  bookId: string;
  bookTitle: string;
  sourceFilePath: string;
  bookDir: string;
  voiceConfig: AudioBookVoiceConfig;
  totalChunks: number;
  completedChunks: number;
  avgChunkDurationMs: number;
  audioFormat: AudioBookAudioFormat;
  createdAt: number;
  updatedAt: number;
  chunks: AudioBookChunkEntry[];
}

export type AudioBookAvailabilityStatus = 'none' | 'partial' | 'complete';

export type AudioBookDownloadState =
  | 'idle'
  | 'preparing'
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'error';

export interface AudioBookInspectionResult {
  status: AudioBookAvailabilityStatus;
  bookDir: string;
  manifest: AudioBookManifest | null;
}

export interface AudioBookDownloadProgressSnapshot {
  state: AudioBookDownloadState;
  completedChunks: number;
  totalChunks: number;
  percent: number;
  avgChunkDurationMs: number;
  estimatedRemainingMs: number | null;
  currentChunkIndex: number;
  message: string;
  manifest: AudioBookManifest | null;
}

export interface AudioBookBlueprint {
  manifest: AudioBookManifest;
  scripts: string[];
}

export function formatAudioBookChunkFileName(index: number, extension: string): string {
  const padded = String(Math.max(0, Math.floor(index))).padStart(3, '0');
  const safeExt = (extension || 'm4a').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'm4a';
  return `chunk_${padded}.${safeExt}`;
}

export function toAudioBookVoiceConfig(settings: ReaderTtsSettings): AudioBookVoiceConfig {
  return {
    mode: settings.mode === 'dialogue' ? 'dialogue' : 'single',
    singleVoice: settings.singleVoice,
    narratorVoice: settings.narratorVoice,
    characterVoice: settings.characterVoice,
    stylePreset: settings.stylePreset,
  };
}

export function voiceConfigToReaderTtsSettings(
  config: AudioBookVoiceConfig,
  baseSettings?: ReaderTtsSettings,
): ReaderTtsSettings {
  const preset =
    READER_TTS_STYLE_PRESETS.find((item) => item.id === config.stylePreset) ||
    READER_TTS_STYLE_PRESETS[0];

  return {
    mode: config.mode === 'dialogue' ? 'dialogue' : 'single',
    region: 'north',
    singleVoice: config.singleVoice || baseSettings?.singleVoice || 'Charon',
    narratorVoice: config.narratorVoice || baseSettings?.narratorVoice || 'Charon',
    characterVoice: config.characterVoice || baseSettings?.characterVoice || 'Sulafat',
    character1Voice: config.characterVoice || baseSettings?.character1Voice || 'Sulafat',
    character2Voice: config.characterVoice || baseSettings?.character2Voice || 'Sulafat',
    stylePreset: preset.id,
    style: preset.style,
  };
}

export function getAudioBookAvailability(manifest: AudioBookManifest | null): AudioBookAvailabilityStatus {
  if (!manifest || manifest.totalChunks <= 0) return 'none';
  const doneCount = manifest.chunks.filter((chunk) => chunk.status === 'done').length;
  if (doneCount === 0) return 'none';
  if (doneCount >= manifest.totalChunks) return 'complete';
  return 'partial';
}

export function recalculateManifestSummary(manifest: AudioBookManifest): AudioBookManifest {
  const doneChunks = manifest.chunks.filter((chunk) => chunk.status === 'done');
  return {
    ...manifest,
    totalChunks: manifest.chunks.length,
    completedChunks: doneChunks.length,
    updatedAt: Date.now(),
  };
}

export function updateMovingAvgDurationMs(
  previousAvgMs: number,
  completedSampleCount: number,
  sampleDurationMs: number,
): number {
  const safeSample = Math.max(200, Math.round(sampleDurationMs));
  if (completedSampleCount <= 0 || previousAvgMs <= 0) {
    return safeSample;
  }
  if (completedSampleCount < 4) {
    return Math.round((previousAvgMs * completedSampleCount + safeSample) / (completedSampleCount + 1));
  }
  // EMA weight 0.35 adapts quickly to rate-limit waits while smoothing spikes
  return Math.round(previousAvgMs * 0.65 + safeSample * 0.35);
}

export function estimateRemainingDownloadMs(
  manifest: Pick<AudioBookManifest, 'completedChunks' | 'totalChunks' | 'avgChunkDurationMs' | 'voiceConfig'>,
  recentSamplesCount = manifest.completedChunks,
): number | null {
  const remaining = Math.max(0, manifest.totalChunks - manifest.completedChunks);
  if (remaining === 0) return 0;
  const baselinePerChunkMs = manifest.voiceConfig.mode === 'dialogue' ? 7_500 : 5_500;
  const effectivePerChunkMs =
    recentSamplesCount > 0 && manifest.avgChunkDurationMs > 0
      ? manifest.avgChunkDurationMs
      : baselinePerChunkMs;
  return remaining * effectivePerChunkMs;
}

export function formatEtaVietnamese(remainingMs: number | null): string {
  if (remainingMs === null || !Number.isFinite(remainingMs) || remainingMs <= 0) {
    return '';
  }
  const totalSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  if (totalSeconds < 60) {
    return `Còn ~${totalSeconds} giây`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds >= 10 ? `Còn ~${totalMinutes} phút ${seconds} giây` : `Còn ~${totalMinutes} phút`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `Còn ~${hours} giờ ${minutes} phút` : `Còn ~${hours} giờ`;
}

export function buildBlueprintFromExtractedChapters(params: {
  bookId: string;
  bookTitle: string;
  sourceFilePath: string;
  bookDir?: string;
  voiceConfig: AudioBookVoiceConfig;
  chapters: ExtractedEpubChapter[];
}): AudioBookBlueprint {
  const chapterByIndex = new Map<number, ExtractedEpubChapter>();
  for (const ch of params.chapters) {
    chapterByIndex.set(ch.chapterIndex, ch);
  }

  const chapterChunks = chunkEpubChapters(
    params.chapters.map((chapter) => ({
      chapterIndex: chapter.chapterIndex,
      spineIndex: chapter.spineIndex,
      title: chapter.title,
      text: chapter.text,
    })),
  );

  const now = Date.now();
  const bookDir =
    params.bookDir || sanitizeAudioBookFolderName(params.bookTitle, params.bookId || params.sourceFilePath);

  const scripts: string[] = [];
  const chunks: AudioBookChunkEntry[] = chapterChunks.map((chunk, globalIndex) => {
    const sourceChapter = chapterByIndex.get(chunk.chapterIndex);
    scripts.push(chunk.text);
    return {
      index: globalIndex,
      chapterIndex: chunk.chapterIndex,
      spineIndex: sourceChapter?.spineIndex ?? chunk.chapterIndex,
      ...(chunk.chapterTitle ? { chapterTitle: chunk.chapterTitle } : {}),
      cfiOrAnchor: sourceChapter?.locator || sourceChapter?.href || '',
      charStart: chunk.startOffset,
      charEnd: chunk.endOffset,
      chapterTextLength: sourceChapter?.text.length ?? chunk.endOffset,
      durationMs: 0,
      status: 'pending',
      filePath: '',
    };
  });

  const manifest: AudioBookManifest = {
    version: 1,
    bookId: params.bookId,
    bookTitle: params.bookTitle,
    sourceFilePath: params.sourceFilePath,
    bookDir,
    voiceConfig: params.voiceConfig,
    totalChunks: chunks.length,
    completedChunks: 0,
    avgChunkDurationMs: 0,
    audioFormat: {
      container: AUDIOBOOK_SPEECH_PROFILE.preferredContainer,
      mimeType: 'audio/mp4',
      codec: 'aac-lc',
      channels: AUDIOBOOK_SPEECH_PROFILE.channels,
      sampleRate: AUDIOBOOK_SPEECH_PROFILE.sampleRate,
      bitrateKbps: AUDIOBOOK_SPEECH_PROFILE.bitrateKbps,
    },
    createdAt: now,
    updatedAt: now,
    chunks,
  };

  return { manifest, scripts };
}

export async function buildAudioBookBlueprintFromEpub(
  epubBuffer: ArrayBuffer,
  params: {
    bookId: string;
    bookTitle: string;
    sourceFilePath: string;
    bookDir?: string;
    voiceConfig: AudioBookVoiceConfig;
  },
): Promise<AudioBookBlueprint> {
  const extracted = await extractEpubFromBuffer(epubBuffer);
  if (!extracted.chapters.length) {
    throw new Error('Không trích xuất được nội dung chương nào từ tệp EPUB này.');
  }
  return buildBlueprintFromExtractedChapters({
    bookId: params.bookId,
    bookTitle: params.bookTitle || extracted.title || 'Sách nói EPUB',
    sourceFilePath: params.sourceFilePath,
    bookDir: params.bookDir,
    voiceConfig: params.voiceConfig,
    chapters: extracted.chapters,
  });
}

export function mapSpineOffsetToManifestChunk(
  manifest: AudioBookManifest,
  spineIndex: number,
  charOffset: number,
): { chunk: AudioBookChunkEntry; intraChunkFraction: number } | null {
  if (!manifest.chunks.length) return null;

  const sameSpineChunks = manifest.chunks.filter((chunk) => chunk.spineIndex === spineIndex);
  if (sameSpineChunks.length > 0) {
    const exactMatch = sameSpineChunks.find(
      (chunk) => charOffset >= chunk.charStart && charOffset < chunk.charEnd,
    );
    if (exactMatch) {
      const span = Math.max(1, exactMatch.charEnd - exactMatch.charStart);
      const fraction = Math.min(1, Math.max(0, (charOffset - exactMatch.charStart) / span));
      return { chunk: exactMatch, intraChunkFraction: fraction };
    }
    if (charOffset < sameSpineChunks[0].charStart) {
      return { chunk: sameSpineChunks[0], intraChunkFraction: 0 };
    }
    const last = sameSpineChunks[sameSpineChunks.length - 1];
    return { chunk: last, intraChunkFraction: 0 };
  }

  // If user is currently viewing front-matter or a skipped spine item, snap to the nearest next content chunk
  const nextChunk = manifest.chunks.find((chunk) => chunk.spineIndex >= spineIndex);
  if (nextChunk) {
    return { chunk: nextChunk, intraChunkFraction: 0 };
  }

  return { chunk: manifest.chunks[manifest.chunks.length - 1], intraChunkFraction: 0 };
}

export async function inspectAudioBookPackage(
  folderUri: string | undefined,
  bookDir: string,
  storage: AudioBookStorageBackend = defaultAudioBookStorage,
): Promise<AudioBookInspectionResult> {
  try {
    const raw = await storage.readTextFile(folderUri, bookDir, AUDIOBOOK_MANIFEST_FILE);
    if (!raw) {
      return { status: 'none', bookDir, manifest: null };
    }
    const parsed = JSON.parse(raw) as Partial<AudioBookManifest>;
    if (!parsed || !Array.isArray(parsed.chunks) || parsed.chunks.length === 0) {
      return { status: 'none', bookDir, manifest: null };
    }
    const normalizedChunks: AudioBookChunkEntry[] = parsed.chunks.map((chunk, idx) => ({
      index: typeof chunk.index === 'number' ? chunk.index : idx,
      chapterIndex: typeof chunk.chapterIndex === 'number' ? chunk.chapterIndex : 0,
      spineIndex: typeof chunk.spineIndex === 'number' ? chunk.spineIndex : 0,
      ...(chunk.chapterTitle ? { chapterTitle: chunk.chapterTitle } : {}),
      cfiOrAnchor: typeof chunk.cfiOrAnchor === 'string' ? chunk.cfiOrAnchor : '',
      charStart: typeof chunk.charStart === 'number' ? chunk.charStart : 0,
      charEnd: typeof chunk.charEnd === 'number' ? chunk.charEnd : 0,
      chapterTextLength: typeof chunk.chapterTextLength === 'number' ? chunk.chapterTextLength : 0,
      durationMs: typeof chunk.durationMs === 'number' ? chunk.durationMs : 0,
      status: chunk.status === 'done' && Boolean(chunk.filePath) ? 'done' : 'pending',
      filePath: typeof chunk.filePath === 'string' ? chunk.filePath : '',
    }));
    const manifest: AudioBookManifest = recalculateManifestSummary({
      version: 1,
      bookId: parsed.bookId || '',
      bookTitle: parsed.bookTitle || '',
      sourceFilePath: parsed.sourceFilePath || '',
      bookDir: parsed.bookDir || bookDir,
      voiceConfig: parsed.voiceConfig || {
        mode: 'single',
        singleVoice: 'Charon',
        narratorVoice: 'Charon',
        characterVoice: 'Sulafat',
        stylePreset: 'night-vov',
      },
      totalChunks: normalizedChunks.length,
      completedChunks: 0,
      avgChunkDurationMs: typeof parsed.avgChunkDurationMs === 'number' ? parsed.avgChunkDurationMs : 0,
      audioFormat: parsed.audioFormat || {
        container: 'wav',
        mimeType: 'audio/wav',
        codec: 'pcm-s16le',
        channels: 1,
        sampleRate: AUDIOBOOK_SPEECH_PROFILE.sampleRate,
        bitrateKbps: 384,
      },
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      chunks: normalizedChunks,
    });
    return {
      status: getAudioBookAvailability(manifest),
      bookDir,
      manifest,
    };
  } catch (error) {
    console.warn('[AudioBook] Không thể đọc manifest.json:', error);
    return { status: 'none', bookDir, manifest: null };
  }
}

export async function saveAudioBookManifest(
  folderUri: string | undefined,
  manifest: AudioBookManifest,
  storage: AudioBookStorageBackend = defaultAudioBookStorage,
): Promise<AudioBookManifest> {
  const synced = recalculateManifestSummary(manifest);
  await storage.writeTextFile(
    folderUri,
    synced.bookDir,
    AUDIOBOOK_MANIFEST_FILE,
    JSON.stringify(synced, null, 2),
  );
  return synced;
}

export async function loadOrRebuildAudioBookScripts(params: {
  folderUri: string | undefined;
  bookDir: string;
  manifest: AudioBookManifest;
  epubBuffer?: ArrayBuffer | null;
  storage?: AudioBookStorageBackend;
}): Promise<string[]> {
  const storage = params.storage || defaultAudioBookStorage;
  const raw = await storage.readTextFile(params.folderUri, params.bookDir, AUDIOBOOK_SCRIPTS_FILE);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length === params.manifest.chunks.length) {
        return parsed.map((item) => (typeof item === 'string' ? item : String(item || '')));
      }
    } catch {
      // Fall back to EPUB extraction if scripts.json was corrupted
    }
  }
  if (!params.epubBuffer) {
    throw new Error('Không có nội dung EPUB hoặc bản lưu kịch bản để tiếp tục tải.');
  }
  const rebuilt = await buildAudioBookBlueprintFromEpub(params.epubBuffer, {
    bookId: params.manifest.bookId,
    bookTitle: params.manifest.bookTitle,
    sourceFilePath: params.manifest.sourceFilePath,
    bookDir: params.bookDir,
    voiceConfig: params.manifest.voiceConfig,
  });
  await storage.writeTextFile(
    params.folderUri,
    params.bookDir,
    AUDIOBOOK_SCRIPTS_FILE,
    JSON.stringify(rebuilt.scripts),
  );
  return rebuilt.scripts;
}

export async function readOfflineAudioChunk(
  folderUri: string | undefined,
  manifest: AudioBookManifest,
  chunkIndex: number,
  storage: AudioBookStorageBackend = defaultAudioBookStorage,
): Promise<{ blob: Blob; mimeType: string } | null> {
  const entry = manifest.chunks[chunkIndex];
  if (!entry || entry.status !== 'done' || !entry.filePath) {
    return null;
  }
  return storage.readBinaryFile(folderUri, manifest.bookDir, entry.filePath);
}

export async function deleteAudioBookPackageData(
  folderUri: string | undefined,
  bookDir: string,
  storage: AudioBookStorageBackend = defaultAudioBookStorage,
): Promise<void> {
  await storage.deletePackage(folderUri, bookDir);
}

export interface RunAudioBookDownloadParams {
  folderUri: string | undefined;
  bookId: string;
  bookTitle: string;
  sourceFilePath: string;
  bookDir: string;
  epubBuffer?: ArrayBuffer | null;
  voiceConfig: AudioBookVoiceConfig;
  existingManifest?: AudioBookManifest | null;
  signal: AbortSignal;
  onProgress: (snapshot: AudioBookDownloadProgressSnapshot) => void;
  storage?: AudioBookStorageBackend;
  packager?: AudioPackager;
  synthesizeChunk?: (
    text: string,
    settings: ReaderTtsSettings,
    signal?: AbortSignal,
  ) => Promise<{ blob: Blob; model: string; cached: boolean }>;
}

export async function runAudioBookDownload(
  params: RunAudioBookDownloadParams,
): Promise<AudioBookManifest> {
  const storage = params.storage || defaultAudioBookStorage;
  const packager = params.packager || defaultAudioPackager;
  const synthesize = params.synthesizeChunk || generateReaderTtsAudio;

  let manifest = params.existingManifest ? { ...params.existingManifest, chunks: [...params.existingManifest.chunks] } : null;
  let scripts: string[] = [];

  params.onProgress({
    state: 'preparing',
    completedChunks: manifest?.completedChunks || 0,
    totalChunks: manifest?.totalChunks || 0,
    percent: manifest?.totalChunks ? Math.round(((manifest.completedChunks || 0) / manifest.totalChunks) * 100) : 0,
    avgChunkDurationMs: manifest?.avgChunkDurationMs || 0,
    estimatedRemainingMs: null,
    currentChunkIndex: 0,
    message: manifest ? 'Đang kiểm tra các đoạn còn thiếu…' : 'Đang phân tích cấu trúc chương sách EPUB…',
    manifest,
  });

  const hasMatchingVoiceConfig =
    manifest &&
    manifest.voiceConfig.mode === params.voiceConfig.mode &&
    manifest.voiceConfig.singleVoice === params.voiceConfig.singleVoice &&
    manifest.voiceConfig.narratorVoice === params.voiceConfig.narratorVoice &&
    manifest.voiceConfig.characterVoice === params.voiceConfig.characterVoice &&
    manifest.voiceConfig.stylePreset === params.voiceConfig.stylePreset;

  const canReuseExistingBlueprint =
    Boolean(manifest && manifest.chunks.length > 0) &&
    (getAudioBookAvailability(manifest) !== 'none' || Boolean(hasMatchingVoiceConfig));

  if (!canReuseExistingBlueprint || !manifest) {
    if (!params.epubBuffer) {
      throw new Error('Không tìm thấy dữ liệu EPUB đang mở để tách chương tải sách nói.');
    }
    const blueprint = await buildAudioBookBlueprintFromEpub(params.epubBuffer, {
      bookId: params.bookId,
      bookTitle: params.bookTitle,
      sourceFilePath: params.sourceFilePath,
      bookDir: params.bookDir,
      voiceConfig: params.voiceConfig,
    });
    manifest = blueprint.manifest;
    scripts = blueprint.scripts;
    await storage.writeTextFile(
      params.folderUri,
      manifest.bookDir,
      AUDIOBOOK_SCRIPTS_FILE,
      JSON.stringify(scripts),
    );
    manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);
  } else {
    scripts = await loadOrRebuildAudioBookScripts({
      folderUri: params.folderUri,
      bookDir: manifest.bookDir,
      manifest,
      epubBuffer: params.epubBuffer,
      storage,
    });
  }

  const ttsSettings = voiceConfigToReaderTtsSettings(manifest.voiceConfig);
  let sessionSampleCount = manifest.avgChunkDurationMs > 0 ? Math.min(manifest.completedChunks, 3) : 0;

  const emitSnapshot = (
    state: AudioBookDownloadState,
    currentChunkIndex: number,
    message: string,
  ) => {
    const total = manifest!.totalChunks;
    const completed = manifest!.completedChunks;
    const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
    params.onProgress({
      state,
      completedChunks: completed,
      totalChunks: total,
      percent,
      avgChunkDurationMs: manifest!.avgChunkDurationMs,
      estimatedRemainingMs: estimateRemainingDownloadMs(manifest!, sessionSampleCount),
      currentChunkIndex,
      message,
      manifest: { ...manifest!, chunks: [...manifest!.chunks] },
    });
  };

  for (let i = 0; i < manifest.chunks.length; i += 1) {
    if (params.signal.aborted) {
      await saveAudioBookManifest(params.folderUri, manifest, storage);
      emitSnapshot('paused', i, `Đã tạm dừng (${manifest.completedChunks}/${manifest.totalChunks} đoạn).`);
      throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
    }

    const entry = manifest.chunks[i];
    if (entry.status === 'done' && entry.filePath) {
      continue;
    }

    const chunkText = (scripts[i] || '').trim();
    if (!chunkText) {
      manifest.chunks[i] = { ...entry, status: 'done', durationMs: 0 };
      manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);
      continue;
    }

    const chapterInfo = entry.chapterTitle ? ` · ${entry.chapterTitle}` : '';
    emitSnapshot(
      'downloading',
      i,
      `Đang tải đoạn ${manifest.completedChunks + 1}/${manifest.totalChunks}${chapterInfo}`,
    );

    const chunkStartedAt = Date.now();
    try {
      const synthResult = await synthesize(chunkText, ttsSettings, params.signal);
      if (params.signal.aborted) {
        throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
      }

      const packaged = await packager.packageBlob(synthResult.blob, {
        targetBitrateKbps: AUDIOBOOK_SPEECH_PROFILE.bitrateKbps,
      });
      if (params.signal.aborted) {
        throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
      }

      const fileName = formatAudioBookChunkFileName(entry.index, packaged.extension);
      await storage.writeBinaryFile(
        params.folderUri,
        manifest.bookDir,
        fileName,
        packaged.base64,
        packaged.mimeType,
      );

      const elapsedMs = Date.now() - chunkStartedAt;
      const nextAvgMs = updateMovingAvgDurationMs(
        manifest.avgChunkDurationMs,
        sessionSampleCount,
        elapsedMs,
      );
      sessionSampleCount += 1;

      manifest.chunks[i] = {
        ...entry,
        status: 'done',
        filePath: fileName,
        durationMs: packaged.durationMs,
      };
      manifest.avgChunkDurationMs = nextAvgMs;
      manifest.audioFormat = packaged.audioFormat;
      manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);

      emitSnapshot(
        'downloading',
        i,
        `Đã lưu đoạn ${manifest.completedChunks}/${manifest.totalChunks}${chapterInfo}`,
      );
    } catch (error) {
      if (params.signal.aborted || isAbortLikeError(error)) {
        await saveAudioBookManifest(params.folderUri, manifest, storage).catch(() => undefined);
        emitSnapshot('paused', i, `Đã tạm dừng (${manifest.completedChunks}/${manifest.totalChunks} đoạn).`);
        throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
      }
      await saveAudioBookManifest(params.folderUri, manifest, storage).catch(() => undefined);
      const errMsg = error instanceof Error ? error.message : 'Lỗi tải đoạn audio.';
      emitSnapshot('error', i, errMsg);
      throw error;
    }
  }

  manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);
  emitSnapshot(
    'completed',
    manifest.totalChunks,
    `Đã tải hoàn tất ${manifest.totalChunks} đoạn AudioBook offline.`,
  );
  return manifest;
}
