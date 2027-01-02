import { Capacitor } from '@capacitor/core';
import { extractEpubFromBuffer } from './epubContentExtractor';
import {
  chunkEpubChapters,
  type ChapterReaderTextChunk,
} from './readerTextChunker';
import {
  processAudioBookEpubInWorker,
  type AudioBookEpubChapterMetadata,
} from './audioBookEpubProcessor';
import {
  AUDIOBOOK_SPEECH_PROFILE,
  AudioPackager,
  defaultAudioPackager,
  getAudioBookCompressionPreset,
  getSlowCompressionThresholdMs,
  type AudioBookAudioFormat,
  type AudioBookCompressionMode,
} from './audioPackager';
import {
  defaultAudioBookStorage,
  sanitizeAudioBookFolderName,
  shouldUseAndroidSaf,
  type AudioBookStorageBackend,
} from './audioBookStorage';
import type { AudioBookPackageScan } from '@khosach/ebook-folder-picker';
import {
  CopyrightRetryFailedError,
  READER_TTS_STYLE_PRESETS,
  computeChunkTextHash,
  generateReaderTtsAudio,
  createReaderTtsAudioCacheKey,
  loadReaderTtsSettings,
  readReaderTtsCachedAudio,
  createRequestId,
  splitTextIntoBalancedHalves,
  type ReaderAudioResult,
  type ReaderTtsCacheIdentityScope,
  type ReaderTtsSettings,
} from './readerTtsService';
import type { PdfAudioBookExtractProgress } from './audioBookPdfExtractor';
import {
  DEFAULT_FOREIGN_VOICE_GENDER,
  DEFAULT_TTS_VOICE_PRESET,
  type ForeignVoiceGender,
  getForeignVoiceForGender,
  getTtsVoicePreset,
} from '../config/ttsVoicePresets';
import {
  type BookLanguageCode,
  detectLanguageFromText,
  type LanguageOverrideMode,
  resolveEffectiveLanguageCode,
} from '../utils/languageDetection';
import {
  hydrateCopyrightPolicyState,
  planCopyrightAttempt,
  recordCopyrightOriginalSuccess,
  recordCopyrightRecitationBlocked,
  recordCopyrightRewriteSuccess,
  updateCopyrightPolicyState,
} from './copyrightPolicy';
import {
  getOrCreateTranslationProfile,
  shouldTranslateForeignToVietnamese,
  translateCleanChunkForTts,
  type TranslateChunkResult,
  type TranslationPhase,
  type TranslationStyleProfile,
} from './ttsTranslationService';
import {
  FALLBACK_TTS_MODEL,
  PRIMARY_TTS_MODEL,
  geminiApiCoordinator,
  getModelWorkerCount,
  isCopyrightRecitationError,
  isAbortLikeError,
  type GeminiRequestPriority,
} from './readerTtsCoordinator';
import { getEffectiveGeminiKeys } from './geminiService';
import { recordNetworkActivity } from './networkService';
import { estimateChunkProgressPercent } from './chunkProgress';
import type { SpeechNormalizeOptions } from './textSanitizer';
import { log } from '../utils/logger';
import type { EbookRecord } from '../types';

export const AUDIOBOOK_MANIFEST_FILE = 'manifest.json';
export const AUDIOBOOK_SCRIPTS_FILE = 'scripts.json';
const AUDIOBOOK_MANIFEST_CACHE_PREFIX = 'khosach_audiobook_manifest_v1';

function getErrorDiagnostics(error: unknown): { status?: number; message?: string } {
  let current: unknown = error;
  let status: number | undefined;
  let message: string | undefined;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (typeof current !== 'object') break;
    const record = current as {
      status?: unknown;
      response?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (status === undefined) {
      const currentStatus = record.status;
      const response = record.response;
      const responseStatus =
        response && typeof response === 'object'
          ? (response as { status?: unknown }).status
          : undefined;
      if (typeof currentStatus === 'number') status = currentStatus;
      else if (typeof responseStatus === 'number') status = responseStatus;
    }
    if (typeof record.message === 'string' && record.message) {
      message = record.message;
    } else if (current instanceof Error && current.message) {
      message = current.message;
    }
    current = record.cause;
  }
  return {
    ...(status !== undefined ? { status } : {}),
    ...(message ? { message } : {}),
  };
}

export interface AudioBookWorkerLimits {
  effectiveWorkerCeiling: number;
  maxInFlightPostProcess: number;
}

export function resolveAudioBookWorkerLimits(params: {
  defaultModelWorkers: number;
  isAndroidNative: boolean;
  deviceMemoryGb?: number;
  effectiveNetworkType?: string;
}): AudioBookWorkerLimits {
  const defaultModelWorkers = Math.max(1, Math.floor(params.defaultModelWorkers || 1));
  if (!params.isAndroidNative) {
    return {
      effectiveWorkerCeiling: defaultModelWorkers,
      maxInFlightPostProcess: Math.max(4, Math.min(8, defaultModelWorkers + 1)),
    };
  }
  const memGb =
    typeof params.deviceMemoryGb === 'number' &&
    Number.isFinite(params.deviceMemoryGb) &&
    params.deviceMemoryGb > 0
      ? params.deviceMemoryGb
      : undefined;
  let ramCeiling =
    memGb === undefined
      ? Math.min(6, defaultModelWorkers)
      : memGb <= 2
        ? 3
        : memGb <= 4
          ? 5
          : memGb < 6
            ? 6
            : defaultModelWorkers;

  const netType = (params.effectiveNetworkType || '').toLowerCase();
  if (netType === 'slow-2g' || netType === '2g') {
    ramCeiling = Math.min(ramCeiling, 2);
  } else if (netType === '3g') {
    ramCeiling = Math.min(ramCeiling, 4);
  }

  const effectiveWorkerCeiling = Math.max(1, Math.min(defaultModelWorkers, ramCeiling));
  const maxInFlightPostProcess =
    memGb !== undefined && memGb <= 3
      ? 3
      : memGb !== undefined && memGb <= 4
        ? 4
        : 6;

  return {
    effectiveWorkerCeiling,
    maxInFlightPostProcess,
  };
}

export const AUDIOBOOK_DIR_ALIAS_PREFIX = 'khosach_audiobook_dir_alias_v1';

function getManifestCacheKey(folderUri: string | undefined, bookDir: string): string {
  return `${AUDIOBOOK_MANIFEST_CACHE_PREFIX}:${folderUri || 'local'}:${bookDir}`;
}

export function getAudioBookDirAliasKey(folderUri: string | undefined, expectedBookDir: string): string {
  return `${AUDIOBOOK_DIR_ALIAS_PREFIX}:${folderUri || 'local'}:${expectedBookDir}`;
}

export function readAudioBookDirAlias(folderUri: string | undefined, expectedBookDir: string): string | null {
  if (typeof localStorage === 'undefined' || !expectedBookDir) return null;
  try {
    const raw = localStorage.getItem(getAudioBookDirAliasKey(folderUri, expectedBookDir));
    return raw && typeof raw === 'string' ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function writeAudioBookDirAlias(
  folderUri: string | undefined,
  expectedBookDir: string,
  resolvedBookDir: string,
): void {
  if (typeof localStorage === 'undefined' || !expectedBookDir || !resolvedBookDir || expectedBookDir === resolvedBookDir) {
    return;
  }
  try {
    localStorage.setItem(getAudioBookDirAliasKey(folderUri, expectedBookDir), resolvedBookDir);
  } catch {
    // Ignore storage quota issues
  }
}

export function readCachedAudioBookManifest(
  folderUri: string | undefined,
  bookDir: string,
): AudioBookManifest | null {
  if (typeof localStorage === 'undefined' || !bookDir) return null;
  try {
    const aliased = readAudioBookDirAlias(folderUri, bookDir);
    const effectiveBookDir = aliased || bookDir;
    const raw = localStorage.getItem(getManifestCacheKey(folderUri, effectiveBookDir));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AudioBookManifest>;
    if (!parsed || !Array.isArray(parsed.chunks) || parsed.chunks.length === 0) return null;
    return recalculateManifestSummary({
      ...parsed,
      bookDir: parsed.bookDir || effectiveBookDir,
      chunks: parsed.chunks,
      totalChunks: parsed.chunks.length,
      completedChunks: parsed.chunks.filter((chunk) => chunk.status === 'done' && Boolean(chunk.filePath)).length,
    } as AudioBookManifest);
  } catch {
    return null;
  }
}

export function writeCachedAudioBookManifest(
  folderUri: string | undefined,
  manifest: AudioBookManifest,
  aliasBookDir?: string,
): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const serialized = JSON.stringify(recalculateManifestSummary(manifest));
    localStorage.setItem(
      getManifestCacheKey(folderUri, manifest.bookDir),
      serialized,
    );
    if (aliasBookDir && aliasBookDir !== manifest.bookDir) {
      writeAudioBookDirAlias(folderUri, aliasBookDir, manifest.bookDir);
      localStorage.setItem(
        getManifestCacheKey(folderUri, aliasBookDir),
        serialized,
      );
    }
  } catch {
    // Cache is optional; SAF manifest remains the source of truth.
  }
}

export function deleteCachedAudioBookManifest(
  folderUri: string | undefined,
  bookDir: string,
): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const aliased = readAudioBookDirAlias(folderUri, bookDir);
    localStorage.removeItem(getManifestCacheKey(folderUri, bookDir));
    if (aliased) {
      localStorage.removeItem(getManifestCacheKey(folderUri, aliased));
      localStorage.removeItem(getAudioBookDirAliasKey(folderUri, bookDir));
    }
  } catch {
    // Cache cleanup is optional.
  }
}

export interface AudioBookVoiceConfig {
  mode: 'single' | 'dialogue';
  singleVoice: string;
  narratorVoice: string;
  characterVoice: string;
  stylePreset: string;
  presetId?: string;
  presetManuallySelected?: boolean;
  stylePrompt?: string;
  character1Voice?: string;
  character2Voice?: string;
  languageCode?: BookLanguageCode;
  languageOverride?: LanguageOverrideMode;
  foreignGender?: ForeignVoiceGender;
}

export function isVoiceConfigEqual(
  a?: AudioBookVoiceConfig | null,
  b?: AudioBookVoiceConfig | null,
): boolean {
  if (!a || !b) return a === b;
  const aLang = a.languageCode || 'vi';
  const bLang = b.languageCode || 'vi';
  const aForeign = a.foreignGender || DEFAULT_FOREIGN_VOICE_GENDER;
  const bForeign = b.foreignGender || DEFAULT_FOREIGN_VOICE_GENDER;
  return (
    a.mode === b.mode &&
    a.singleVoice === b.singleVoice &&
    a.narratorVoice === b.narratorVoice &&
    a.characterVoice === b.characterVoice &&
    a.stylePreset === b.stylePreset &&
    a.presetId === b.presetId &&
    a.stylePrompt === b.stylePrompt &&
    a.character1Voice === b.character1Voice &&
    a.character2Voice === b.character2Voice &&
    aLang === bLang &&
    (aLang === 'vi' || aForeign === bForeign)
  );
}

export type AudioBookChunkStatus = 'pending' | 'done' | 'paused_400' | 'skipped_400';

export interface AudioBookChunkEntry {
  index: number;
  entryId?: string;
  parentEntryId?: string;
  chapterIndex: number;
  spineIndex: number;
  chapterTitle?: string;
  cfiOrAnchor: string;
  charStart: number;
  charEnd: number;
  chapterTextLength: number;
  sourceSpans?: AudioBookChunkSourceSpan[];
  durationMs: number;
  status: AudioBookChunkStatus;
  filePath: string;
  modelUsed?: string;
  legacyFilePath?: string;
  compressionFallbackReason?: string;
  primaryCacheKey?: string;
  isCopyrightRewrite?: boolean;
  rewriteSourceCharStart?: number;
  rewriteSourceCharEnd?: number;
  parentChunkIndex?: number;
  splitDepth?: number;
  subIndex?: number;
  virtualIndex?: number;
  orderKey?: string;
  sourceStartOffset?: number;
  sourceEndOffset?: number;
  rewriteVersion?: number;
  textHash?: string;
  singleVoiceFallbackTried?: boolean;
  translatedFromSource?: boolean;
  isChapterEnd?: boolean;
  lastError?: string;
}

export interface AudioBookChunkSourceSpan {
  chapterIndex: number;
  spineIndex: number;
  chapterTitle?: string;
  sourceStart: number;
  sourceEnd: number;
  chunkStart: number;
  chunkEnd: number;
  chapterTextLength: number;
}

export interface AudioBookManifest {
  version: 1;
  chunkingPlanVersion?: number;
  bookId: string;
  bookTitle: string;
  sourceFilePath: string;
  bookDir: string;
  voiceConfig: AudioBookVoiceConfig;
  totalChunks: number;
  completedChunks: number;
  avgChunkDurationMs: number;
  audioFormat: AudioBookAudioFormat;
  mixedFormats?: string[];
  createdAt: number;
  updatedAt: number;
  chunks: AudioBookChunkEntry[];
  pdfOcrComplete?: boolean;
  pdfOcrNextPage?: number;
  pdfOcrTotalPages?: number;
  onlyFromCurrentPosition?: boolean;
  downloadStartChunkIndex?: number;
  sourceLanguage?: BookLanguageCode;
}

export function getManifestAudioFormatBreakdown(
  manifest: Pick<AudioBookManifest, 'chunks' | 'audioFormat'> | null | undefined,
): {
  extensions: string[];
  isMixed: boolean;
} {
  if (!manifest) {
    return { extensions: [], isMixed: false };
  }
  const extSet = new Set<string>();
  for (const chunk of manifest.chunks || []) {
    if (chunk.status !== 'done') continue;
    if (chunk.filePath) {
      const dotIdx = chunk.filePath.lastIndexOf('.');
      if (dotIdx >= 0 && dotIdx < chunk.filePath.length - 1) {
        extSet.add(chunk.filePath.slice(dotIdx + 1).toLowerCase());
      }
    }
  }
  const extensions = Array.from(extSet).sort();
  return {
    extensions,
    isMixed: extensions.length > 1,
  };
}

export type AudioBookAvailabilityStatus = 'none' | 'partial' | 'complete';

export type AudioBookDownloadState =
  | 'idle'
  | 'preparing'
  | 'downloading'
  | 'pausing'
  | 'paused'
  | 'paused_needs_retry'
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
  currentChunkPercent?: number;
  message: string;
  manifest: AudioBookManifest | null;
  currentModel?: string;
  abortReason?: 'copyright_blocked' | 'paused' | 'error';
  paused400Chunks?: number[];
}

export interface AudioBookBlueprint {
  manifest: AudioBookManifest;
  scripts: string[];
  detectedLanguageSample?: string;
}

export interface AudioBookDownloadPreview {
  status: 'idle' | 'loading' | 'ready' | 'error';
  totalChunks: number;
  startChunkIndex: number;
  isEstimate: boolean;
  errorMessage?: string;
}

export function formatAudioBookChunkEntryId(
  parentChunkIndex: number,
  splitDepth = 0,
  subIndex = 0,
): string {
  const base = `c${String(Math.max(0, Math.floor(parentChunkIndex))).padStart(4, '0')}`;
  if (splitDepth > 0) {
    return `${base}_d${Math.max(1, Math.floor(splitDepth))}_s${Math.max(0, Math.floor(subIndex))}`;
  }
  return base;
}

export function resolveAudioBookChunkUnitId(
  chunk: Pick<AudioBookChunkEntry, 'cfiOrAnchor' | 'spineIndex' | 'chapterIndex'>,
): string {
  return chunk.cfiOrAnchor || `spine:${chunk.spineIndex}:chapter:${chunk.chapterIndex}`;
}

export function formatAudioBookChunkFileName(
  index: number,
  extension: string,
  splitDepth?: number,
  subIndex?: number,
): string {
  const padded = String(Math.max(0, Math.floor(index))).padStart(3, '0');
  const safeExt = (extension || 'm4a').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'm4a';
  if ((splitDepth ?? 0) > 0) {
    const safeDepth = Math.max(1, Math.floor(splitDepth || 1));
    const safeSub = Math.max(0, Math.floor(subIndex || 0));
    return `chunk_${padded}_d${safeDepth}_s${safeSub}.${safeExt}`;
  }
  return `chunk_${padded}.${safeExt}`;
}

export function compareAudioBookChunkOrder(a: AudioBookChunkEntry, b: AudioBookChunkEntry): number {
  const aParts = (a.orderKey || String(a.virtualIndex ?? a.index).padStart(6, '0')).split('.').map(Number);
  const bParts = (b.orderKey || String(b.virtualIndex ?? b.index).padStart(6, '0')).split('.').map(Number);
  const maxLen = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < maxLen; i += 1) {
    const av = i < aParts.length && Number.isFinite(aParts[i]) ? aParts[i] : -1;
    const bv = i < bParts.length && Number.isFinite(bParts[i]) ? bParts[i] : -1;
    if (av !== bv) return av - bv;
  }
  return (a.virtualIndex ?? a.index) - (b.virtualIndex ?? b.index);
}

export function toAudioBookVoiceConfig(settings: ReaderTtsSettings): AudioBookVoiceConfig {
  const languageCode = settings.languageCode || 'vi';
  const foreignGender = settings.foreignGender || DEFAULT_FOREIGN_VOICE_GENDER;
  const resolvedMode = languageCode === 'vi' ? (settings.mode === 'dialogue' ? 'dialogue' : 'single') : 'single';
  const resolvedSingleVoice = languageCode === 'vi' ? settings.singleVoice : getForeignVoiceForGender(foreignGender);
  return {
    mode: resolvedMode,
    singleVoice: resolvedSingleVoice,
    narratorVoice: settings.narratorVoice,
    characterVoice: settings.characterVoice,
    stylePreset: settings.stylePreset,
    presetId: settings.presetId,
    presetManuallySelected: settings.presetManuallySelected,
    stylePrompt: settings.stylePrompt,
    character1Voice: settings.character1Voice,
    character2Voice: settings.character2Voice,
    languageCode,
    languageOverride: settings.languageOverride || 'auto',
    foreignGender,
  };
}

export function voiceConfigToReaderTtsSettings(
  config: AudioBookVoiceConfig,
  baseSettings?: ReaderTtsSettings,
): ReaderTtsSettings {
  const voicePreset = getTtsVoicePreset(config.presetId || baseSettings?.presetId);
  const preset =
    READER_TTS_STYLE_PRESETS.find((item) => item.id === config.stylePreset) ||
    READER_TTS_STYLE_PRESETS[0];
  const character1Voice = config.character1Voice || config.characterVoice || baseSettings?.character1Voice ||
    voicePreset.characterVoices[0];
  const character2Voice = config.character2Voice || baseSettings?.character2Voice ||
    voicePreset.characterVoices[1];
  const languageCode = config.languageCode || baseSettings?.languageCode || 'vi';
  const foreignGender = config.foreignGender || baseSettings?.foreignGender || DEFAULT_FOREIGN_VOICE_GENDER;
  const isForeign = languageCode !== 'vi';

  return {
    mode: isForeign ? 'single' : config.mode === 'dialogue' ? 'dialogue' : 'single',
    region: 'north',
    singleVoice: isForeign
      ? getForeignVoiceForGender(foreignGender)
      : config.singleVoice || baseSettings?.singleVoice || DEFAULT_TTS_VOICE_PRESET.singleVoice,
    narratorVoice: config.narratorVoice || baseSettings?.narratorVoice || voicePreset.narratorVoice,
    characterVoice: character1Voice,
    character1Voice,
    character2Voice,
    stylePreset: config.stylePreset || baseSettings?.stylePreset || preset.id,
    presetId: config.presetId || baseSettings?.presetId || '',
    presetManuallySelected: config.presetManuallySelected ?? baseSettings?.presetManuallySelected ?? false,
    stylePrompt: config.stylePrompt || baseSettings?.stylePrompt || voicePreset.stylePrompt,
    style: preset.style,
    languageCode,
    languageOverride: config.languageOverride || baseSettings?.languageOverride || 'auto',
    foreignGender,
  };
}

export function getAudioBookAvailability(manifest: AudioBookManifest | null): AudioBookAvailabilityStatus {
  if (!manifest || manifest.totalChunks <= 0) return 'none';
  const doneCount = manifest.chunks.filter((chunk) => chunk.status === 'done').length;
  if (doneCount === 0) return 'none';
  if (manifest.pdfOcrComplete === false) return 'partial';
  if (doneCount >= manifest.totalChunks) return 'complete';
  return 'partial';
}

export interface AudioBookRangeSummary {
  isPartialFromPosition: boolean;
  startIndex: number;
  totalChunks: number;
  rangeTotal: number;
  rangeCompleted: number;
  rangeSkipped: number;
  remainingInRange: number;
  rangePercent: number;
  startPercent: number;
  completedPercent: number;
  isFullComplete: boolean;
  isRangeComplete: boolean;
  isEffectiveComplete: boolean;
}

export function getAudioBookRangeSummary(
  manifest: AudioBookManifest | null | undefined,
): AudioBookRangeSummary {
  const empty: AudioBookRangeSummary = {
    isPartialFromPosition: false,
    startIndex: 0,
    totalChunks: 0,
    rangeTotal: 0,
    rangeCompleted: 0,
    rangeSkipped: 0,
    remainingInRange: 0,
    rangePercent: 0,
    startPercent: 0,
    completedPercent: 0,
    isFullComplete: false,
    isRangeComplete: false,
    isEffectiveComplete: false,
  };
  if (!manifest || !Array.isArray(manifest.chunks) || manifest.chunks.length === 0) {
    return empty;
  }

  const totalChunks = manifest.chunks.length;
  const doneAll = manifest.chunks.filter((chunk) => chunk.status === 'done').length;
  const ocrIncomplete = manifest.pdfOcrComplete === false;
  const isFullComplete = !ocrIncomplete && doneAll >= totalChunks;

  let isPartialFromPosition = false;
  let startIndex = 0;

  if (
    !isFullComplete &&
    manifest.onlyFromCurrentPosition === true &&
    typeof manifest.downloadStartChunkIndex === 'number' &&
    Number.isFinite(manifest.downloadStartChunkIndex)
  ) {
    startIndex = Math.max(0, Math.min(totalChunks - 1, Math.floor(manifest.downloadStartChunkIndex)));
    isPartialFromPosition = startIndex > 0;
  } else if (!isFullComplete && manifest.onlyFromCurrentPosition === undefined && doneAll > 0) {
    // Infer start position for legacy manifests downloaded from mid-book before metadata was persisted.
    const firstDoneIndex = manifest.chunks.findIndex((chunk) => chunk.status === 'done');
    if (firstDoneIndex > 0) {
      const prefixAllEmpty = manifest.chunks
        .slice(0, firstDoneIndex)
        .every((chunk) => chunk.status !== 'done');
      if (prefixAllEmpty) {
        startIndex = firstDoneIndex;
        isPartialFromPosition = true;
      }
    }
  }

  const rangeChunks = manifest.chunks.slice(startIndex);
  const rangeTotal = rangeChunks.length;
  const rangeCompleted = rangeChunks.filter((chunk) => chunk.status === 'done').length;
  const rangeSkipped = rangeChunks.filter((chunk) => chunk.status === 'skipped_400').length;
  const remainingInRange = Math.max(0, rangeTotal - rangeCompleted - rangeSkipped);
  const rangePercent = rangeTotal > 0
    ? Math.min(100, Math.round((rangeCompleted / rangeTotal) * 100))
    : 0;
  const startPercent = totalChunks > 0 ? (startIndex / totalChunks) * 100 : 0;
  const completedPercent = totalChunks > 0
    ? Math.min(100 - startPercent, (rangeCompleted / totalChunks) * 100)
    : 0;
  const isRangeComplete =
    isPartialFromPosition &&
    !ocrIncomplete &&
    rangeTotal > 0 &&
    remainingInRange === 0 &&
    rangeCompleted > 0;

  return {
    isPartialFromPosition,
    startIndex,
    totalChunks,
    rangeTotal,
    rangeCompleted,
    rangeSkipped,
    remainingInRange,
    rangePercent,
    startPercent,
    completedPercent,
    isFullComplete,
    isRangeComplete,
    isEffectiveComplete: isFullComplete || isRangeComplete,
  };
}

export interface AudioBookLookupTarget {
  bookId?: string;
  bookTitle?: string;
  filePath?: string;
  expectedBookDir?: string;
}

interface ParsedScannedAudioBook {
  scan: AudioBookPackageScan;
  bookDir: string;
  bookDirKey: string;
  bookId: string;
  bookTitle: string;
  titleKey: string;
  sourcePathKey: string;
  sourceRelPathKey: string;
  sourceBasenameKey: string;
  isComplete: boolean;
  doneCount: number;
  updatedAt: number;
}

function normalizePortableKey(value: string | undefined): string {
  if (!value) return '';
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function normalizePortableEbookPath(value: string | undefined): string {
  if (!value) return '';
  return value
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.?\//, '')
    .normalize('NFC')
    .trim()
    .toLocaleLowerCase();
}

function stripRootFolderSegment(normalizedPath: string): string {
  const slashIndex = normalizedPath.indexOf('/');
  if (slashIndex <= 0 || slashIndex >= normalizedPath.length - 1) return normalizedPath;
  return normalizedPath.slice(slashIndex + 1);
}

function extractPortableBasename(normalizedPath: string): string {
  const slashIndex = normalizedPath.lastIndexOf('/');
  return slashIndex >= 0 ? normalizedPath.slice(slashIndex + 1) : normalizedPath;
}

function parseScannedAudioBook(packageScan: AudioBookPackageScan): ParsedScannedAudioBook | null {
  if (!packageScan?.manifestContent) return null;
  try {
    const raw: unknown = JSON.parse(packageScan.manifestContent);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const value = raw as {
      bookId?: unknown;
      bookTitle?: unknown;
      sourceFilePath?: unknown;
      totalChunks?: unknown;
      updatedAt?: unknown;
      chunks?: unknown;
      pdfOcrComplete?: unknown;
    };
    if (!Array.isArray(value.chunks) || value.chunks.length === 0) return null;

    const existingAudioFiles = new Set(
      packageScan.files
        .filter((file) => file.sizeBytes > 0)
        .map((file) => file.fileName.normalize('NFC')),
    );
    let doneCount = 0;
    const allChunksDoneWithFiles = value.chunks.every((chunk) => {
      if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) return false;
      const entry = chunk as { status?: unknown; filePath?: unknown };
      const ok =
        entry.status === 'done' &&
        typeof entry.filePath === 'string' &&
        entry.filePath.length > 0 &&
        existingAudioFiles.has(entry.filePath.normalize('NFC'));
      if (ok) doneCount += 1;
      return ok;
    });
    const hasExpectedCount =
      typeof value.totalChunks !== 'number' || value.totalChunks === value.chunks.length;
    const isComplete =
      value.pdfOcrComplete !== false &&
      hasExpectedCount &&
      allChunksDoneWithFiles;
    const sourcePathKey = normalizePortableEbookPath(
      typeof value.sourceFilePath === 'string' ? value.sourceFilePath : '',
    );
    const bookTitle = typeof value.bookTitle === 'string' ? value.bookTitle : '';
    return {
      scan: packageScan,
      bookDir: packageScan.bookDir,
      bookDirKey: normalizePortableKey(packageScan.bookDir),
      bookId: typeof value.bookId === 'string' ? value.bookId : '',
      bookTitle,
      titleKey: normalizePortableKey(bookTitle),
      sourcePathKey,
      sourceRelPathKey: stripRootFolderSegment(sourcePathKey),
      sourceBasenameKey: extractPortableBasename(sourcePathKey),
      isComplete,
      doneCount,
      updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

function compareParsedPackages(a: ParsedScannedAudioBook, b: ParsedScannedAudioBook): number {
  if (a.isComplete !== b.isComplete) return a.isComplete ? -1 : 1;
  if (a.doneCount !== b.doneCount) return b.doneCount - a.doneCount;
  return b.updatedAt - a.updatedAt;
}

function buildParsedPackageIndex(parsedPackages: ParsedScannedAudioBook[]) {
  const byDir = new Map<string, ParsedScannedAudioBook[]>();
  const byBookId = new Map<string, ParsedScannedAudioBook[]>();
  const bySourcePath = new Map<string, ParsedScannedAudioBook[]>();
  const bySourceRelPath = new Map<string, ParsedScannedAudioBook[]>();
  const byBasename = new Map<string, ParsedScannedAudioBook[]>();

  const push = (map: Map<string, ParsedScannedAudioBook[]>, key: string, item: ParsedScannedAudioBook) => {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  };

  for (const pkg of parsedPackages) {
    push(byDir, pkg.bookDirKey, pkg);
    push(byBookId, pkg.bookId, pkg);
    push(bySourcePath, pkg.sourcePathKey, pkg);
    push(bySourceRelPath, pkg.sourceRelPathKey, pkg);
    push(byBasename, pkg.sourceBasenameKey, pkg);
  }
  return { byDir, byBookId, bySourcePath, bySourceRelPath, byBasename };
}

function pickBestMatchingPackage(
  index: ReturnType<typeof buildParsedPackageIndex>,
  target: AudioBookLookupTarget,
): ParsedScannedAudioBook | null {
  const pickBest = (candidates: ParsedScannedAudioBook[] | undefined): ParsedScannedAudioBook | null => {
    if (!candidates || candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    return [...candidates].sort(compareParsedPackages)[0];
  };

  const dirKey = normalizePortableKey(target.expectedBookDir);
  if (dirKey) {
    const dirCandidates = index.byDir.get(dirKey);
    const exactMatch = pickBest(dirCandidates);
    if (exactMatch) return exactMatch;
  }

  if (target.bookId) {
    const idMatch = pickBest(index.byBookId.get(target.bookId));
    if (idMatch) return idMatch;
  }

  const normalizedTargetPath = normalizePortableEbookPath(target.filePath);
  if (normalizedTargetPath) {
    const fullPathMatch = pickBest(index.bySourcePath.get(normalizedTargetPath));
    if (fullPathMatch) return fullPathMatch;

    const relTargetPath = stripRootFolderSegment(normalizedTargetPath);
    if (relTargetPath) {
      const relPathMatch = pickBest(index.bySourceRelPath.get(relTargetPath));
      if (relPathMatch) return relPathMatch;
      const crossMatch = pickBest(index.bySourcePath.get(relTargetPath));
      if (crossMatch) return crossMatch;
    }

    const basename = extractPortableBasename(normalizedTargetPath);
    const baseCandidates = basename ? index.byBasename.get(basename) : undefined;
    if (baseCandidates && baseCandidates.length > 0) {
      const targetTitleKey = normalizePortableKey(target.bookTitle);
      const matchingTitleCandidates = baseCandidates.filter(
        (candidate) => !targetTitleKey || !candidate.titleKey || candidate.titleKey === targetTitleKey,
      );
      const baseMatch = pickBest(matchingTitleCandidates);
      if (baseMatch) return baseMatch;
    }
  }

  return null;
}

export function isAudioBookPackageComplete(
  packageScan: AudioBookPackageScan | undefined,
  expectedBookId: string,
): boolean {
  if (!packageScan?.manifestContent) return false;
  const parsed = parseScannedAudioBook(packageScan);
  if (!parsed) return false;
  return parsed.bookId === expectedBookId && parsed.isComplete;
}

export async function reconcileEbookAudioBookStatus(
  books: EbookRecord[],
  folderUri: string | undefined,
  storage: AudioBookStorageBackend = defaultAudioBookStorage,
  currentDeviceId?: string,
): Promise<EbookRecord[]> {
  if (books.length === 0) return books;
  const bookDirs = books.map((book) => sanitizeAudioBookFolderName(book.title, book.id));

  let checkComplete: (idx: number) => boolean;

  if (typeof storage.scanAllPackages === 'function') {
    const allScanned = await storage.scanAllPackages(folderUri);
    const parsedPackages = allScanned
      .map(parseScannedAudioBook)
      .filter((item): item is ParsedScannedAudioBook => item !== null);
    const index = buildParsedPackageIndex(parsedPackages);
    checkComplete = (idx: number) => {
      const book = books[idx];
      const matched = pickBestMatchingPackage(index, {
        bookId: book.id,
        bookTitle: book.title,
        filePath: book.filePath,
        expectedBookDir: bookDirs[idx],
      });
      return Boolean(matched?.isComplete);
    };
  } else {
    const scannedPackages = await storage.scanPackages(folderUri, bookDirs);
    const packagesByDir = new Map(scannedPackages.map((packageScan) => [packageScan.bookDir, packageScan]));
    checkComplete = (idx: number) => {
      return isAudioBookPackageComplete(packagesByDir.get(bookDirs[idx]), books[idx].id);
    };
  }

  return books.map((book, idx) => {
    const isComplete = checkComplete(idx);
    if (isComplete) {
      if (book.hasAudioBook && book.audioBookLocalStatus === 'ready') return book;
      return { ...book, hasAudioBook: true, audioBookLocalStatus: 'ready' as const };
    }

    if (book.hasAudioBook) {
      if (book.audioBookCleanedAt) {
        return { ...book, hasAudioBook: false, audioBookLocalStatus: undefined };
      }
      // Preserve legacy records migrated without audioBookUpdatedBy and records created
      // on another device as 'syncing' instead of wiping hasAudioBook when a local scan
      // does not yet find a matching complete package.
      const isCreatedByOtherOrLegacy =
        !book.audioBookUpdatedBy ||
        (Boolean(currentDeviceId) && book.audioBookUpdatedBy !== currentDeviceId);
      if (isCreatedByOtherOrLegacy) {
        if (book.audioBookLocalStatus === 'syncing') return book;
        return { ...book, hasAudioBook: true, audioBookLocalStatus: 'syncing' as const };
      }
      return { ...book, hasAudioBook: false, audioBookLocalStatus: undefined };
    }

    if (book.audioBookLocalStatus !== undefined) {
      const copy = { ...book };
      delete copy.audioBookLocalStatus;
      return copy;
    }
    return book;
  });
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
  manifest: Pick<
    AudioBookManifest,
    | 'completedChunks'
    | 'totalChunks'
    | 'avgChunkDurationMs'
    | 'voiceConfig'
    | 'pdfOcrComplete'
    | 'onlyFromCurrentPosition'
    | 'downloadStartChunkIndex'
  > & { chunks?: AudioBookChunkEntry[] },
  recentSamplesCount = manifest.completedChunks,
  activeWorkerCount = 1,
): number | null {
  if (manifest.pdfOcrComplete === false) return null;
  let remaining = Math.max(0, manifest.totalChunks - manifest.completedChunks);
  if (Array.isArray(manifest.chunks) && manifest.chunks.length > 0) {
    const summary = getAudioBookRangeSummary(manifest as AudioBookManifest);
    if (summary.isPartialFromPosition) {
      remaining = summary.remainingInRange;
    }
  }
  if (remaining === 0) return 0;
  const baselinePerChunkMs = manifest.voiceConfig.mode === 'dialogue' ? 45_000 : 40_000;
  const effectivePerChunkMs =
    recentSamplesCount > 0 && manifest.avgChunkDurationMs > 0
      ? manifest.avgChunkDurationMs
      : baselinePerChunkMs;
  return Math.ceil(remaining / Math.max(1, activeWorkerCount)) * effectivePerChunkMs;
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

function buildBlueprintFromChapterChunks(
  params: {
    bookId: string;
    bookTitle: string;
    sourceFilePath: string;
    bookDir?: string;
    voiceConfig: AudioBookVoiceConfig;
    compressionMode?: AudioBookCompressionMode;
  },
  chapterMetadata: AudioBookEpubChapterMetadata[],
  chapterChunks: ChapterReaderTextChunk[],
): AudioBookBlueprint {
  const chapterByIndex = new Map(chapterMetadata.map((chapter) => [chapter.chapterIndex, chapter]));

  const now = Date.now();
  const bookDir =
    params.bookDir || sanitizeAudioBookFolderName(params.bookTitle, params.bookId || params.sourceFilePath);

  const scripts: string[] = [];
  const chunks: AudioBookChunkEntry[] = chapterChunks.map((chunk, globalIndex) => {
    const firstSpan = chunk.sourceSpans[0];
    const lastSpan = chunk.sourceSpans[chunk.sourceSpans.length - 1];
    const sourceChapter = chapterByIndex.get(firstSpan?.chapterIndex ?? chunk.chapterIndex);
    const sourceStartOffset = firstSpan?.sourceStart ?? chunk.startOffset;
    const sourceEndOffset = lastSpan?.sourceEnd ?? chunk.endOffset;
    scripts.push(chunk.text);
    return {
      index: globalIndex,
      entryId: formatAudioBookChunkEntryId(globalIndex, 0, 0),
      parentChunkIndex: globalIndex,
      virtualIndex: globalIndex,
      orderKey: String(globalIndex).padStart(6, '0'),
      splitDepth: 0,
      subIndex: 0,
      rewriteVersion: 0,
      chapterIndex: chunk.chapterIndex,
      spineIndex: chunk.spineIndex,
      ...(chunk.chapterTitle ? { chapterTitle: chunk.chapterTitle } : {}),
      cfiOrAnchor: sourceChapter?.locator || sourceChapter?.href || '',
      charStart: sourceStartOffset,
      charEnd: firstSpan?.sourceEnd ?? chunk.endOffset,
      sourceStartOffset,
      sourceEndOffset,
      chapterTextLength: firstSpan?.chapterTextLength ?? sourceChapter?.textLength ?? chunk.endOffset,
      sourceSpans: chunk.sourceSpans,
      ...(chunk.isChapterEnd ? { isChapterEnd: true } : {}),
      textHash: computeChunkTextHash(chunk.text),
      durationMs: 0,
      status: 'pending',
      filePath: '',
    };
  });

  const preset = getAudioBookCompressionPreset(params.compressionMode);

  const manifest: AudioBookManifest = {
    version: 1,
    chunkingPlanVersion: 2,
    bookId: params.bookId,
    bookTitle: params.bookTitle,
    sourceFilePath: params.sourceFilePath,
    bookDir,
    voiceConfig: params.voiceConfig,
    totalChunks: chunks.length,
    completedChunks: 0,
    avgChunkDurationMs: 0,
    audioFormat: {
      container: preset.container,
      mimeType: preset.mimeType,
      codec: preset.codec,
      channels: AUDIOBOOK_SPEECH_PROFILE.channels,
      sampleRate: AUDIOBOOK_SPEECH_PROFILE.sampleRate,
      bitrateKbps: preset.opusBitrateKbps,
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
    compressionMode?: AudioBookCompressionMode;
    onSourceBufferReturned?: (buffer: ArrayBuffer) => void;
  },
): Promise<AudioBookBlueprint> {
  const startedAt = Date.now();
  const epubBytes = epubBuffer.byteLength;
  let usableEpubBuffer = epubBuffer;
  const prepared = await processAudioBookEpubInWorker(epubBuffer, (buffer) => {
    usableEpubBuffer = buffer;
    params.onSourceBufferReturned?.(buffer);
  });
  let title = '';
  let firstMainSpineIndex = -1;
  let skippedSpineCount = 0;
  let chapterMetadata: AudioBookEpubChapterMetadata[];
  let chapterChunks: ChapterReaderTextChunk[];
  let extractionMs = 0;
  let chunkingMs = 0;
  let workerUsed = false;

  if (prepared) {
    title = prepared.title;
    firstMainSpineIndex = prepared.firstMainSpineIndex;
    skippedSpineCount = prepared.skippedSpineItems.length;
    chapterMetadata = prepared.chapters;
    chapterChunks = prepared.chunks;
    extractionMs = prepared.extractionMs;
    chunkingMs = prepared.chunkingMs;
    workerUsed = true;
  } else {
    const extractionStartedAt = Date.now();
    const extracted = await extractEpubFromBuffer(usableEpubBuffer);
    extractionMs = Date.now() - extractionStartedAt;
    if (!extracted.chapters.length) {
      throw new Error('Không trích xuất được nội dung chương nào từ tệp EPUB này.');
    }
    const chunkingStartedAt = Date.now();
    chapterChunks = chunkEpubChapters(
      extracted.chapters.map((chapter) => ({
        chapterIndex: chapter.chapterIndex,
        spineIndex: chapter.spineIndex,
        title: chapter.title,
        text: chapter.text,
      })),
    );
    chunkingMs = Date.now() - chunkingStartedAt;
    title = extracted.title;
    firstMainSpineIndex = extracted.firstMainSpineIndex;
    skippedSpineCount = extracted.skippedSpineItems.length;
    chapterMetadata = extracted.chapters.map(({ text, wordCount: _wordCount, ...chapter }) => ({
      ...chapter,
      textLength: text.length,
    }));
  }

  const blueprint = buildBlueprintFromChapterChunks({
    bookId: params.bookId,
    bookTitle: params.bookTitle || title || 'Sách nói EPUB',
    sourceFilePath: params.sourceFilePath,
    bookDir: params.bookDir,
    voiceConfig: params.voiceConfig,
    compressionMode: params.compressionMode,
  }, chapterMetadata, chapterChunks);
  log.tts('audiobook.preprocess.epub.complete', {
    bookId: params.bookId,
    epubBytes,
    workerUsed,
    extractionMs,
    chunkingMs,
    elapsedMs: Date.now() - startedAt,
    firstMainSpineIndex,
    chapterCount: chapterMetadata.length,
    skippedSpineCount,
    textCharacters: blueprint.scripts.reduce((total, script) => total + script.length, 0),
    chunkCount: blueprint.manifest.totalChunks,
  });
  return blueprint;
}

export async function buildAudioBookBlueprintFromPdf(
  pdfBuffer: ArrayBuffer,
  params: {
    folderUri?: string;
    bookId: string;
    bookTitle: string;
    sourceFilePath: string;
    bookDir?: string;
    voiceConfig: AudioBookVoiceConfig;
    compressionMode?: AudioBookCompressionMode;
    storage?: AudioBookStorageBackend;
    signal?: AbortSignal;
    onProgress?: (progress: PdfAudioBookExtractProgress) => void;
  },
): Promise<AudioBookBlueprint> {
  const bookDir =
    params.bookDir || sanitizeAudioBookFolderName(params.bookTitle, params.bookId || params.sourceFilePath);
  const { extractPdfPagesForAudioBook } = await import('./audioBookPdfExtractor');
  const extracted = await extractPdfPagesForAudioBook(pdfBuffer, {
    folderUri: params.folderUri,
    bookDir,
    bookId: params.bookId,
    storage: params.storage,
    signal: params.signal,
    onProgress: params.onProgress,
  });

  const detectedLanguage = extracted.detectedLanguageSample
    ? detectLanguageFromText(extracted.detectedLanguageSample)
    : params.voiceConfig.languageCode || 'vi';
  const effectiveLanguage = resolveEffectiveLanguageCode(
    detectedLanguage,
    params.voiceConfig.languageOverride,
  );
  const resolvedVoiceConfig: AudioBookVoiceConfig =
    effectiveLanguage !== 'vi'
      ? {
          ...params.voiceConfig,
          languageCode: effectiveLanguage,
          mode: 'single',
          singleVoice: getForeignVoiceForGender(params.voiceConfig.foreignGender),
        }
      : {
          ...params.voiceConfig,
          languageCode: 'vi',
        };

  const blueprint = buildBlueprintFromChapterChunks(
    {
      bookId: params.bookId,
      bookTitle: params.bookTitle || extracted.title || 'Sách nói PDF',
      sourceFilePath: params.sourceFilePath,
      bookDir,
      voiceConfig: resolvedVoiceConfig,
      compressionMode: params.compressionMode,
    },
    extracted.chapterMetadata,
    extracted.chapterChunks,
  );

  return {
    ...blueprint,
    detectedLanguageSample: extracted.detectedLanguageSample,
  };
}

export interface ViewportManifestAnchor {
  spineIndex: number;
  charOffset: number;
  textLength?: number;
  visibleExcerpt?: string;
}

export interface NormalizedSearchResult {
  text: string;
  origIndices: number[];
}

export function normalizeSearchTextWithMap(input: string): NormalizedSearchResult {
  let text = '';
  const origIndices: number[] = [];
  let pendingSpace = false;
  let spaceOrigIndex = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (/[\p{L}\p{N}]/u.test(ch)) {
      if (pendingSpace && text.length > 0) {
        text += ' ';
        origIndices.push(spaceOrigIndex);
      }
      pendingSpace = false;
      const lower = ch.toLowerCase();
      for (let k = 0; k < lower.length; k += 1) {
        text += lower[k];
        origIndices.push(i);
      }
    } else if (text.length > 0 && !pendingSpace) {
      pendingSpace = true;
      spaceOrigIndex = i;
    }
  }

  return { text, origIndices };
}

function findClosestOccurrenceIndex(
  haystack: string,
  needle: string,
  preferredIndex: number,
): number {
  let bestIdx = -1;
  let bestDist = Infinity;
  let searchFrom = 0;
  while (searchFrom <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, searchFrom);
    if (idx < 0) break;
    const dist = Math.abs(idx - preferredIndex);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = idx;
    }
    searchFrom = idx + Math.max(1, Math.floor(needle.length / 2));
  }
  return bestIdx;
}

export interface ExcerptMatchDetail {
  offset: number;
  matchLength: number;
}

export function findNormalizedExcerptMatchDetail(
  haystackRaw: string,
  excerptRaw: string,
  preferredRawOffset = 0,
): ExcerptMatchDetail | null {
  if (!haystackRaw || !excerptRaw) return null;
  const hay = normalizeSearchTextWithMap(haystackRaw);
  const exc = normalizeSearchTextWithMap(excerptRaw);
  if (hay.text.length < 12 || exc.text.length < 14) return null;

  const preferredNormIdx = haystackRaw.length > 0
    ? Math.round((Math.max(0, Math.min(haystackRaw.length, preferredRawOffset)) / haystackRaw.length) * hay.text.length)
    : 0;

  const shiftOffsets = [0, 14, 28];
  const probeLengths = [56, 38, 24, 16];

  for (const len of probeLengths) {
    for (const shift of shiftOffsets) {
      if (shift >= exc.text.length - Math.min(len, 16)) continue;
      const shifted = exc.text.slice(shift).trimStart();
      if (shifted.length < Math.min(len, 16)) continue;
      const probe = shifted.slice(0, Math.min(len, shifted.length)).trim();
      if (probe.length < 14) continue;
      const matchedNormIdx = findClosestOccurrenceIndex(hay.text, probe, preferredNormIdx);
      if (matchedNormIdx >= 0) {
        const mappedOrig = hay.origIndices[matchedNormIdx] ?? 0;
        return {
          offset: Math.max(0, mappedOrig),
          matchLength: probe.length,
        };
      }
    }
  }
  return null;
}

export function findNormalizedExcerptMatchOffset(
  haystackRaw: string,
  excerptRaw: string,
  preferredRawOffset = 0,
): number | null {
  return findNormalizedExcerptMatchDetail(haystackRaw, excerptRaw, preferredRawOffset)?.offset ?? null;
}

export function extractChunkTextHintAtFraction(
  scriptText: string,
  fraction: number,
  maxHintLength = 56,
): string {
  const trimmed = (scriptText || '').trim();
  if (!trimmed) return '';
  const clamped = Math.min(0.95, Math.max(0, fraction));
  let start = Math.floor(trimmed.length * clamped);
  if (start > 0 && start < trimmed.length) {
    // Snap to start of the nearest word at or slightly before start
    while (start > 0 && /\S/.test(trimmed[start]) && /\S/.test(trimmed[start - 1])) {
      start -= 1;
    }
    while (start < trimmed.length && /\s/.test(trimmed[start])) {
      start += 1;
    }
  }
  const end = Math.min(trimmed.length, start + maxHintLength);
  if (end - start < 16 && trimmed.length >= 24) {
    start = Math.max(0, trimmed.length - Math.min(trimmed.length, maxHintLength));
  }
  return trimmed.slice(start, Math.min(trimmed.length, start + maxHintLength)).trim();
}

function getChunkSourceSpans(chunk: AudioBookChunkEntry): AudioBookChunkSourceSpan[] {
  if (chunk.sourceSpans?.length) {
    const validSpans = chunk.sourceSpans
      .filter((span) =>
        span &&
        Number.isFinite(span.sourceStart) &&
        Number.isFinite(span.sourceEnd) &&
        Number.isFinite(span.chunkStart) &&
        Number.isFinite(span.chunkEnd) &&
        span.sourceEnd >= span.sourceStart &&
        span.chunkEnd >= span.chunkStart,
      )
      .map((span) => ({
        ...span,
        sourceStart: Math.max(0, span.sourceStart),
        sourceEnd: Math.max(0, span.sourceEnd),
        chunkStart: Math.max(0, span.chunkStart),
        chunkEnd: Math.max(0, span.chunkEnd),
        chapterTextLength: Math.max(0, span.chapterTextLength),
      }))
      .sort((left, right) =>
        left.chunkStart - right.chunkStart ||
        left.sourceStart - right.sourceStart ||
        left.spineIndex - right.spineIndex,
      );
    if (validSpans.length > 0) return validSpans;
  }
  return [{
    chapterIndex: chunk.chapterIndex,
    spineIndex: chunk.spineIndex,
    ...(chunk.chapterTitle ? { chapterTitle: chunk.chapterTitle } : {}),
    sourceStart: chunk.charStart,
    sourceEnd: chunk.charEnd,
    chunkStart: 0,
    chunkEnd: Math.max(0, chunk.charEnd - chunk.charStart),
    chapterTextLength: chunk.chapterTextLength,
  }];
}

export function mapAudioBookChunkFractionToSource(
  chunk: AudioBookChunkEntry,
  fraction: number,
  scriptLength?: number,
  _scriptText?: string,
): { spineIndex: number; charOffset: number; chapterTextLength: number } {
  const clampedFraction = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
  const spans = getChunkSourceSpans(chunk);
  const rawMaxSpanEnd = Math.max(1, ...spans.map((span) => span.chunkEnd));
  const hasActualScriptLength = typeof scriptLength === 'number' && Number.isFinite(scriptLength) && scriptLength > 0;
  const effectiveLength = hasActualScriptLength ? scriptLength : rawMaxSpanEnd;

  const scaleToSpan = effectiveLength > 0 ? rawMaxSpanEnd / effectiveLength : 1;
  const spanChunkOffset = clampedFraction * effectiveLength * scaleToSpan;
  const span =
    clampedFraction >= 1
      ? spans[spans.length - 1]
      : spans.find((candidate) =>
          spanChunkOffset >= candidate.chunkStart && spanChunkOffset < candidate.chunkEnd,
        ) || spans[spans.length - 1];
  const spanChunkLen = Math.max(0, span.chunkEnd - span.chunkStart);
  const localSpanRatio =
    spanChunkLen > 0
      ? Math.min(1, Math.max(0, (spanChunkOffset - span.chunkStart) / spanChunkLen))
      : clampedFraction;
  const spanOffset = span.sourceStart + (span.sourceEnd - span.sourceStart) * localSpanRatio;
  if (chunk.isCopyrightRewrite) {
    const rewriteStart = chunk.rewriteSourceCharStart ?? chunk.sourceStartOffset ?? span.sourceStart;
    const rewriteEnd = chunk.rewriteSourceCharEnd ?? chunk.sourceEndOffset ?? span.sourceEnd;
    if (spans.length === 1) {
      const boundedOffset = rewriteStart + (rewriteEnd - rewriteStart) * localSpanRatio;
      return {
        spineIndex: span.spineIndex,
        charOffset: Math.round(Math.min(rewriteEnd, Math.max(rewriteStart, boundedOffset))),
        chapterTextLength: span.chapterTextLength,
      };
    }
    const minBound = Math.max(span.sourceStart, rewriteStart);
    const maxBound = Math.min(span.sourceEnd, rewriteEnd);
    if (maxBound >= minBound) {
      return {
        spineIndex: span.spineIndex,
        charOffset: Math.round(Math.min(maxBound, Math.max(minBound, spanOffset))),
        chapterTextLength: span.chapterTextLength,
      };
    }
  }
  return {
    spineIndex: span.spineIndex,
    charOffset: Math.round(Math.min(span.sourceEnd, Math.max(span.sourceStart, spanOffset))),
    chapterTextLength: span.chapterTextLength,
  };
}

export function mapViewportAnchorToManifestChunk(
  manifest: AudioBookManifest,
  anchor: ViewportManifestAnchor,
  scripts?: string[] | null,
): { chunk: AudioBookChunkEntry; intraChunkFraction: number; matchedBy: 'text' | 'offset' | 'spine-snap' } | null {
  if (!manifest.chunks.length) return null;

  const matchingSpans = manifest.chunks.flatMap((chunk, chunkArrayIdx) =>
    getChunkSourceSpans(chunk)
      .filter((span) => span.spineIndex === anchor.spineIndex)
      .map((span) => ({ chunk, chunkArrayIdx, span })),
  );
  const sameSpineChunks = [...new Set(matchingSpans.map(({ chunk }) => chunk))];
  if (sameSpineChunks.length > 0) {
    const last = sameSpineChunks[sameSpineChunks.length - 1];

    if (scripts && anchor.visibleExcerpt && anchor.visibleExcerpt.trim().length >= 14) {
      let bestMatch: {
        chunk: AudioBookChunkEntry;
        fraction: number;
        matchLength: number;
        distanceToEstimate: number;
      } | null = null;

      for (const { chunk: candidate, chunkArrayIdx, span } of matchingSpans) {
        const script = scripts[chunkArrayIdx] ?? scripts[candidate.index] ?? '';
        const sourceOffset =
          anchor.textLength && anchor.textLength > 0 && span.chapterTextLength > 0
            ? Math.round((Math.max(0, anchor.charOffset) / anchor.textLength) * span.chapterTextLength)
            : Math.max(0, anchor.charOffset);
        const allSpans = getChunkSourceSpans(candidate);
        const totalChunkSpanEnd = Math.max(1, allSpans[allSpans.length - 1].chunkEnd);
        const sliceStart = Math.max(0, Math.min(script.length, Math.round((span.chunkStart / totalChunkSpanEnd) * script.length)));
        const sliceEnd = Math.max(sliceStart, Math.min(script.length, Math.round((span.chunkEnd / totalChunkSpanEnd) * script.length)));
        const spanText = script.slice(sliceStart, sliceEnd);
        if (!spanText.trim()) continue;
        const localPreferred = Math.max(0, Math.min(spanText.length, sourceOffset - span.sourceStart));
        const matchDetail = findNormalizedExcerptMatchDetail(spanText, anchor.visibleExcerpt, localPreferred);
        if (matchDetail === null) continue;

        const chunkOffset = sliceStart + matchDetail.offset;
        const dist = Math.abs(span.sourceStart + matchDetail.offset - sourceOffset);
        const fraction = Math.min(0.96, Math.max(0, chunkOffset / Math.max(1, script.length)));
        if (
          !bestMatch ||
          matchDetail.matchLength > bestMatch.matchLength + 4 ||
          (Math.abs(matchDetail.matchLength - bestMatch.matchLength) <= 4 && dist < bestMatch.distanceToEstimate)
        ) {
          bestMatch = {
            chunk: candidate,
            fraction,
            matchLength: matchDetail.matchLength,
            distanceToEstimate: dist,
          };
        }
      }

      if (bestMatch) {
        return {
          chunk: bestMatch.chunk,
          intraChunkFraction: bestMatch.fraction,
          matchedBy: 'text',
        };
      }
    }

    let previousCandidate: { chunk: AudioBookChunkEntry; span: AudioBookChunkSourceSpan } | null = null;
    for (const { chunk, span } of matchingSpans) {
      const scaledOffset =
        anchor.textLength && anchor.textLength > 0 && span.chapterTextLength > 0
          ? Math.round((Math.max(0, anchor.charOffset) / anchor.textLength) * span.chapterTextLength)
          : Math.max(0, anchor.charOffset);
      if (scaledOffset >= span.sourceStart && scaledOffset < span.sourceEnd) {
        const allSpans = getChunkSourceSpans(chunk);
        if (
          chunk.isCopyrightRewrite &&
          allSpans.length === 1 &&
          chunk.rewriteSourceCharStart !== undefined &&
          chunk.rewriteSourceCharEnd !== undefined &&
          chunk.rewriteSourceCharEnd > chunk.rewriteSourceCharStart
        ) {
          const rwLen = chunk.rewriteSourceCharEnd - chunk.rewriteSourceCharStart;
          const fraction = Math.min(0.96, Math.max(0, (scaledOffset - chunk.rewriteSourceCharStart) / rwLen));
          return { chunk, intraChunkFraction: fraction, matchedBy: 'offset' };
        }
        const totalChunkSpanLen = Math.max(1, allSpans[allSpans.length - 1].chunkEnd);
        const spanSourceLen = Math.max(1, span.sourceEnd - span.sourceStart);
        const spanFrac = Math.min(1, Math.max(0, (scaledOffset - span.sourceStart) / spanSourceLen));
        const spanChunkOffset = span.chunkStart + (span.chunkEnd - span.chunkStart) * spanFrac;
        const fraction = Math.min(0.96, Math.max(0, spanChunkOffset / totalChunkSpanLen));
        return { chunk, intraChunkFraction: fraction, matchedBy: 'offset' };
      }
      if (previousCandidate && scaledOffset >= previousCandidate.span.sourceEnd && scaledOffset < span.sourceStart) {
        const distToPrev = scaledOffset - previousCandidate.span.sourceEnd;
        const distToNext = span.sourceStart - scaledOffset;
        if (distToNext <= distToPrev) {
          return { chunk, intraChunkFraction: 0, matchedBy: 'offset' };
        }
        return { chunk: previousCandidate.chunk, intraChunkFraction: 0.96, matchedBy: 'offset' };
      }
      previousCandidate = { chunk, span };
    }
    const firstSpan = matchingSpans[0];
    if (firstSpan) {
      const firstOffset =
        anchor.textLength && anchor.textLength > 0 && firstSpan.span.chapterTextLength > 0
          ? Math.round((Math.max(0, anchor.charOffset) / anchor.textLength) * firstSpan.span.chapterTextLength)
          : Math.max(0, anchor.charOffset);
      if (firstOffset < firstSpan.span.sourceStart) {
        return { chunk: firstSpan.chunk, intraChunkFraction: 0, matchedBy: 'offset' };
      }
    }
    return { chunk: last, intraChunkFraction: 0.92, matchedBy: 'offset' };
  }

  // If user is currently viewing front-matter or a skipped spine item, snap to the nearest next content chunk
  const nextChunk = manifest.chunks.find((chunk) =>
    getChunkSourceSpans(chunk).some((span) => span.spineIndex >= anchor.spineIndex),
  );
  if (nextChunk) {
    return { chunk: nextChunk, intraChunkFraction: 0, matchedBy: 'spine-snap' };
  }

  return { chunk: manifest.chunks[manifest.chunks.length - 1], intraChunkFraction: 0, matchedBy: 'spine-snap' };
}

export async function inspectAudioBookPackage(
  folderUri: string | undefined,
  bookDir: string,
  storage: AudioBookStorageBackend = defaultAudioBookStorage,
  verifyPhysicalFiles = true,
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

    let packageFiles: Map<string, number> | null = null;
    if (verifyPhysicalFiles) {
      try {
        const scans = await storage.scanPackages(folderUri, [bookDir]);
        const scan = scans.find((item) => item.bookDir === bookDir);
        if (scan) {
          packageFiles = new Map(
            scan.files
              .filter((file) => file.fileName && file.sizeBytes > 0)
              .map((file) => [file.fileName, file.sizeBytes]),
          );
        }
      } catch (error) {
        log.warn('[AudioBook] Không thể quét file để xác thực manifest offline:', error);
        packageFiles = null;
      }
    }

    const normalizedChunks: AudioBookChunkEntry[] = parsed.chunks.map((chunk, idx) => {
      const fileExists =
        packageFiles === null ||
        typeof chunk.filePath !== 'string' ||
        packageFiles.has(chunk.filePath);
      const status: AudioBookChunkStatus =
        chunk.status === 'done' && Boolean(chunk.filePath) && fileExists
          ? 'done'
          : chunk.status === 'paused_400'
            ? 'paused_400'
            : chunk.status === 'skipped_400'
              ? 'skipped_400'
              : 'pending';
      const resolvedIndex = typeof chunk.index === 'number' ? chunk.index : idx;
      const resolvedDepth = typeof chunk.splitDepth === 'number' ? chunk.splitDepth : 0;
      const resolvedSubIndex = typeof chunk.subIndex === 'number' ? chunk.subIndex : 0;
      const resolvedParent = typeof chunk.parentChunkIndex === 'number' ? chunk.parentChunkIndex : resolvedIndex;
      const resolvedEntryId =
        typeof chunk.entryId === 'string' && chunk.entryId
          ? chunk.entryId
          : formatAudioBookChunkEntryId(resolvedParent, resolvedDepth, resolvedSubIndex);
      return {
        index: resolvedIndex,
        entryId: resolvedEntryId,
        ...(typeof chunk.parentEntryId === 'string' && chunk.parentEntryId
          ? { parentEntryId: chunk.parentEntryId }
          : {}),
        chapterIndex: typeof chunk.chapterIndex === 'number' ? chunk.chapterIndex : 0,
        spineIndex: typeof chunk.spineIndex === 'number' ? chunk.spineIndex : 0,
        ...(chunk.chapterTitle ? { chapterTitle: chunk.chapterTitle } : {}),
        cfiOrAnchor: typeof chunk.cfiOrAnchor === 'string' ? chunk.cfiOrAnchor : '',
        charStart: typeof chunk.charStart === 'number' ? chunk.charStart : 0,
        charEnd: typeof chunk.charEnd === 'number' ? chunk.charEnd : 0,
        chapterTextLength: typeof chunk.chapterTextLength === 'number' ? chunk.chapterTextLength : 0,
        ...(Array.isArray(chunk.sourceSpans)
          ? {
              sourceSpans: chunk.sourceSpans.filter((span) =>
                span &&
                typeof span.chapterIndex === 'number' &&
                typeof span.spineIndex === 'number' &&
                typeof span.sourceStart === 'number' &&
                typeof span.sourceEnd === 'number' &&
                typeof span.chunkStart === 'number' &&
                typeof span.chunkEnd === 'number' &&
                typeof span.chapterTextLength === 'number',
              ),
            }
          : {}),
        durationMs: typeof chunk.durationMs === 'number' ? chunk.durationMs : 0,
        status,
        filePath: typeof chunk.filePath === 'string' ? chunk.filePath : '',
        ...(typeof chunk.modelUsed === 'string' ? { modelUsed: chunk.modelUsed } : {}),
        ...(typeof chunk.legacyFilePath === 'string' ? { legacyFilePath: chunk.legacyFilePath } : {}),
        ...(typeof chunk.compressionFallbackReason === 'string' && chunk.compressionFallbackReason
          ? { compressionFallbackReason: chunk.compressionFallbackReason }
          : {}),
        ...(chunk.isCopyrightRewrite ? { isCopyrightRewrite: true } : {}),
        ...(typeof chunk.rewriteSourceCharStart === 'number'
          ? { rewriteSourceCharStart: chunk.rewriteSourceCharStart }
          : {}),
        ...(typeof chunk.rewriteSourceCharEnd === 'number'
          ? { rewriteSourceCharEnd: chunk.rewriteSourceCharEnd }
          : {}),
        ...(typeof chunk.primaryCacheKey === 'string' ? { primaryCacheKey: chunk.primaryCacheKey } : {}),
        parentChunkIndex: resolvedParent,
        splitDepth: resolvedDepth,
        subIndex: resolvedSubIndex,
        ...(typeof chunk.virtualIndex === 'number' ? { virtualIndex: chunk.virtualIndex } : {}),
        ...(typeof chunk.orderKey === 'string' ? { orderKey: chunk.orderKey } : {}),
        ...(typeof chunk.sourceStartOffset === 'number' ? { sourceStartOffset: chunk.sourceStartOffset } : {}),
        ...(typeof chunk.sourceEndOffset === 'number' ? { sourceEndOffset: chunk.sourceEndOffset } : {}),
        ...(typeof chunk.rewriteVersion === 'number' ? { rewriteVersion: chunk.rewriteVersion } : {}),
        ...(typeof chunk.textHash === 'string' ? { textHash: chunk.textHash } : {}),
        ...(chunk.translatedFromSource ? { translatedFromSource: true } : {}),
        ...(chunk.isChapterEnd ? { isChapterEnd: true } : {}),
        ...(typeof chunk.lastError === 'string' && status === 'paused_400' ? { lastError: chunk.lastError } : {}),
      };
    });
    normalizedChunks.sort(compareAudioBookChunkOrder);
    const manifest: AudioBookManifest = recalculateManifestSummary({
      version: 1,
      chunkingPlanVersion:
        typeof parsed.chunkingPlanVersion === 'number' ? parsed.chunkingPlanVersion : 0,
      bookId: parsed.bookId || '',
      bookTitle: parsed.bookTitle || '',
      sourceFilePath: parsed.sourceFilePath || '',
      bookDir: parsed.bookDir || bookDir,
      ...(typeof parsed.sourceLanguage === 'string' && parsed.sourceLanguage.trim()
        ? { sourceLanguage: parsed.sourceLanguage as BookLanguageCode }
        : {}),
      voiceConfig: parsed.voiceConfig || {
        mode: 'single',
        singleVoice: DEFAULT_TTS_VOICE_PRESET.singleVoice,
        narratorVoice: DEFAULT_TTS_VOICE_PRESET.narratorVoice,
        characterVoice: DEFAULT_TTS_VOICE_PRESET.characterVoices[0],
        stylePreset: 'night-vov',
        presetId: DEFAULT_TTS_VOICE_PRESET.id,
        stylePrompt: DEFAULT_TTS_VOICE_PRESET.stylePrompt,
        character1Voice: DEFAULT_TTS_VOICE_PRESET.characterVoices[0],
        character2Voice: DEFAULT_TTS_VOICE_PRESET.characterVoices[1],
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
      ...(Array.isArray(parsed.mixedFormats)
        ? { mixedFormats: parsed.mixedFormats.filter((x): x is string => typeof x === 'string') }
        : {}),
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      chunks: normalizedChunks,
      ...(typeof parsed.pdfOcrComplete === 'boolean' ? { pdfOcrComplete: parsed.pdfOcrComplete } : {}),
      ...(typeof parsed.pdfOcrNextPage === 'number' ? { pdfOcrNextPage: parsed.pdfOcrNextPage } : {}),
      ...(typeof parsed.pdfOcrTotalPages === 'number' ? { pdfOcrTotalPages: parsed.pdfOcrTotalPages } : {}),
    });
    writeCachedAudioBookManifest(folderUri, manifest);
    return {
      status: getAudioBookAvailability(manifest),
      bookDir,
      manifest,
    };
  } catch (error) {
    log.warn('[AudioBook] Không thể đọc manifest.json:', error);
    return { status: 'none', bookDir, manifest: null };
  }
}

export async function resolveAudioBookPackage(
  folderUri: string | undefined,
  target: AudioBookLookupTarget,
  storage: AudioBookStorageBackend = defaultAudioBookStorage,
  verifyPhysicalFiles = true,
  allowFullScan = true,
): Promise<AudioBookInspectionResult> {
  const expectedDir = target.expectedBookDir || '';
  const aliasedDir = expectedDir ? readAudioBookDirAlias(folderUri, expectedDir) : null;
  const targetDir = aliasedDir || expectedDir;
  if (targetDir) {
    const direct = await inspectAudioBookPackage(folderUri, targetDir, storage, verifyPhysicalFiles);
    if (direct.manifest) {
      if (expectedDir && expectedDir !== direct.bookDir) {
        writeAudioBookDirAlias(folderUri, expectedDir, direct.bookDir);
        writeCachedAudioBookManifest(folderUri, direct.manifest, expectedDir);
      }
      return direct;
    }
  }

  if (!allowFullScan || typeof storage.scanAllPackages !== 'function') {
    return { status: 'none', bookDir: expectedDir, manifest: null };
  }

  try {
    const allScanned = await storage.scanAllPackages(folderUri);
    const parsedPackages = allScanned
      .map(parseScannedAudioBook)
      .filter((item): item is ParsedScannedAudioBook => item !== null);
    if (parsedPackages.length === 0) {
      return { status: 'none', bookDir: expectedDir, manifest: null };
    }
    const index = buildParsedPackageIndex(parsedPackages);
    const matched = pickBestMatchingPackage(index, target);
    if (!matched) {
      return { status: 'none', bookDir: expectedDir, manifest: null };
    }

    const inspected = await inspectAudioBookPackage(
      folderUri,
      matched.bookDir,
      storage,
      verifyPhysicalFiles,
    );
    if (inspected.manifest) {
      if (inspected.manifest.bookDir !== matched.bookDir) {
        inspected.manifest = { ...inspected.manifest, bookDir: matched.bookDir };
      }
      writeCachedAudioBookManifest(folderUri, inspected.manifest, expectedDir);
      if (expectedDir && expectedDir !== matched.bookDir) {
        writeAudioBookDirAlias(folderUri, expectedDir, matched.bookDir);
      }
      log.info('[AudioBook] Đã tự nhận diện gói AudioBook chia sẻ qua đường dẫn di động:', {
        expectedBookDir: expectedDir,
        resolvedBookDir: matched.bookDir,
        manifestBookId: inspected.manifest.bookId,
        targetBookId: target.bookId || '',
        sourceFilePath: inspected.manifest.sourceFilePath,
      });
    }
    return inspected;
  } catch (error) {
    log.warn('[AudioBook] Không thể quét dự phòng gói AudioBook đa thiết bị:', error);
    return { status: 'none', bookDir: expectedDir, manifest: null };
  }
}

export interface ScannedAudioBookMatch {
  bookDir: string;
  hasPackage: boolean;
  isComplete: boolean;
  doneCount: number;
}

export async function scanAudioBookPackageMatches(
  folderUri: string | undefined,
  targets: readonly (AudioBookLookupTarget & { bookId: string })[],
  storage: AudioBookStorageBackend = defaultAudioBookStorage,
): Promise<Map<string, ScannedAudioBookMatch>> {
  const result = new Map<string, ScannedAudioBookMatch>();
  if (targets.length === 0) return result;

  if (typeof storage.scanAllPackages === 'function') {
    try {
      const allScanned = await storage.scanAllPackages(folderUri);
      const parsedPackages = allScanned
        .map(parseScannedAudioBook)
        .filter((item): item is ParsedScannedAudioBook => item !== null);
      if (parsedPackages.length === 0) {
        return result;
      }
      const index = buildParsedPackageIndex(parsedPackages);
      for (const target of targets) {
        const matched = pickBestMatchingPackage(index, target);
        if (matched) {
          result.set(target.bookId, {
            bookDir: matched.bookDir,
            hasPackage: true,
            isComplete: matched.isComplete,
            doneCount: matched.doneCount,
          });
        }
      }
      return result;
    } catch (error) {
      log.warn('[AudioBook] Không thể quét danh sách gói AudioBook để dọn dẹp:', error);
    }
  }

  for (const target of targets) {
    if (!target.expectedBookDir) continue;
    const direct = await inspectAudioBookPackage(
      folderUri,
      target.expectedBookDir,
      storage,
      false,
    );
    if (direct.manifest) {
      result.set(target.bookId, {
        bookDir: direct.bookDir,
        hasPackage: true,
        isComplete: direct.status === 'complete',
        doneCount: direct.manifest.completedChunks,
      });
    }
  }
  return result;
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
    JSON.stringify(synced),
  );
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(
        getManifestCacheKey(folderUri, synced.bookDir),
        JSON.stringify(synced),
      );
    } catch {
      // Cache is optional; SAF manifest remains the source of truth.
    }
  }
  return synced;
}

export async function skipPaused400Chunk(
  folderUri: string | undefined,
  manifest: AudioBookManifest,
  chunkIndex: number,
  storage: AudioBookStorageBackend = defaultAudioBookStorage,
): Promise<AudioBookManifest> {
  const nextManifest: AudioBookManifest = {
    ...manifest,
    chunks: manifest.chunks.map((chunk) =>
      chunk.index === chunkIndex && chunk.status === 'paused_400'
        ? {
            ...chunk,
            status: 'skipped_400',
            lastError: 'Bỏ qua thủ công: lỗi bản quyền 400.',
          }
        : chunk,
    ),
  };
  return saveAudioBookManifest(folderUri, nextManifest, storage);
}

export async function loadOrRebuildAudioBookScripts(params: {
  folderUri: string | undefined;
  bookDir: string;
  manifest: AudioBookManifest;
  epubBuffer?: ArrayBuffer | null;
  onSourceBufferReturned?: (buffer: ArrayBuffer) => void;
  storage?: AudioBookStorageBackend;
  signal?: AbortSignal;
  onExtractProgress?: (progress: PdfAudioBookExtractProgress) => void;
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
      // Fall back to source extraction if scripts.json was corrupted
    }
  }
  if (!params.epubBuffer) {
    throw new Error('Không có nội dung sách hoặc bản lưu kịch bản để tiếp tục tải.');
  }
  const isPdfSource = params.manifest.sourceFilePath.toLowerCase().endsWith('.pdf');
  const rebuilt = isPdfSource
    ? await buildAudioBookBlueprintFromPdf(params.epubBuffer, {
        folderUri: params.folderUri,
        bookId: params.manifest.bookId,
        bookTitle: params.manifest.bookTitle,
        sourceFilePath: params.manifest.sourceFilePath,
        bookDir: params.bookDir,
        voiceConfig: params.manifest.voiceConfig,
        storage,
        signal: params.signal,
        onProgress: params.onExtractProgress,
      })
    : await buildAudioBookBlueprintFromEpub(params.epubBuffer, {
        bookId: params.manifest.bookId,
        bookTitle: params.manifest.bookTitle,
        sourceFilePath: params.manifest.sourceFilePath,
        bookDir: params.bookDir,
        voiceConfig: params.manifest.voiceConfig,
        onSourceBufferReturned: params.onSourceBufferReturned,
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
): Promise<{ blob: Blob; base64?: string; mimeType: string } | null> {
  const entry = manifest.chunks[chunkIndex];
  if (!entry || entry.status !== 'done' || !entry.filePath) {
    return null;
  }
  return storage.readBinaryFile(folderUri, manifest.bookDir, entry.filePath);
}

async function migrateLegacyWavChunks(params: {
  folderUri: string | undefined;
  manifest: AudioBookManifest;
  storage: AudioBookStorageBackend;
  packager: AudioPackager;
  compressionMode?: AudioBookCompressionMode;
  signal: AbortSignal;
  onProgress: (manifest: AudioBookManifest, chunkIndex: number) => void;
}): Promise<AudioBookManifest> {
  const preset = getAudioBookCompressionPreset(params.compressionMode);
  let manifest = params.manifest;
  for (let index = 0; index < manifest.chunks.length; index += 1) {
    throwIfDownloadAborted(params.signal);
    let chunk = manifest.chunks[index];
    if (chunk.status !== 'done' || !chunk.filePath) continue;

    if (chunk.legacyFilePath) {
      await params.storage.deleteFile(params.folderUri, manifest.bookDir, chunk.legacyFilePath);
      throwIfDownloadAborted(params.signal);
      const cleanChunk = { ...chunk };
      delete cleanChunk.legacyFilePath;
      manifest.chunks[index] = cleanChunk;
      manifest = await saveAudioBookManifest(params.folderUri, manifest, params.storage);
      throwIfDownloadAborted(params.signal);
      chunk = manifest.chunks[index];
    }

    if (!/\.wav$/i.test(chunk.filePath) || chunk.compressionFallbackReason) continue;
    params.onProgress(manifest, index);
    const oldFilePath = chunk.filePath;
    const oggFilePath = formatAudioBookChunkFileName(chunk.index, 'ogg', chunk.splitDepth, chunk.subIndex);
    const m4aFilePath = formatAudioBookChunkFileName(chunk.index, 'm4a', chunk.splitDepth, chunk.subIndex);
    const oldAudio = await params.storage.readBinaryFile(params.folderUri, manifest.bookDir, oldFilePath);
    throwIfDownloadAborted(params.signal);
    if (!oldAudio) {
      const existingOgg = await params.storage.readBinaryFile(
        params.folderUri,
        manifest.bookDir,
        oggFilePath,
      );
      if (existingOgg) {
        manifest.chunks[index] = { ...chunk, filePath: oggFilePath, legacyFilePath: oldFilePath };
        manifest.audioFormat = {
          container: preset.container,
          mimeType: preset.mimeType,
          codec: preset.codec,
          channels: 1,
          sampleRate: AUDIOBOOK_SPEECH_PROFILE.sampleRate,
          bitrateKbps: preset.opusBitrateKbps,
        };
      } else {
        const existingM4a = await params.storage.readBinaryFile(
          params.folderUri,
          manifest.bookDir,
          m4aFilePath,
        );
        if (!existingM4a) {
          throw new Error(`Không tìm thấy tệp WAV cần nén bù: ${oldFilePath}`);
        }
        manifest.chunks[index] = { ...chunk, filePath: m4aFilePath, legacyFilePath: oldFilePath };
        manifest.audioFormat = {
          container: 'm4a',
          mimeType: 'audio/mp4',
          codec: 'aac-lc',
          channels: 1,
          sampleRate: AUDIOBOOK_SPEECH_PROFILE.sampleRate,
          bitrateKbps: preset.aacFallbackBitrateKbps,
        };
      }
    } else {
      const packaged = await params.packager.packageBlob(oldAudio.blob, {
        targetCodec: preset.codec,
        targetBitrateKbps: preset.opusBitrateKbps,
        fallbackBitrateKbps: preset.aacFallbackBitrateKbps,
        signal: params.signal,
      });
      throwIfDownloadAborted(params.signal);
      const targetFilePath = formatAudioBookChunkFileName(
        chunk.index,
        packaged.extension,
        chunk.splitDepth,
        chunk.subIndex,
      );
      if (targetFilePath !== oldFilePath) {
        await params.storage.writeBinaryFile(
          params.folderUri,
          manifest.bookDir,
          targetFilePath,
          packaged.base64,
          packaged.mimeType,
        );
        throwIfDownloadAborted(params.signal);
      }
      const migratedChunk: AudioBookChunkEntry = {
        ...chunk,
        filePath: targetFilePath,
        durationMs: packaged.durationMs || chunk.durationMs,
      };
      if (targetFilePath !== oldFilePath) {
        migratedChunk.legacyFilePath = oldFilePath;
        delete migratedChunk.compressionFallbackReason;
      } else {
        delete migratedChunk.legacyFilePath;
        migratedChunk.compressionFallbackReason =
          packaged.fallbackReason || 'audio-compression-fallback';
      }
      manifest.chunks[index] = migratedChunk;
      manifest.audioFormat = packaged.audioFormat;
    }

    manifest = await saveAudioBookManifest(params.folderUri, manifest, params.storage);
    throwIfDownloadAborted(params.signal);
    if (manifest.chunks[index].filePath === oldFilePath) continue;
    await params.storage.deleteFile(params.folderUri, manifest.bookDir, oldFilePath);
    const cleanChunk = { ...manifest.chunks[index] };
    delete cleanChunk.legacyFilePath;
    manifest.chunks[index] = cleanChunk;
    manifest = await saveAudioBookManifest(params.folderUri, manifest, params.storage);
  }
  return manifest;
}

function throwIfDownloadAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
  }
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
  precomputedBlueprint?: AudioBookBlueprint | null;
  onSourceBufferReturned?: (buffer: ArrayBuffer) => void;
  voiceConfig: AudioBookVoiceConfig;
  getVoiceConfig?: () => AudioBookVoiceConfig;
  compressionMode?: AudioBookCompressionMode;
  existingManifest?: AudioBookManifest | null;
  signal: AbortSignal;
  onProgress: (snapshot: AudioBookDownloadProgressSnapshot) => void;
  storage?: AudioBookStorageBackend;
  packager?: AudioPackager;
  synthesizeChunk?: (
    text: string,
    settings: ReaderTtsSettings,
    signal?: AbortSignal,
    options?: {
      priority?: GeminiRequestPriority;
      bookId?: string;
      unitId?: string;
      entryId?: string;
      chunkIndex?: number;
      getChunkIndex?: () => number;
      getTotalChunks?: () => number;
      parentChunkIndex?: number;
      splitDepth?: number;
      subIndex?: number;
      rewriteVersion?: number;
      textHash?: string;
      forceRewriteOnStart?: boolean;
      skipWholeChunkRewriteOn400?: boolean;
      enableCopyrightSplitFallback?: boolean;
      maxSplitDepth?: number;
      skipCompression?: boolean;
      speechOptions?: SpeechNormalizeOptions;
      preferredModels?: string[];
      onModelSelected?: (model: string) => void;
    },
  ) => Promise<ReaderAudioResult>;
  maxConcurrency?: number;
  startFromChunkIndex?: number;
  startFromAnchor?: ViewportManifestAnchor | null;
  onlyFromCurrentPosition?: boolean;
  continueOnPaused400?: boolean;
  paused400Policy?: 'pause' | 'skip';
  preferredModels?: string[];
  sourceLanguage?: BookLanguageCode;
  bookCategory?: string;
  bookAuthor?: string;
  openingSample?: string;
  translationProfile?: TranslationStyleProfile | null;
  translateChunk?: (params: {
    bookId: string;
    sourceText: string;
    sourceLanguage: BookLanguageCode;
    profile?: TranslationStyleProfile | null;
    openingSample?: string;
    bookTitle?: string;
    author?: string;
    category?: string;
    chunkIndex?: number;
    previousTranslatedTail?: string;
    priority?: GeminiRequestPriority;
    signal?: AbortSignal;
    onPhaseChange?: (phase: TranslationPhase) => void;
  }) => Promise<TranslateChunkResult>;
}

export const MAX_AUDIOBOOK_SPLIT_DEPTH = 1;
export const MAX_AUDIOBOOK_400_SPLIT_RATIO = 0.25;

function sliceSpansForSplitHalves(
  entry: AudioBookChunkEntry,
  leftText: string,
  rightText: string,
): { leftSpans: AudioBookChunkSourceSpan[]; rightSpans: AudioBookChunkSourceSpan[] } {
  const spans = getChunkSourceSpans(entry);
  const totalOrigChunkEnd = Math.max(1, spans[spans.length - 1].chunkEnd);
  const totalTextLen = Math.max(1, leftText.length + rightText.length);
  const leftRatio = Math.min(0.85, Math.max(0.15, leftText.length / totalTextLen));
  const splitSpanOffset = Math.round(totalOrigChunkEnd * leftRatio);

  const leftSpans: AudioBookChunkSourceSpan[] = [];
  const rightSpans: AudioBookChunkSourceSpan[] = [];
  let leftCursor = 0;
  let rightCursor = 0;

  for (const span of spans) {
    const spanLen = Math.max(1, span.chunkEnd - span.chunkStart);
    const sourceLen = Math.max(0, span.sourceEnd - span.sourceStart);

    if (span.chunkStart < splitSpanOffset) {
      const endInOrig = Math.min(span.chunkEnd, splitSpanOffset);
      const fracStart = 0;
      const fracEnd = (endInOrig - span.chunkStart) / spanLen;
      const nextSourceEnd = span.sourceStart + Math.round(sourceLen * fracEnd);
      const nextChunkLen = Math.max(1, endInOrig - span.chunkStart);
      leftSpans.push({
        ...span,
        sourceStart: span.sourceStart + Math.round(sourceLen * fracStart),
        sourceEnd: Math.max(span.sourceStart, nextSourceEnd),
        chunkStart: leftCursor,
        chunkEnd: leftCursor + nextChunkLen,
      });
      leftCursor += nextChunkLen;
    }

    if (span.chunkEnd > splitSpanOffset) {
      const startInOrig = Math.max(span.chunkStart, splitSpanOffset);
      const fracStart = (startInOrig - span.chunkStart) / spanLen;
      const nextSourceStart = span.sourceStart + Math.round(sourceLen * fracStart);
      const nextChunkLen = Math.max(1, span.chunkEnd - startInOrig);
      rightSpans.push({
        ...span,
        sourceStart: Math.min(span.sourceEnd, nextSourceStart),
        sourceEnd: span.sourceEnd,
        chunkStart: rightCursor,
        chunkEnd: rightCursor + nextChunkLen,
      });
      rightCursor += nextChunkLen;
    }
  }

  return {
    leftSpans: leftSpans.length ? leftSpans : [spans[0]],
    rightSpans: rightSpans.length ? rightSpans : [spans[spans.length - 1]],
  };
}

function buildSplitChunkEntries(
  parentEntry: AudioBookChunkEntry,
  leftText: string,
  rightText: string,
): [AudioBookChunkEntry, AudioBookChunkEntry] {
  const nextDepth = (parentEntry.splitDepth ?? 0) + 1;
  const baseSubIndex = parentEntry.subIndex ?? 0;
  const parentIndex = parentEntry.parentChunkIndex ?? parentEntry.index;
  const parentEntryId =
    parentEntry.entryId ||
    formatAudioBookChunkEntryId(parentIndex, parentEntry.splitDepth ?? 0, baseSubIndex);
  const baseOrderKey = parentEntry.orderKey || String(parentEntry.virtualIndex ?? parentEntry.index).padStart(6, '0');
  const nextRewriteVersion = (parentEntry.rewriteVersion ?? 0) + 1;
  const { leftSpans, rightSpans } = sliceSpansForSplitHalves(parentEntry, leftText, rightText);

  const makeHalf = (
    halfSpans: AudioBookChunkSourceSpan[],
    halfText: string,
    subOffset: 0 | 1,
  ): AudioBookChunkEntry => {
    const first = halfSpans[0];
    const last = halfSpans[halfSpans.length - 1];
    const subIdx = baseSubIndex * 2 + subOffset;
    return {
      index: parentEntry.index,
      entryId: formatAudioBookChunkEntryId(parentIndex, nextDepth, subIdx),
      parentEntryId,
      virtualIndex: parentEntry.virtualIndex ?? parentEntry.index,
      orderKey: `${baseOrderKey}.${subOffset}`,
      parentChunkIndex: parentIndex,
      splitDepth: nextDepth,
      subIndex: subIdx,
      rewriteVersion: nextRewriteVersion,
      textHash: computeChunkTextHash(halfText),
      chapterIndex: first.chapterIndex,
      spineIndex: first.spineIndex,
      ...(first.chapterTitle ? { chapterTitle: first.chapterTitle } : parentEntry.chapterTitle ? { chapterTitle: parentEntry.chapterTitle } : {}),
      cfiOrAnchor: parentEntry.cfiOrAnchor,
      charStart: first.sourceStart,
      charEnd: first.sourceEnd,
      sourceStartOffset: first.sourceStart,
      sourceEndOffset: last.sourceEnd,
      chapterTextLength: first.chapterTextLength,
      sourceSpans: halfSpans,
      ...(subOffset === 1 && parentEntry.isChapterEnd ? { isChapterEnd: true } : {}),
      durationMs: 0,
      status: 'pending',
      filePath: '',
    };
  };

  return [
    makeHalf(leftSpans, leftText, 0),
    makeHalf(rightSpans, rightText, 1),
  ];
}

export async function runAudioBookDownload(
  params: RunAudioBookDownloadParams,
): Promise<AudioBookManifest> {
  const storage = params.storage || defaultAudioBookStorage;
  const packager = params.packager || defaultAudioPackager;
  const synthesize = params.synthesizeChunk || generateReaderTtsAudio;
  const compressionPreset = getAudioBookCompressionPreset(params.compressionMode);

  let manifest = params.existingManifest ? { ...params.existingManifest, chunks: [...params.existingManifest.chunks] } : null;
  let scripts: string[] = [];
  const activeChunkStartedAt = new Map<AudioBookChunkEntry, number>();
  const workersController = new AbortController();
  let hasUnsavedManifestChanges = false;
  let scriptsDirty = false;
  let manifestMutationRevision = 0;

  const notifyPausing = () => {
    workersController.abort();
    params.onProgress({
      state: 'pausing',
      completedChunks: manifest?.completedChunks || 0,
      totalChunks: manifest?.totalChunks || 0,
      percent: manifest?.totalChunks
        ? Math.round(((manifest.completedChunks || 0) / manifest.totalChunks) * 100)
        : 0,
      avgChunkDurationMs: manifest?.avgChunkDurationMs || 0,
      estimatedRemainingMs: null,
      currentChunkIndex: 0,
      message: 'Đang tạm dừng…',
      manifest,
    });
  };
  params.signal.addEventListener('abort', notifyPausing, { once: true });
  try {
    if (params.signal.aborted) {
      notifyPausing();
      throwIfDownloadAborted(params.signal);
    }

    const isPdfSource = params.sourceFilePath.toLowerCase().endsWith('.pdf');
    let blueprintDetectedLanguage: BookLanguageCode | undefined;
    let detectedSourceLanguage: BookLanguageCode | undefined =
      params.sourceLanguage && params.sourceLanguage !== 'vi'
        ? params.sourceLanguage
        : manifest?.sourceLanguage && manifest.sourceLanguage !== 'vi'
          ? manifest.sourceLanguage
          : undefined;
    let resolvedOpeningSample = params.openingSample || '';
    let activeTranslationProfile: TranslationStyleProfile | null =
      params.translationProfile || null;
    let lastTranslatedTail = '';
    let lastTranslatedIndex = -1;
    let translationGate: Promise<void> = Promise.resolve();
    const translateChunkFn = params.translateChunk || translateCleanChunkForTts;

    params.onProgress({
      state: 'preparing',
      completedChunks: manifest?.completedChunks || 0,
      totalChunks: manifest?.totalChunks || 0,
      percent: manifest?.totalChunks ? Math.round(((manifest.completedChunks || 0) / manifest.totalChunks) * 100) : 0,
      avgChunkDurationMs: manifest?.avgChunkDurationMs || 0,
      estimatedRemainingMs: null,
      currentChunkIndex: 0,
      message: manifest
        ? 'Đang kiểm tra các đoạn còn thiếu…'
        : isPdfSource
          ? 'Đang phân tích và OCR nội dung PDF…'
          : 'Đang phân tích cấu trúc chương sách EPUB…',
      manifest,
    });

    const hasMatchingVoiceConfig =
      manifest && isVoiceConfigEqual(manifest.voiceConfig, params.voiceConfig);
    const hasPaused400Chunks = Boolean(manifest?.chunks.some((chunk) => chunk.status === 'paused_400'));
    const manifestLang = manifest?.voiceConfig?.languageCode || 'vi';
    const targetLang = params.voiceConfig.languageCode || 'vi';
    const isLanguageSwitch = Boolean(manifest && manifestLang !== targetLang);
    const hasSplitOrTranslatedHistory = Boolean(
      manifest?.chunks.some((chunk) => chunk.translatedFromSource || (chunk.splitDepth ?? 0) > 0),
    );
    const needsFreshBlueprintForLanguageSwitch = Boolean(
      !hasMatchingVoiceConfig &&
      isLanguageSwitch &&
      hasSplitOrTranslatedHistory &&
      params.epubBuffer,
    );

    const canReuseExistingBlueprint =
      !needsFreshBlueprintForLanguageSwitch &&
      Boolean(manifest && manifest.chunks.length > 0) &&
      manifest?.chunkingPlanVersion === 2 &&
      (getAudioBookAvailability(manifest) !== 'none' || hasPaused400Chunks || Boolean(hasMatchingVoiceConfig));

    let ocrProducerDone = true;
    let ocrProducerError: unknown = null;
    const ocrProducerPromiseRef: { current: Promise<void> | null } = { current: null };
    let ocrPagesProgressLabel = '';
    const chunkWaiters: Array<() => void> = [];
    const backpressureWaiters: Array<() => void> = [];
    const wakeWorkers = () => {
      while (chunkWaiters.length > 0) {
        chunkWaiters.shift()?.();
      }
    };
    const wakeBackpressure = () => {
      while (backpressureWaiters.length > 0) {
        backpressureWaiters.shift()?.();
      }
    };
    const notifyProducerAbort = () => {
      wakeWorkers();
      wakeBackpressure();
    };
    workersController.signal.addEventListener('abort', notifyProducerAbort, { once: true });

    let pendingEntries: AudioBookChunkEntry[] = [];
    let nextOriginalChunkOrdinal = 0;
    let triggerBatchCheckpointSave: ((immediate?: boolean) => void) | null = null;

    const resolvePdfVoiceConfig = (sampleText: string): AudioBookVoiceConfig => {
      const detectedLanguage = sampleText
        ? detectLanguageFromText(sampleText)
        : params.voiceConfig.languageCode || 'vi';
      const effectiveLanguage = resolveEffectiveLanguageCode(
        detectedLanguage,
        params.voiceConfig.languageOverride,
      );
      return effectiveLanguage !== 'vi'
        ? {
            ...params.voiceConfig,
            languageCode: effectiveLanguage,
            mode: 'single',
            singleVoice: getForeignVoiceForGender(params.voiceConfig.foreignGender),
          }
        : {
            ...params.voiceConfig,
            languageCode: 'vi',
          };
    };

    const appendRollingPdfBatch = (
      chapterMetadata: AudioBookEpubChapterMetadata[],
      chapterChunks: ChapterReaderTextChunk[],
    ): AudioBookChunkEntry[] => {
      const chapterByIndex = new Map(chapterMetadata.map((chapter) => [chapter.chapterIndex, chapter]));
      const addedEntries: AudioBookChunkEntry[] = [];
      for (const chunk of chapterChunks) {
        const ordinal = nextOriginalChunkOrdinal;
        nextOriginalChunkOrdinal += 1;
        const firstSpan = chunk.sourceSpans[0];
        const lastSpan = chunk.sourceSpans[chunk.sourceSpans.length - 1];
        const sourceChapter = chapterByIndex.get(firstSpan?.chapterIndex ?? chunk.chapterIndex);
        const sourceStartOffset = firstSpan?.sourceStart ?? chunk.startOffset;
        const sourceEndOffset = lastSpan?.sourceEnd ?? chunk.endOffset;
        const liveIndex = manifest!.chunks.length;
        const entry: AudioBookChunkEntry = {
          index: liveIndex,
          entryId: formatAudioBookChunkEntryId(ordinal, 0, 0),
          parentChunkIndex: ordinal,
          virtualIndex: ordinal,
          orderKey: String(ordinal).padStart(6, '0'),
          splitDepth: 0,
          subIndex: 0,
          rewriteVersion: 0,
          chapterIndex: chunk.chapterIndex,
          spineIndex: chunk.spineIndex,
          ...(chunk.chapterTitle ? { chapterTitle: chunk.chapterTitle } : {}),
          cfiOrAnchor: sourceChapter?.locator || sourceChapter?.href || '',
          charStart: sourceStartOffset,
          charEnd: firstSpan?.sourceEnd ?? chunk.endOffset,
          sourceStartOffset,
          sourceEndOffset,
          chapterTextLength: firstSpan?.chapterTextLength ?? sourceChapter?.textLength ?? chunk.endOffset,
          sourceSpans: chunk.sourceSpans,
          ...(chunk.isChapterEnd ? { isChapterEnd: true } : {}),
          textHash: computeChunkTextHash(chunk.text),
          durationMs: 0,
          status: 'pending',
          filePath: '',
        };
        manifest!.chunks.push(entry);
        scripts.push(chunk.text);
        addedEntries.push(entry);
      }
      return addedEntries;
    };

    const startRollingPdfProducer = async (startOpts: {
      startFromPage: number;
      alreadyStartedBody: boolean;
      waitForFirstBatch: boolean;
    }): Promise<void> => {
      const { extractPdfPagesRollingForAudioBook } = await import('./audioBookPdfExtractor');
      ocrProducerDone = false;
      let resolveFirstBatch: (() => void) | null = null;
      let rejectFirstBatch: ((err: unknown) => void) | null = null;
      let firstBatchSettled = !startOpts.waitForFirstBatch;

      const firstBatchPromise = startOpts.waitForFirstBatch
        ? new Promise<void>((resolve, reject) => {
            resolveFirstBatch = resolve;
            rejectFirstBatch = reject;
          })
        : Promise.resolve();

      ocrProducerPromiseRef.current = extractPdfPagesRollingForAudioBook(params.epubBuffer!, {
        folderUri: params.folderUri,
        bookDir: manifest?.bookDir || params.bookDir,
        bookId: params.bookId,
        storage,
        signal: workersController.signal,
        startFromPage: startOpts.startFromPage,
        alreadyStartedBody: startOpts.alreadyStartedBody,
        waitIfBackpressured: async () => {
          while (
            pendingEntries.length >= 16 &&
            !workersController.signal.aborted &&
            !params.signal.aborted
          ) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 400);
              backpressureWaiters.push(() => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
        },
        onProgress: (extractProgress) => {
          if (params.signal.aborted || workersController.signal.aborted) return;
          ocrPagesProgressLabel = extractProgress.ocrPagesTotal > 0
            ? ` · OCR ${Math.min(extractProgress.ocrPagesTotal, extractProgress.currentPage)}/${extractProgress.ocrPagesTotal}`
            : '';
          if (!firstBatchSettled) {
            params.onProgress({
              state: 'preparing',
              completedChunks: 0,
              totalChunks: 0,
              percent:
                extractProgress.stage === 'ocr' && extractProgress.ocrPagesTotal > 0
                  ? Math.min(99, Math.round((extractProgress.ocrPagesCompleted / extractProgress.ocrPagesTotal) * 100))
                  : 0,
              avgChunkDurationMs: 0,
              estimatedRemainingMs: null,
              currentChunkIndex: 0,
              message: extractProgress.message,
              manifest,
            });
          }
        },
        onBatchReady: async (batch) => {
          if (params.signal.aborted || workersController.signal.aborted) return;
          if (!manifest) {
            const resolvedVoice = resolvePdfVoiceConfig(batch.detectedLanguageSample);
            blueprintDetectedLanguage = resolvedVoice.languageCode;
            if (batch.detectedLanguageSample) {
              const detectedPdfLang = detectLanguageFromText(batch.detectedLanguageSample);
              if (detectedPdfLang !== 'vi') detectedSourceLanguage = detectedPdfLang;
              if (!resolvedOpeningSample) resolvedOpeningSample = batch.detectedLanguageSample;
            }
            const blueprint = buildBlueprintFromChapterChunks(
              {
                bookId: params.bookId,
                bookTitle: params.bookTitle || batch.title || 'Sách nói PDF',
                sourceFilePath: params.sourceFilePath,
                bookDir: params.bookDir,
                voiceConfig: resolvedVoice,
                compressionMode: params.compressionMode,
              },
              batch.chapterMetadata,
              batch.chapterChunks,
            );
            manifest = {
              ...blueprint.manifest,
              ...(detectedSourceLanguage ? { sourceLanguage: detectedSourceLanguage } : {}),
              pdfOcrComplete: batch.isLastBatch,
              pdfOcrNextPage: batch.nextPage,
              pdfOcrTotalPages: batch.totalPages,
            };
            scripts = blueprint.scripts;
            nextOriginalChunkOrdinal = manifest.chunks.length;
            await storage.writeTextFile(
              params.folderUri,
              manifest.bookDir,
              AUDIOBOOK_SCRIPTS_FILE,
              JSON.stringify(scripts),
            );
            manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);
            hasUnsavedManifestChanges = false;
            scriptsDirty = false;
          } else {
            const added = appendRollingPdfBatch(batch.chapterMetadata, batch.chapterChunks);
            manifest.pdfOcrComplete = batch.isLastBatch;
            manifest.pdfOcrNextPage = batch.nextPage;
            manifest.pdfOcrTotalPages = batch.totalPages;
            manifest = recalculateManifestSummary(manifest);
            if (added.length > 0) {
              pendingEntries.push(...added);
              scriptsDirty = true;
            }
            manifestMutationRevision += 1;
            hasUnsavedManifestChanges = true;
            if (triggerBatchCheckpointSave) {
              triggerBatchCheckpointSave(batch.isLastBatch);
            } else if (batch.isLastBatch || added.length > 0) {
              const rev = manifestMutationRevision;
              await storage.writeTextFile(
                params.folderUri,
                manifest.bookDir,
                AUDIOBOOK_SCRIPTS_FILE,
                JSON.stringify(scripts),
              ).catch(() => undefined);
              const saved = await saveAudioBookManifest(params.folderUri, manifest, storage).catch(() => null);
              if (saved && manifestMutationRevision === rev) {
                scriptsDirty = false;
                hasUnsavedManifestChanges = false;
              }
            }
          }
          ocrPagesProgressLabel = batch.isLastBatch
            ? ''
            : ` · OCR ${Math.min(batch.totalPages, Math.max(0, batch.nextPage - 1))}/${batch.totalPages}`;
          wakeWorkers();
          if (!firstBatchSettled) {
            firstBatchSettled = true;
            resolveFirstBatch?.();
          }
        },
      }).then(() => {
        if (manifest && manifest.pdfOcrComplete === false && !workersController.signal.aborted && !params.signal.aborted) {
          manifest.pdfOcrComplete = true;
          manifestMutationRevision += 1;
          hasUnsavedManifestChanges = true;
        }
        ocrPagesProgressLabel = '';
      }).catch((err) => {
        if (!params.signal.aborted && !workersController.signal.aborted) {
          ocrProducerError = err;
          if (!firstBatchSettled) {
            firstBatchSettled = true;
            rejectFirstBatch?.(err);
          }
        } else if (!firstBatchSettled) {
          firstBatchSettled = true;
          rejectFirstBatch?.(err);
        }
      }).finally(() => {
        ocrProducerDone = true;
        wakeWorkers();
        wakeBackpressure();
      });

      await firstBatchPromise;
    };

    if (!canReuseExistingBlueprint || !manifest) {
      throwIfDownloadAborted(params.signal);
      const canUsePrecomputedEpubBlueprint = Boolean(params.precomputedBlueprint && !isPdfSource);
      if (!params.epubBuffer && !canUsePrecomputedEpubBlueprint) {
        throw new Error(
          isPdfSource
            ? 'Không tìm thấy dữ liệu PDF đang mở để tách trang và OCR tải sách nói.'
            : 'Không tìm thấy dữ liệu EPUB đang mở để tách chương tải sách nói.',
        );
      }
      if (manifest && needsFreshBlueprintForLanguageSwitch) {
        for (const chunk of manifest.chunks) {
          if (chunk.status === 'done' && chunk.filePath) {
            await storage.deleteFile(params.folderUri, manifest.bookDir, chunk.filePath).catch(() => undefined);
          }
        }
        await storage.deleteFile(params.folderUri, manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE).catch(() => undefined);
        manifest = null;
      }
      if (isPdfSource) {
        await startRollingPdfProducer({
          startFromPage: 1,
          alreadyStartedBody: false,
          waitForFirstBatch: true,
        });
        throwIfDownloadAborted(params.signal);
        if (!manifest) {
          throw ocrProducerError || new Error('Không trích xuất được nội dung văn bản đọc nào từ tệp PDF này.');
        }
      } else {
        const now = Date.now();
        const blueprint: AudioBookBlueprint = params.precomputedBlueprint
          ? {
              manifest: {
                ...params.precomputedBlueprint.manifest,
                bookId: params.bookId,
                bookTitle: params.bookTitle || params.precomputedBlueprint.manifest.bookTitle,
                sourceFilePath: params.sourceFilePath,
                bookDir:
                  params.bookDir ||
                  params.precomputedBlueprint.manifest.bookDir ||
                  sanitizeAudioBookFolderName(params.bookTitle, params.bookId || params.sourceFilePath),
                voiceConfig: { ...params.voiceConfig },
                audioFormat: {
                  container: compressionPreset.container,
                  mimeType: compressionPreset.mimeType,
                  codec: compressionPreset.codec,
                  channels: AUDIOBOOK_SPEECH_PROFILE.channels,
                  sampleRate: AUDIOBOOK_SPEECH_PROFILE.sampleRate,
                  bitrateKbps: compressionPreset.opusBitrateKbps,
                },
                createdAt: now,
                updatedAt: now,
                completedChunks: 0,
                avgChunkDurationMs: 0,
                chunks: params.precomputedBlueprint.manifest.chunks.map((chunk) => ({
                  ...chunk,
                  durationMs: 0,
                  status: 'pending' as const,
                  filePath: '',
                })),
              },
              scripts: [...params.precomputedBlueprint.scripts],
              detectedLanguageSample: params.precomputedBlueprint.detectedLanguageSample,
            }
          : await buildAudioBookBlueprintFromEpub(params.epubBuffer!, {
              bookId: params.bookId,
              bookTitle: params.bookTitle,
              sourceFilePath: params.sourceFilePath,
              bookDir: params.bookDir,
              voiceConfig: params.voiceConfig,
              compressionMode: params.compressionMode,
              onSourceBufferReturned: params.onSourceBufferReturned,
            });
        blueprintDetectedLanguage = blueprint.manifest.voiceConfig.languageCode;
        if (blueprint.detectedLanguageSample) {
          const detectedEpubLang = detectLanguageFromText(blueprint.detectedLanguageSample);
          if (detectedEpubLang !== 'vi') detectedSourceLanguage = detectedEpubLang;
          if (!resolvedOpeningSample) resolvedOpeningSample = blueprint.detectedLanguageSample;
        }
        throwIfDownloadAborted(params.signal);
        manifest = detectedSourceLanguage
          ? { ...blueprint.manifest, sourceLanguage: detectedSourceLanguage }
          : blueprint.manifest;
        scripts = blueprint.scripts;
        nextOriginalChunkOrdinal = manifest.chunks.length;
        await storage.writeTextFile(
          params.folderUri,
          manifest.bookDir,
          AUDIOBOOK_SCRIPTS_FILE,
          JSON.stringify(scripts),
        );
        throwIfDownloadAborted(params.signal);
        manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);
        hasUnsavedManifestChanges = false;
        scriptsDirty = false;
      }
    } else {
      if (!hasMatchingVoiceConfig) {
        for (const chunk of manifest.chunks) {
          if (chunk.status === 'done' && chunk.filePath) {
            await storage.deleteFile(params.folderUri, manifest.bookDir, chunk.filePath);
          }
        }
        manifest.voiceConfig = { ...params.voiceConfig };
        manifest.chunks = manifest.chunks.map((chunk) => {
          const resetChunk: AudioBookChunkEntry = {
            ...chunk,
            status: 'pending',
            filePath: '',
            durationMs: 0,
          };
          delete resetChunk.lastError;
          if (isLanguageSwitch) {
            delete resetChunk.translatedFromSource;
            delete resetChunk.isCopyrightRewrite;
            delete resetChunk.rewriteSourceCharStart;
            delete resetChunk.rewriteSourceCharEnd;
            delete resetChunk.modelUsed;
            delete resetChunk.primaryCacheKey;
            delete resetChunk.textHash;
            delete resetChunk.singleVoiceFallbackTried;
          }
          return resetChunk;
        });
        manifestMutationRevision += 1;
        hasUnsavedManifestChanges = true;
        await saveAudioBookManifest(params.folderUri, manifest, storage);
      }
      scripts = await loadOrRebuildAudioBookScripts({
        folderUri: params.folderUri,
        bookDir: manifest.bookDir,
        manifest,
        epubBuffer: params.epubBuffer,
        onSourceBufferReturned: params.onSourceBufferReturned,
        storage,
        signal: params.signal,
        onExtractProgress: (extractProgress) => {
          if (params.signal.aborted) return;
          params.onProgress({
            state: 'preparing',
            completedChunks: manifest?.completedChunks || 0,
            totalChunks: manifest?.totalChunks || 0,
            percent: manifest?.totalChunks ? Math.round(((manifest.completedChunks || 0) / manifest.totalChunks) * 100) : 0,
            avgChunkDurationMs: manifest?.avgChunkDurationMs || 0,
            estimatedRemainingMs: null,
            currentChunkIndex: 0,
            message: extractProgress.message,
            manifest,
          });
        },
      });
      throwIfDownloadAborted(params.signal);
      nextOriginalChunkOrdinal = manifest.chunks.reduce(
        (max, chunk) => Math.max(max, (chunk.parentChunkIndex ?? chunk.index) + 1),
        manifest.chunks.length,
      );
      if (isPdfSource && manifest.pdfOcrComplete === false && params.epubBuffer) {
        await startRollingPdfProducer({
          startFromPage: manifest.pdfOcrNextPage || 1,
          alreadyStartedBody: true,
          waitForFirstBatch: false,
        });
      }
    }

    let currentActiveModel: string | undefined =
      manifest.chunks.filter((c) => c.status === 'done' && c.modelUsed).pop()?.modelUsed ||
      PRIMARY_TTS_MODEL;
    let sessionSampleCount = manifest.avgChunkDurationMs > 0 ? Math.min(manifest.completedChunks, 3) : 0;
    let workerCount = 1;
    let latestActiveChapterInfo = '';
    const getLiveStreamCapacity = (): number => {
      if (typeof localStorage === 'undefined') return workerCount;
      const liveKeys = getEffectiveGeminiKeys();
      if (liveKeys.length === 0) return workerCount;
      const liveUsable = liveKeys.filter(
        (key) =>
          !geminiApiCoordinator.isChannelRpdBlocked(key, PRIMARY_TTS_MODEL) ||
          !geminiApiCoordinator.isChannelRpdBlocked(key, FALLBACK_TTS_MODEL),
      ).length;
      return Math.max(1, Math.min(workerCount, liveUsable || 1));
    };
    const formatActiveDownloadStatus = (chapterSuffix = latestActiveChapterInfo): string => {
      const cap = getLiveStreamCapacity();
      const activeCount = Math.min(activeEntries.size, cap);
      return `Đang tải ${activeCount}/${cap} luồng · ${manifest!.completedChunks}/${manifest!.totalChunks} đoạn${ocrPagesProgressLabel}${chapterSuffix}`;
    };
    const initialChunkCount = Math.max(
      manifest.totalChunks || manifest.chunks.length,
      manifest.chunks.length,
      1,
    );
    const maxCopyrightSplits = Math.ceil(initialChunkCount * MAX_AUDIOBOOK_400_SPLIT_RATIO);
    let copyrightSplitCount = 0;

    const emitSnapshot = (
      state: AudioBookDownloadState,
      currentChunkIndex: number,
      message: string,
      model?: string,
      abortReason?: AudioBookDownloadProgressSnapshot['abortReason'],
    ) => {
      if (model) {
        currentActiveModel = model;
      }
      if (params.signal.aborted && state !== 'pausing' && state !== 'paused') {
        return;
      }
      const total = manifest!.totalChunks;
      const completed = manifest!.completedChunks;
      const ocrIncomplete = manifest!.pdfOcrComplete === false;
      const ocrTotal = manifest!.pdfOcrTotalPages || 0;
      const ocrDone = Math.max(0, (manifest!.pdfOcrNextPage || 1) - 1);
      const rangeSummary = getAudioBookRangeSummary(manifest);
      const rawPercent = rangeSummary.isPartialFromPosition
        ? rangeSummary.rangePercent
        : total > 0
          ? Math.round((completed / total) * 100)
          : 0;
      const percent = ocrIncomplete && ocrTotal > 0
        ? Math.min(99, Math.round((completed / Math.max(1, total)) * Math.min(1, ocrDone / ocrTotal) * 100))
        : ocrIncomplete
          ? Math.min(99, rawPercent)
          : rawPercent;
      const activeEntry = Array.from(activeChunkStartedAt.keys()).find((item) => item.index === currentChunkIndex);
      const currentChunkStartedAt = activeEntry ? activeChunkStartedAt.get(activeEntry) : undefined;
      const expectedChunkDurationMs =
        manifest!.avgChunkDurationMs > 0
          ? manifest!.avgChunkDurationMs
          : manifest!.voiceConfig.mode === 'dialogue'
            ? 45_000
            : 40_000;
      const paused400Indices = manifest!.chunks
        .filter((chunk) => chunk.status === 'paused_400')
        .map((chunk) => chunk.index);
      const liveCap = getLiveStreamCapacity();
      params.onProgress({
        state,
        completedChunks: completed,
        totalChunks: total,
        percent,
        avgChunkDurationMs: manifest!.avgChunkDurationMs,
        estimatedRemainingMs: estimateRemainingDownloadMs(manifest!, sessionSampleCount, liveCap),
        currentChunkIndex,
        currentChunkPercent:
          state === 'completed'
            ? 100
            : currentChunkStartedAt !== undefined
              ? estimateChunkProgressPercent(Date.now() - currentChunkStartedAt, expectedChunkDurationMs)
              : 0,
        message,
        manifest: { ...manifest!, chunks: [...manifest!.chunks] },
        currentModel: currentActiveModel,
        ...(abortReason ? { abortReason } : {}),
        ...(paused400Indices.length > 0 ? { paused400Chunks: paused400Indices } : {}),
      });
    };

    try {
      manifest = await migrateLegacyWavChunks({
        folderUri: params.folderUri,
        manifest,
        storage,
        packager,
        compressionMode: params.compressionMode,
        signal: params.signal,
        onProgress: (cachedManifest, chunkIndex) => {
          manifest = cachedManifest;
          emitSnapshot('preparing', chunkIndex, `Đang nén bù đoạn WAV ${chunkIndex + 1}/${manifest.totalChunks}…`);
        },
      });
    } catch (error) {
      if (params.signal.aborted || isAbortLikeError(error)) {
        if (hasUnsavedManifestChanges) {
          await saveAudioBookManifest(params.folderUri, manifest, storage);
          hasUnsavedManifestChanges = false;
        }
        emitSnapshot('paused', 0, `Đã tạm dừng (${manifest.completedChunks}/${manifest.totalChunks} đoạn).`);
        throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
      }
      throw error;
    }

    // Đồng bộ cấu trúc 1:1 giữa manifest.chunks và scripts (dù có tách chunk khi lỗi 400)
    const reindexItems = (): void => {
      for (let idx = 0; idx < manifest!.chunks.length; idx += 1) {
        manifest!.chunks[idx].index = idx;
        if (!manifest!.chunks[idx].orderKey) {
          manifest!.chunks[idx].orderKey = String(idx).padStart(6, '0');
        }
      }
      manifest = recalculateManifestSummary(manifest!);
    };
    reindexItems();

    pendingEntries = manifest.chunks
      .filter((chunk) =>
        chunk.status !== 'skipped_400' &&
        (chunk.status !== 'done' || !chunk.filePath),
      );
    pendingEntries.sort((a, b) => a.index - b.index);

    let resolvedStartIdx: number | undefined =
      typeof params.startFromChunkIndex === 'number' && params.startFromChunkIndex > 0
        ? params.startFromChunkIndex
        : undefined;
    if (resolvedStartIdx === undefined && params.startFromAnchor && manifest.chunks.length > 0) {
      const mapped = mapViewportAnchorToManifestChunk(manifest, params.startFromAnchor, scripts);
      if (mapped && mapped.chunk.index > 0) {
        resolvedStartIdx = mapped.chunk.index;
      }
    }

    if (params.onlyFromCurrentPosition) {
      const clampedRequested =
        resolvedStartIdx !== undefined && resolvedStartIdx > 0
          ? Math.max(0, Math.min(resolvedStartIdx, Math.max(0, manifest.chunks.length - 1)))
          : 0;
      const existingStart =
        manifest.onlyFromCurrentPosition === true &&
        typeof manifest.downloadStartChunkIndex === 'number' &&
        Number.isFinite(manifest.downloadStartChunkIndex)
          ? Math.max(0, Math.min(manifest.downloadStartChunkIndex, Math.max(0, manifest.chunks.length - 1)))
          : undefined;
      const inferredExistingSummary =
        existingStart === undefined && manifest.completedChunks > 0
          ? getAudioBookRangeSummary(manifest)
          : null;
      const effectiveStartIdx =
        existingStart !== undefined
          ? (clampedRequested > 0 ? Math.min(existingStart, clampedRequested) : existingStart)
          : inferredExistingSummary?.isPartialFromPosition
            ? (clampedRequested > 0
                ? Math.min(inferredExistingSummary.startIndex, clampedRequested)
                : inferredExistingSummary.startIndex)
            : clampedRequested;
      const nextOnlyFromCurrent = effectiveStartIdx > 0;
      if (
        manifest.onlyFromCurrentPosition !== nextOnlyFromCurrent ||
        manifest.downloadStartChunkIndex !== effectiveStartIdx
      ) {
        manifest.onlyFromCurrentPosition = nextOnlyFromCurrent;
        manifest.downloadStartChunkIndex = effectiveStartIdx;
        manifestMutationRevision += 1;
        hasUnsavedManifestChanges = true;
        manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);
        hasUnsavedManifestChanges = false;
      }
      if (effectiveStartIdx > 0 && pendingEntries.length > 0) {
        pendingEntries = pendingEntries.filter((entry) => entry.index >= effectiveStartIdx);
      }
    } else {
      if (manifest.onlyFromCurrentPosition || (manifest.downloadStartChunkIndex ?? 0) > 0) {
        manifest.onlyFromCurrentPosition = false;
        manifest.downloadStartChunkIndex = 0;
        manifestMutationRevision += 1;
        hasUnsavedManifestChanges = true;
        manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);
        hasUnsavedManifestChanges = false;
      }
      if (resolvedStartIdx !== undefined && resolvedStartIdx > 0 && pendingEntries.length > 0) {
        const startIdx = Math.max(0, Math.min(resolvedStartIdx, manifest.chunks.length - 1));
        const fromCurrent = pendingEntries.filter((entry) => entry.index >= startIdx);
        const beforeCurrent = pendingEntries.filter((entry) => entry.index < startIdx);
        pendingEntries = [...fromCurrent, ...beforeCurrent];
      }
    }

    const currentTtsSettings = loadReaderTtsSettings();

    const allConfiguredKeys = typeof localStorage === 'undefined' ? [] : getEffectiveGeminiKeys();
    const configuredKeyCount = allConfiguredKeys.length;
    const primaryReadyKeys = allConfiguredKeys.filter(
      (key) => !geminiApiCoordinator.isChannelRpdBlocked(key, PRIMARY_TTS_MODEL),
    ).length;
    const fallbackReadyKeys = allConfiguredKeys.filter(
      (key) => !geminiApiCoordinator.isChannelRpdBlocked(key, FALLBACK_TTS_MODEL),
    ).length;
    const usableKeyCount = allConfiguredKeys.filter(
      (key) =>
        !geminiApiCoordinator.isChannelRpdBlocked(key, PRIMARY_TTS_MODEL) ||
        !geminiApiCoordinator.isChannelRpdBlocked(key, FALLBACK_TTS_MODEL),
    ).length;
    const effectiveKeyCount = configuredKeyCount > 0 ? Math.max(1, usableKeyCount) : 0;
    const isAndroidNative = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
    const defaultModelWorkers = getModelWorkerCount(PRIMARY_TTS_MODEL, effectiveKeyCount);
    const navEnv =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & {
            deviceMemory?: number;
            connection?: { effectiveType?: string };
          })
        : undefined;
    const { effectiveWorkerCeiling, maxInFlightPostProcess } = resolveAudioBookWorkerLimits({
      defaultModelWorkers,
      isAndroidNative,
      deviceMemoryGb: navEnv?.deviceMemory,
      effectiveNetworkType: navEnv?.connection?.effectiveType,
    });
    const requestedConcurrency = params.maxConcurrency !== undefined && Number.isFinite(params.maxConcurrency)
      ? Math.max(1, Math.floor(params.maxConcurrency))
      : effectiveWorkerCeiling;
    const maxAllowedWorkers = Math.max(
      1,
      Math.min(
        requestedConcurrency,
        Math.max(1, effectiveKeyCount),
        effectiveWorkerCeiling,
      ),
    );
    const workerLimit = ocrProducerDone
      ? Math.min(pendingEntries.length || 1, maxAllowedWorkers)
      : maxAllowedWorkers;
    workerCount = workerLimit;
    if (configuredKeyCount > 0 && pendingEntries.length >= 2) {
      log.tts('audiobook.batch.key-pool', {
        bookId: manifest.bookId,
        pendingChunks: pendingEntries.length,
        totalKeys: configuredKeyCount,
        usableKeys: usableKeyCount,
        primaryModel: PRIMARY_TTS_MODEL,
        primaryReadyKeys,
        fallbackModel: FALLBACK_TTS_MODEL,
        fallbackReadyKeys,
        workerLimit,
        maxInFlightPostProcess,
      });
      if (usableKeyCount === 0) {
        log.warn('[AudioBook] Cảnh báo RPD sớm: toàn bộ API key đều đã cạn hạn mức ngày (RPD) trên cả primary và fallback.', {
          configuredKeyCount,
          primaryModel: PRIMARY_TTS_MODEL,
          fallbackModel: FALLBACK_TTS_MODEL,
        });
        emitSnapshot(
          'preparing',
          pendingEntries[0]?.index ?? manifest.totalChunks,
          `Cảnh báo: 0/${configuredKeyCount} key còn hạn mức RPD (${PRIMARY_TTS_MODEL} / ${FALLBACK_TTS_MODEL}).`,
          PRIMARY_TTS_MODEL,
        );
      } else if (primaryReadyKeys === 0 && fallbackReadyKeys > 0) {
        log.warn('[AudioBook] Cảnh báo RPD sớm: model primary hết RPD, sẽ ưu tiên fallback.', {
          primaryReadyKeys,
          fallbackReadyKeys,
          configuredKeyCount,
        });
        emitSnapshot(
          'preparing',
          pendingEntries[0]?.index ?? manifest.totalChunks,
          `Model chính hết RPD (0/${configuredKeyCount} key); dùng dự phòng ${FALLBACK_TTS_MODEL} (${fallbackReadyKeys}/${configuredKeyCount} key).`,
          FALLBACK_TTS_MODEL,
        );
      } else if (primaryReadyKeys <= 1 && pendingEntries.length >= 10) {
        log.warn('[AudioBook] Cảnh báo RPD sớm: model primary chỉ còn rất ít key khả dụng cho batch lớn.', {
          primaryReadyKeys,
          fallbackReadyKeys,
          pendingChunks: pendingEntries.length,
        });
      }
    }
    let firstFatalError: unknown;
    let failedChunkIndex: number | null = null;
    let stopSpawning = false;
    const activeEntries = new Set<AudioBookChunkEntry>();
    const activeTtsEntries = new Set<AudioBookChunkEntry>();
    const ttsSlotWaiters: Array<() => void> = [];
    const wakeTtsSlotWaiters = (): void => {
      while (ttsSlotWaiters.length > 0) {
        const next = ttsSlotWaiters.shift();
        next?.();
      }
    };
    const waitForTtsSlot = async (): Promise<void> => {
      while (
        activeTtsEntries.size >= getLiveStreamCapacity() &&
        !firstFatalError &&
        !stopSpawning &&
        !params.signal.aborted &&
        !workersController.signal.aborted
      ) {
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            const idx = ttsSlotWaiters.indexOf(onReady);
            if (idx >= 0) ttsSlotWaiters.splice(idx, 1);
            resolve();
          };
          const onReady = () => {
            params.signal.removeEventListener('abort', onAbort);
            workersController.signal.removeEventListener('abort', onAbort);
            resolve();
          };
          params.signal.addEventListener('abort', onAbort, { once: true });
          workersController.signal.addEventListener('abort', onAbort, { once: true });
          ttsSlotWaiters.push(onReady);
        });
      }
    };
    let manifestSaveQueue = Promise.resolve();
    let manifestSaveTimer: ReturnType<typeof setTimeout> | null = null;
    let dirtyCompletionsSinceSave = 0;
    let lastCheckpointCompletedAt = Date.now();
    const MANIFEST_CHECKPOINT_DEBOUNCE_MS = 20_000;
    const MANIFEST_CHECKPOINT_MAX_INTERVAL_MS = 120_000;
    const MANIFEST_CHECKPOINT_BATCH_COUNT = 8;
    // Giữ buffer tối đa ~6 blob WAV trong RAM để worker tải tiếp ngay chunk mới thay vì đứng chờ nén xong.
    const MAX_IN_FLIGHT_POST_PROCESS = maxInFlightPostProcess;
    let postProcessInFlight = 0;
    const postProcessWaiters: Array<() => void> = [];
    const postProcessTasks = new Set<Promise<void>>();

    const wakePostProcessWaiters = (): void => {
      while (postProcessWaiters.length > 0 && postProcessInFlight < MAX_IN_FLIGHT_POST_PROCESS) {
        const next = postProcessWaiters.shift();
        next?.();
      }
    };

    const waitForPostProcessSlot = async (): Promise<void> => {
      while (
        postProcessInFlight >= MAX_IN_FLIGHT_POST_PROCESS &&
        !params.signal.aborted &&
        !workersController.signal.aborted
      ) {
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            const idx = postProcessWaiters.indexOf(onReady);
            if (idx >= 0) postProcessWaiters.splice(idx, 1);
            resolve();
          };
          const onReady = () => {
            params.signal.removeEventListener('abort', onAbort);
            workersController.signal.removeEventListener('abort', onAbort);
            resolve();
          };
          params.signal.addEventListener('abort', onAbort, { once: true });
          workersController.signal.addEventListener('abort', onAbort, { once: true });
          postProcessWaiters.push(onReady);
        });
      }
    };

    const drainPostProcessTasks = async (): Promise<void> => {
      while (postProcessTasks.size > 0) {
        await Promise.allSettled(Array.from(postProcessTasks));
      }
    };

    const persistManifestCacheOnly = (): void => {
      if (typeof localStorage === 'undefined' || !manifest) return;
      try {
        localStorage.setItem(
          getManifestCacheKey(params.folderUri, manifest.bookDir),
          JSON.stringify(manifest),
        );
      } catch {
        // Cache is optional; SAF manifest remains source of truth.
      }
    };

    const enqueueManifestAndScriptsWrite = (): void => {
      if (manifestSaveTimer !== null) {
        clearTimeout(manifestSaveTimer);
        manifestSaveTimer = null;
      }
      const pendingDirtyCount = dirtyCompletionsSinceSave;
      dirtyCompletionsSinceSave = 0;
      manifestSaveQueue = manifestSaveQueue
        .catch(() => undefined)
        .then(async () => {
          const targetRevision = manifestMutationRevision;
          const shouldWriteScripts = scriptsDirty;
          const scriptsSnapshot = shouldWriteScripts ? [...scripts] : null;
          const snapshot = recalculateManifestSummary(manifest!);
          snapshot.chunks = manifest!.chunks.map((chunk) => ({ ...chunk }));
          const checkpointStartedAt = Date.now();
          if (scriptsSnapshot && typeof storage.writeFilesBatch === 'function') {
            await storage.writeFilesBatch(params.folderUri, snapshot.bookDir, [
              {
                fileName: AUDIOBOOK_SCRIPTS_FILE,
                content: JSON.stringify(scriptsSnapshot),
                encoding: 'utf8',
                mimeType: 'application/json',
              },
              {
                fileName: AUDIOBOOK_MANIFEST_FILE,
                content: JSON.stringify(snapshot),
                encoding: 'utf8',
                mimeType: 'application/json',
              },
            ]);
            if (manifestMutationRevision === targetRevision) {
              scriptsDirty = false;
            }
          } else {
            if (scriptsSnapshot) {
              await storage.writeTextFile(
                params.folderUri,
                snapshot.bookDir,
                AUDIOBOOK_SCRIPTS_FILE,
                JSON.stringify(scriptsSnapshot),
              );
              if (manifestMutationRevision === targetRevision) {
                scriptsDirty = false;
              }
            }
            await saveAudioBookManifest(params.folderUri, snapshot, storage);
          }
          lastCheckpointCompletedAt = Date.now();
          const checkpointMs = lastCheckpointCompletedAt - checkpointStartedAt;
          if (checkpointMs > 2_000) {
            log.warn('[AudioBook] Ghi checkpoint manifest chậm:', {
              bookId: snapshot.bookId,
              completedChunks: snapshot.completedChunks,
              totalChunks: snapshot.totalChunks,
              batchedChanges: pendingDirtyCount,
              elapsedMs: checkpointMs,
            });
          }
          if (manifestMutationRevision === targetRevision) {
            hasUnsavedManifestChanges = false;
          }
        });
    };

    const scheduleManifestAndScriptsSave = (immediate = false): void => {
      manifest = recalculateManifestSummary(manifest!);
      persistManifestCacheOnly();
      dirtyCompletionsSinceSave += 1;
      const shouldFlushNow =
        immediate ||
        scriptsDirty ||
        dirtyCompletionsSinceSave >= MANIFEST_CHECKPOINT_BATCH_COUNT ||
        Date.now() - lastCheckpointCompletedAt >= MANIFEST_CHECKPOINT_MAX_INTERVAL_MS;
      if (shouldFlushNow) {
        enqueueManifestAndScriptsWrite();
        return;
      }
      if (manifestSaveTimer !== null) {
        return;
      }
      manifestSaveTimer = setTimeout(() => {
        manifestSaveTimer = null;
        if (dirtyCompletionsSinceSave <= 0) return;
        const elapsed = Date.now() - lastCheckpointCompletedAt;
        if (
          dirtyCompletionsSinceSave >= MANIFEST_CHECKPOINT_BATCH_COUNT ||
          elapsed >= MANIFEST_CHECKPOINT_MAX_INTERVAL_MS
        ) {
          enqueueManifestAndScriptsWrite();
          return;
        }
        const remainingMs = Math.max(1_000, MANIFEST_CHECKPOINT_MAX_INTERVAL_MS - elapsed);
        manifestSaveTimer = setTimeout(() => {
          manifestSaveTimer = null;
          if (dirtyCompletionsSinceSave > 0) {
            enqueueManifestAndScriptsWrite();
          }
        }, remainingMs);
      }, MANIFEST_CHECKPOINT_DEBOUNCE_MS);
    };
    triggerBatchCheckpointSave = scheduleManifestAndScriptsSave;

    const currentChunkIndex = (): number => {
      if (activeEntries.size > 0) {
        return Math.min(...Array.from(activeEntries).map((item) => item.index));
      }
      return pendingEntries[0]?.index ?? manifest!.totalChunks;
    };

    const findEntryArrayIndex = (target: AudioBookChunkEntry): number =>
      manifest!.chunks.indexOf(target);

    const downloadWorker = async () => {
      while (!firstFatalError && !stopSpawning) {
        if (params.signal.aborted || workersController.signal.aborted) {
          if (!firstFatalError && params.signal.aborted) {
            firstFatalError = new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
          }
          return;
        }

        if (activeTtsEntries.size >= getLiveStreamCapacity()) {
          await waitForTtsSlot();
          continue;
        }
        const entry = pendingEntries.shift();
        if (!entry) {
          if (!ocrProducerDone && !stopSpawning && !firstFatalError && !ocrProducerError) {
            await new Promise<void>((resolve) => {
              if (
                pendingEntries.length > 0 ||
                ocrProducerDone ||
                stopSpawning ||
                firstFatalError ||
                ocrProducerError ||
                params.signal.aborted ||
                workersController.signal.aborted
              ) {
                resolve();
                return;
              }
              chunkWaiters.push(resolve);
            });
            continue;
          }
          return;
        }
        wakeBackpressure();
        const entryArrayIndex = findEntryArrayIndex(entry);
        if (entryArrayIndex < 0) continue;

        const rawChunkText = (scripts[entryArrayIndex] || '').trim();
        let chunkText = rawChunkText;
        activeEntries.add(entry);
        activeTtsEntries.add(entry);
        const releaseTtsEntrySlot = (): void => {
          if (activeTtsEntries.delete(entry)) {
            wakeTtsSlotWaiters();
          }
        };
        const chunkStartedAt = Date.now();
        activeChunkStartedAt.set(entry, chunkStartedAt);
        const chapterInfo = entry.chapterTitle ? ` · ${entry.chapterTitle}` : '';
        latestActiveChapterInfo = chapterInfo;

        // Dynamically pick up any voice updates saved during this session
        const rawCurrentVoiceConfig = params.getVoiceConfig ? params.getVoiceConfig() : params.voiceConfig;
        const fallbackDetectedLang =
          detectedSourceLanguage ||
          (blueprintDetectedLanguage && blueprintDetectedLanguage !== 'vi' ? blueprintDetectedLanguage : undefined) ||
          (manifest!.sourceLanguage && manifest!.sourceLanguage !== 'vi' ? manifest!.sourceLanguage : undefined) ||
          rawCurrentVoiceConfig.languageCode ||
          manifest!.voiceConfig.languageCode ||
          'vi';
        const effectiveBlueprintLang = resolveEffectiveLanguageCode(
          fallbackDetectedLang,
          rawCurrentVoiceConfig.languageOverride,
        );
        const currentVoiceConfig: AudioBookVoiceConfig =
          effectiveBlueprintLang !== 'vi'
            ? {
                ...rawCurrentVoiceConfig,
                languageCode: effectiveBlueprintLang,
                mode: 'single',
                singleVoice: getForeignVoiceForGender(rawCurrentVoiceConfig.foreignGender),
              }
            : {
                ...rawCurrentVoiceConfig,
                languageCode: 'vi',
              };
        if (!isVoiceConfigEqual(manifest!.voiceConfig, currentVoiceConfig)) {
          manifest!.voiceConfig = { ...currentVoiceConfig };
          manifestMutationRevision += 1;
          hasUnsavedManifestChanges = true;
          scheduleManifestAndScriptsSave();
        }
        const activeTtsSettings = voiceConfigToReaderTtsSettings(manifest!.voiceConfig, currentTtsSettings);

        emitSnapshot(
          'downloading',
          currentChunkIndex(),
          formatActiveDownloadStatus(chapterInfo),
          currentActiveModel,
        );

        let cacheLookupMs = 0;
        let ttsMs = 0;
        let compressionMs = 0;
        let storageWriteMs = 0;
        let cacheHit = false;
        let handedOffToPostProcess = false;
        try {
          const liveIdx = findEntryArrayIndex(entry);
          if (liveIdx < 0) continue;
          if (!chunkText) {
            manifestMutationRevision += 1;
            hasUnsavedManifestChanges = true;
            delete entry.lastError;
            entry.status = 'done';
            entry.durationMs = 0;
            manifest = recalculateManifestSummary(manifest!);
            scheduleManifestAndScriptsSave();
            activeEntries.delete(entry);
            activeChunkStartedAt.delete(entry);
            emitSnapshot('downloading', currentChunkIndex(), `Đã lưu đoạn ${manifest!.completedChunks}/${manifest!.totalChunks}`);
            continue;
          }

          const resolvedSplitDepth = entry.splitDepth ?? 0;
          let translatedForThisChunk = Boolean(entry.translatedFromSource);
          const effectiveSourceLang =
            detectedSourceLanguage ||
            manifest!.sourceLanguage ||
            params.sourceLanguage ||
            'vi';
          const needsVietnameseTranslation =
            !translatedForThisChunk &&
            resolvedSplitDepth === 0 &&
            shouldTranslateForeignToVietnamese(
              effectiveSourceLang,
              rawCurrentVoiceConfig.languageOverride,
            );
          if (needsVietnameseTranslation) {
            if (!manifest!.sourceLanguage && effectiveSourceLang !== 'vi') {
              manifest!.sourceLanguage = effectiveSourceLang;
              manifestMutationRevision += 1;
              hasUnsavedManifestChanges = true;
            }
            const sampleForProfile =
              resolvedOpeningSample ||
              scripts.slice(0, 3).filter(Boolean).join('\n\n').slice(0, 3500) ||
              chunkText;
            const translateStep = async (): Promise<TranslateChunkResult> => {
              if (params.signal.aborted || workersController.signal.aborted) {
                throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
              }
              if (
                !params.translateChunk &&
                (!activeTranslationProfile ||
                  activeTranslationProfile.sourceLanguage !== effectiveSourceLang)
              ) {
                emitSnapshot(
                  'downloading',
                  currentChunkIndex(),
                  `Đang phân tích văn phong sách · ${manifest!.completedChunks}/${manifest!.totalChunks} đoạn${chapterInfo}`,
                  currentActiveModel,
                );
                activeTranslationProfile = await getOrCreateTranslationProfile({
                  bookId: manifest!.bookId,
                  sourceLanguage: effectiveSourceLang,
                  openingSample: sampleForProfile,
                  bookTitle: params.bookTitle,
                  author: params.bookAuthor,
                  category: params.bookCategory,
                  priority: 'background',
                  signal: workersController.signal,
                });
              }
              const prevTail =
                lastTranslatedIndex === entry.index - 1 && lastTranslatedTail
                  ? lastTranslatedTail
                  : undefined;
              const translated = await translateChunkFn({
                bookId: manifest!.bookId,
                sourceText: rawChunkText,
                sourceLanguage: effectiveSourceLang,
                profile: activeTranslationProfile,
                openingSample: sampleForProfile,
                bookTitle: params.bookTitle,
                author: params.bookAuthor,
                category: params.bookCategory,
                chunkIndex: entry.index,
                previousTranslatedTail: prevTail,
                priority: 'background',
                signal: workersController.signal,
                onPhaseChange: (phase) => {
                  const statusText =
                    phase === 'analyzing_profile'
                      ? 'Đang phân tích văn phong sách'
                      : phase === 'cache_hit'
                        ? 'Dùng bản dịch đã lưu'
                        : `Đang dịch đoạn ${entry.index + 1}/${manifest!.totalChunks}`;
                  emitSnapshot(
                    'downloading',
                    currentChunkIndex(),
                    `${statusText} · ${manifest!.completedChunks}/${manifest!.totalChunks} đoạn${chapterInfo}`,
                    currentActiveModel,
                  );
                },
              });
              activeTranslationProfile = translated.profile;
              lastTranslatedTail = translated.tailExcerpt;
              lastTranslatedIndex = entry.index;
              return translated;
            };
            const chained = translationGate.then(translateStep, translateStep);
            translationGate = chained.then(
              () => undefined,
              () => undefined,
            );
            const translatedResult = await chained;
            chunkText = translatedResult.translatedText;
            translatedForThisChunk = true;
          }

          const unitId = resolveAudioBookChunkUnitId(entry);
          const stableEntryId =
            entry.entryId ||
            formatAudioBookChunkEntryId(
              entry.parentChunkIndex ?? entry.index,
              resolvedSplitDepth,
              entry.subIndex ?? 0,
            );
          entry.entryId = stableEntryId;
          const cacheScope: ReaderTtsCacheIdentityScope = {
            bookId: manifest!.bookId,
            unitId,
            parentChunkIndex: entry.parentChunkIndex ?? entry.index,
            splitDepth: resolvedSplitDepth,
            subIndex: entry.subIndex ?? 0,
            rewriteVersion: entry.rewriteVersion ?? 0,
            textHash:
              translatedForThisChunk
                ? computeChunkTextHash(chunkText)
                : entry.textHash || computeChunkTextHash(chunkText),
            cachePurpose: 'online',
          };
          const liveKeys = typeof localStorage === 'undefined' ? [] : getEffectiveGeminiKeys();
          const livePrimaryReady = liveKeys.filter(
            (key) => !geminiApiCoordinator.isChannelRpdBlocked(key, PRIMARY_TTS_MODEL),
          ).length;
          const liveFallbackReady = liveKeys.filter(
            (key) => !geminiApiCoordinator.isChannelRpdBlocked(key, FALLBACK_TTS_MODEL),
          ).length;
          const dynamicPreferredModels =
            params.preferredModels && params.preferredModels.length > 0
              ? params.preferredModels
              : livePrimaryReady === 0 && liveFallbackReady > 0
                ? [FALLBACK_TTS_MODEL, PRIMARY_TTS_MODEL]
                : undefined;

          const baseCacheModels = resolvedSplitDepth > 0
            ? [FALLBACK_TTS_MODEL, PRIMARY_TTS_MODEL]
            : dynamicPreferredModels && dynamicPreferredModels.length > 0
              ? [...dynamicPreferredModels, PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL]
              : [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL];
          const cacheLookupModels = Array.from(new Set(baseCacheModels));

          const cacheLookupStartedAt = Date.now();
          let lookupModel = cacheLookupModels[0] || PRIMARY_TTS_MODEL;
          let primaryCacheKey = '';
          let cachedOnlineBlob: Blob | null = null;
          for (const candidateModel of cacheLookupModels) {
            const candidateCacheKey = await createReaderTtsAudioCacheKey(
              chunkText,
              activeTtsSettings,
              candidateModel,
              'online',
              cacheScope,
            );
            if (!primaryCacheKey) primaryCacheKey = candidateCacheKey;
            const hitBlob = await readReaderTtsCachedAudio(
              candidateCacheKey,
              createRequestId(),
              candidateModel,
              workersController.signal,
              manifest!.bookId,
            ).catch(() => null);
            if (hitBlob && hitBlob.size > 0) {
              lookupModel = candidateModel;
              primaryCacheKey = candidateCacheKey;
              cachedOnlineBlob = hitBlob;
              break;
            }
          }
          cacheLookupMs = Date.now() - cacheLookupStartedAt;
          let synthResult: ReaderAudioResult;
          if (cachedOnlineBlob && cachedOnlineBlob.size > 0) {
            cacheHit = true;
            synthResult = { blob: cachedOnlineBlob, model: lookupModel, cached: true };
            currentActiveModel = lookupModel;
            const liveCacheIdx = findEntryArrayIndex(entry);
            log.tts('audiobook.cache-hit', {
              bookId: manifest!.bookId,
              unitId,
              entryId: stableEntryId,
              chunkIndex: liveCacheIdx >= 0 ? entry.index : entryArrayIndex,
              parentChunkIndex: cacheScope.parentChunkIndex,
              splitDepth: resolvedSplitDepth,
              subIndex: cacheScope.subIndex,
              rewriteVersion: cacheScope.rewriteVersion,
              textHash: cacheScope.textHash,
              totalChunks: manifest!.totalChunks,
              audioBytes: cachedOnlineBlob.size,
              audioMimeType: cachedOnlineBlob.type || undefined,
              cacheKeyPrefix: primaryCacheKey.slice(0, 10),
              cacheModel: lookupModel,
              voiceConfig: manifest!.voiceConfig,
            });
            const liveCap = getLiveStreamCapacity();
            emitSnapshot(
              'downloading',
              currentChunkIndex(),
              `Dùng cache online · ${Math.min(activeEntries.size, liveCap)}/${liveCap} luồng · ${manifest!.completedChunks}/${manifest!.totalChunks} đoạn${chapterInfo}`,
              lookupModel,
            );
          } else {
            const ttsStartedAt = Date.now();
            const audioBookPolicy = await hydrateCopyrightPolicyState(
              manifest!.bookId,
              'audiobook_offline',
            );
            const audioBookAttemptPlan = planCopyrightAttempt(audioBookPolicy);
            const useDirectRewrite =
              resolvedSplitDepth > 0 || audioBookAttemptPlan.preferDirectRewrite;
            synthResult = await synthesize(chunkText, activeTtsSettings, workersController.signal, {
              priority: 'background',
              bookId: manifest!.bookId,
              unitId,
              entryId: stableEntryId,
              chunkIndex: entry.index,
              getChunkIndex: () => {
                const idxNow = findEntryArrayIndex(entry);
                return idxNow >= 0 ? manifest!.chunks[idxNow].index : entry.index;
              },
              getTotalChunks: () => manifest!.totalChunks,
              parentChunkIndex: cacheScope.parentChunkIndex,
              splitDepth: resolvedSplitDepth,
              subIndex: cacheScope.subIndex,
              rewriteVersion: cacheScope.rewriteVersion,
              textHash: cacheScope.textHash,
              forceRewriteOnStart: useDirectRewrite,
              skipWholeChunkRewriteOn400: resolvedSplitDepth === 0,
              enableCopyrightSplitFallback: false,
              skipCompression: true,
              speechOptions: { stripChapterHeaders: true },
              preferredModels: dynamicPreferredModels,
              onModelSelected: (selectedModel) => {
                currentActiveModel = selectedModel;
                emitSnapshot(
                  'downloading',
                  currentChunkIndex(),
                  formatActiveDownloadStatus(chapterInfo),
                  selectedModel,
                );
              },
            });
            ttsMs = Date.now() - ttsStartedAt;
            recordNetworkActivity();
            updateCopyrightPolicyState(manifest!.bookId, 'audiobook_offline', (curr) =>
              synthResult.isCopyrightRewrite || useDirectRewrite
                ? recordCopyrightRewriteSuccess(curr)
                : recordCopyrightOriginalSuccess(curr, {
                    isProbe: audioBookAttemptPlan.isProbe,
                  }),
            );
          }
          currentActiveModel = synthResult.model;
          releaseTtsEntrySlot();
          if (params.signal.aborted || workersController.signal.aborted) {
            throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
          }

          // Chờ slot nén/ghi rồi giao hậu xử lý chạy song song
          // để worker lập tức gọi TTS đoạn tiếp theo thay vì chờ nén + ghi đĩa (~18-25s/đoạn).
          await waitForPostProcessSlot();
          if (params.signal.aborted || workersController.signal.aborted) {
            throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
          }

          let pendingSourceBlob: Blob | null = synthResult.blob;
          const capturedSourceBytes = pendingSourceBlob.size;
          const capturedModelUsed = synthResult.model;
          const capturedIsCopyrightRewrite = Boolean(synthResult.isCopyrightRewrite);
          const capturedCacheHit = cacheHit;
          const capturedCacheLookupMs = cacheLookupMs;
          const capturedTtsMs = ttsMs;
          const capturedPrimaryCacheKey = primaryCacheKey;
          const capturedCacheScope = cacheScope;
          const capturedStableEntryId = stableEntryId;
          const capturedResolvedSplitDepth = resolvedSplitDepth;
          const capturedEntryArrayIndex = entryArrayIndex;
          const capturedChapterInfo = chapterInfo;
          const capturedChunkStartedAt = chunkStartedAt;

          postProcessInFlight += 1;
          handedOffToPostProcess = true;
          const postProcessTask = (async () => {
            try {
              const packageStart = Date.now();
              const sourceBlob = pendingSourceBlob;
              pendingSourceBlob = null;
              const packaged = await packager.packageBlob(sourceBlob!, {
                targetCodec: compressionPreset.codec,
                targetBitrateKbps: compressionPreset.opusBitrateKbps,
                fallbackBitrateKbps: compressionPreset.aacFallbackBitrateKbps,
                includeBlob: false,
                signal: workersController.signal,
              });
              const packageDurationMs = Date.now() - packageStart;
              const encodeDurationMs = packaged.encodeDurationMs ?? packageDurationMs;
              const queueWaitMs = packaged.queueWaitMs ?? Math.max(0, packageDurationMs - encodeDurationMs);
              compressionMs = encodeDurationMs;
              const slowThresholdMs = getSlowCompressionThresholdMs(capturedSourceBytes);
              if (encodeDurationMs > slowThresholdMs) {
                const liveSlowIdx = findEntryArrayIndex(entry);
                log.warn(`[AudioBook] Nén audio chunk kéo dài vượt ${Math.round(slowThresholdMs / 1000)} giây:`, {
                  bookId: manifest!.bookId,
                  entryId: capturedStableEntryId,
                  chunkIndex: liveSlowIdx >= 0 ? entry.index : capturedEntryArrayIndex,
                  chunkId: capturedStableEntryId,
                  attempt: (entry.rewriteVersion ?? 0) + 1,
                  encodeDurationMs,
                  queueWaitMs,
                  packageDurationMs,
                  thresholdMs: slowThresholdMs,
                  codec: packaged.audioFormat.codec,
                  audioBytes: capturedSourceBytes,
                });
                log.tts('audiobook.compress.slow', {
                  bookId: manifest!.bookId,
                  entryId: capturedStableEntryId,
                  chunkId: capturedStableEntryId,
                  attempt: (entry.rewriteVersion ?? 0) + 1,
                  chunkIndex: liveSlowIdx >= 0 ? entry.index : capturedEntryArrayIndex,
                  elapsedMs: encodeDurationMs,
                  queueWaitMs,
                  packageDurationMs,
                  audioBytes: capturedSourceBytes,
                });
              }
              if (params.signal.aborted || workersController.signal.aborted) {
                throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
              }

              const currentIdxNow = findEntryArrayIndex(entry);
              const stableFileBaseIndex = currentIdxNow >= 0 ? entry.index : capturedEntryArrayIndex;
              const fileName = formatAudioBookChunkFileName(
                stableFileBaseIndex,
                packaged.extension,
                entry.splitDepth,
                entry.subIndex,
              );
              const storageWriteStartedAt = Date.now();
              await storage.writeBinaryFile(
                params.folderUri,
                manifest!.bookDir,
                fileName,
                packaged.base64,
                packaged.mimeType,
              );
              storageWriteMs = Date.now() - storageWriteStartedAt;
              const slowWriteThresholdMs = shouldUseAndroidSaf(params.folderUri) ? 3_500 : 1_000;
              if (storageWriteMs > slowWriteThresholdMs) {
                log.warn('[AudioBook] Ghi file audio chunk chậm:', {
                  bookId: manifest!.bookId,
                  chunkId: capturedStableEntryId,
                  chunkIndex: entry.index,
                  elapsedMs: storageWriteMs,
                  thresholdMs: slowWriteThresholdMs,
                  audioBytes: packaged.sizeBytes,
                  fileName,
                });
              }

              manifestMutationRevision += 1;
              hasUnsavedManifestChanges = true;
              entry.status = 'done';
              entry.filePath = fileName;
              entry.durationMs = packaged.durationMs;
              entry.modelUsed = capturedModelUsed;
              entry.primaryCacheKey = capturedPrimaryCacheKey;
              entry.textHash = capturedCacheScope.textHash;
              delete entry.lastError;
              if (capturedIsCopyrightRewrite || capturedResolvedSplitDepth > 0) {
                entry.isCopyrightRewrite = true;
                entry.rewriteSourceCharStart = entry.sourceStartOffset ?? entry.charStart;
                entry.rewriteSourceCharEnd = entry.sourceEndOffset ?? entry.charEnd;
              }
              if (packaged.extension === 'wav' && packaged.fallbackReason) {
                entry.compressionFallbackReason = packaged.fallbackReason;
              } else {
                delete entry.compressionFallbackReason;
              }

              manifest = recalculateManifestSummary(manifest!);
              if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
                log.tts('audiobook.chunk.completed', {
                  requestId: `audiobook:${manifest!.bookId}:${capturedStableEntryId}`,
                  bookId: manifest!.bookId,
                  entryId: capturedStableEntryId,
                  chunkIndex: entry.index,
                  parentChunkIndex: capturedCacheScope.parentChunkIndex,
                  splitDepth: capturedResolvedSplitDepth,
                  totalChunks: manifest!.totalChunks,
                  model: capturedModelUsed,
                  totalKeys: getEffectiveGeminiKeys().length,
                  activeConcurrency: Math.min(activeEntries.size, workerCount),
                });
              }
              manifest!.avgChunkDurationMs = updateMovingAvgDurationMs(
                manifest!.avgChunkDurationMs,
                sessionSampleCount,
                Date.now() - capturedChunkStartedAt,
              );
              sessionSampleCount += 1;
              const formatBreakdown = getManifestAudioFormatBreakdown(manifest!);
              if (formatBreakdown.isMixed) {
                manifest!.mixedFormats = formatBreakdown.extensions;
              } else {
                delete manifest!.mixedFormats;
                manifest!.audioFormat = packaged.audioFormat;
              }

              activeEntries.delete(entry);
              activeChunkStartedAt.delete(entry);
              log.tts('audiobook.chunk.pipeline', {
                bookId: manifest!.bookId,
                chunkId: capturedStableEntryId,
                chunkIndex: entry.index,
                cacheHit: capturedCacheHit,
                cacheLookupMs: capturedCacheLookupMs,
                ttsMs: capturedTtsMs,
                compressionMs,
                storageWriteMs,
                elapsedMs: Date.now() - capturedChunkStartedAt,
                sourceBytes: capturedSourceBytes,
                packagedBytes: packaged.sizeBytes,
                model: capturedModelUsed,
              });
              if (!params.signal.aborted) {
                emitSnapshot(
                  'downloading',
                  currentChunkIndex(),
                  `Đã lưu ${manifest!.completedChunks}/${manifest!.totalChunks} đoạn${capturedChapterInfo}`,
                );
              }

              scheduleManifestAndScriptsSave();
            } catch (postError) {
              if (!params.signal.aborted && !isAbortLikeError(postError)) {
                if (!firstFatalError) {
                  firstFatalError = postError;
                  failedChunkIndex = entry.index;
                  workersController.abort();
                }
              } else if (!firstFatalError && params.signal.aborted) {
                firstFatalError = postError;
              }
            } finally {
              activeEntries.delete(entry);
              activeChunkStartedAt.delete(entry);
              postProcessInFlight = Math.max(0, postProcessInFlight - 1);
              wakePostProcessWaiters();
            }
          })();
          postProcessTasks.add(postProcessTask);
          void postProcessTask.finally(() => {
            postProcessTasks.delete(postProcessTask);
          });
        } catch (error) {
          if (params.signal.aborted) {
            if (!firstFatalError) firstFatalError = error;
            return;
          }
          if (error instanceof CopyrightRetryFailedError || isCopyrightRecitationError(error)) {
            const liveIdx = findEntryArrayIndex(entry);
            const liveChunkIndex = liveIdx >= 0 ? manifest!.chunks[liveIdx].index : entry.index;
            const currentDepth = entry.splitDepth ?? 0;
            const stableEntryId =
              entry.entryId ||
              formatAudioBookChunkEntryId(
                entry.parentChunkIndex ?? liveChunkIndex,
                currentDepth,
                entry.subIndex ?? 0,
              );
            const errMessage = error instanceof Error ? error.message : 'Nội dung bị giới hạn bản quyền/trích dẫn (400).';
            const errorDiagnostics = getErrorDiagnostics(error);
            const preBlockPlan = planCopyrightAttempt(
              await hydrateCopyrightPolicyState(manifest!.bookId, 'audiobook_offline'),
            );
            updateCopyrightPolicyState(manifest!.bookId, 'audiobook_offline', (curr) =>
              recordCopyrightRecitationBlocked(curr, {
                isProbe: preBlockPlan.isProbe,
                escalateDirect: currentDepth > 0,
              }),
            );
            log.tts('audiobook.copyright.detected', {
              isCopyrightRetry: true,
              status: errorDiagnostics.status ?? 400,
              message: errorDiagnostics.message || errMessage,
              wrappedMessage: errMessage,
              bookId: manifest!.bookId,
              entryId: stableEntryId,
              chunkIndex: liveChunkIndex,
              parentChunkIndex: entry.parentChunkIndex ?? liveChunkIndex,
              splitDepth: currentDepth,
              subIndex: entry.subIndex ?? 0,
              model: (error as { model?: string })?.model || currentActiveModel,
              completedChunks: manifest!.completedChunks,
              totalChunks: manifest!.totalChunks,
            });

            if (
              liveIdx >= 0 &&
              currentDepth < MAX_AUDIOBOOK_SPLIT_DEPTH &&
              copyrightSplitCount < maxCopyrightSplits
            ) {
              const halves = splitTextIntoBalancedHalves(chunkText);
              if (halves) {
                const [leftText, rightText] = halves;
                const [leftEntry, rightEntry] = buildSplitChunkEntries(entry, leftText, rightText);
                if (
                  entry.translatedFromSource ||
                  shouldTranslateForeignToVietnamese(
                    detectedSourceLanguage || manifest!.sourceLanguage || params.sourceLanguage || 'vi',
                    (params.getVoiceConfig ? params.getVoiceConfig() : params.voiceConfig).languageOverride,
                  )
                ) {
                  leftEntry.translatedFromSource = true;
                  rightEntry.translatedFromSource = true;
                }
                copyrightSplitCount += 1;
                manifest!.chunks.splice(liveIdx, 1, leftEntry, rightEntry);
                scripts.splice(liveIdx, 1, leftText, rightText);
                reindexItems();
                pendingEntries.unshift(leftEntry, rightEntry);
                manifestMutationRevision += 1;
                hasUnsavedManifestChanges = true;
                scriptsDirty = true;

                log.tts('audiobook.copyright.split', {
                  isCopyrightRetry: true,
                  bookId: manifest!.bookId,
                  entryId: stableEntryId,
                  leftEntryId: leftEntry.entryId,
                  rightEntryId: rightEntry.entryId,
                  parentChunkIndex: leftEntry.parentChunkIndex,
                  splitDepth: leftEntry.splitDepth,
                  leftChunkIndex: leftEntry.index,
                  rightChunkIndex: rightEntry.index,
                  newTotalChunks: manifest!.totalChunks,
                  leftChars: leftText.length,
                  rightChars: rightText.length,
                });

                scheduleManifestAndScriptsSave();
                emitSnapshot(
                  'downloading',
                  leftEntry.index,
                  `Đoạn ${liveChunkIndex + 1} gặp lỗi 400, đã tách thành 2 phần để viết lại và đọc tiếp…`,
                );
                continue;
              }
            }

            // Thử 1 lần fallback sang giọng đơn (single) + model fallback nếu chunk dialogue depth 1 vẫn gặp 400
            if (
              currentDepth >= MAX_AUDIOBOOK_SPLIT_DEPTH &&
              activeTtsSettings.mode === 'dialogue' &&
              !entry.singleVoiceFallbackTried &&
              !params.signal.aborted
            ) {
              entry.singleVoiceFallbackTried = true;
              const singleFallbackSettings: ReaderTtsSettings = {
                ...activeTtsSettings,
                mode: 'single',
                singleVoice: activeTtsSettings.narratorVoice || activeTtsSettings.singleVoice,
              };
              try {
                log.tts('audiobook.copyright.single_voice_fallback.start', {
                  isCopyrightRetry: true,
                  bookId: manifest!.bookId,
                  entryId: stableEntryId,
                  chunkIndex: liveChunkIndex,
                  model: FALLBACK_TTS_MODEL,
                });
                const fallbackSynth = await synthesize(chunkText, singleFallbackSettings, workersController.signal, {
                  priority: 'background',
                  bookId: manifest!.bookId,
                  unitId: resolveAudioBookChunkUnitId(entry),
                  entryId: stableEntryId,
                  chunkIndex: liveChunkIndex,
                  getChunkIndex: () => {
                    const idxNow = findEntryArrayIndex(entry);
                    return idxNow >= 0 ? manifest!.chunks[idxNow].index : entry.index;
                  },
                  getTotalChunks: () => manifest!.totalChunks,
                  parentChunkIndex: entry.parentChunkIndex ?? liveChunkIndex,
                  splitDepth: currentDepth,
                  subIndex: entry.subIndex ?? 0,
                  rewriteVersion: (entry.rewriteVersion ?? 0) + 1,
                  textHash: entry.textHash || computeChunkTextHash(chunkText),
                  forceRewriteOnStart: true,
                  skipWholeChunkRewriteOn400: true,
                  enableCopyrightSplitFallback: false,
                  skipCompression: true,
                  speechOptions: { stripChapterHeaders: true },
                  preferredModels: [FALLBACK_TTS_MODEL],
                });
                const fallbackPackaged = await packager.packageBlob(fallbackSynth.blob, {
                  targetCodec: compressionPreset.codec,
                  targetBitrateKbps: compressionPreset.opusBitrateKbps,
                  fallbackBitrateKbps: compressionPreset.aacFallbackBitrateKbps,
                  includeBlob: false,
                  signal: workersController.signal,
                });
                const fallbackIdxNow = findEntryArrayIndex(entry);
                const fallbackFileName = formatAudioBookChunkFileName(
                  fallbackIdxNow >= 0 ? entry.index : liveChunkIndex,
                  fallbackPackaged.extension,
                  entry.splitDepth,
                  entry.subIndex,
                );
                await storage.writeBinaryFile(
                  params.folderUri,
                  manifest!.bookDir,
                  fallbackFileName,
                  fallbackPackaged.base64,
                  fallbackPackaged.mimeType,
                );
                manifestMutationRevision += 1;
                hasUnsavedManifestChanges = true;
                entry.status = 'done';
                entry.filePath = fallbackFileName;
                entry.durationMs = fallbackPackaged.durationMs;
                entry.modelUsed = fallbackSynth.model;
                entry.isCopyrightRewrite = true;
                delete entry.lastError;
                manifest = recalculateManifestSummary(manifest!);
                scheduleManifestAndScriptsSave(false);
                log.tts('audiobook.copyright.single_voice_fallback.success', {
                  isCopyrightRetry: true,
                  bookId: manifest!.bookId,
                  entryId: stableEntryId,
                  chunkIndex: entry.index,
                  model: fallbackSynth.model,
                });
                emitSnapshot(
                  'downloading',
                  currentChunkIndex(),
                  `Đã xử lý đoạn ${entry.index + 1}/${manifest!.totalChunks} bằng giọng đơn dự phòng.`,
                  fallbackSynth.model,
                );
                continue;
              } catch (fallbackErr) {
                if (params.signal.aborted || isAbortLikeError(fallbackErr)) {
                  if (!firstFatalError) firstFatalError = fallbackErr;
                  return;
                }
                log.tts('audiobook.copyright.single_voice_fallback.failed', {
                  isCopyrightRetry: true,
                  bookId: manifest!.bookId,
                  entryId: stableEntryId,
                  chunkIndex: liveChunkIndex,
                  message: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
                });
              }
            }

            if (params.paused400Policy === 'skip') {
              entry.status = 'skipped_400';
              entry.lastError = `Tự động bỏ qua do lỗi bản quyền 400: ${errMessage}`;
              manifest = recalculateManifestSummary(manifest!);
              manifestMutationRevision += 1;
              hasUnsavedManifestChanges = true;
              log.tts('audiobook.chunk.skipped_400', {
                isCopyrightRetry: true,
                bookId: manifest!.bookId,
                entryId: stableEntryId,
                chunkId: stableEntryId,
                chunkIndex: liveChunkIndex,
                status: errorDiagnostics.status ?? 400,
                message: errorDiagnostics.message || errMessage,
              });
              scheduleManifestAndScriptsSave(false);
              emitSnapshot(
                'downloading',
                currentChunkIndex(),
                `Đã tự động bỏ qua đoạn ${liveChunkIndex + 1} (lỗi bản quyền 400) để tải tiếp…`,
              );
              continue;
            }

            // Đã chạm giới hạn depth 1 hoặc không thể tách thêm -> đánh dấu paused_400 riêng chunk này, giữ các worker khỏe hoàn tất
            entry.status = 'paused_400';
            entry.lastError = errMessage;
            manifest = recalculateManifestSummary(manifest!);
            manifestMutationRevision += 1;
            hasUnsavedManifestChanges = true;
            if (!params.continueOnPaused400) {
              stopSpawning = true;
            }
            log.tts('audiobook.chunk.paused_400', {
              isCopyrightRetry: true,
              bookId: manifest!.bookId,
              entryId: stableEntryId,
              chunkId: stableEntryId,
              attempt: (entry.rewriteVersion ?? 0) + 1,
              status: errorDiagnostics.status ?? 400,
              message: errorDiagnostics.message || errMessage,
              wrappedMessage: errMessage,
              chunkIndex: liveChunkIndex,
              parentChunkIndex: entry.parentChunkIndex ?? liveChunkIndex,
              splitDepth: currentDepth,
              subIndex: entry.subIndex ?? 0,
              completedChunks: manifest!.completedChunks,
              totalChunks: manifest!.totalChunks,
              model: (error as { model?: string })?.model || currentActiveModel,
              continueOnPaused400: Boolean(params.continueOnPaused400),
            });
            scheduleManifestAndScriptsSave(true);
            if (params.continueOnPaused400) {
              emitSnapshot(
                'downloading',
                currentChunkIndex(),
                `Đoạn ${liveChunkIndex + 1} tạm dừng do lỗi 400; tiếp tục tải các đoạn còn lại…`,
              );
              continue;
            }
            return;
          }
          if (!firstFatalError) {
            firstFatalError = error;
            failedChunkIndex = entry.index;
          }
          return;
        } finally {
          releaseTtsEntrySlot();
          if (!handedOffToPostProcess) {
            activeEntries.delete(entry);
            activeChunkStartedAt.delete(entry);
          }
          if (firstFatalError || stopSpawning) {
            wakeTtsSlotWaiters();
          }
        }
      }
    };

    const progressTimer = setInterval(() => {
      if (activeEntries.size > 0 && !params.signal.aborted && !workersController.signal.aborted) {
        emitSnapshot(
          'downloading',
          currentChunkIndex(),
          formatActiveDownloadStatus(),
          currentActiveModel,
        );
      } else if (!ocrProducerDone && ocrPagesProgressLabel && !params.signal.aborted && !workersController.signal.aborted) {
        emitSnapshot(
          'downloading',
          currentChunkIndex(),
          `Đang chờ nhận diện thêm trang${ocrPagesProgressLabel} · ${manifest!.completedChunks}/${manifest!.totalChunks} đoạn`,
          currentActiveModel,
        );
      }
    }, 1_000);
    try {
      await Promise.all(Array.from({ length: workerLimit }, () => downloadWorker()));
      await drainPostProcessTasks();
      if (ocrProducerPromiseRef.current) {
        if (params.signal.aborted || firstFatalError || stopSpawning) {
          workersController.abort();
          notifyProducerAbort();
        }
        await ocrProducerPromiseRef.current.catch(() => undefined);
      }
      if (!firstFatalError && ocrProducerError && !params.signal.aborted) {
        firstFatalError = ocrProducerError;
      }
    } finally {
      await drainPostProcessTasks();
      clearInterval(progressTimer);
      workersController.signal.removeEventListener('abort', notifyProducerAbort);
      if (manifestSaveTimer !== null) {
        clearTimeout(manifestSaveTimer);
        manifestSaveTimer = null;
      }
    }
    await manifestSaveQueue.catch(() => undefined);

    if (params.signal.aborted || isAbortLikeError(firstFatalError)) {
      if (scriptsDirty) {
        await storage.writeTextFile(params.folderUri, manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(scripts));
        scriptsDirty = false;
      }
      if (hasUnsavedManifestChanges) {
        manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);
        hasUnsavedManifestChanges = false;
      }
      emitSnapshot(
        'paused',
        currentChunkIndex(),
        `Đã tạm dừng (${manifest.completedChunks}/${manifest.totalChunks} đoạn).`,
        undefined,
        'paused',
      );
      throw new DOMException('Đã tạm dừng tải AudioBook.', 'AbortError');
    }

    if (firstFatalError) {
      if (scriptsDirty) {
        await storage.writeTextFile(params.folderUri, manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(scripts));
        scriptsDirty = false;
      }
      if (hasUnsavedManifestChanges) {
        manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);
        hasUnsavedManifestChanges = false;
      }
      const errMsg = firstFatalError instanceof Error ? firstFatalError.message : 'Lỗi tải đoạn audio.';
      emitSnapshot(
        'error',
        failedChunkIndex ?? currentChunkIndex(),
        errMsg,
        undefined,
        'error',
      );
      throw firstFatalError;
    }

    if (scriptsDirty) {
      await storage.writeTextFile(params.folderUri, manifest.bookDir, AUDIOBOOK_SCRIPTS_FILE, JSON.stringify(scripts));
      scriptsDirty = false;
    }
    manifest = await saveAudioBookManifest(params.folderUri, manifest, storage);
    hasUnsavedManifestChanges = false;

    const paused400List = manifest.chunks.filter((chunk) => chunk.status === 'paused_400');
    if (paused400List.length > 0) {
      const firstPaused = paused400List[0];
      emitSnapshot(
        'paused_needs_retry',
        firstPaused.index,
        `Tạm dừng tại đoạn ${firstPaused.index + 1}/${manifest.totalChunks} do giới hạn bản quyền (400). Các đoạn đã tải (${manifest.completedChunks}/${manifest.totalChunks}) vẫn được giữ nguyên.`,
        undefined,
        'copyright_blocked',
      );
      return manifest;
    }

    const finalRangeSummary = getAudioBookRangeSummary(manifest);
    emitSnapshot(
      'completed',
      manifest.totalChunks,
      finalRangeSummary.isPartialFromPosition
        ? `Hoàn tất ${finalRangeSummary.rangeCompleted}/${finalRangeSummary.rangeTotal} đoạn (từ đoạn ${finalRangeSummary.startIndex + 1}).`
        : `Hoàn tất ${manifest.totalChunks} đoạn AudioBook offline.`,
    );
    return manifest;
  } finally {
    params.signal.removeEventListener('abort', notifyPausing);
  }
}
