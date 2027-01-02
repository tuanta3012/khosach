import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AudioBookDownloadSheet } from './AudioBookDownloadSheet';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { StatusBar, Style } from '@capacitor/status-bar';
import { syncCurrentNativeSystemBars } from '../context/AppearanceContext';
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  HardDriveDownload,
  Headphones,
  Lightbulb,
  LightbulbOff,
  List,
  LoaderCircle,
  Minus,
  Moon,
  Pause,
  Plus,
  Play,
  RotateCcw,
  Sun,
  Timer,
  Volume2,
  X,
  FolderOpen,
} from 'lucide-react';
import {
  BackgroundReaderAudio,
  EbookFolderPicker,
  ScreenAwake,
  type BackgroundReaderPlaybackState,
} from '@khosach/ebook-folder-picker';
import {
  createBookReaderEngine,
  getReaderFormat,
  type BookReaderEngine,
  type ReaderContentsItem,
  type ReaderLocation,
  type ReaderTextUnit,
  type ReaderTapAction,
  type ReaderTheme,
} from '../services/bookReaderEngine';
import {
  buildCanonicalReaderProgressKey,
  doesLocationsCacheMatchFile,
  flushPendingLibraryJsonProgressSync,
  flushPendingReaderProgressSave,
  loadEpubLocationsCache,
  loadReaderProgress,
  recordReaderOpened,
  registerReaderProgressBinding,
  saveEpubLocationsCache,
  saveReaderProgress,
  type ReaderAudioResumePosition,
  type ReaderProgress,
} from '../utils/readerProgressStorage';
import {
  fetchSingleEbookProgress,
  flushPendingFirestoreProgressSync,
  pickLatestReaderProgress,
} from '../services/firestoreProgressService';
import {
  loadLocalReaderPrefs,
  saveLocalReaderPrefs,
} from '../services/firestoreStateSyncService';
import { loadLocalEbookSelection } from '../utils/localEbookStorage';
import { getCachedDeviceIdSync } from '../utils/deviceIdentity';
import type { EbookBookmark, EbookRecord, SyncedReaderPrefs } from '../types';
import { isBookProgressCompleted, recordLibraryTabInteraction } from '../utils/bookSort';
import { registerBackButtonHandler } from '../services/backButtonService';
import {
  READER_TTS_VOICES,
  blobToBase64,
  chunkReaderText,
  computeChunkTextHash,
  computeTtsStylePromptHash,
  createRequestId,
  formatAudioBookChunkCacheKey,
  generateReaderTtsAudio,
  loadReaderTtsSettings,
  prefetchReaderDialogueSegments,
  readReaderTtsCachedAudio,
  resolveEffectiveTtsSettings,
  saveReaderTtsSettings,
  streamOnlineReaderTts,
  type OnlineTtsStreamResult,
  type ReaderTtsSettings,
} from '../services/readerTtsService';
import type { WebPcmStreamHandle } from '../services/webPcmStreamPlayer';
import {
  AMBIENT_COPYRIGHT_SPLIT_PAUSE_MS,
  CHAPTER_TRANSITION_PAUSE_MS,
  COPYRIGHT_SPLIT_PAUSE_MS,
  INTER_CHUNK_PAUSE_MS,
  resolveInterChunkPauseMsForAmbient,
  type ReaderTextChunk,
} from '../services/readerTextChunker';
import { hasSpeakableCharacters, isChapterHeadingLine } from '../services/textSanitizer';
import {
  FALLBACK_TTS_MODEL,
  isAbortLikeError,
  formatTtsModelShortName,
  PRIMARY_TTS_MODEL,
  getModelWorkerCount,
} from '../services/readerTtsCoordinator';
import { getEffectiveGeminiKeys } from '../services/geminiService';
import { estimateChunkProgressPercent } from '../services/chunkProgress';
import { sanitizeAudioBookFolderName } from '../services/audioBookStorage';
import {
  buildAudioBookBlueprintFromEpub,
  deleteAudioBookPackageData,
  deleteCachedAudioBookManifest,
  estimateRemainingDownloadMs,
  extractChunkTextHintAtFraction,
  formatEtaVietnamese,
  getAudioBookAvailability,
  getAudioBookRangeSummary,
  loadOrRebuildAudioBookScripts,
  mapAudioBookChunkFractionToSource,
  mapViewportAnchorToManifestChunk,
  readAudioBookDirAlias,
  readCachedAudioBookManifest,
  readOfflineAudioChunk,
  resolveAudioBookChunkUnitId,
  resolveAudioBookPackage,
  runAudioBookDownload,
  skipPaused400Chunk,
  toAudioBookVoiceConfig,
  type AudioBookAvailabilityStatus,
  type AudioBookBlueprint,
  type AudioBookChunkEntry,
  type AudioBookDownloadPreview,
  type AudioBookDownloadProgressSnapshot,
  type AudioBookInspectionResult,
  type AudioBookManifest,
  type AudioBookVoiceConfig,
  type ViewportManifestAnchor,
} from '../services/audioBookService';
import { estimatePdfAudioBookChunks } from '../services/audioBookPdfExtractor';
import {
  loadAudioBookCompressionMode,
  type AudioBookCompressionMode,
} from '../services/audioPackager';
import {
  DEFAULT_SLEEP_TIMER_MINUTES,
  cancelSleepTimer,
  checkSleepTimerExpiration,
  extendSleepTimer,
  formatSleepTimerRemaining,
  formatSleepTimerShortBadge,
  getSleepTimerState,
  startSleepTimer,
  subscribeSleepTimer,
  type SleepTimerState,
} from '../services/sleepTimerService';
import { log } from '../utils/logger';
import { useKeepScreenAwake } from '../hooks/useKeepScreenAwake';
import {
  AUTO_LIGHTS_OUT_IDLE_MS,
  READER_SCROLL_DRAG_THRESHOLD_PX,
  READER_TAP_JITTER_THRESHOLD_PX,
  buildOnlinePrefetchAudioKey,
  classifyReaderTapSegment,
  createChunkNavigationCoordinator,
  doesOfflineManifestMatchActiveLanguage,
  estimateOnlinePlaybackDurationSec,
  estimateOnlinePlaybackFraction,
  evaluateOnlineLookaheadStep,
  extractSentenceCheckpoints,
  findNextNonEmptyPreparedUnit,
  formatAudioBookErrorMessage,
  formatAudioTime,
  getBaseMsPerCharacterForLanguage,
  getNativePlaybackSnapshotOutcome,
  getReaderErrorMessage,
  hasExceededDragThreshold,
  isCopyrightFallbackAbort,
  isForeignTranslatedVietnamesePlayback,
  isInteractiveReaderTarget,
  isRemoteAudioBookSyncing,
  isStreamingDurationFinal,
  isTransientOnlineTtsPlaybackError,
  isUnresolvedChapterStartFallback,
  loadLearnedOnlineMsPerCharMap,
  resolveEffectiveOnlineTextLengthRatio,
  resolveNativeActivePlaybackSnapshot,
  resolveMonotonicOnlinePlaybackState,
  resolveOnlinePaceProfileKey,
  resolveOnlineSyncAction,
  saveLearnedOnlineMsPerCharMap,
  shouldAcceptReaderTap,
  shouldArmAutoLightsOutTimer,
  shouldPreservePrefetchedAudioOnPause,
  shouldReanchorOnlineInSameChunk,
  shouldRetryOnlinePrefetch,
  shouldSwitchOnlineTtsFallbackModel,
  shouldSyncOfflineAudioOnManualNavigation,
  sliceOnlineChunkForContinuation,
  updateOnlinePlaybackMsPerCharacter,
  type OnlineChunkProgressLock,
  type OnlineChunkSourceSpan,
  type SentenceSpan,
} from '../utils/readerViewHelpers';
import {
  DEFAULT_FOREIGN_VOICE_GENDER,
  FOREIGN_VOICE_OPTIONS,
  getForeignVoiceForGender,
  getTtsVoicePreset,
  suggestTtsVoicePreset,
  TTS_VOICE_PRESETS,
} from '../config/ttsVoicePresets';
import {
  detectLanguageFromText,
  getLanguageDisplayLabel,
  resolveEffectiveLanguageCode,
  type BookLanguageCode,
  type LanguageOverrideMode,
} from '../utils/languageDetection';
import {
  TTS_TRANSLATION_GENRES,
  analyzeBookTranslationProfile,
  buildDefaultTranslationProfile,
  formatProfileSummaryLine,
  getOrCreateTranslationProfile,
  getTranslationProfile,
  shouldTranslateForeignToVietnamese,
  translateCleanChunkForTts,
  updateTranslationProfile,
  type TranslationStyleProfile,
} from '../services/ttsTranslationService';
import type { EpubGenreId } from '../types';
import {
  buildOfflineQueueItems,
  formatOfflineChunkLabel,
  resolveOfflineChunkPauseMs,
  resolveOfflineQueueResumeState,
  selectLatestAudioResumePosition,
} from '../services/offlineAudioQueueHelpers';
import {
  analyzeAmbientContext,
  type AmbientContextDecision,
  type AmbientPlaybackPhase,
  type AmbientPresetId,
} from '../services/ambientContextAnalyzer';
import { ambientAudioService } from '../services/ambientAudioService';
import {
  DEFAULT_AMBIENT_VOLUME_PERCENT,
  LOCAL_AUDIO_ACCEPT_ATTR,
  MAX_AMBIENT_VOLUME_PERCENT,
  MIN_AMBIENT_VOLUME_PERCENT,
  extractFolderNameFromWebFiles,
  filterSupportedLocalAudioFiles,
  formatLocalMusicFolderLabel,
  normalizeAmbientVolumePercent,
} from '../services/localAmbientPlaylist';

interface ReaderViewProps {
  title: string;
  filePath: string;
  relativePath?: string;
  folderUri?: string;
  bookId?: string;
  initialBookProgress?: Partial<EbookRecord>;
  initialBookmarks?: EbookBookmark[];
  category?: string;
  onClose: () => void;
  onReaderOpened?: (openedAt: number) => Promise<void>;
  onAudioBookStatusChanged?: (ebookId: string, hasAudioBook: boolean) => Promise<void>;
  onEbookCompleted?: (ebookId: string, isCompleted: boolean, completedAt: number) => Promise<void>;
  onBookmarksChanged?: (ebookId: string, bookmarks: EbookBookmark[], updatedAt: number) => Promise<void>;
  onReaderPrefsChanged?: (prefs: SyncedReaderPrefs) => void;
  onTtsPrefsChanged?: () => void;
}

const READER_THEMES: Array<{ value: ReaderTheme; label: string }> = [
  { value: 'light', label: 'Sáng' },
  { value: 'sepia', label: 'Sepia' },
  { value: 'dark', label: 'Tối' },
];

type TtsPlayerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error' | 'finished';
type TtsVoiceRole = 'singleVoice' | 'narratorVoice' | 'character1Voice';

const PRESET_SHORT_LABELS: Record<string, string> = {
  literature: 'Tiểu thuyết',
  history_knowledge: 'Lịch sử · Tri thức',
  selfhelp_business: 'Kỹ năng · Kinh doanh',
  mystery_action: 'Trinh thám · Hành động',
  kids_light: 'Thiếu nhi · Tản văn',
};

function applyReaderVoicePreset(
  settings: ReaderTtsSettings,
  presetId: string,
  manuallySelected: boolean,
): ReaderTtsSettings {
  const preset = getTtsVoicePreset(presetId);
  return {
    ...settings,
    presetId: preset.id,
    presetManuallySelected: manuallySelected,
    stylePrompt: preset.stylePrompt,
    singleVoice: preset.singleVoice,
    narratorVoice: preset.narratorVoice,
    characterVoice: preset.characterVoices[0],
    character1Voice: preset.characterVoices[0],
    character2Voice: preset.characterVoices[1],
  };
}

interface PreparedReaderChunk extends ReaderTextChunk {
  unitId: string;
  sourceUnitId?: string;
  sourceSpans?: OnlineChunkSourceSpan[];
  isChapterEnd?: boolean;
  locator: string;
  progress: number;
  current?: number;
  total?: number;
  resumeOffset: number;
}

interface PreparedReaderUnit {
  source: ReaderTextUnit;
  lastSourceId: string;
  chunks: PreparedReaderChunk[];
  firstChunkIndex: number;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeoutId = 0;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = window.setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timeoutId));
}

function destroyReaderEngineSafely(engine: BookReaderEngine | null, reason: string): void {
  if (!engine) return;
  try {
    engine.destroy();
  } catch (error) {
    log.error(`[Reader] Không thể dọn trình đọc (${reason}):`, error);
  }
}

function createPlaybackUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `pb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function resolveOnlineInterChunkPauseMs(
  currentChunk: PreparedReaderChunk,
  nextChunk: PreparedReaderChunk | null | undefined,
  options?: { ambientBedEnabled?: boolean },
): number {
  if (!nextChunk) return 0;
  let basePauseMs = INTER_CHUNK_PAUSE_MS;
  if (currentChunk.isChapterEnd) {
    basePauseMs = CHAPTER_TRANSITION_PAUSE_MS;
  } else {
    const currentLastUnitId =
      currentChunk.sourceSpans?.[currentChunk.sourceSpans.length - 1]?.unitId ||
      currentChunk.sourceUnitId ||
      currentChunk.unitId;
    const nextFirstUnitId =
      nextChunk.sourceSpans?.[0]?.unitId ||
      nextChunk.sourceUnitId ||
      nextChunk.unitId;
    if (currentLastUnitId && nextFirstUnitId && currentLastUnitId !== nextFirstUnitId) {
      basePauseMs = CHAPTER_TRANSITION_PAUSE_MS;
    } else {
      const nextFirstLine = nextChunk.text.trimStart().split(/\r?\n/, 1)[0]?.trim() || '';
      if (nextFirstLine && isChapterHeadingLine(nextFirstLine)) {
        basePauseMs = CHAPTER_TRANSITION_PAUSE_MS;
      }
    }
  }
  return resolveInterChunkPauseMsForAmbient(basePauseMs, options?.ambientBedEnabled);
}

function waitForTransitionPauseMs(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  const clampedMs = Math.max(0, Math.round(ms));
  if (clampedMs <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, clampedMs);
    const onAbort = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export const ReaderView: React.FC<ReaderViewProps> = ({
  title,
  filePath,
  relativePath,
  folderUri,
  bookId,
  initialBookProgress,
  category,
  onClose,
  onReaderOpened,
  onAudioBookStatusChanged,
  onEbookCompleted,
  onReaderPrefsChanged,
  onTtsPrefsChanged,
}) => {
  const format = useMemo(() => getReaderFormat(filePath), [filePath]);
  const safeTitle = title || filePath.split('/').pop() || 'Ebook';
  const resolvedBookId = bookId || filePath;
  const isAudioBookFormat = format === 'epub' || format === 'pdf';
  const audioBookDir = useMemo(
    () => (isAudioBookFormat ? sanitizeAudioBookFolderName(safeTitle, resolvedBookId) : ''),
    [isAudioBookFormat, resolvedBookId, safeTitle],
  );
  const resolvedAudioBookDirRef = useRef<string>(audioBookDir);
  useEffect(() => {
    resolvedAudioBookDirRef.current = audioBookDir;
  }, [audioBookDir]);
  const legacyFileKey = useMemo(() => JSON.stringify([folderUri || '', filePath]), [folderUri, filePath]);
  const canonicalRelativePath = useMemo(() => {
    if (relativePath) return relativePath;
    const folderName = loadLocalEbookSelection().folderName;
    if (folderName && filePath.toLocaleLowerCase().startsWith(`${folderName.toLocaleLowerCase()}/`)) {
      return filePath.slice(folderName.length + 1);
    }
    return filePath;
  }, [filePath, relativePath]);
  const fileKey = useMemo(() => {
    const folderName = loadLocalEbookSelection().folderName;
    return buildCanonicalReaderProgressKey(canonicalRelativePath, folderName) || legacyFileKey;
  }, [canonicalRelativePath, legacyFileKey]);
  useEffect(() => {
    registerReaderProgressBinding(fileKey, {
      folderUri,
      relativePath: canonicalRelativePath,
      bookTitle: safeTitle,
    });
  }, [canonicalRelativePath, fileKey, folderUri, safeTitle]);
  const contentRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<BookReaderEngine | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const epubBufferRef = useRef<ArrayBuffer | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const userSyncTimerRef = useRef<number | null>(null);
  const programmaticNavDepthRef = useRef(0);
  const programmaticNavUntilRef = useRef(0);
  const uiTransitionSuppressSyncUntilRef = useRef(0);
  const controlsTransitionUntilRef = useRef(0);
  const lastUiLayoutTransitionAtRef = useRef(0);
  const contentGestureStartRef = useRef<{ x: number; y: number } | null>(null);
  const contentTapOriginRef = useRef<{ x: number; y: number } | null>(null);
  const pdfPinchStateRef = useRef<{
    initialDistance: number;
    initialZoom: number;
    lastRatio: number;
    startClientX: number;
    startClientY: number;
    lastMidX: number;
    lastMidY: number;
    anchor: { pageNumber: number; ratioX: number; ratioY: number } | null;
    slots: Array<{ el: HTMLElement; rect: DOMRect }>;
  } | null>(null);
  const pdfZoomRef = useRef(1);
  const suppressReaderClickUntilRef = useRef(0);
  const surfaceTapStartRef = useRef<{ x: number; y: number; at: number; moved: boolean } | null>(null);
  const lastTouchTapAtRef = useRef(0);
  const lastHandledReaderTapAtRef = useRef(0);
  const lastTouchShowControlsAtRef = useRef(0);
  const manualNavigationEpochRef = useRef(0);
  const pendingExplicitManualSyncEpochRef = useRef(-1);
  const latestLocationRef = useRef<ReaderLocation | null>(null);
  const userInteractedRef = useRef(false);
  const progressRestoreRef = useRef<Promise<void> | null>(null);
  const speechAbortRef = useRef<AbortController | null>(null);
  const speechAudioRef = useRef<HTMLAudioElement | null>(null);
  const speechStreamRef = useRef<WebPcmStreamHandle | null>(null);
  const speechAudioUrlRef = useRef<string | null>(null);
  const localMusicFilesRef = useRef<File[]>([]);
  const ambientFolderInputRef = useRef<HTMLInputElement | null>(null);
  const nativePlaybackIdRef = useRef<string | null>(null);
  const activeNativePlaybackRef = useRef<{
    playbackId: string;
    sawPlaying: boolean;
    isDispatching?: boolean;
    resolveEnded: () => void;
    preQueuedNextId?: string;
  } | null>(null);
  const activeOfflineQueueRef = useRef<{
    queueSessionId: string;
    resolveNeedChunk: (chunkIndex: number) => void;
    resolveFinished: (lastChunkIndex: number) => void;
    resolveStopped: () => void;
  } | null>(null);
  const lastNativeQueueSyncCountRef = useRef(-1);
  const playbackProgressSyncAtRef = useRef(0);
  const lastSyncedOffsetRef = useRef(-1);
  const lastSyncedSpineRef = useRef(-1);
  const lastProgressSaveAtRef = useRef(0);
  const currentChunkDownloadRef = useRef(false);
  const pauseAfterCurrentChunkDownloadRef = useRef(false);
  const allowTtsPrefetchRef = useRef(true);
  const toggleTtsPlaybackRef = useRef<() => Promise<void>>(async () => undefined);
  const moveTtsChunkRef = useRef<(direction: -1 | 1) => Promise<void>>(async () => undefined);
  const cancelTtsSessionRef = useRef<(clearCursor: boolean, status: TtsPlayerStatus, message: string) => void>(() => undefined);
  const syncAudioToReaderRef = useRef<
    (options?: { explicitManualNav?: boolean; epoch?: number }) => Promise<void>
  >(async () => undefined);
  const syncAudioRequestIdRef = useRef(0);
  const reconcileNativePlaybackOnResumeRef = useRef<() => Promise<void>>(async () => undefined);
  const applyNativeSnapshotOnPauseRef = useRef<
    (snap: BackgroundReaderPlaybackState | null) => Promise<void>
  >(async () => undefined);
  const ttsPositionRef = useRef<ReaderProgress['tts'] | null>(null);
  const ttsUnitsRef = useRef<PreparedReaderUnit[]>([]);
  const ttsCursorRef = useRef({ unitIndex: 0, chunkIndex: 0 });
  const onlinePositionSyncRevisionRef = useRef(0);
  const activeOnlinePositionKeyRef = useRef('');
  const onlineChunkProgressLockRef = useRef<OnlineChunkProgressLock | null>(null);
  const onlinePlaybackMsPerCharacterRef = useRef(75);
  const onlinePlaybackMsPerCharacterMapRef = useRef<Record<string, number>>(loadLearnedOnlineMsPerCharMap());
  const ttsNavigationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const activeOnlinePlaybackContextRef = useRef<{
    playbackId: string;
    chunk: PreparedReaderChunk;
    unit: PreparedReaderUnit;
    estimatedDurationSec: number;
    isCopyrightRewrite?: boolean;
    sentenceCheckpoints?: {
      sourceSpans: SentenceSpan[];
      spokenSpans?: SentenceSpan[];
    };
    completedPrefixDurationSec: number;
  } | null>(null);
  const offlineManifestRef = useRef<AudioBookManifest | null>(null);
  const offlineScriptsRef = useRef<string[] | null>(null);
  const offlineScriptsLoadingRef = useRef<Promise<string[]> | null>(null);
  const audioBookMountProbeSettledRef = useRef(false);
  const fastAudioBookLookupPromiseRef = useRef<Promise<AudioBookInspectionResult> | null>(null);
  const offlineChunkIndexRef = useRef(0);
  const pendingStartTimeSecRef = useRef(0);
  const pendingStartFractionRef = useRef(0);
  const savedAudioResumeRef = useRef<ReaderAudioResumePosition | null>(null);
  const allowSavedAudioResumeRef = useRef(false);
  const savedAudioResumeFromNativeRef = useRef(false);
  const syncedNativeResumeToEpubRef = useRef(false);
  const initialOpenScrollGuardUntilRef = useRef(0);
  const positionRestoreSettledRef = useRef(false);
  const ebookCompletedRef = useRef(false);
  const ebookCompletedAtRef = useRef<number | undefined>(undefined);
  const onEbookCompletedRef = useRef(onEbookCompleted);
  onEbookCompletedRef.current = onEbookCompleted;
  const onReaderOpenedRef = useRef(onReaderOpened);
  onReaderOpenedRef.current = onReaderOpened;
  const pausedAudioStaleRef = useRef(false);
  const lastAudioResumeAtRef = useRef(0);
  const manualActionInFlightRef = useRef(false);
  const manualActionDepthRef = useRef(0);
  const engineActionQueueRef = useRef<Promise<void>>(Promise.resolve());
  const userScrollSuppressFollowUntilRef = useRef(0);
  const preloadedOfflineChunkRef = useRef<{
    index: number;
    promise: Promise<{ blob: Blob; base64?: string; mimeType: string } | null>;
  } | null>(null);
  const playbackProgressRef = useRef<{ currentTime: number; duration: number; chunkIndex?: number } | null>(null);
  const ttsChunkProgressIdRef = useRef(0);
  const ttsChunkMsPerCharacterRef = useRef<number | null>(null);
  const lastTtsNativeProgressNotifyAtRef = useRef(0);
  const bookScrubCommitTimerRef = useRef<number | null>(null);
  const isScrubbingBookPointerRef = useRef(false);
  const bookScrubTargetRef = useRef<number | null>(null);
  const bookScrubCommitIdRef = useRef(0);
  const audioScrubCommitTimerRef = useRef<number | null>(null);
  const isScrubbingAudioPointerRef = useRef(false);
  const audioScrubTargetRef = useRef<number | null>(null);
  const audioScrubCommitIdRef = useRef(0);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const cachedEpubBlueprintRef = useRef<AudioBookBlueprint | null>(null);
  const epubBlueprintPromiseRef = useRef<Promise<AudioBookBlueprint | null> | null>(null);
  const chunkNavCoordinatorRef = useRef(createChunkNavigationCoordinator());
  const prefetchedAudioRef = useRef<{
    key: string;
    promise: Promise<OnlineTtsStreamResult>;
    resolved?: boolean;
    failed?: boolean;
    abortController?: AbortController;
    preAssignedPlaybackId?: string;
    webHandle?: WebPcmStreamHandle;
  } | null>(null);
  const lookaheadTranslationAbortRef = useRef<AbortController | null>(null);
  const lookaheadDialogueAbortRef = useRef<AbortController | null>(null);
  const prefetchRetryTimerRef = useRef<number | null>(null);
  const firstAudioLatencyByModeRef = useRef<{ single: number; dialogue: number }>({
    single: 8_000,
    dialogue: 14_000,
  });
  const activeOnlineModelIdRef = useRef<string>('');
  const activeChunkPlaybackRef = useRef<{
    currentTimeSec: number;
    durationSec: number;
    activePlaybackId?: string;
  }>({ currentTimeSec: 0, durationSec: 0 });
  const pendingAdjacentUnitRef = useRef<
    Map<string, Promise<{ unit: PreparedReaderUnit; index: number } | null>>
  >(new Map());
  const adjacentUnitAbortRef = useRef<AbortController | null>(null);
  const translatedTailByHashRef = useRef<Map<string, string>>(new Map());
  const ttsPlayerStatusRef = useRef<TtsPlayerStatus>('idle');
  const ttsPlayerMessageRef = useRef<string>('');
  const activePlaybackModeRef = useRef<'online' | 'offline' | null>(null);
  const [activePlaybackMode, setActivePlaybackMode] = useState<'online' | 'offline' | null>(null);
  const isNativeBackgroundAudio = useMemo(
    () => Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android',
    [],
  );
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadingMessage, setLoadingMessage] = useState('Đang mở ebook…');
  const [errorMessage, setErrorMessage] = useState('');
  const [location, setLocation] = useState<ReaderLocation>({
    locator: '',
    progress: 0,
  });
  const [scrubbingProgress, setScrubbingProgress] = useState<number | null>(null);
  const [contents, setContents] = useState<ReaderContentsItem[]>([]);
  const initialReaderPrefs = useMemo(() => loadLocalReaderPrefs(), []);
  const [theme, setTheme] = useState<ReaderTheme>(initialReaderPrefs.theme);
  const [fontSize, setFontSize] = useState(initialReaderPrefs.fontSize);
  const [pdfZoom, setPdfZoom] = useState(initialReaderPrefs.pdfZoom);
  pdfZoomRef.current = pdfZoom;
  const [screenDimmed, setScreenDimmed] = useState(false);
  const wasScreenDimmedRef = useRef(false);
  const lightsOutNativeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const autoLightsOutTimerRef = useRef<number | null>(null);
  const autoLightsOutArmedRef = useRef(false);
  const isAudioBookDownloadingRef = useRef(false);
  const lastAutoLightsOutActivityAtRef = useRef(0);
  const notifyAutoLightsOutUserActivityRef = useRef<(force?: boolean) => void>(() => {});
  const [activeOnlineTtsModel, setActiveOnlineTtsModel] = useState('');
  const [selectedTocLocator, setSelectedTocLocator] = useState('');
  const [contentsOpen, setContentsOpen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const controlsVisibleRef = useRef(true);
  controlsVisibleRef.current = controlsVisible;
  const [fullscreenPlayerMinimized, setFullscreenPlayerMinimized] = useState(false);
  const [fullscreenPlayerActivityTick, setFullscreenPlayerActivityTick] = useState(0);
  const [saveError, setSaveError] = useState('');
  const [retryIndex, setRetryIndex] = useState(0);
  const [ttsSettings, setTtsSettings] = useState<ReaderTtsSettings>(loadReaderTtsSettings);
  const ttsSettingsRef = useRef(ttsSettings);
  ttsSettingsRef.current = ttsSettings;
  const [detectedBookLanguage, setDetectedBookLanguage] = useState<BookLanguageCode>('vi');
  const detectedBookLanguageRef = useRef<BookLanguageCode>('vi');
  detectedBookLanguageRef.current = detectedBookLanguage;
  const bookOpeningSampleRef = useRef<string>('');
  const [translationProfile, setTranslationProfile] = useState<TranslationStyleProfile | null>(null);
  const translationProfileRef = useRef<TranslationStyleProfile | null>(null);
  translationProfileRef.current = translationProfile;
  const lastTranslatedTailRef = useRef<{ unitId: string; chunkIndex: number; tail: string } | null>(null);
  const [translationEditorOpen, setTranslationEditorOpen] = useState(false);
  const [translationDraftGenre, setTranslationDraftGenre] = useState<EpubGenreId>('van-hoc');
  const [translationDraftPronouns, setTranslationDraftPronouns] = useState('');
  const [translationDraftNotes, setTranslationDraftNotes] = useState('');
  const [isAnalyzingTranslationProfile, setIsAnalyzingTranslationProfile] = useState(false);
  const [translationProfileMessage, setTranslationProfileMessage] = useState('');
  const [translationProfileError, setTranslationProfileError] = useState('');
  const [draftTtsSettings, setDraftTtsSettings] = useState<ReaderTtsSettings>(loadReaderTtsSettings);
  const [ttsSettingsOpen, setTtsSettingsOpen] = useState(false);
  const [activeGenderTab, setActiveGenderTab] = useState<'all' | 'male' | 'female'>('all');
  const [manualVoiceLocked, setManualVoiceLocked] = useState(false);
  const [activeVoiceRole, setActiveVoiceRole] = useState<TtsVoiceRole>('narratorVoice');
  const voicePreviewActiveRef = useRef(false);
  const voicePreviewUsedInSettingsRef = useRef(false);
  const ttsSettingsOpenedDraftRef = useRef<ReaderTtsSettings | null>(null);
  const [isVoicePreviewing, setIsVoicePreviewing] = useState(false);
  const [ttsPlayerStatus, setTtsPlayerStatus] = useState<TtsPlayerStatus>('idle');
  const [ttsPlayerMessage, setTtsPlayerMessage] = useState('');
  const ambientContextHistoryRef = useRef<{
    preset?: AmbientPresetId;
    chunksSinceSwitch: number;
    lastDecision?: AmbientContextDecision;
    lastChunkSig?: string;
  }>({ chunksSinceSwitch: 0 });
  const activeAmbientChunkMetaRef = useRef<{
    text?: string;
    subtitle?: string;
    chunkIndex?: number;
    totalChunks?: number;
    isChapterEnd?: boolean;
    isChapterOpening?: boolean;
  }>({});
  const [ambientMusicNotice, setAmbientMusicNotice] = useState<{
    text: string;
    tone: 'ok' | 'warn';
  } | null>(null);
  const [ambientLocalTrackCount, setAmbientLocalTrackCount] = useState<number | undefined>(undefined);
  const [isPickingAmbientFolder, setIsPickingAmbientFolder] = useState(false);
  const [textReadingFallbackNotice, setTextReadingFallbackNotice] = useState<string | null>(null);
  const [ttsChunkLabel, setTtsChunkLabel] = useState('');
  const [ttsNextChunkProgress, setTtsNextChunkProgress] = useState<{
    label: string;
    percent: number;
  } | null>(null);
  const [playbackProgress, setPlaybackProgress] = useState<{
    currentTime: number;
    duration: number;
    chunkIndex?: number;
  } | null>(null);
  const [scrubbingAudioSec, setScrubbingAudioSec] = useState<number | null>(null);
  const [audioBookManifest, setAudioBookManifest] = useState<AudioBookManifest | null>(() =>
    isAudioBookFormat && audioBookDir
      ? readCachedAudioBookManifest(folderUri, audioBookDir)
      : null,
  );
  const [audioBookAvailability, setAudioBookAvailability] = useState<AudioBookAvailabilityStatus>(() => {
    if (!isAudioBookFormat || !audioBookDir) return 'none';
    return getAudioBookAvailability(readCachedAudioBookManifest(folderUri, audioBookDir));
  });
  const [audioBookSheetOpen, setAudioBookSheetOpen] = useState(false);
  const [sleepTimerModalOpen, setSleepTimerModalOpen] = useState(false);
  const [sleepTimerMinutes, setSleepTimerMinutes] = useState(DEFAULT_SLEEP_TIMER_MINUTES);
  const [sleepTimerState, setSleepTimerState] = useState<SleepTimerState>(getSleepTimerState);
  const handleSleepTimerExpireRef = useRef<() => Promise<void>>(async () => undefined);
  const isClosingReaderRef = useRef(false);
  const [audioBookDeleteConfirm, setAudioBookDeleteConfirm] = useState(false);
  const [remoteAudioBookOverwriteConfirm, setRemoteAudioBookOverwriteConfirm] = useState(false);
  const [isRecheckingRemoteAudioBook, setIsRecheckingRemoteAudioBook] = useState(false);
  const [remoteAudioBookRecheckHint, setRemoteAudioBookRecheckHint] = useState<string | null>(null);
  const [remoteAudioBookFallbackNotice, setRemoteAudioBookFallbackNotice] = useState<string | null>(null);
  const [downloadPrioritizeCurrent, setDownloadPrioritizeCurrent] = useState(true);
  const [audioBookPreview, setAudioBookPreview] = useState<AudioBookDownloadPreview>({
    status: 'idle',
    totalChunks: 0,
    startChunkIndex: 0,
    isEstimate: false,
  });
  const [audioBookCompressionMode, setAudioBookCompressionMode] = useState<AudioBookCompressionMode>(
    () => loadAudioBookCompressionMode(),
  );
  const [audioBookDownload, setAudioBookDownload] = useState<AudioBookDownloadProgressSnapshot>(() => {
    if (!isAudioBookFormat || !audioBookDir) {
      return {
        state: 'idle',
        completedChunks: 0,
        totalChunks: 0,
        percent: 0,
        avgChunkDurationMs: 0,
        estimatedRemainingMs: null,
        currentChunkIndex: 0,
        currentChunkPercent: 0,
        message: '',
        manifest: null,
      };
    }
    const cached = readCachedAudioBookManifest(folderUri, audioBookDir);
    if (!cached) {
      return {
        state: 'idle',
        completedChunks: 0,
        totalChunks: 0,
        percent: 0,
        avgChunkDurationMs: 0,
        estimatedRemainingMs: null,
        currentChunkIndex: 0,
        currentChunkPercent: 0,
        message: '',
        manifest: null,
      };
    }
    const availability = getAudioBookAvailability(cached);
    const completed = cached.completedChunks;
    const total = cached.totalChunks;
    return {
      state: availability === 'complete' ? 'completed' : availability === 'partial' ? 'paused' : 'idle',
      completedChunks: completed,
      totalChunks: total,
      percent: total > 0 ? Math.round((completed / total) * 100) : 0,
      avgChunkDurationMs: cached.avgChunkDurationMs,
      estimatedRemainingMs: availability === 'partial' ? estimateRemainingDownloadMs(cached) : null,
      currentChunkIndex: availability === 'partial' ? completed : 0,
      currentChunkPercent: 0,
      message: availability === 'complete'
        ? `Đã tải sẵn ${total} đoạn AudioBook offline.`
        : availability === 'partial'
          ? `Đã tải ${completed}/${total} đoạn.`
          : '',
      manifest: cached,
    };
  });
  useKeepScreenAwake(true);

  useEffect(() => {
    const canAdjustBrightness = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
    let cancelled = false;
    let settleTimer: number | null = null;
    let settleRafId: number | null = null;

    const triggerLayoutSettle = () => {
      if (cancelled) return;
      window.dispatchEvent(new Event('resize'));
      engineRef.current?.resize?.();
    };

    const enqueueNativeTransition = (task: () => Promise<void>) => {
      lightsOutNativeQueueRef.current = lightsOutNativeQueueRef.current
        .then(task, task)
        .catch(() => undefined);
    };

    const restoreNativeBars = async () => {
      try {
        await ScreenAwake.setBrightness({ brightness: -1 });
      } catch {}
      try {
        await ScreenAwake.setLightsOut({ enabled: false });
      } catch {}
      if (cancelled) return;
      try {
        await syncCurrentNativeSystemBars();
        await StatusBar.show();
      } catch {}
      if (cancelled) return;
      settleRafId = window.requestAnimationFrame(() => {
        triggerLayoutSettle();
        settleTimer = window.setTimeout(triggerLayoutSettle, 250);
      });
    };

    if (screenDimmed) {
      wasScreenDimmedRef.current = true;
      const prevHtmlBg = document.documentElement.style.backgroundColor;
      const prevBodyBg = document.body.style.backgroundColor;
      const themeMeta = document.querySelector('meta[name="theme-color"]');
      const prevThemeColor = themeMeta?.getAttribute('content') ?? null;
      document.documentElement.style.backgroundColor = '#000000';
      document.body.style.backgroundColor = '#000000';
      if (themeMeta) themeMeta.setAttribute('content', '#000000');

      if (canAdjustBrightness) {
        enqueueNativeTransition(async () => {
          if (cancelled) return;
          try {
            await ScreenAwake.setBrightness({ brightness: 0 });
          } catch {}
          if (cancelled) return;
          try {
            await ScreenAwake.setLightsOut({ enabled: true });
          } catch {
            if (!cancelled) {
              await StatusBar.setBackgroundColor({ color: '#000000' }).catch(() => undefined);
              await StatusBar.hide().catch(() => undefined);
            }
          }
        });
      }

      return () => {
        cancelled = true;
        document.documentElement.style.backgroundColor = prevHtmlBg;
        document.body.style.backgroundColor = prevBodyBg;
        if (themeMeta && prevThemeColor !== null) {
          themeMeta.setAttribute('content', prevThemeColor);
        }
      };
    }

    if (wasScreenDimmedRef.current) {
      wasScreenDimmedRef.current = false;
      if (canAdjustBrightness) {
        enqueueNativeTransition(restoreNativeBars);
      } else {
        settleRafId = window.requestAnimationFrame(triggerLayoutSettle);
      }
    }

    return () => {
      cancelled = true;
      if (settleRafId !== null) window.cancelAnimationFrame(settleRafId);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
  }, [screenDimmed]);

  useEffect(() => {
    if (!screenDimmed) return;
    return registerBackButtonHandler(() => {
      setScreenDimmed(false);
      return true;
    });
  }, [screenDimmed]);

  useEffect(() => {
    return () => {
      if (
        wasScreenDimmedRef.current &&
        Capacitor.isNativePlatform() &&
        Capacitor.getPlatform() === 'android'
      ) {
        wasScreenDimmedRef.current = false;
        void (async () => {
          try {
            await ScreenAwake.setBrightness({ brightness: -1 });
          } catch {}
          try {
            await ScreenAwake.setLightsOut({ enabled: false });
          } catch {}
          try {
            await syncCurrentNativeSystemBars();
            await StatusBar.show();
          } catch {}
        })();
      } else if (Capacitor.isNativePlatform()) {
        void syncCurrentNativeSystemBars();
      }
    };
  }, []);

  useEffect(() => {
    if (!Capacitor.isNativePlatform() || screenDimmed) return;
    if (theme === 'light') {
      void syncCurrentNativeSystemBars();
      return;
    }

    const isDarkTheme = theme === 'dark';
    const statusColor = isDarkTheme ? '#110F0D' : '#ECE0C6';
    const navColor = isDarkTheme ? '#110F0D' : '#F4ECD8';
    const lightBars = !isDarkTheme;

    if (Capacitor.getPlatform() === 'android') {
      const pluginWithBars = ScreenAwake as unknown as {
        setSystemBars?: (options: {
          statusBarColor?: string;
          navigationBarColor?: string;
          lightStatusBars?: boolean;
          lightNavigationBars?: boolean;
        }) => Promise<void>;
      };
      if (typeof pluginWithBars.setSystemBars === 'function') {
        void pluginWithBars
          .setSystemBars({
            statusBarColor: statusColor,
            navigationBarColor: navColor,
            lightStatusBars: lightBars,
            lightNavigationBars: lightBars,
          })
          .catch(() => undefined);
      }
    }

    void StatusBar.setBackgroundColor({ color: statusColor }).catch(() => undefined);
    void StatusBar.setStyle({ style: lightBars ? Style.Light : Style.Dark }).catch(() => undefined);
  }, [theme, screenDimmed]);

  const isOfflineManifestCompatible = (manifest: AudioBookManifest | null | undefined): boolean =>
    doesOfflineManifestMatchActiveLanguage(
      manifest,
      detectedBookLanguageRef.current,
      ttsSettingsRef.current.languageOverride,
    );

  const hasPlayableOfflineAudio = (manifest: AudioBookManifest | null | undefined): boolean =>
    Boolean(
      manifest?.chunks?.some((entry) => entry.status === 'done' && Boolean(entry.filePath)),
    );

  const isUsingOfflinePlayback = (manifest: AudioBookManifest | null | undefined): boolean => {
    if (!isAudioBookFormat || !manifest || !manifest.chunks.length) return false;
    if (!hasPlayableOfflineAudio(manifest)) return false;
    if (activePlaybackModeRef.current === 'offline') return true;
    if (activePlaybackModeRef.current === 'online') return false;
    return isOfflineManifestCompatible(manifest);
  };

  const getSafeOfflineScriptTextHint = (
    chunk: AudioBookChunkEntry | null | undefined,
    scriptText: string,
    fraction: number,
  ): string | undefined => {
    if (!scriptText) return undefined;
    // Translated or rewritten chunks store Vietnamese/paraphrased text in scripts.json;
    // skip textHint search against the original/foreign DOM and rely on mapped sourcePosition/charOffset.
    if (chunk?.translatedFromSource || chunk?.isCopyrightRewrite) {
      return undefined;
    }
    return extractChunkTextHintAtFraction(scriptText, fraction);
  };

  const seedDetectedBookLanguageFromManifest = (manifest: AudioBookManifest | null | undefined) => {
    if (!manifest) return;
    const manifestSource = manifest.sourceLanguage;
    if (manifestSource && manifestSource !== 'vi' && detectedBookLanguageRef.current === 'vi') {
      detectedBookLanguageRef.current = manifestSource;
      setDetectedBookLanguage(manifestSource);
      return;
    }
    const manifestVoiceLang = manifest.voiceConfig?.languageCode;
    if (
      manifestVoiceLang &&
      manifestVoiceLang !== 'vi' &&
      !bookOpeningSampleRef.current &&
      detectedBookLanguageRef.current === 'vi'
    ) {
      detectedBookLanguageRef.current = manifestVoiceLang;
      setDetectedBookLanguage(manifestVoiceLang);
    }
  };

  const isTranslatedForeignViPlaybackActive = isForeignTranslatedVietnamesePlayback({
    playbackMode: activePlaybackMode,
    detectedBookLanguage,
    languageOverride: ttsSettings.languageOverride,
    manifest: audioBookManifest,
  });

  const isAudioBookDownloadingForLightsOut =
    audioBookDownload.state === 'downloading' || audioBookDownload.state === 'preparing';
  isAudioBookDownloadingRef.current = isAudioBookDownloadingForLightsOut;

  const isAutoLightsOutArmed = shouldArmAutoLightsOutTimer({
    readerStatus: status,
    ttsPlayerStatus,
    isVoicePreviewActive: isVoicePreviewing,
    screenDimmed,
    isOverlayOpen:
      ttsSettingsOpen ||
      contentsOpen ||
      sleepTimerModalOpen ||
      audioBookDeleteConfirm ||
      (audioBookSheetOpen && !isAudioBookDownloadingForLightsOut),
    disableAutoLightsOut:
      ttsSettings.autoLightsOut === false ||
      (isTranslatedForeignViPlaybackActive && !isAudioBookDownloadingForLightsOut),
    isAudioBookDownloading: isAudioBookDownloadingForLightsOut,
  });
  autoLightsOutArmedRef.current = isAutoLightsOutArmed;

  useEffect(() => {
    const clearAutoDimTimer = () => {
      if (autoLightsOutTimerRef.current !== null) {
        window.clearTimeout(autoLightsOutTimerRef.current);
        autoLightsOutTimerRef.current = null;
      }
    };

    const scheduleAutoDim = (force = false) => {
      if (!autoLightsOutArmedRef.current) {
        clearAutoDimTimer();
        return;
      }
      const now = Date.now();
      if (!force && autoLightsOutTimerRef.current !== null && now - lastAutoLightsOutActivityAtRef.current < 250) {
        return;
      }
      lastAutoLightsOutActivityAtRef.current = now;
      clearAutoDimTimer();
      autoLightsOutTimerRef.current = window.setTimeout(() => {
        autoLightsOutTimerRef.current = null;
        if (
          !autoLightsOutArmedRef.current ||
          voicePreviewActiveRef.current ||
          (
            ttsPlayerStatusRef.current !== 'playing' &&
            ttsPlayerStatusRef.current !== 'loading' &&
            !isAudioBookDownloadingRef.current
          )
        ) {
          return;
        }
        setContentsOpen(false);
        setScreenDimmed(true);
      }, AUTO_LIGHTS_OUT_IDLE_MS);
    };

    notifyAutoLightsOutUserActivityRef.current = scheduleAutoDim;

    if (!isAutoLightsOutArmed) {
      clearAutoDimTimer();
      return () => {
        clearAutoDimTimer();
      };
    }

    scheduleAutoDim(true);
    const handleWindowActivity = () => {
      scheduleAutoDim(false);
    };
    window.addEventListener('pointerdown', handleWindowActivity, { capture: true, passive: true });
    window.addEventListener('touchstart', handleWindowActivity, { capture: true, passive: true });
    window.addEventListener('touchmove', handleWindowActivity, { capture: true, passive: true });
    window.addEventListener('wheel', handleWindowActivity, { capture: true, passive: true });
    window.addEventListener('keydown', handleWindowActivity, { capture: true, passive: true });

    return () => {
      clearAutoDimTimer();
      window.removeEventListener('pointerdown', handleWindowActivity, { capture: true });
      window.removeEventListener('touchstart', handleWindowActivity, { capture: true });
      window.removeEventListener('touchmove', handleWindowActivity, { capture: true });
      window.removeEventListener('wheel', handleWindowActivity, { capture: true });
      window.removeEventListener('keydown', handleWindowActivity, { capture: true });
    };
  }, [isAutoLightsOutArmed]);

  const isProgrammaticNavigationActive = () =>
    programmaticNavDepthRef.current > 0 || Date.now() < programmaticNavUntilRef.current;

  const isUiTransitionSyncSuppressed = () =>
    Date.now() < uiTransitionSuppressSyncUntilRef.current;

  const toggleOrSetControlsVisible = (
    next: boolean | ((visible: boolean) => boolean),
    tapSource?: 'touch' | 'click',
  ) => {
    const isActiveAudio =
      ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading';
    if (isActiveAudio && userSyncTimerRef.current !== null) {
      window.clearTimeout(userSyncTimerRef.current);
      userSyncTimerRef.current = null;
    }
    const now = Date.now();
    const nextVisible = typeof next === 'function' ? next(controlsVisibleRef.current) : next;
    if (!nextVisible) {
      setContentsOpen(false);
    } else if (tapSource === 'touch') {
      lastTouchShowControlsAtRef.current = now;
    }
    uiTransitionSuppressSyncUntilRef.current = now + 400;
    controlsTransitionUntilRef.current = now + 350;
    lastUiLayoutTransitionAtRef.current = now;
    controlsVisibleRef.current = nextVisible;
    setFullscreenPlayerMinimized(false);
    setFullscreenPlayerActivityTick((tick) => tick + 1);
    setControlsVisible(nextVisible);
  };

  useEffect(() => {
    if (controlsVisible || status !== 'ready') {
      setFullscreenPlayerMinimized(false);
      return;
    }
    if (fullscreenPlayerMinimized) {
      return;
    }
    const isPlayingOrLoading =
      ttsPlayerStatus === 'playing' || ttsPlayerStatus === 'loading';
    const minimizeDelayMs = isPlayingOrLoading ? 4500 : 6000;
    const timerId = window.setTimeout(() => {
      setFullscreenPlayerMinimized(true);
    }, minimizeDelayMs);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [
    controlsVisible,
    status,
    fullscreenPlayerMinimized,
    ttsPlayerStatus,
    fullscreenPlayerActivityTick,
  ]);

  useEffect(() => {
    if (!controlsVisible || !isAudioBookFormat || status !== 'ready') return;
    if (ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading') return;
    if (!isUsingOfflinePlayback(offlineManifestRef.current)) return;
    if (userSyncTimerRef.current !== null) return;
    userSyncTimerRef.current = window.setTimeout(() => {
      userSyncTimerRef.current = null;
      if (
        !manualActionInFlightRef.current &&
        ttsPlayerStatusRef.current !== 'playing' &&
        ttsPlayerStatusRef.current !== 'loading'
      ) {
        void syncAudioToReaderRef.current();
      }
    }, 120);
  }, [controlsVisible, format, status]);

  const runProgrammaticNavigation = async <T,>(fn: () => Promise<T>): Promise<T> => {
    programmaticNavDepthRef.current += 1;
    programmaticNavUntilRef.current = Date.now() + 3000;
    try {
      return await fn();
    } finally {
      programmaticNavDepthRef.current = Math.max(0, programmaticNavDepthRef.current - 1);
      programmaticNavUntilRef.current = Date.now() + 3000;
    }
  };

  const syncAmbientBed = (
    phase: AmbientPlaybackPhase,
    overrides?: {
      text?: string;
      subtitle?: string;
      chunkIndex?: number;
      totalChunks?: number;
      isChapterEnd?: boolean;
      isChapterOpening?: boolean;
      settingsOverride?: ReaderTtsSettings;
      forceReanalyze?: boolean;
    },
  ) => {
    if (overrides) {
      const nextMeta = { ...activeAmbientChunkMetaRef.current };
      if (overrides.text !== undefined) nextMeta.text = overrides.text;
      if (overrides.subtitle !== undefined) nextMeta.subtitle = overrides.subtitle;
      if (overrides.chunkIndex !== undefined) nextMeta.chunkIndex = overrides.chunkIndex;
      if (overrides.totalChunks !== undefined) nextMeta.totalChunks = overrides.totalChunks;
      if (overrides.isChapterEnd !== undefined) nextMeta.isChapterEnd = overrides.isChapterEnd;
      if (overrides.isChapterOpening !== undefined) nextMeta.isChapterOpening = overrides.isChapterOpening;
      activeAmbientChunkMetaRef.current = nextMeta;
    }

    const activeSettings = overrides?.settingsOverride || ttsSettingsRef.current;
    const enabled = activeSettings.ambientBedEnabled === true;
    const history = ambientContextHistoryRef.current;
    const meta = activeAmbientChunkMetaRef.current;
    const chunkSig = `${meta.chunkIndex ?? -1}:${meta.subtitle || ''}:${(meta.text || '').slice(0, 64)}`;

    let decision = history.lastDecision;
    const shouldAnalyze =
      !decision ||
      (enabled && (overrides?.forceReanalyze || chunkSig !== history.lastChunkSig));

    if (shouldAnalyze) {
      const effectiveVoice = activeSettings.mode === 'dialogue'
        ? activeSettings.narratorVoice
        : activeSettings.singleVoice;
      const isTranslatedForeign = shouldTranslateForeignToVietnamese(
        detectedBookLanguageRef.current,
        activeSettings.languageOverride,
      );
      decision = analyzeAmbientContext({
        category,
        title: title || filePath.split('/').pop() || '',
        presetId: activeSettings.presetId,
        mode: activeSettings.mode,
        voiceId: effectiveVoice,
        character1Voice: activeSettings.character1Voice,
        isTranslatedForeign,
        text: meta.text,
        subtitle: meta.subtitle,
        chunkIndex: meta.chunkIndex,
        totalChunks: meta.totalChunks,
        isChapterEnd: meta.isChapterEnd,
        isChapterOpening: meta.isChapterOpening,
        previousPreset: history.preset,
        chunksSinceSwitch: history.chunksSinceSwitch,
      });
      ambientContextHistoryRef.current = {
        preset: decision.preset,
        chunksSinceSwitch: decision.nextChunksSinceSwitch,
        lastDecision: decision,
        lastChunkSig: chunkSig,
      };
    }

    if (!decision) return;
    ambientAudioService.update({
      enabled,
      decision,
      playbackPhase: phase,
      musicSource: activeSettings.ambientMusicSource || 'synth',
      localFolderUri: activeSettings.ambientMusicFolderUri,
      localPlaylistFiles: localMusicFilesRef.current,
      volumePercent: normalizeAmbientVolumePercent(activeSettings.ambientVolumePercent),
    });
  };

  const updateTtsPlayerState = (nextStatus: TtsPlayerStatus, message: string) => {
    const previousStatus = ttsPlayerStatusRef.current;
    const previousMessage = ttsPlayerMessageRef.current;
    if (previousStatus === nextStatus && previousMessage === message) {
      return;
    }
    ttsPlayerStatusRef.current = nextStatus;
    ttsPlayerMessageRef.current = message;
    setTtsPlayerStatus(nextStatus);
    setTtsPlayerMessage(message);
    if (nextStatus === 'loading') {
      syncAmbientBed('loading');
    } else if (nextStatus === 'playing') {
      syncAmbientBed('playing');
    } else if (nextStatus === 'paused') {
      syncAmbientBed('paused');
    } else {
      syncAmbientBed('idle');
    }
    log.tts('player.state', {
      from: previousStatus,
      to: nextStatus,
      message,
      format,
      locator: latestLocationRef.current?.locator || undefined,
    });
  };

  const ensureOfflineScriptsLoaded = async (manifest: AudioBookManifest): Promise<string[] | null> => {
    if (offlineScriptsRef.current && offlineScriptsRef.current.length === manifest.chunks.length) {
      return offlineScriptsRef.current;
    }
    if (!offlineScriptsLoadingRef.current) {
      const sourceEpubBuffer = epubBufferRef.current;
      offlineScriptsLoadingRef.current = loadOrRebuildAudioBookScripts({
        folderUri,
        bookDir: manifest.bookDir,
        manifest,
        epubBuffer: sourceEpubBuffer,
        onSourceBufferReturned: (buffer) => {
          if (epubBufferRef.current === sourceEpubBuffer) {
            epubBufferRef.current = buffer;
          }
        },
      }).then((scripts) => {
        offlineScriptsRef.current = scripts;
        if (scripts && (ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading')) {
          const curIdx = offlineChunkIndexRef.current;
          const curChunk = offlineManifestRef.current?.chunks[curIdx];
          const curScript = scripts[curIdx] || '';
          if (curChunk && curScript) {
            syncAmbientBed(ttsPlayerStatusRef.current === 'playing' ? 'playing' : 'loading', {
              text: curScript,
              subtitle: curChunk.chapterTitle || ttsChunkLabel,
              chunkIndex: curChunk.index,
              totalChunks: manifest.totalChunks,
              isChapterEnd: curChunk.chapterTextLength > 0 && curChunk.charEnd >= curChunk.chapterTextLength,
              isChapterOpening: curChunk.charStart === 0,
              forceReanalyze: true,
            });
          }
        }
        return scripts;
      }).finally(() => {
        offlineScriptsLoadingRef.current = null;
      });
    }
    try {
      return await offlineScriptsLoadingRef.current;
    } catch {
      return offlineScriptsRef.current;
    }
  };

  const clearPrefetchedStream = () => {
    if (prefetchRetryTimerRef.current !== null) {
      window.clearTimeout(prefetchRetryTimerRef.current);
      prefetchRetryTimerRef.current = null;
    }
    const translationAbort = lookaheadTranslationAbortRef.current;
    lookaheadTranslationAbortRef.current = null;
    translationAbort?.abort();
    const dialogueAbort = lookaheadDialogueAbortRef.current;
    lookaheadDialogueAbortRef.current = null;
    dialogueAbort?.abort();
    const prefetched = prefetchedAudioRef.current;
    prefetchedAudioRef.current = null;
    setTtsNextChunkProgress(null);
    if (!prefetched) return;
    prefetched.abortController?.abort();
    prefetched.webHandle?.abort();
    if (isNativeBackgroundAudio && prefetched.preAssignedPlaybackId) {
      void BackgroundReaderAudio.cancelTtsStream({
        playbackId: prefetched.preAssignedPlaybackId,
      }).catch(() => undefined);
    }
  };

  const clearTtsAudio = () => {
    const activePlaybackId = nativePlaybackIdRef.current;
    if (isNativeBackgroundAudio && activePlaybackId) {
      void BackgroundReaderAudio.cancelTtsStream({ playbackId: activePlaybackId }).catch(() => undefined);
    }
    activeOnlinePlaybackContextRef.current = null;
    nativePlaybackIdRef.current = null;
    activeNativePlaybackRef.current = null;
    activeOfflineQueueRef.current = null;
    speechStreamRef.current?.abort();
    speechStreamRef.current = null;
    speechAudioRef.current?.pause();
    if (speechAudioRef.current) {
      speechAudioRef.current.removeAttribute('src');
      speechAudioRef.current.load();
    }
    speechAudioRef.current = null;
    if (speechAudioUrlRef.current) {
      URL.revokeObjectURL(speechAudioUrlRef.current);
      speechAudioUrlRef.current = null;
    }
  };

  const cancelTtsSession = (clearCursor: boolean, nextStatus: TtsPlayerStatus, message: string) => {
    chunkNavCoordinatorRef.current.invalidate();
    if (speechAbortRef.current || ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading') {
      log.tts('player.session.cancel', {
        clearCursor,
        status: nextStatus,
        format,
        locator: latestLocationRef.current?.locator || undefined,
      });
    }
    speechAbortRef.current?.abort();
    speechAbortRef.current = null;
    currentChunkDownloadRef.current = false;
    onlinePositionSyncRevisionRef.current += 1;
    activeOnlinePositionKeyRef.current = '';
    onlineChunkProgressLockRef.current = null;
    pauseAfterCurrentChunkDownloadRef.current = false;
    allowTtsPrefetchRef.current = false;
    pausedAudioStaleRef.current = false;
    preloadedOfflineChunkRef.current = null;
    clearTtsAudio();
    adjacentUnitAbortRef.current?.abort();
    adjacentUnitAbortRef.current = null;
    pendingAdjacentUnitRef.current.clear();
    if (isNativeBackgroundAudio) {
      void BackgroundReaderAudio.stopSession().catch(() => undefined);
    }
    ambientAudioService.stop();
    clearPrefetchedStream();
    if (clearCursor || nextStatus === 'idle' || nextStatus === 'finished' || nextStatus === 'error') {
      activePlaybackModeRef.current = null;
      setActivePlaybackMode(null);
    }
    if (clearCursor) {
      ttsPositionRef.current = null;
      ttsUnitsRef.current = [];
      ttsCursorRef.current = { unitIndex: 0, chunkIndex: 0 };
      lastSyncedOffsetRef.current = -1;
      playbackProgressRef.current = null;
      setPlaybackProgress(null);
      setTtsChunkLabel('');
      setActiveOnlineTtsModel('');
      activeOnlineModelIdRef.current = '';
    }
    ttsChunkProgressIdRef.current += 1;
    setTtsNextChunkProgress(null);
    updateTtsPlayerState(nextStatus, message);
  };

  const clearSavedAudioResume = () => {
    savedAudioResumeRef.current = null;
    allowSavedAudioResumeRef.current = false;
    savedAudioResumeFromNativeRef.current = false;
  };

  const clearPersistedNativeAudioPosition = (bookDirOverride?: string) => {
    const targetBookDir =
      bookDirOverride || offlineManifestRef.current?.bookDir || resolvedAudioBookDirRef.current || audioBookDir;
    if (isNativeBackgroundAudio && folderUri && targetBookDir) {
      void BackgroundReaderAudio.clearLastOfflinePosition({
        folderUri,
        bookDir: targetBookDir,
      }).catch(() => undefined);
    }
  };

  const buildCurrentAudioResumePosition = (
    overrideChunkIndex?: number,
  ): ReaderAudioResumePosition | undefined => {
    const manifest = offlineManifestRef.current;
    if (!isUsingOfflinePlayback(manifest) || !manifest) {
      return undefined;
    }
    const progressSnapshot = playbackProgressRef.current;
    const chunkIndex =
      typeof overrideChunkIndex === 'number' && Number.isFinite(overrideChunkIndex) && overrideChunkIndex >= 0
        ? Math.floor(overrideChunkIndex)
        : typeof progressSnapshot?.chunkIndex === 'number' &&
            Number.isFinite(progressSnapshot.chunkIndex) &&
            progressSnapshot.chunkIndex >= 0
          ? Math.floor(progressSnapshot.chunkIndex)
          : offlineChunkIndexRef.current;
    const chunk = manifest.chunks[chunkIndex];
    if (!chunk) return undefined;

    const rawDuration =
      (progressSnapshot?.chunkIndex === chunkIndex ? progressSnapshot.duration : 0) ||
      (chunk.durationMs > 0 ? chunk.durationMs / 1000 : 0);
    const rawTimeSec =
      progressSnapshot?.chunkIndex === chunkIndex
        ? progressSnapshot.currentTime
        : pendingStartTimeSecRef.current;
    if (!Number.isFinite(rawTimeSec) || rawTimeSec < 0) return undefined;
    const timeSec =
      rawDuration > 0 ? Math.min(rawDuration, Math.max(0, rawTimeSec)) : Math.max(0, rawTimeSec);
    return {
      chunkIndex,
      timeSec,
      ...(rawDuration > 0 ? { durationSec: rawDuration } : {}),
      updatedAt: Date.now(),
    };
  };

  const persistCurrentProgressImmediate = async (
    audioOverride?: ReaderAudioResumePosition | null,
    locationOverride?: ReaderLocation | null,
  ): Promise<void> => {
    const targetLocation = locationOverride ?? latestLocationRef.current;
    if (!targetLocation || !positionRestoreSettledRef.current) return;
    const audio = audioOverride !== undefined ? audioOverride : buildCurrentAudioResumePosition();
    const tts = ttsPositionRef.current;
    const now = Date.now();
    lastProgressSaveAtRef.current = now;
    recordLibraryTabInteraction('ebook', now);
    await saveReaderProgress({
      fileKey,
      format,
      locator: targetLocation.locator,
      progress: targetLocation.progress,
      updatedAt: now,
      ...(tts ? { tts } : {}),
      ...(audio !== undefined ? { audio } : {}),
      ...(ebookCompletedRef.current
        ? { isCompleted: true, completedAt: ebookCompletedAtRef.current ?? now }
        : {}),
    }, { immediate: true }).catch((error: unknown) => {
      log.warn('[ReaderProgress] Không thể lưu nhanh vị trí đọc/nghe:', error);
    });
  };

  const markEbookCompleted = () => {
    if (!isAudioBookFormat || ebookCompletedRef.current) return;
    const completedAt = Date.now();
    ebookCompletedRef.current = true;
    ebookCompletedAtRef.current = completedAt;
    if (latestLocationRef.current && positionRestoreSettledRef.current) {
      void persistCurrentProgressImmediate(undefined, latestLocationRef.current);
    }
    void onEbookCompletedRef.current?.(resolvedBookId, true, completedAt).catch((error: unknown) => {
      log.warn('[ReaderProgress] Không thể lưu trạng thái Hoàn thành vào JSON ebook:', error);
    });
  };

  const hydrateSavedAudioResume = (manifest: AudioBookManifest): boolean => {
    if (!isOfflineManifestCompatible(manifest)) return false;
    const saved = savedAudioResumeRef.current;
    if (!allowSavedAudioResumeRef.current || !saved) return false;
    const chunk = manifest.chunks[saved.chunkIndex];
    if (!chunk) {
      clearSavedAudioResume();
      return false;
    }
    const chunkDurSec = chunk.durationMs > 0
      ? chunk.durationMs / 1000
      : (saved.durationSec && saved.durationSec > 0 ? saved.durationSec : 0);
    const clampedSec = chunkDurSec > 1
      ? Math.min(Math.max(0, chunkDurSec - 0.5), Math.max(0, saved.timeSec))
      : Math.max(0, saved.timeSec);
    offlineChunkIndexRef.current = chunk.index;
    pendingStartTimeSecRef.current = clampedSec;
    pendingStartFractionRef.current = chunkDurSec > 0
      ? Math.min(0.96, clampedSec / chunkDurSec)
      : 0;
    const nextLabel = `Đoạn ${chunk.index + 1}/${manifest.totalChunks}${chunk.chapterTitle ? ` · ${chunk.chapterTitle}` : ''}`;
    setTtsChunkLabel(nextLabel);
    if (chunkDurSec > 0) {
      const restoredUi = {
        currentTime: clampedSec,
        duration: chunkDurSec,
        chunkIndex: chunk.index,
      };
      playbackProgressRef.current = restoredUi;
      setPlaybackProgress(restoredUi);
    }
    if (
      savedAudioResumeFromNativeRef.current &&
      !syncedNativeResumeToEpubRef.current &&
      positionRestoreSettledRef.current &&
      engineRef.current
    ) {
      syncedNativeResumeToEpubRef.current = true;
      initialOpenScrollGuardUntilRef.current = Math.max(
        initialOpenScrollGuardUntilRef.current,
        Date.now() + 2500,
      );
      void (async () => {
        try {
          await Promise.race([
            ensureOfflineScriptsLoaded(manifest),
            new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 1200)),
          ]).catch(() => null);
          const frac = chunkDurSec > 0 ? Math.min(0.96, Math.max(0, clampedSec / chunkDurSec)) : 0;
          const scriptText = offlineScriptsRef.current?.[chunk.index] || '';
          const sourcePosition = mapAudioBookChunkFractionToSource(
            chunk,
            frac,
            scriptText.length || undefined,
          );
          const textHint = getSafeOfflineScriptTextHint(chunk, scriptText, frac);
          await syncOfflineChunkToEpub(chunk, sourcePosition.charOffset, false, {
            textHint,
            onlyIfOutOfView: false,
            sourcePosition,
          });
          await persistCurrentProgressImmediate({
            chunkIndex: chunk.index,
            timeSec: clampedSec,
            ...(chunkDurSec > 0 ? { durationSec: chunkDurSec } : {}),
            updatedAt: Date.now(),
          });
          await Promise.all([
            flushPendingLibraryJsonProgressSync(folderUri),
            flushPendingFirestoreProgressSync(),
          ]);
        } catch {
          // Bỏ qua lỗi đồng bộ vị trí native khi mở lại
        }
      })();
    }
    return true;
  };

  const switchToTextReadingMode = (message: string, source: 'online' | 'audiobook') => {
    chunkNavCoordinatorRef.current.invalidate();
    cancelTtsSession(false, 'idle', message);
    if (downloadAbortRef.current) {
      downloadAbortRef.current.abort();
      downloadAbortRef.current = null;
    }
    if (isNativeBackgroundAudio) {
      void BackgroundReaderAudio.stopAudioBookDownloadNotification().catch(() => undefined);
    }
    setAudioBookSheetOpen(false);
    setTtsSettingsOpen(false);
    setTextReadingFallbackNotice(message);
    log.tts('player.copyright.text-fallback', {
      isCopyrightRetry: true,
      source,
      format,
      status: 400,
      abortReason: 'copyright_blocked',
      message,
    });
  };

  useEffect(() => {
    let cancelled = false;
    let cachedFileName: string | null = null;
    let engine: BookReaderEngine | null = null;
    let positionRestoreSettled = false;
    let pendingLocation: ReaderLocation | null = null;
    const attemptId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

    const reportSaveError = (error: unknown) => {
      log.error(`[Reader][${attemptId}] phase=progress.save event=failure`, error);
      setSaveError('Không lưu được vị trí đọc.');
    };

    const scheduleProgressSave = (nextLocation: ReaderLocation) => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        const startedAt = Date.now();
        recordLibraryTabInteraction('ebook', startedAt);
        const tts = ttsPositionRef.current;
        const audio = buildCurrentAudioResumePosition();
        void saveReaderProgress({
          fileKey,
          format,
          locator: nextLocation.locator,
          progress: nextLocation.progress,
          updatedAt: Date.now(),
          ...(tts ? { tts } : {}),
          ...(audio ? { audio } : {}),
          ...(ebookCompletedRef.current
            ? { isCompleted: true, completedAt: ebookCompletedAtRef.current }
            : {}),
        }).then(() => {
          const durationMs = Date.now() - startedAt;
          if (durationMs >= 1500) {
            log.debug(`[Reader][${attemptId}] phase=progress.save event=slow durationMs=${durationMs}`);
          }
        }).catch(reportSaveError);
      }, 250);
    };

    const persistLocation = (nextLocation: ReaderLocation) => {
      latestLocationRef.current = nextLocation;
      setLocation(nextLocation);
      setSaveError('');
      log.ttsDebug('reader.location.changed', {
        format,
        locator: nextLocation.locator,
        progress: nextLocation.progress,
        page: nextLocation.current,
        total: nextLocation.total,
        hasTtsCursor: Boolean(ttsPositionRef.current),
      });
      if (!positionRestoreSettled) {
        pendingLocation = nextLocation;
        return;
      }
      if (
        isAudioBookFormat &&
        isBookProgressCompleted(nextLocation.progress, nextLocation.current, nextLocation.total, {
          isLastContentPage: nextLocation.isLastContentPage,
        })
      ) {
        markEbookCompleted();
      }
      scheduleProgressSave(nextLocation);
      if (
        !isProgrammaticNavigationActive() &&
        !isUiTransitionSyncSuppressed() &&
        !manualActionInFlightRef.current &&
        !voicePreviewActiveRef.current &&
        (pendingExplicitManualSyncEpochRef.current !== manualNavigationEpochRef.current ||
          userSyncTimerRef.current === null) &&
        (ttsPlayerStatusRef.current === 'playing' ||
          ttsPlayerStatusRef.current === 'loading' ||
          ttsPlayerStatusRef.current === 'paused' ||
          isUsingOfflinePlayback(offlineManifestRef.current))
      ) {
        if (userSyncTimerRef.current !== null) window.clearTimeout(userSyncTimerRef.current);
        const scheduledEpoch = manualNavigationEpochRef.current;
        userSyncTimerRef.current = window.setTimeout(() => {
          userSyncTimerRef.current = null;
          if (
            scheduledEpoch === manualNavigationEpochRef.current &&
            !isProgrammaticNavigationActive() &&
            !isUiTransitionSyncSuppressed() &&
            !manualActionInFlightRef.current
          ) {
            void syncAudioToReaderRef.current({ epoch: scheduledEpoch });
          }
        }, 320);
      }
    };

    const handleReaderUserScrollActivity = (source: 'gesture' | 'scroll' | 'touch' = 'scroll') => {
      notifyAutoLightsOutUserActivityRef.current(false);
      if (source === 'touch') {
        return;
      }
      const now = Date.now();
      if (source === 'scroll' && now < initialOpenScrollGuardUntilRef.current) {
        return;
      }
      if (now < controlsTransitionUntilRef.current) {
        return;
      }
      if (source === 'gesture') {
        if (isUiTransitionSyncSuppressed()) {
          return;
        }
        uiTransitionSuppressSyncUntilRef.current = 0;
        initialOpenScrollGuardUntilRef.current = 0;
      } else if (isUiTransitionSyncSuppressed()) {
        return;
      }
      userInteractedRef.current = true;
      clearSavedAudioResume();
      if (ttsPlayerStatusRef.current !== 'playing' && ttsPlayerStatusRef.current !== 'loading') {
        clearPersistedNativeAudioPosition();
      }
      const gestureEpoch = ++manualNavigationEpochRef.current;
      pendingExplicitManualSyncEpochRef.current = -1;
      programmaticNavUntilRef.current = 0;
      userScrollSuppressFollowUntilRef.current = Date.now() + 1400;
      if (
        positionRestoreSettled &&
        !manualActionInFlightRef.current &&
        !voicePreviewActiveRef.current &&
        (ttsPlayerStatusRef.current === 'playing' ||
          ttsPlayerStatusRef.current === 'loading' ||
          ttsPlayerStatusRef.current === 'paused' ||
          isUsingOfflinePlayback(offlineManifestRef.current))
      ) {
        if (userSyncTimerRef.current !== null) window.clearTimeout(userSyncTimerRef.current);
        userSyncTimerRef.current = window.setTimeout(() => {
          userSyncTimerRef.current = null;
          if (
            gestureEpoch === manualNavigationEpochRef.current &&
            !isProgrammaticNavigationActive() &&
            !isUiTransitionSyncSuppressed() &&
            !manualActionInFlightRef.current
          ) {
            void syncAudioToReaderRef.current({ epoch: gestureEpoch });
          }
        }, 320);
      }
    };

    async function traceStage<T>(
      stage: string,
      operation: () => Promise<T>,
      timeoutMs: number,
      timeoutMessage: string,
    ): Promise<T> {
      const startedAt = Date.now();
      log.info(`[Reader][${attemptId}] phase=${stage} event=start`);
      try {
        const result = await withTimeout(operation(), timeoutMs, timeoutMessage);
        log.info(`[Reader][${attemptId}] phase=${stage} event=success durationMs=${Date.now() - startedAt}`);
        return result;
      } catch (error) {
        log.error(
          `[Reader][${attemptId}] phase=${stage} event=failure durationMs=${Date.now() - startedAt}`,
          error,
        );
        throw error;
      }
    }

    const updateLoadingStage = (message: string) => {
      setLoadingMessage(message);
      log.info(`[Reader][${attemptId}] stage="${message}" format=${format}`);
    };

    let activeFetchController: AbortController | null = null;

    const loadReader = async () => {
      positionRestoreSettledRef.current = false;
      initialOpenScrollGuardUntilRef.current = Date.now() + 8000;
      userInteractedRef.current = false;
      clearSavedAudioResume();
      syncedNativeResumeToEpubRef.current = false;
      ebookCompletedRef.current = false;
      ebookCompletedAtRef.current = undefined;
      progressRestoreRef.current = null;
      latestLocationRef.current = null;
      ttsPositionRef.current = null;
      ttsUnitsRef.current = [];
      audioBookMountProbeSettledRef.current = false;
      fastAudioBookLookupPromiseRef.current = null;
      setStatus('loading');
      setErrorMessage('');
      setContents([]);
      setContentsOpen(false);
      setSelectedTocLocator('');
      setDetectedBookLanguage('vi');
      detectedBookLanguageRef.current = 'vi';
      setLocation({ locator: '', progress: 0 });
      updateLoadingStage('Đang chuẩn bị mở ebook…');
      log.info(`[Reader][${attemptId}] event=open format=${format}`);

      try {
        if (format === 'unsupported') {
          throw new Error('Định dạng ebook này chưa được hỗ trợ.');
        }
        if (Capacitor.getPlatform() !== 'android') {
          throw new Error('Trình đọc tệp cục bộ hiện khả dụng trong ứng dụng Android.');
        }
        if (!folderUri) {
          throw new Error('Chưa có quyền truy cập thư mục ebook. Hãy chọn lại thư mục trong Cài đặt.');
        }

        const earlyCachedManifest =
          isAudioBookFormat && audioBookDir
            ? (offlineManifestRef.current || readCachedAudioBookManifest(folderUri, audioBookDir))
            : null;
        if (earlyCachedManifest && !cancelled) {
          seedDetectedBookLanguageFromManifest(earlyCachedManifest);
          resolvedAudioBookDirRef.current = earlyCachedManifest.bookDir || audioBookDir;
          offlineManifestRef.current = earlyCachedManifest;
          setAudioBookManifest(earlyCachedManifest);
          const cachedAvailability = getAudioBookAvailability(earlyCachedManifest);
          setAudioBookAvailability(cachedAvailability);
          setAudioBookDownload({
            state: cachedAvailability === 'complete'
              ? 'completed'
              : cachedAvailability === 'partial'
                ? 'paused'
                : 'idle',
            completedChunks: earlyCachedManifest.completedChunks,
            totalChunks: earlyCachedManifest.totalChunks,
            percent: earlyCachedManifest.totalChunks > 0
              ? Math.round((earlyCachedManifest.completedChunks / earlyCachedManifest.totalChunks) * 100)
              : 0,
            avgChunkDurationMs: earlyCachedManifest.avgChunkDurationMs,
            estimatedRemainingMs: cachedAvailability === 'partial'
              ? estimateRemainingDownloadMs(earlyCachedManifest)
              : null,
            currentChunkIndex: cachedAvailability === 'partial'
              ? earlyCachedManifest.completedChunks
              : 0,
            currentChunkPercent: 0,
            message: cachedAvailability === 'complete'
              ? `Đã tải sẵn ${earlyCachedManifest.totalChunks} đoạn AudioBook offline.`
              : cachedAvailability === 'partial'
                ? `Đã tải ${earlyCachedManifest.completedChunks}/${earlyCachedManifest.totalChunks} đoạn.`
                : '',
            manifest: earlyCachedManifest,
          });
          if (cachedAvailability === 'complete') {
            void onAudioBookStatusChanged?.(resolvedBookId, true).catch((error: unknown) => {
              log.warn('[AudioBook] Không thể lưu trạng thái hoàn tất vào thư viện ebook:', error);
            });
          }
        }
        const earlyLookupTarget =
          isAudioBookFormat && audioBookDir
            ? {
                bookId: resolvedBookId,
                bookTitle: safeTitle,
                filePath,
                expectedBookDir: earlyCachedManifest?.bookDir || audioBookDir,
              }
            : null;
        const earlyFastLookupPromise = earlyLookupTarget
          ? resolveAudioBookPackage(
              folderUri,
              earlyLookupTarget,
              undefined,
              false,
              false,
            )
          : null;
        if (earlyFastLookupPromise) {
          fastAudioBookLookupPromiseRef.current = earlyFastLookupPromise;
          void earlyFastLookupPromise.then((fastInspection) => {
            if (cancelled || !fastInspection.manifest) return;
            seedDetectedBookLanguageFromManifest(fastInspection.manifest);
            resolvedAudioBookDirRef.current = fastInspection.bookDir;
            offlineManifestRef.current = fastInspection.manifest;
            setAudioBookManifest(fastInspection.manifest);
            setAudioBookAvailability(fastInspection.status);
            setAudioBookDownload({
              state: fastInspection.status === 'complete'
                ? 'completed'
                : fastInspection.status === 'partial'
                  ? 'paused'
                  : 'idle',
              completedChunks: fastInspection.manifest.completedChunks,
              totalChunks: fastInspection.manifest.totalChunks,
              percent: fastInspection.manifest.totalChunks > 0
                ? Math.round((fastInspection.manifest.completedChunks / fastInspection.manifest.totalChunks) * 100)
                : 0,
              avgChunkDurationMs: fastInspection.manifest.avgChunkDurationMs,
              estimatedRemainingMs: fastInspection.status === 'partial'
                ? estimateRemainingDownloadMs(fastInspection.manifest)
                : null,
              currentChunkIndex: fastInspection.manifest.completedChunks,
              currentChunkPercent: 0,
              message: fastInspection.status === 'complete'
                ? `Đã tải sẵn ${fastInspection.manifest.totalChunks} đoạn AudioBook offline.`
                : fastInspection.status === 'partial'
                  ? `Đã tải ${fastInspection.manifest.completedChunks}/${fastInspection.manifest.totalChunks} đoạn.`
                  : '',
              manifest: fastInspection.manifest,
            });
            if (fastInspection.status === 'complete') {
              updateTtsPlayerState('idle', 'Sẵn sàng nghe AudioBook offline (không cần mạng).');
              void onAudioBookStatusChanged?.(resolvedBookId, true).catch((error: unknown) => {
                log.warn('[AudioBook] Không thể lưu trạng thái hoàn tất vào thư viện ebook:', error);
              });
            }
          }).catch(() => undefined);
        }

        const progressPromise = traceStage(
          'progress.load',
          () => loadReaderProgress(fileKey, legacyFileKey),
          10000,
          'Quá thời gian đọc vị trí đã lưu.',
        ).catch((error: unknown) => {
          log.warn(`[Reader][${attemptId}] phase=progress.load fallback=first-page`, error);
          if (!cancelled) setSaveError('Không tải được vị trí cũ; tiếp tục từ đầu.');
          return null;
        });

        const firestoreProgressPromise =
          format === 'epub' || format === 'pdf'
            ? fetchSingleEbookProgress(canonicalRelativePath).catch(() => null)
            : Promise.resolve(null);

        const initialNativeBookDir =
          readAudioBookDirAlias(folderUri, audioBookDir) ||
          earlyCachedManifest?.bookDir ||
          resolvedAudioBookDirRef.current ||
          audioBookDir;
        const nativeAudioPromise =
          isNativeBackgroundAudio && isAudioBookFormat && folderUri && initialNativeBookDir
            ? BackgroundReaderAudio.getLastOfflinePosition({
                folderUri,
                bookDir: initialNativeBookDir,
              }).catch(() => null)
            : Promise.resolve(null);

        const locationsPromise = format === 'epub'
          ? loadEpubLocationsCache(fileKey, legacyFileKey).catch(() => null)
          : Promise.resolve(null);

        updateLoadingStage('Đang mở tệp từ thư mục…');
        const cachePromise = Promise.resolve().then(() => EbookFolderPicker.cacheEbook({
          uri: folderUri,
          relativePath: filePath,
        }));
        const cacheResult = await traceStage(
          'file.copy',
          () => cachePromise,
          90000,
          'Quá thời gian đọc tệp từ thư mục. Hãy kiểm tra quyền truy cập và thử lại.',
        ).catch((error: unknown) => {
          void cachePromise
            .then((result) => EbookFolderPicker.deleteCachedEbook({ fileName: result.fileName }))
            .catch((cleanupError: unknown) => {
              log.error('[Reader] Không thể dọn tệp ebook tạm sau timeout:', cleanupError);
            });
          throw error;
        });
        cachedFileName = cacheResult.fileName;
        if (cancelled) {
          await EbookFolderPicker.deleteCachedEbook({ fileName: cachedFileName })
            .catch((error: unknown) => {
              log.error('[Reader] Không thể dọn tệp ebook tạm:', error);
            });
          cachedFileName = null;
          return;
        }

        updateLoadingStage('Đang nạp dữ liệu sách…');
        const resolvedFileUri = cacheResult.cacheUri || (
          await traceStage(
            'cache.uri',
            () => Filesystem.getUri({
              path: cacheResult.fileName,
              directory: Directory.Cache,
            }),
            15000,
            'Quá thời gian truy cập tệp tạm trên thiết bị.',
          )
        ).uri;
        const controller = new AbortController();
        activeFetchController = controller;
        let response: Response;
        let source: ArrayBuffer;
        try {
          response = await traceStage(
            'file.fetch',
            () => fetch(Capacitor.convertFileSrc(resolvedFileUri), { signal: controller.signal }),
            90000,
            'Quá thời gian nạp tệp ebook cục bộ.',
          );
          if (!response.ok) {
            throw new Error(`Không thể đọc tệp tạm (${response.status}).`);
          }
          source = await traceStage(
            'file.read',
            () => response.arrayBuffer(),
            90000,
            'Quá thời gian đọc dữ liệu ebook.',
          );
          log.info(`[Reader][${attemptId}] phase=file.read bytes=${source.byteLength}`);
        } finally {
          controller.abort();
          if (activeFetchController === controller) {
            activeFetchController = null;
          }
        }
        if (cancelled) return;
        epubBufferRef.current = isAudioBookFormat ? source : null;

        const [savedProgress, cachedLocationsEntry, nativeAudioPosition, remoteFirestoreProgress] = await Promise.all([
          progressPromise,
          locationsPromise,
          nativeAudioPromise,
          firestoreProgressPromise,
        ]);
        if (cancelled) return;

        const resolvedPosition =
          format === 'epub' || format === 'pdf'
            ? pickLatestReaderProgress({
                format,
                indexedDb: savedProgress,
                libraryBook: initialBookProgress as EbookRecord | undefined,
                firestoreDoc: remoteFirestoreProgress,
              })
            : null;
        const effectiveSavedProgress: ReaderProgress | null = resolvedPosition
          ? {
              fileKey,
              format,
              locator: resolvedPosition.locator,
              progress: resolvedPosition.progress,
              updatedAt: resolvedPosition.updatedAt,
              ...(resolvedPosition.lastOpenedAt !== undefined ? { lastOpenedAt: resolvedPosition.lastOpenedAt } : {}),
              ...(resolvedPosition.tts ? { tts: resolvedPosition.tts } : {}),
              ...(resolvedPosition.audio !== undefined ? { audio: resolvedPosition.audio } : {}),
              ...(resolvedPosition.isCompleted !== undefined ? { isCompleted: resolvedPosition.isCompleted } : {}),
              ...(resolvedPosition.completedAt !== undefined ? { completedAt: resolvedPosition.completedAt } : {}),
            }
          : savedProgress;

        if (
          resolvedPosition &&
          resolvedPosition.source !== 'indexeddb' &&
          effectiveSavedProgress &&
          (format === 'epub' || format === 'pdf') &&
          effectiveSavedProgress.updatedAt > (savedProgress?.updatedAt || 0)
        ) {
          void saveReaderProgress(effectiveSavedProgress, {
            skipCloud: resolvedPosition.source === 'firestore',
          }).catch(() => undefined);
        }

        const initialLocator = effectiveSavedProgress?.format === format && effectiveSavedProgress.locator
          ? effectiveSavedProgress.locator
          : null;
        if (initialLocator && effectiveSavedProgress) {
          ttsPositionRef.current =
            effectiveSavedProgress.tts?.locator === effectiveSavedProgress.locator
              ? effectiveSavedProgress.tts
              : null;
        }
        ebookCompletedRef.current = Boolean(effectiveSavedProgress?.isCompleted);
        ebookCompletedAtRef.current =
          typeof effectiveSavedProgress?.completedAt === 'number' && Number.isFinite(effectiveSavedProgress.completedAt)
            ? effectiveSavedProgress.completedAt
            : undefined;
        if (isAudioBookFormat) {
          const resolvedResume = selectLatestAudioResumePosition({
            indexedDbAudio: effectiveSavedProgress?.format === format ? effectiveSavedProgress.audio : null,
            nativePosition: nativeAudioPosition,
            isCompleted: ebookCompletedRef.current,
            completedAt: ebookCompletedAtRef.current,
          });
          if (resolvedResume.resume) {
            savedAudioResumeRef.current = resolvedResume.resume;
            allowSavedAudioResumeRef.current = true;
            savedAudioResumeFromNativeRef.current = resolvedResume.source === 'native';
            offlineChunkIndexRef.current = resolvedResume.resume.chunkIndex;
            pendingStartTimeSecRef.current = resolvedResume.resume.timeSec;
            pendingStartFractionRef.current =
              resolvedResume.resume.durationSec && resolvedResume.resume.durationSec > 0
                ? Math.min(0.96, resolvedResume.resume.timeSec / resolvedResume.resume.durationSec)
                : 0;
          }
        }
        const expectedSizeBytes = cacheResult.sizeBytes ?? source.byteLength;
        const matchedLocationsJson = format === 'epub' &&
          doesLocationsCacheMatchFile(cachedLocationsEntry, expectedSizeBytes, cacheResult.lastModified)
          ? cachedLocationsEntry!.locationsJson
          : null;

        updateLoadingStage(initialLocator ? 'Đang mở trang đang đọc…' : 'Đang mở nội dung sách…');
        const contentElement = contentRef.current;
        const canvas = canvasRef.current;
        if (cancelled) return;
        if (!contentElement || !canvas) {
          throw new Error('Không khởi tạo được vùng hiển thị ebook.');
        }

        const activeEngine = createBookReaderEngine(
          format,
          contentElement,
          canvas,
          persistLocation,
          (action: ReaderTapAction, tapSource: 'touch' | 'click' = 'click') => {
            const now = Date.now();
            if (
              !shouldAcceptReaderTap({
                now,
                suppressUntil: suppressReaderClickUntilRef.current,
                lastTapAt: lastHandledReaderTapAtRef.current,
                lastTouchTapAt: lastTouchTapAtRef.current,
                isSyntheticClick: tapSource === 'click',
              })
            ) {
              return;
            }
            lastHandledReaderTapAtRef.current = now;
            if (tapSource === 'touch') {
              lastTouchTapAtRef.current = now;
            }
            log.tts('reader.tap-navigation', { format, action });
            if (action === 'toggle-controls') {
              toggleOrSetControlsVisible((visible) => !visible, tapSource);
              return;
            }
            void runEngineAction((currentEngine) =>
              action === 'previous' ? currentEngine.previous() : currentEngine.next(),
            );
          },
          handleReaderUserScrollActivity,
        );
        engine = activeEngine;
        engineRef.current = activeEngine;
        await traceStage(
          'engine.open',
          () => activeEngine.open(source, initialLocator, {
            theme,
            ...(format === 'epub' ? { fontSize } : {}),
            cachedLocations: matchedLocationsJson,
            ...(format === 'pdf' ? { preserveSourceBuffer: isAudioBookFormat } : {}),
            onLocationsGenerated: (locationsJson) => {
              void saveEpubLocationsCache({
                fileKey,
                locationsJson,
                sizeBytes: expectedSizeBytes,
                ...(cacheResult.lastModified ? { lastModified: cacheResult.lastModified } : {}),
                updatedAt: Date.now(),
              });
            },
            ...(format === 'pdf'
              ? {
                  pdfOcrContext: {
                    folderUri,
                    bookDir: readAudioBookDirAlias(folderUri, audioBookDir) || earlyCachedManifest?.bookDir || audioBookDir,
                    onStatus: (message: string) => {
                      if (!cancelled && speechAbortRef.current && !speechAbortRef.current.signal.aborted) {
                        updateTtsPlayerState('loading', message);
                      }
                    },
                  },
                }
              : {}),
          }),
          90000,
          'Quá thời gian phân tích ebook. Tệp có thể bị lỗi hoặc quá lớn.',
        );
        if (cancelled) return;

        positionRestoreSettled = true;
        positionRestoreSettledRef.current = true;
        if (pendingLocation) {
          const restoredProgress =
            !matchedLocationsJson &&
            initialLocator &&
            effectiveSavedProgress &&
            Number.isFinite(effectiveSavedProgress.progress) &&
            effectiveSavedProgress.progress > 0 &&
            pendingLocation.progress === 0
              ? Math.min(1, Math.max(0, effectiveSavedProgress.progress))
              : pendingLocation.progress;
          const settledLocation: ReaderLocation = {
            ...pendingLocation,
            progress: restoredProgress,
          };
          pendingLocation = null;
          latestLocationRef.current = settledLocation;
          setLocation(settledLocation);
        } else if (initialLocator && effectiveSavedProgress) {
          const fallbackLocation: ReaderLocation = {
            locator: initialLocator,
            progress: Number.isFinite(effectiveSavedProgress.progress)
              ? Math.min(1, Math.max(0, effectiveSavedProgress.progress))
              : 0,
          };
          latestLocationRef.current = fallbackLocation;
          setLocation(fallbackLocation);
        }

        if (initialLocator && effectiveSavedProgress) {
          log.tts('reader.progress.restored', {
            format,
            locator: initialLocator,
            progress: latestLocationRef.current?.progress ?? effectiveSavedProgress.progress,
            source: resolvedPosition?.source || 'indexeddb',
            hasTtsCursor: Boolean(ttsPositionRef.current),
            ttsOffset: ttsPositionRef.current?.offset,
            singlePass: true,
            usedLocationsCache: Boolean(matchedLocationsJson),
          });
        }

        setContents(activeEngine.getContents());
        initialOpenScrollGuardUntilRef.current = Date.now() + 2500;
        setStatus('ready');
        window.requestAnimationFrame(() => {
          if (cancelled || engineRef.current !== activeEngine) return;
          activeEngine.refreshViewport?.();
          window.requestAnimationFrame(() => {
            if (!cancelled && engineRef.current === activeEngine) {
              activeEngine.refreshViewport?.();
            }
          });
        });
        log.info(`[Reader][${attemptId}] event=ready format=${format}`);

        void (activeEngine.getSampleText ? activeEngine.getSampleText() : Promise.resolve(''))
          .then((sampleText) => {
            if (cancelled) return;
            const trimmedSample = sampleText.trim();
            if (trimmedSample.length > 0) {
              bookOpeningSampleRef.current = trimmedSample.slice(0, 4000);
            }
            const detected = trimmedSample.length >= 40
              ? detectLanguageFromText(trimmedSample)
              : detectLanguageFromText(trimmedSample || safeTitle);
            detectedBookLanguageRef.current = detected;
            setDetectedBookLanguage(detected);
            if (detected !== 'vi') {
              void getTranslationProfile(resolvedBookId).then((saved) => {
                if (cancelled || !saved) return;
                translationProfileRef.current = saved;
                setTranslationProfile(saved);
              });
            }
          })
          .catch(() => {
            if (cancelled) return;
            const fallbackDetected = detectLanguageFromText(safeTitle);
            detectedBookLanguageRef.current = fallbackDetected;
            setDetectedBookLanguage(fallbackDetected);
          });

        const openedAt = Date.now();
        recordLibraryTabInteraction('ebook', openedAt);
        void recordReaderOpened(fileKey, format, openedAt).catch((error: unknown) => {
          log.error('[ReaderProgress] Không thể cập nhật thời gian mở sách:', error);
          if (!cancelled) setSaveError('Không lưu được thời gian mở sách.');
        });
        if (isAudioBookFormat && onReaderOpenedRef.current) {
          void onReaderOpenedRef.current(openedAt).catch((error: unknown) => {
            log.error('[ReaderProgress] Không thể lưu thời gian mở ebook vào JSON:', error);
            if (!cancelled) setSaveError('Không lưu được nhật ký mở ebook vào file JSON.');
          });
        }

        if (isAudioBookFormat && audioBookDir) {
          let cachedManifest =
            offlineManifestRef.current ||
            earlyCachedManifest;
          if (!cachedManifest && savedAudioResumeFromNativeRef.current && earlyFastLookupPromise) {
            const quickLookup = await Promise.race<AudioBookInspectionResult | null>([
              earlyFastLookupPromise.catch(() => null),
              new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 1200)),
            ]);
            if (!cancelled && quickLookup?.manifest) {
              cachedManifest = quickLookup.manifest;
              offlineManifestRef.current = quickLookup.manifest;
              resolvedAudioBookDirRef.current = quickLookup.bookDir;
            }
          }
          if (!cancelled && cachedManifest) {
            hydrateSavedAudioResume(cachedManifest);
          }
          const lookupTarget = earlyLookupTarget || {
            bookId: resolvedBookId,
            bookTitle: safeTitle,
            filePath,
            expectedBookDir: audioBookDir,
          };
          const fastLookupPromise = earlyFastLookupPromise || resolveAudioBookPackage(
            folderUri,
            lookupTarget,
            undefined,
            false,
            false,
          );
          fastAudioBookLookupPromiseRef.current = fastLookupPromise;
          void fastLookupPromise.then(async (fastInspection) => {
            if (fastAudioBookLookupPromiseRef.current === fastLookupPromise) {
              fastAudioBookLookupPromiseRef.current = null;
            }
            if (cancelled) return;
            const activeDir = fastInspection.manifest ? fastInspection.bookDir : audioBookDir;
            if (fastInspection.manifest) {
              seedDetectedBookLanguageFromManifest(fastInspection.manifest);
              resolvedAudioBookDirRef.current = fastInspection.bookDir;
              offlineManifestRef.current = fastInspection.manifest;
              setAudioBookManifest(fastInspection.manifest);
              setAudioBookAvailability(fastInspection.status);
              setAudioBookDownload({
                state: fastInspection.status === 'complete'
                  ? 'completed'
                  : fastInspection.status === 'partial'
                    ? 'paused'
                    : 'idle',
                completedChunks: fastInspection.manifest.completedChunks,
                totalChunks: fastInspection.manifest.totalChunks,
                percent: fastInspection.manifest.totalChunks > 0
                  ? Math.round((fastInspection.manifest.completedChunks / fastInspection.manifest.totalChunks) * 100)
                  : 0,
                avgChunkDurationMs: fastInspection.manifest.avgChunkDurationMs,
                estimatedRemainingMs: fastInspection.status === 'partial'
                  ? estimateRemainingDownloadMs(fastInspection.manifest)
                  : null,
                currentChunkIndex: fastInspection.manifest.completedChunks,
                currentChunkPercent: 0,
                message: fastInspection.status === 'complete'
                  ? `Đã tải sẵn ${fastInspection.manifest.totalChunks} đoạn AudioBook offline.`
                  : fastInspection.status === 'partial'
                    ? `Đã tải ${fastInspection.manifest.completedChunks}/${fastInspection.manifest.totalChunks} đoạn.`
                    : '',
                manifest: fastInspection.manifest,
              });
              if (fastInspection.status === 'complete') {
                if (isOfflineManifestCompatible(fastInspection.manifest)) {
                  updateTtsPlayerState('idle', 'Sẵn sàng nghe AudioBook offline (không cần mạng).');
                }
                void onAudioBookStatusChanged?.(resolvedBookId, true).catch((error: unknown) => {
                  log.warn('[AudioBook] Không thể lưu trạng thái hoàn tất vào thư viện ebook:', error);
                });
              }
            }
            const resolvedDir = fastInspection.manifest ? fastInspection.bookDir : audioBookDir;
            const lookupExtraNative =
              isNativeBackgroundAudio &&
              folderUri &&
              resolvedDir &&
              resolvedDir !== initialNativeBookDir
                ? await BackgroundReaderAudio.getLastOfflinePosition({
                    folderUri,
                    bookDir: resolvedDir,
                  }).catch(() => null)
                : null;
            if (!cancelled && lookupExtraNative?.exists && !userInteractedRef.current) {
              const upgraded = selectLatestAudioResumePosition({
                indexedDbAudio: savedAudioResumeRef.current,
                nativePosition: lookupExtraNative,
                isCompleted: ebookCompletedRef.current,
                completedAt: ebookCompletedAtRef.current,
              });
              if (upgraded.source === 'native' && upgraded.resume) {
                savedAudioResumeRef.current = upgraded.resume;
                allowSavedAudioResumeRef.current = true;
                savedAudioResumeFromNativeRef.current = true;
                syncedNativeResumeToEpubRef.current = false;
              }
            }
            if (!cancelled && fastInspection.manifest) {
              const hydratedFast = hydrateSavedAudioResume(fastInspection.manifest);
              if (
                !hydratedFast &&
                isOfflineManifestCompatible(fastInspection.manifest) &&
                (fastInspection.status === 'complete' || fastInspection.status === 'partial') &&
                positionRestoreSettled &&
                ttsPlayerStatusRef.current === 'idle'
              ) {
                void syncAudioToReaderRef.current();
              }
            }
            return resolveAudioBookPackage(folderUri, { ...lookupTarget, expectedBookDir: activeDir }, undefined, true);
          }).then((inspection) => {
            if (!inspection) return;
            if (cancelled) return;
            if (inspection.manifest) {
              seedDetectedBookLanguageFromManifest(inspection.manifest);
              resolvedAudioBookDirRef.current = inspection.bookDir;
            }
            offlineManifestRef.current = inspection.manifest;
            setAudioBookManifest(inspection.manifest);
            setAudioBookAvailability(inspection.status);
            if (inspection.manifest) {
              const total = inspection.manifest.totalChunks;
              const completed = inspection.manifest.completedChunks;
              const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
              const paused400Chunks = inspection.manifest.chunks
                .filter((chunk) => chunk.status === 'paused_400')
                .map((chunk) => chunk.index);
              const hasPaused400 = paused400Chunks.length > 0;
              setAudioBookDownload({
                state: inspection.status === 'complete'
                  ? 'completed'
                  : hasPaused400
                    ? 'paused_needs_retry'
                    : inspection.status === 'partial'
                      ? 'paused'
                      : 'idle',
                completedChunks: completed,
                totalChunks: total,
                percent,
                avgChunkDurationMs: inspection.manifest.avgChunkDurationMs,
                estimatedRemainingMs: estimateRemainingDownloadMs(inspection.manifest),
                currentChunkIndex: hasPaused400 ? paused400Chunks[0] : completed,
                ...(hasPaused400 ? { abortReason: 'copyright_blocked' as const, paused400Chunks } : {}),
                message: inspection.status === 'complete'
                  ? `Đã tải sẵn ${total} đoạn AudioBook offline.`
                  : hasPaused400
                    ? `Tạm dừng tại đoạn ${paused400Chunks[0] + 1}/${total} do giới hạn bản quyền (400). Các đoạn đã tải (${completed}/${total}) vẫn được giữ nguyên.`
                    : inspection.status === 'partial'
                      ? `Đã tải ${completed}/${total} đoạn. Có thể tiếp tục tải hoặc nghe ngay.`
                      : '',
                manifest: inspection.manifest,
              });
              if (inspection.status === 'complete') {
                setRemoteAudioBookFallbackNotice(null);
                setRemoteAudioBookRecheckHint(null);
                setRemoteAudioBookOverwriteConfirm(false);
                if (isOfflineManifestCompatible(inspection.manifest)) {
                  updateTtsPlayerState('idle', 'Sẵn sàng nghe AudioBook offline (không cần mạng).');
                }
                void onAudioBookStatusChanged?.(resolvedBookId, true).catch((error: unknown) => {
                  log.warn('[AudioBook] Không thể lưu trạng thái hoàn tất vào thư viện ebook:', error);
                });
              }
              if (inspection.status === 'complete' || inspection.status === 'partial') {
                const hydrated = hydrateSavedAudioResume(inspection.manifest);
                void ensureOfflineScriptsLoaded(inspection.manifest).then(() => {
                  if (
                    !cancelled &&
                    !hydrated &&
                    !allowSavedAudioResumeRef.current &&
                    isOfflineManifestCompatible(inspection.manifest) &&
                    positionRestoreSettled &&
                    ttsPlayerStatusRef.current === 'idle'
                  ) {
                    void syncAudioToReaderRef.current();
                  }
                });
              }
            } else {
              if (!cachedManifest) {
                offlineManifestRef.current = null;
                offlineScriptsRef.current = null;
                setAudioBookManifest(null);
                setAudioBookAvailability('none');
                setAudioBookDownload({
                  state: 'idle',
                  completedChunks: 0,
                  totalChunks: 0,
                  percent: 0,
                  avgChunkDurationMs: 0,
                  estimatedRemainingMs: null,
                  currentChunkIndex: 0,
                  message: '',
                  manifest: null,
                });
              }
            }
            audioBookMountProbeSettledRef.current = true;
            fastAudioBookLookupPromiseRef.current = null;
          }).catch((error: unknown) => {
            audioBookMountProbeSettledRef.current = true;
            fastAudioBookLookupPromiseRef.current = null;
            if (cancelled) return;
            log.warn('[AudioBook] Không thể hoàn tất xác thực gói đã lưu khi mở Reader:', error);
          });
        }
      } catch (error) {
        if (cancelled) return;
        destroyReaderEngineSafely(engine, 'mở sách thất bại');
        engine = null;
        engineRef.current = null;
        if (cachedFileName) {
          void EbookFolderPicker.deleteCachedEbook({ fileName: cachedFileName })
            .catch((cleanupError: unknown) => {
              log.error('[Reader] Không thể dọn tệp ebook tạm:', cleanupError);
            });
          cachedFileName = null;
        }
        log.error(`[Reader][${attemptId}] event=open-failure format=${format}`, error);
        setErrorMessage(getReaderErrorMessage(error, format));
        setStatus('error');
      }
    };

    void loadReader();

    return () => {
      cancelled = true;
      activeFetchController?.abort();
      activeFetchController = null;
      downloadAbortRef.current?.abort();
      downloadAbortRef.current = null;
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
      cachedEpubBlueprintRef.current = null;
      epubBlueprintPromiseRef.current = null;
      epubBufferRef.current = null;
      preloadedOfflineChunkRef.current = null;
      if (bookScrubCommitTimerRef.current !== null) {
        window.clearTimeout(bookScrubCommitTimerRef.current);
        bookScrubCommitTimerRef.current = null;
      }
      if (audioScrubCommitTimerRef.current !== null) {
        window.clearTimeout(audioScrubCommitTimerRef.current);
        audioScrubCommitTimerRef.current = null;
      }
      if (userSyncTimerRef.current !== null) {
        window.clearTimeout(userSyncTimerRef.current);
        userSyncTimerRef.current = null;
      }
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (latestLocationRef.current && positionRestoreSettled) {
        const audio = buildCurrentAudioResumePosition();
        const now = Date.now();
        void saveReaderProgress({
          fileKey,
          format,
          locator: latestLocationRef.current.locator,
          progress: latestLocationRef.current.progress,
          updatedAt: now,
          ...(ttsPositionRef.current ? { tts: ttsPositionRef.current } : {}),
          ...(audio ? { audio } : {}),
          ...(ebookCompletedRef.current
            ? { isCompleted: true, completedAt: ebookCompletedAtRef.current ?? now }
            : {}),
        }, { immediate: true }).catch(reportSaveError);
      }
      positionRestoreSettledRef.current = false;
      destroyReaderEngineSafely(engine, 'đóng màn hình');
      if (engineRef.current === engine) engineRef.current = null;
      if (cachedFileName) {
        void EbookFolderPicker.deleteCachedEbook({ fileName: cachedFileName })
          .catch((error: unknown) => {
            log.error('[Reader] Không thể dọn tệp ebook tạm:', error);
          });
      }
    };
  }, [audioBookDir, fileKey, filePath, folderUri, format, retryIndex]);

  useEffect(() => {
    if (status !== 'ready') return;
    engineRef.current?.setTheme(theme);
  }, [status, theme]);

  useEffect(() => {
    if (status !== 'ready') return;
    engineRef.current?.setFontSize(format === 'pdf' ? pdfZoom : fontSize);
  }, [fontSize, format, pdfZoom, status]);

  useEffect(() => {
    if (format !== 'pdf') return;
    const container = contentRef.current;
    if (!container) return;

    const getPinchMetrics = (touches: TouchList) => {
      const t0 = touches[0];
      const t1 = touches[1];
      const dx = t1.clientX - t0.clientX;
      const dy = t1.clientY - t0.clientY;
      const rect = container.getBoundingClientRect();
      const clientX = (t0.clientX + t1.clientX) / 2;
      const clientY = (t0.clientY + t1.clientY) / 2;
      return {
        distance: Math.max(10, Math.hypot(dx, dy)),
        clientX,
        clientY,
        midX: clientX - rect.left,
        midY: clientY - rect.top,
      };
    };

    const handleTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        const metrics = getPinchMetrics(event.touches);
        const containerRect = container.getBoundingClientRect();
        const slotElements = Array.from(
          container.querySelectorAll<HTMLElement>('[data-pdf-page]'),
        );
        const visibleSlots: Array<{ el: HTMLElement; rect: DOMRect }> = [];
        for (const el of slotElements) {
          const r = el.getBoundingClientRect();
          if (r.bottom >= containerRect.top - 120 && r.top <= containerRect.bottom + 120) {
            visibleSlots.push({ el, rect: r });
          }
        }
        const anchor = engineRef.current?.getVisiblePageAnchor?.(metrics.midX, metrics.midY) ?? null;
        pdfPinchStateRef.current = {
          initialDistance: metrics.distance,
          initialZoom: pdfZoomRef.current,
          lastRatio: 1,
          startClientX: metrics.clientX,
          startClientY: metrics.clientY,
          lastMidX: metrics.midX,
          lastMidY: metrics.midY,
          anchor,
          slots: visibleSlots,
        };
        suppressReaderClickUntilRef.current = Date.now() + 500;
        container.style.touchAction = 'none';
      }
    };

    const handleTouchMove = (event: TouchEvent) => {
      const state = pdfPinchStateRef.current;
      if (!state || event.touches.length < 2) return;
      event.preventDefault();
      const metrics = getPinchMetrics(event.touches);
      const rawZoom = state.initialZoom * (metrics.distance / state.initialDistance);
      const clampedZoom = Math.min(3, Math.max(1, rawZoom));
      const previewRatio = clampedZoom / Math.max(1, state.initialZoom);
      state.lastRatio = previewRatio;
      state.lastMidX = metrics.midX;
      state.lastMidY = metrics.midY;
      for (const { el, rect } of state.slots) {
        const localX = state.startClientX - rect.left;
        const localY = state.startClientY - rect.top;
        const tx = (metrics.clientX - rect.left) - localX * previewRatio;
        const ty = (metrics.clientY - rect.top) - localY * previewRatio;
        el.style.transformOrigin = '0 0';
        el.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${previewRatio})`;
        el.style.zIndex = '2';
      }
    };

    const finishPinch = () => {
      const state = pdfPinchStateRef.current;
      if (!state) return;
      pdfPinchStateRef.current = null;
      container.style.touchAction = '';
      for (const { el } of state.slots) {
        el.style.transform = '';
        el.style.transformOrigin = '';
        el.style.zIndex = '';
      }
      suppressReaderClickUntilRef.current = Date.now() + 450;
      const nextZoom = Math.min(3, Math.max(1, Number((state.initialZoom * state.lastRatio).toFixed(2))));
      if (Math.abs(nextZoom - state.initialZoom) > 0.005) {
        engineRef.current?.setZoomAtPoint?.(
          nextZoom,
          state.anchor
            ? {
                ...state.anchor,
                viewportX: state.lastMidX,
                viewportY: state.lastMidY,
              }
            : undefined,
        );
        pdfZoomRef.current = nextZoom;
        setPdfZoom(nextZoom);
        const savedPrefs = saveLocalReaderPrefs({ pdfZoom: nextZoom });
        onReaderPrefsChanged?.(savedPrefs);
      } else {
        const containerRect = container.getBoundingClientRect();
        const deltaX = state.startClientX - (containerRect.left + state.lastMidX);
        const deltaY = state.startClientY - (containerRect.top + state.lastMidY);
        if (Math.abs(deltaX) > 1 || Math.abs(deltaY) > 1) {
          container.scrollLeft = Math.max(0, container.scrollLeft + deltaX);
          container.scrollTop = Math.max(0, container.scrollTop + deltaY);
        }
      }
    };

    const handleTouchEnd = (event: TouchEvent) => {
      if (pdfPinchStateRef.current && event.touches.length < 2) {
        finishPinch();
      }
    };

    container.addEventListener('touchstart', handleTouchStart, { passive: true });
    container.addEventListener('touchmove', handleTouchMove, { passive: false });
    container.addEventListener('touchend', handleTouchEnd, { passive: true });
    container.addEventListener('touchcancel', finishPinch, { passive: true });
    return () => {
      container.style.touchAction = '';
      container.removeEventListener('touchstart', handleTouchStart);
      container.removeEventListener('touchmove', handleTouchMove);
      container.removeEventListener('touchend', handleTouchEnd);
      container.removeEventListener('touchcancel', finishPinch);
    };
  }, [format]);

  useEffect(() => {
    const contentElement = contentRef.current;
    if (!contentElement || (format !== 'pdf' && format !== 'epub') || status !== 'ready') return;
    if (typeof ResizeObserver === 'undefined') return;
    let rafId = 0;
    let lastWidth = Math.round(contentElement.clientWidth);
    let lastHeight = Math.round(contentElement.clientHeight);
    const observer = new ResizeObserver((entries) => {
      try {
        const entry = entries?.[entries.length - 1];
        const nextWidth = Math.round(entry?.contentRect?.width ?? contentElement.clientWidth);
        const nextHeight = Math.round(entry?.contentRect?.height ?? contentElement.clientHeight);
        if (Math.abs(nextWidth - lastWidth) <= 1 && Math.abs(nextHeight - lastHeight) <= 1) {
          return;
        }
        lastWidth = nextWidth;
        lastHeight = nextHeight;
        if (rafId) window.cancelAnimationFrame(rafId);
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          const now = Date.now();
          uiTransitionSuppressSyncUntilRef.current = Math.max(
            uiTransitionSuppressSyncUntilRef.current,
            now + 2000,
          );
          lastUiLayoutTransitionAtRef.current = now;
          try {
            engineRef.current?.resize?.();
          } catch (error) {
            log.warn('[Reader] Resize layout update đã được bỏ qua:', error);
          }
        });
      } catch (error) {
        log.warn('[Reader] ResizeObserver callback đã được bỏ qua:', error);
      }
    });
    observer.observe(contentElement);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [format, status]);

  const runEngineAction = (
    action: (engine: BookReaderEngine) => Promise<void>,
    options?: { skipAudioSync?: () => boolean },
  ): Promise<void> => {
    const navEpoch = ++manualNavigationEpochRef.current;
    pendingExplicitManualSyncEpochRef.current = -1;
    if (userSyncTimerRef.current !== null) {
      window.clearTimeout(userSyncTimerRef.current);
      userSyncTimerRef.current = null;
    }
    userScrollSuppressFollowUntilRef.current = Math.max(
      userScrollSuppressFollowUntilRef.current,
      Date.now() + 2600,
    );
    const task = engineActionQueueRef.current.catch(() => undefined).then(async () => {
      const engine = engineRef.current;
      if (!engine) return;
      log.tts('reader.manual-navigation', {
        format,
        fromLocator: latestLocationRef.current?.locator || undefined,
      });
      if (userSyncTimerRef.current !== null) {
        window.clearTimeout(userSyncTimerRef.current);
        userSyncTimerRef.current = null;
      }
      uiTransitionSuppressSyncUntilRef.current = 0;
      const statusNow = ttsPlayerStatusRef.current;
      const hasOfflineEpub = isUsingOfflinePlayback(offlineManifestRef.current);
      if (
        !hasOfflineEpub &&
        statusNow !== 'playing' &&
        statusNow !== 'loading' &&
        statusNow !== 'paused' &&
        (statusNow !== 'idle' ||
          ttsPositionRef.current !== null ||
          ttsUnitsRef.current.length > 0 ||
          activePlaybackModeRef.current !== null)
      ) {
        cancelTtsSession(true, 'idle', '');
      }
      userInteractedRef.current = true;
      clearSavedAudioResume();
      userScrollSuppressFollowUntilRef.current = Math.max(
        userScrollSuppressFollowUntilRef.current,
        Date.now() + 2600,
      );
      manualActionDepthRef.current += 1;
      manualActionInFlightRef.current = true;
      let actionSucceeded = false;
      try {
        await progressRestoreRef.current?.catch(() => undefined);
        await runProgrammaticNavigation(() => action(engine));
        // Kết thúc điều hướng chủ động của người dùng: không để cooldown 3s nuốt mất sự kiện relocated trễ.
        programmaticNavUntilRef.current = 0;
        actionSucceeded = true;
      } catch (error) {
        log.error('[Reader] Thao tác đọc sách thất bại:', error);
        setSaveError('Không thể chuyển đến vị trí này.');
      } finally {
        manualActionDepthRef.current = Math.max(0, manualActionDepthRef.current - 1);
        manualActionInFlightRef.current = manualActionDepthRef.current > 0;
        if (
          actionSucceeded &&
          navEpoch === manualNavigationEpochRef.current &&
          !manualActionInFlightRef.current &&
          !options?.skipAudioSync?.()
        ) {
          pendingExplicitManualSyncEpochRef.current = navEpoch;
          if (userSyncTimerRef.current !== null) {
            window.clearTimeout(userSyncTimerRef.current);
          }
          userSyncTimerRef.current = window.setTimeout(() => {
            userSyncTimerRef.current = null;
            if (pendingExplicitManualSyncEpochRef.current === navEpoch) {
              pendingExplicitManualSyncEpochRef.current = -1;
            }
            if (
              !options?.skipAudioSync?.() &&
              navEpoch === manualNavigationEpochRef.current &&
              !manualActionInFlightRef.current
            ) {
              void syncAudioToReaderRef.current({ explicitManualNav: true, epoch: navEpoch });
            }
          }, 200);
        }
      }
    });
    engineActionQueueRef.current = task;
    return task;
  };

  const persistReaderPrefs = (patch: Partial<SyncedReaderPrefs>) => {
    const savedPrefs = saveLocalReaderPrefs(patch);
    onReaderPrefsChanged?.(savedPrefs);
  };

  const adjustTextSize = (direction: -1 | 1) => {
    const engine = engineRef.current;
    if (!engine) return;
    if (format === 'pdf') {
      const nextZoom = Math.min(3, Math.max(1, Number((pdfZoom + direction * 0.25).toFixed(2))));
      setPdfZoom(nextZoom);
      persistReaderPrefs({ pdfZoom: nextZoom });
      return;
    }
    const nextSize = Math.min(30, Math.max(12, fontSize + direction * 2));
    setFontSize(nextSize);
    persistReaderPrefs({ fontSize: nextSize });
  };

  const parseSpineIndexFromUnitId = (unitId: string): number => {
    const epubMatch = unitId.match(/^epub:(\d+)$/);
    if (epubMatch) return Number(epubMatch[1]);
    const pdfMatch = unitId.match(/^pdf:(\d+)(?:-(\d+))?$/);
    if (pdfMatch) return Number(pdfMatch[1]);
    return -1;
  };

  const combineEpubReaderUnits = async (
    initialSource: ReaderTextUnit,
    direction: -1 | 1,
    isSessionStart = false,
  ): Promise<{
    source: ReaderTextUnit;
    lastSourceId: string;
    ranges: Array<{ source: ReaderTextUnit; start: number; end: number }>;
  }> => {
    if (
      !isAudioBookFormat ||
      (!initialSource.id.startsWith('epub:') && !initialSource.id.startsWith('pdf:'))
    ) {
      return {
        source: initialSource,
        lastSourceId: initialSource.id,
        ranges: [{ source: initialSource, start: 0, end: initialSource.text.length }],
      };
    }

    const engine = engineRef.current;
    if (!engine?.getAdjacentTextUnit) {
      return {
        source: initialSource,
        lastSourceId: initialSource.id,
        ranges: [{ source: initialSource, start: 0, end: initialSource.text.length }],
      };
    }

    const sources = [initialSource];
    const countWords = (value: string) =>
      (value.match(/[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]|[^\s\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]+/g) || [])
        .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
    let combinedWordCount = countWords(initialSource.text);
    let cursor = initialSource.id;

    // Khi mới bấm Play trên PDF scan, giữ 1 unit để phát ngay lập tức;
    // khi đang nghe liên tục (prefetch), gom thêm nếu unit OCR vừa tạo vẫn chưa đủ 1.200 từ.
    if (!initialSource.usesOcr) {
      while (combinedWordCount < 1500) {
        const adjacent = await engine.getAdjacentTextUnit(cursor, direction, {
          signal: speechAbortRef.current?.signal,
        });
        if (!adjacent) break;
        cursor = adjacent.id;
        if (direction > 0) sources.push(adjacent);
        else sources.unshift(adjacent);
        combinedWordCount += countWords(adjacent.text);
        if (adjacent.usesOcr) break;
      }
    } else if (!isSessionStart && combinedWordCount < 1200) {
      const adjacent = await engine.getAdjacentTextUnit(cursor, direction, {
        signal: speechAbortRef.current?.signal,
      });
      if (adjacent) {
        if (direction > 0) sources.push(adjacent);
        else sources.unshift(adjacent);
      }
    }

    if (sources.length === 1) {
      return {
        source: initialSource,
        lastSourceId: initialSource.id,
        ranges: [{ source: initialSource, start: 0, end: initialSource.text.length }],
      };
    }

    const ranges: Array<{ source: ReaderTextUnit; start: number; end: number }> = [];
    let text = '';
    for (const source of sources) {
      if (text) text += '\n\n';
      const start = text.length;
      text += source.text;
      ranges.push({ source, start, end: text.length });
    }

    const combinedSource: ReaderTextUnit = {
      id: sources[0].id,
      locator: initialSource.locator,
      text,
      startOffset: direction > 0
        ? initialSource.startOffset
        : sources[0].startOffset,
      positionAtOffset: async (offset) => {
        const range = ranges.find((item) => offset <= item.end) || ranges[ranges.length - 1];
        const localOffset = Math.min(
          range.source.text.length,
          Math.max(0, offset - range.start),
        );
        return range.source.positionAtOffset(localOffset);
      },
    };
    return {
      source: combinedSource,
      lastSourceId: sources[sources.length - 1].id,
      ranges,
    };
  };

  const syncDetectedBookLanguageFromText = (
    text: string,
    options?: { isBodyText?: boolean },
  ): BookLanguageCode => {
    const trimmed = String(text || '').trim();
    if (trimmed.length < 60) {
      return detectedBookLanguageRef.current;
    }
    const existingSampleLen = bookOpeningSampleRef.current.trim().length;
    const detected = detectLanguageFromText(trimmed);
    const current = detectedBookLanguageRef.current;
    const shouldReplaceSample = existingSampleLen < 120;
    const shouldHealFromBody =
      Boolean(options?.isBodyText) &&
      trimmed.length >= 120 &&
      (
        (current === 'vi' && detected !== 'vi') ||
        (existingSampleLen < 300 && detected !== current)
      );
    if (!shouldReplaceSample && !shouldHealFromBody) {
      return current;
    }
    if (shouldReplaceSample || shouldHealFromBody) {
      bookOpeningSampleRef.current = trimmed.slice(0, 4000);
    }
    if (detected !== current) {
      log.info('[Reader TTS] Cập nhật ngôn ngữ nhận dạng từ nội dung thực tế:', {
        format,
        from: current,
        to: detected,
        sampleLength: trimmed.length,
        reason: shouldHealFromBody ? 'body-text-correction' : 'initial-sample-missing',
      });
      detectedBookLanguageRef.current = detected;
      setDetectedBookLanguage(detected);
      if (detected !== 'vi') {
        void getTranslationProfile(resolvedBookId).then((saved) => {
          if (saved && !translationProfileRef.current) {
            translationProfileRef.current = saved;
            setTranslationProfile(saved);
          }
        }).catch(() => undefined);
      }
    }
    return detected;
  };

  const prepareReaderUnit = async (
    source: ReaderTextUnit,
    startOffset = source.startOffset,
    isSessionStart = false,
    direction: -1 | 1 = 1,
  ): Promise<PreparedReaderUnit> => {
    const combined = await combineEpubReaderUnits(source, direction, isSessionStart);
    source = combined.source;
    if (source.text.trim().length >= 60) {
      syncDetectedBookLanguageFromText(source.text, { isBodyText: true });
    }
    if (direction < 0) startOffset = source.startOffset;
    if (startOffset >= source.text.length) {
      log.tts('reader.unit.empty-from-position', {
        format,
        sourceId: source.id,
        textCharacters: source.text.length,
        startOffset,
      });
      return { source, lastSourceId: combined.lastSourceId, chunks: [], firstChunkIndex: 0 };
    }
    const textChunks = chunkReaderText(source.text);
    let firstChunkIndex = textChunks.findIndex((chunk) => chunk.endOffset > startOffset);
    if (firstChunkIndex < 0 && textChunks.length) firstChunkIndex = textChunks.length - 1;
    if (firstChunkIndex > 0 || (firstChunkIndex === 0 && startOffset > textChunks[0].startOffset)) {
      const currentChunk = textChunks[firstChunkIndex];
      const effectiveStartOffset = Math.min(
        currentChunk.endOffset,
        Math.max(startOffset, currentChunk.startOffset),
      );
      textChunks[firstChunkIndex] = {
        ...currentChunk,
        text: source.text.slice(effectiveStartOffset, currentChunk.endOffset),
        startOffset: effectiveStartOffset,
      };
    }
    const mappedChunks = await Promise.all(textChunks.map(async (chunk) => {
      const position = await source.positionAtOffset(chunk.startOffset);
      const overlappedSpans: OnlineChunkSourceSpan[] = [];
      for (const range of combined.ranges) {
        if (range.source.pageSpans?.length) {
          for (const pageSpan of range.source.pageSpans) {
            const absStart = range.start + pageSpan.startOffset;
            const absEnd = range.start + pageSpan.endOffset;
            const overlapStart = Math.max(chunk.startOffset, absStart);
            const overlapEnd = Math.min(chunk.endOffset, absEnd);
            if (
              overlapEnd > overlapStart ||
              (chunk.startOffset === chunk.endOffset &&
                chunk.startOffset >= absStart &&
                chunk.startOffset <= absEnd)
            ) {
              overlappedSpans.push({
                unitId: range.source.id,
                spineIndex: pageSpan.pageNumber,
                startOffset: Math.max(0, overlapStart - absStart),
                endOffset: Math.max(0, overlapEnd - absStart),
                textLength: Math.max(1, pageSpan.endOffset - pageSpan.startOffset),
              });
            }
          }
        } else {
          const overlapStart = Math.max(chunk.startOffset, range.start);
          const overlapEnd = Math.min(chunk.endOffset, range.end);
          if (overlapEnd > overlapStart || (chunk.startOffset === chunk.endOffset && chunk.startOffset >= range.start && chunk.startOffset <= range.end)) {
            overlappedSpans.push({
              unitId: range.source.id,
              spineIndex: parseSpineIndexFromUnitId(range.source.id),
              startOffset: Math.max(0, overlapStart - range.start),
              endOffset: Math.max(0, overlapEnd - range.start),
              textLength: range.source.text.length,
            });
          }
        }
      }
      const primaryRange = overlappedSpans[0];
      const lastSpan = overlappedSpans[overlappedSpans.length - 1];
      const isChapterEnd =
        format === 'epub' &&
        Boolean(lastSpan) &&
        typeof lastSpan.textLength === 'number' &&
        lastSpan.endOffset >= Math.max(0, lastSpan.textLength - 4);
      return {
        ...chunk,
        unitId: source.id,
        sourceUnitId: primaryRange?.unitId || source.id,
        ...(overlappedSpans.length > 0 ? { sourceSpans: overlappedSpans } : {}),
        ...(isChapterEnd ? { isChapterEnd: true } : {}),
        locator: position.locator,
        progress: position.progress,
        current: position.current,
        total: position.total,
        resumeOffset: position.resumeOffset ?? chunk.startOffset,
      };
    }));
    const chunks = mappedChunks.filter((chunk) => hasSpeakableCharacters(chunk.text));
    firstChunkIndex = chunks.findIndex((chunk) => chunk.endOffset > startOffset);
    if (firstChunkIndex < 0 && chunks.length) firstChunkIndex = chunks.length - 1;
    log.tts('reader.unit.prepared', {
      format,
      sourceId: source.id,
      textCharacters: source.text.length,
      startOffset,
      chunkCount: chunks.length,
      chunkLengths: chunks.map((chunk) => chunk.text.length),
    });
    return {
      source,
      lastSourceId: combined.lastSourceId,
      chunks,
      firstChunkIndex: Math.max(0, firstChunkIndex),
    };
  };

  const ensureAdjacentUnit = async (
    unitIndex: number,
    direction: -1 | 1,
    options?: { suppressStatusUpdates?: boolean },
  ): Promise<{ unit: PreparedReaderUnit; index: number } | null> => {
    const isBackgroundPrefetch = Boolean(options?.suppressStatusUpdates);
    const createScopedSignal = () => {
      if (!isBackgroundPrefetch) {
        return { signal: speechAbortRef.current?.signal, cleanup: () => undefined };
      }
      adjacentUnitAbortRef.current?.abort();
      const childController = new AbortController();
      const parentSignal = speechAbortRef.current?.signal;
      const onParentAbort = () => childController.abort();
      if (parentSignal) {
        if (parentSignal.aborted) {
          childController.abort();
        } else {
          parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
      }
      adjacentUnitAbortRef.current = childController;
      return {
        signal: childController.signal,
        cleanup: () => {
          parentSignal?.removeEventListener('abort', onParentAbort);
          if (adjacentUnitAbortRef.current === childController) {
            adjacentUnitAbortRef.current = null;
          }
        },
      };
    };

    const units = ttsUnitsRef.current;
    if (direction > 0) {
      if (units[unitIndex + 1]) return { unit: units[unitIndex + 1], index: unitIndex + 1 };
      const current = units[unitIndex];
      if (!current || unitIndex !== units.length - 1) return null;
      const pendingKey = `${current.lastSourceId}:${unitIndex}:1`;
      const existingPending = pendingAdjacentUnitRef.current.get(pendingKey);
      if (existingPending) return existingPending;

      const scoped = createScopedSignal();
      const loadPromise = (async () => {
        try {
          const next = await findNextNonEmptyPreparedUnit({
            initialCursorSourceId: current.lastSourceId,
            direction: 1,
            getAdjacentSource: async (sourceId) =>
              (await engineRef.current?.getAdjacentTextUnit(sourceId, 1, {
                signal: scoped.signal,
                onStatus: (message) => {
                  if (
                    !options?.suppressStatusUpdates &&
                    speechAbortRef.current &&
                    !speechAbortRef.current.signal.aborted &&
                    ttsPlayerStatusRef.current === 'loading'
                  ) {
                    updateTtsPlayerState('loading', message);
                    if (isNativeBackgroundAudio) {
                      void BackgroundReaderAudio.updateMetadata({
                        title: safeTitle,
                        subtitle: message,
                        state: 'loading',
                      }).catch(() => undefined);
                    }
                  }
                },
              })) ?? null,
            prepareUnit: (source) => prepareReaderUnit(source),
            onEmptyUnit: (source) => {
              log.tts('playlist.adjacent-unit.empty', {
                direction: 1,
                unitIndex,
                sourceId: source.id,
              });
            },
          });
          if (!next) {
            log.tts('playlist.adjacent-unit.none', {
              direction: 1,
              unitIndex,
              sourceId: current.lastSourceId,
            });
            return null;
          }
          if (ttsUnitsRef.current[unitIndex] !== current) {
            return null;
          }
          if (ttsUnitsRef.current[unitIndex + 1]) {
            return { unit: ttsUnitsRef.current[unitIndex + 1], index: unitIndex + 1 };
          }
          ttsUnitsRef.current.push(next);
          return { unit: next, index: ttsUnitsRef.current.length - 1 };
        } finally {
          scoped.cleanup();
          pendingAdjacentUnitRef.current.delete(pendingKey);
        }
      })();

      pendingAdjacentUnitRef.current.set(pendingKey, loadPromise);
      return loadPromise;
    }

    if (unitIndex > 0 && units[unitIndex - 1]) {
      return { unit: units[unitIndex - 1], index: unitIndex - 1 };
    }
    const current = units[unitIndex];
    if (!current || unitIndex !== 0) return null;
    const pendingKey = `${current.source.id}:${unitIndex}:-1`;
    const existingPending = pendingAdjacentUnitRef.current.get(pendingKey);
    if (existingPending) return existingPending;

    const scoped = createScopedSignal();
    const loadPromise = (async () => {
      try {
        const previous = await findNextNonEmptyPreparedUnit({
          initialCursorSourceId: current.source.id,
          direction: -1,
          getAdjacentSource: async (sourceId) =>
            (await engineRef.current?.getAdjacentTextUnit(sourceId, -1, {
              signal: scoped.signal,
            })) ?? null,
          prepareUnit: (source) => prepareReaderUnit(source, source.startOffset, false, -1),
        });
        if (!previous || ttsUnitsRef.current[0] !== current) return null;
        ttsUnitsRef.current.unshift(previous);
        ttsCursorRef.current = {
          ...ttsCursorRef.current,
          unitIndex: ttsCursorRef.current.unitIndex + 1,
        };
        return { unit: previous, index: 0 };
      } finally {
        scoped.cleanup();
        pendingAdjacentUnitRef.current.delete(pendingKey);
      }
    })();

    pendingAdjacentUnitRef.current.set(pendingKey, loadPromise);
    return loadPromise;
  };

  const getAdjacentChunk = async (
    cursor: { unitIndex: number; chunkIndex: number },
    direction: -1 | 1,
    options?: { suppressStatusUpdates?: boolean },
  ): Promise<{ chunk: PreparedReaderChunk; cursor: { unitIndex: number; chunkIndex: number } } | null> => {
    const unit = ttsUnitsRef.current[cursor.unitIndex];
    if (!unit) return null;
    const sameUnitIndex = cursor.chunkIndex + direction;
    if (sameUnitIndex >= 0 && sameUnitIndex < unit.chunks.length) {
      return {
        chunk: unit.chunks[sameUnitIndex],
        cursor: { unitIndex: cursor.unitIndex, chunkIndex: sameUnitIndex },
      };
    }
    const adjacent = await ensureAdjacentUnit(cursor.unitIndex, direction, options);
    if (!adjacent) return null;
    const chunkIndex = direction > 0 ? 0 : adjacent.unit.chunks.length - 1;
    return {
      chunk: adjacent.unit.chunks[chunkIndex],
      cursor: { unitIndex: adjacent.index, chunkIndex },
    };
  };

  const getAudioKey = (chunk: PreparedReaderChunk) => {
    const activeSettings = getEffectiveTtsSettings(ttsSettingsRef.current);
    const isTranslated = shouldTranslateForeignToVietnamese(
      detectedBookLanguageRef.current,
      ttsSettingsRef.current.languageOverride,
    );
    return buildOnlinePrefetchAudioKey({
      unitId: chunk.sourceUnitId || chunk.unitId,
      startOffset: chunk.startOffset,
      sourceTextHash: computeChunkTextHash(chunk.text),
      isTranslated,
      voiceSignature: JSON.stringify(activeSettings),
    });
  };

  const trackTtsChunkDownload = <T,>(
    promise: Promise<T>,
    text: string,
    label: string,
    showAsNextChunk = false,
  ): Promise<T> => {
    const progressId = ++ttsChunkProgressIdRef.current;
    const startedAt = Date.now();
    const expectedDurationMs = Math.max(
      8_000,
      Math.min(180_000, Math.round(text.length * (ttsChunkMsPerCharacterRef.current || 12))),
    );
    const publishProgress = (percent: number, forceNotification = false) => {
      if (showAsNextChunk) setTtsNextChunkProgress({ label, percent });
      const now = Date.now();
      if (
        !isNativeBackgroundAudio ||
        (!forceNotification && now - lastTtsNativeProgressNotifyAtRef.current < 2_000)
      ) {
        return;
      }
      lastTtsNativeProgressNotifyAtRef.current = now;
      const isPlaying = ttsPlayerStatusRef.current === 'playing';
      const subtitle = isPlaying
        ? `${ttsChunkLabel || 'Đang phát'} · tải trước ${label} ~${percent}%`
        : `${label} · đang tải ~${percent}%`;
      void BackgroundReaderAudio.updateMetadata({
        title: safeTitle,
        subtitle,
        state: isPlaying ? 'playing' : 'loading',
      }).catch((error: unknown) => {
        log.warn('[Reader TTS] Không thể cập nhật tiến độ chunk trên notification:', error);
      });
    };

    publishProgress(0, true);
    const timer = window.setInterval(() => {
      if (ttsChunkProgressIdRef.current !== progressId) return;
      publishProgress(estimateChunkProgressPercent(Date.now() - startedAt, expectedDurationMs));
    }, 750);

    return promise
      .then((result) => {
        const elapsedMs = Date.now() - startedAt;
        if (ttsChunkProgressIdRef.current === progressId) {
          const cached =
            typeof result === 'object' &&
            result !== null &&
            'cached' in result &&
            Boolean(result.cached);
          if (!cached && text.length > 0) {
            const measuredMsPerCharacter = elapsedMs / text.length;
            ttsChunkMsPerCharacterRef.current = ttsChunkMsPerCharacterRef.current === null
              ? measuredMsPerCharacter
              : ttsChunkMsPerCharacterRef.current * 0.7 + measuredMsPerCharacter * 0.3;
          }
          publishProgress(100, true);
        }
        return result;
      })
      .catch((error: unknown) => {
        if (ttsChunkProgressIdRef.current === progressId) {
          if (showAsNextChunk) setTtsNextChunkProgress(null);
        }
        throw error;
      })
      .finally(() => window.clearInterval(timer));
  };

  const createChunkAudioStreamEntry = (
    chunk: PreparedReaderChunk,
    signal: AbortSignal,
    label: string,
    chunkIndex: number,
    options?: {
      playbackId?: string;
      afterPlaybackId?: string;
      transitionPauseMs?: number;
      bookTitle?: string;
      showAsNextChunk?: boolean;
      isPrefetch?: boolean;
      previousTranslatedTail?: string;
      preferredModels?: string[];
    },
  ): {
    promise: Promise<OnlineTtsStreamResult>;
    resolved?: boolean;
    failed?: boolean;
    abortController?: AbortController;
    preAssignedPlaybackId?: string;
    webHandle?: WebPcmStreamHandle;
  } => {
    const targetPlaybackId = options?.playbackId || createPlaybackUuid();
    const resolvedDetectedLang = chunk.text.trim().length >= 60
      ? syncDetectedBookLanguageFromText(chunk.text, { isBodyText: true })
      : detectedBookLanguageRef.current;
    const shouldTranslate = shouldTranslateForeignToVietnamese(
      resolvedDetectedLang,
      ttsSettingsRef.current.languageOverride,
    );
    const activeBookTitle = options?.bookTitle || title || filePath.split('/').pop() || 'Kho sách';
    const isPrefetch = Boolean(options?.isPrefetch || options?.afterPlaybackId);
    const unitKey = chunk.sourceUnitId || chunk.unitId;

    const runStream = async (): Promise<OnlineTtsStreamResult> => {
      let speechText = chunk.text;
      let translationLengthRatio = 1;
      if (shouldTranslate) {
        const prevRef = lastTranslatedTailRef.current;
        const previousTranslatedTail =
          options?.previousTranslatedTail ||
          (prevRef && prevRef.unitId === unitKey && prevRef.chunkIndex === chunkIndex - 1
            ? prevRef.tail
            : undefined);
        const translated = await translateCleanChunkForTts({
          bookId: resolvedBookId,
          sourceText: chunk.text,
          sourceLanguage: resolvedDetectedLang,
          profile: translationProfileRef.current,
          openingSample: bookOpeningSampleRef.current || chunk.text,
          bookTitle: activeBookTitle,
          category,
          chunkIndex,
          previousTranslatedTail,
          priority: isPrefetch ? 'prefetch' : 'playback',
          signal,
          onPhaseChange: (phase) => {
            if (isPrefetch || signal.aborted) return;
            const phaseMsg =
              phase === 'analyzing_profile'
                ? 'Đang phân tích văn phong sách…'
                : phase === 'cache_hit'
                  ? 'Dùng bản dịch đã lưu · đang kết nối giọng đọc…'
                  : `Đang dịch ${label.toLowerCase()}…`;
            updateTtsPlayerState('loading', phaseMsg);
            if (isNativeBackgroundAudio) {
              void BackgroundReaderAudio.updateMetadata({
                title: activeBookTitle,
                subtitle: phaseMsg,
                state: 'loading',
              }).catch(() => undefined);
            }
          },
        });
        translationProfileRef.current = translated.profile;
        setTranslationProfile(translated.profile);
        translatedTailByHashRef.current.set(translated.sourceTextHash, translated.tailExcerpt);
        if (!isPrefetch) {
          lastTranslatedTailRef.current = {
            unitId: unitKey,
            chunkIndex,
            tail: translated.tailExcerpt,
          };
        }
        speechText = translated.translatedText;
        translationLengthRatio = Math.max(
          0.05,
          speechText.length / Math.max(1, chunk.text.length),
        );
        if (!isPrefetch && !signal.aborted) {
          updateTtsPlayerState('loading', 'Đang kết nối luồng âm thanh…');
        }
      }

      const effectiveVoiceSettings = getEffectiveTtsSettings(ttsSettingsRef.current);
      const streamStartedAt = Date.now();
      const streamResult = await streamOnlineReaderTts(
        speechText,
        effectiveVoiceSettings,
        signal,
        {
          priority: isPrefetch ? 'prefetch' : 'playback',
          bookId: resolvedBookId,
          playbackId: targetPlaybackId,
          afterPlaybackId: options?.afterPlaybackId,
          ...(options?.transitionPauseMs !== undefined
            ? { transitionPauseMs: options.transitionPauseMs }
            : {}),
          title: activeBookTitle,
          subtitle: label,
          chunkIndex,
          preferredModels: options?.preferredModels,
          ambientBedEnabled: ttsSettingsRef.current.ambientBedEnabled === true,
          onPhaseChange: (_phase, message) => {
            if (isPrefetch || signal.aborted) return;
            updateTtsPlayerState('loading', message);
            if (isNativeBackgroundAudio) {
              void BackgroundReaderAudio.updateMetadata({
                title: activeBookTitle,
                subtitle: message,
                state: 'loading',
              }).catch(() => undefined);
            }
          },
          enableCopyrightSplitFallback: true,
        },
      );
      const measuredLatencyMs = Math.max(500, Math.min(45_000, Date.now() - streamStartedAt));
      const latencyMode = effectiveVoiceSettings.mode === 'dialogue' ? 'dialogue' : 'single';
      const priorLatencyMs = firstAudioLatencyByModeRef.current[latencyMode];
      firstAudioLatencyByModeRef.current[latencyMode] = Math.round(
        priorLatencyMs * 0.65 + measuredLatencyMs * 0.35,
      );
      return {
        ...streamResult,
        ...(translationLengthRatio !== 1 ? { translationLengthRatio } : {}),
        spokenText: speechText,
      };
    };

    return {
      preAssignedPlaybackId: targetPlaybackId,
      promise: trackTtsChunkDownload(
        runStream(),
        chunk.text,
        label,
        options?.showAsNextChunk,
      ),
    };
  };

  const getChunkAudio = (
    chunk: PreparedReaderChunk,
    signal: AbortSignal,
    label: string,
    chunkIndex: number,
    options?: {
      playbackId?: string;
      afterPlaybackId?: string;
      transitionPauseMs?: number;
      bookTitle?: string;
      showAsNextChunk?: boolean;
      previousTranslatedTail?: string;
      preferredModels?: string[];
    },
  ): {
    promise: Promise<OnlineTtsStreamResult>;
    resolved?: boolean;
    failed?: boolean;
    abortController?: AbortController;
    preAssignedPlaybackId?: string;
    webHandle?: WebPcmStreamHandle;
  } => {
    const key = getAudioKey(chunk);
    const prefetched = prefetchedAudioRef.current;
    if (prefetched?.key === key && !prefetched.failed && !options?.preferredModels) {
      prefetchedAudioRef.current = null;
      setTtsNextChunkProgress(null);
      return prefetched;
    }
    if (prefetched) {
      clearPrefetchedStream();
    }
    return createChunkAudioStreamEntry(chunk, signal, label, chunkIndex, options);
  };

  const prefetchNextChunkAudio = (
    chunk: PreparedReaderChunk,
    parentSignal: AbortSignal,
    label: string,
    chunkIndex: number,
    options?: {
      afterPlaybackId?: string;
      transitionPauseMs?: number;
      bookTitle?: string;
      previousTranslatedTail?: string;
      retryAttempt?: number;
    },
  ) => {
    if (parentSignal.aborted || !allowTtsPrefetchRef.current) return;
    const retryAttempt = options?.retryAttempt ?? 0;
    const key = getAudioKey(chunk);
    const existing = prefetchedAudioRef.current;
    if (existing?.key === key && !existing.failed) {
      return;
    }
    if (existing) {
      clearPrefetchedStream();
    }
    if (prefetchRetryTimerRef.current !== null) {
      window.clearTimeout(prefetchRetryTimerRef.current);
      prefetchRetryTimerRef.current = null;
    }
    const prefetchAbort = new AbortController();
    const onParentAbort = () => prefetchAbort.abort();
    parentSignal.addEventListener('abort', onParentAbort, { once: true });

    // Preserve the exact active voice model during silent background prefetch/retries.
    const preferredModels = activeOnlineModelIdRef.current
      ? [activeOnlineModelIdRef.current]
      : undefined;

    const created = createChunkAudioStreamEntry(chunk, prefetchAbort.signal, label, chunkIndex, {
      playbackId: createPlaybackUuid(),
      afterPlaybackId: options?.afterPlaybackId,
      transitionPauseMs: options?.transitionPauseMs,
      bookTitle: options?.bookTitle,
      showAsNextChunk: true,
      isPrefetch: true,
      previousTranslatedTail: options?.previousTranslatedTail,
      preferredModels,
    });
    const entry = {
      key,
      promise: created.promise,
      resolved: false,
      failed: false,
      abortController: prefetchAbort,
      preAssignedPlaybackId: created.preAssignedPlaybackId,
      webHandle: undefined as WebPcmStreamHandle | undefined,
    };
    prefetchedAudioRef.current = entry;

    void created.promise
      .then((res) => {
        if (prefetchedAudioRef.current === entry) {
          entry.resolved = true;
          if (res.kind === 'web-stream') {
            entry.webHandle = res.handle;
          }
        } else if (prefetchAbort.signal.aborted) {
          if (res.kind === 'web-stream') {
            res.handle.abort();
          } else if (isNativeBackgroundAudio) {
            void BackgroundReaderAudio.cancelTtsStream({ playbackId: res.playbackId }).catch(() => undefined);
          }
        }
      })
      .catch((error: unknown) => {
        if (prefetchedAudioRef.current !== entry) return;
        entry.failed = true;
        setTtsNextChunkProgress(null);
        const live = activeChunkPlaybackRef.current;
        const remainingSec = live.durationSec > 0
          ? Math.max(0, live.durationSec - live.currentTimeSec)
          : 0;
        const retryDecision = shouldRetryOnlinePrefetch({
          error,
          attemptsSoFar: retryAttempt,
          remainingSec,
          aborted: parentSignal.aborted || prefetchAbort.signal.aborted || !allowTtsPrefetchRef.current,
          isPlaying: ttsPlayerStatusRef.current === 'playing',
        });
        if (retryDecision.retry) {
          log.tts('stream.prefetch.retry-scheduled', {
            chunkIndex,
            retryAttempt: retryAttempt + 1,
            delayMs: retryDecision.delayMs,
            remainingSec: Math.round(remainingSec),
            model: activeOnlineModelIdRef.current || undefined,
          });
          prefetchRetryTimerRef.current = window.setTimeout(() => {
            prefetchRetryTimerRef.current = null;
            if (
              parentSignal.aborted ||
              !allowTtsPrefetchRef.current ||
              ttsPlayerStatusRef.current !== 'playing' ||
              prefetchedAudioRef.current !== entry
            ) {
              return;
            }
            prefetchNextChunkAudio(chunk, parentSignal, label, chunkIndex, {
              ...options,
              afterPlaybackId: activeChunkPlaybackRef.current.activePlaybackId || options?.afterPlaybackId,
              retryAttempt: retryAttempt + 1,
            });
          }, retryDecision.delayMs);
        }
      })
      .finally(() => {
        parentSignal.removeEventListener('abort', onParentAbort);
      });
  };

  const saveTtsPosition = async (chunk: PreparedReaderChunk) => {
    activeOnlinePositionKeyRef.current = `${chunk.unitId}:${chunk.startOffset}:${chunk.endOffset}`;
    onlineChunkProgressLockRef.current = null;
    onlinePositionSyncRevisionRef.current += 1;
    playbackProgressSyncAtRef.current = 0;
    const nextPosition = { locator: chunk.locator, progress: chunk.progress, current: chunk.current, total: chunk.total };
    const tts = { locator: chunk.locator, offset: chunk.resumeOffset };
    ttsPositionRef.current = tts;
    latestLocationRef.current = nextPosition;
    lastSyncedOffsetRef.current = chunk.startOffset;
    setLocation(nextPosition);
    log.tts('reader.position.sync.start', {
      format,
      locator: chunk.locator,
      progress: chunk.progress,
      offset: chunk.resumeOffset,
    });
    const isCurrentPosition = () =>
      ttsPositionRef.current?.locator === tts.locator &&
      ttsPositionRef.current.offset === tts.offset;
    const operation = ttsNavigationQueueRef.current.catch(() => undefined).then(async () => {
      if (!isCurrentPosition()) return;
      try {
        await saveReaderProgress({
          fileKey,
          format,
          locator: chunk.locator,
          progress: chunk.progress,
          updatedAt: Date.now(),
          tts,
        });
        lastProgressSaveAtRef.current = Date.now();
        log.tts('reader.position.sync.success', {
          format,
          locator: chunk.locator,
          offset: chunk.resumeOffset,
        });
      } catch (error) {
        log.error('[Reader TTS] Không thể lưu vị trí nghe:', error);
        log.tts('reader.position.sync.failure', {
          format,
          locator: chunk.locator,
          message: error instanceof Error ? error.message : String(error),
        });
        setSaveError('Không lưu được vị trí nghe sách.');
      }
      if (!isCurrentPosition()) return;
      if (
        !isScrubbingBookPointerRef.current &&
        !manualActionInFlightRef.current &&
        (typeof document === 'undefined' || !document.hidden)
      ) {
        const engine = engineRef.current;
        if (engine) {
          await runProgrammaticNavigation(() => engine.goTo(chunk.locator, { preserveAlignment: true })).catch((error: unknown) => {
            log.warn('[Reader TTS] Không thể điều hướng tới vị trí chunk:', error);
          });
        }
      }
    });
    ttsNavigationQueueRef.current = operation;
    await operation;
  };

  const syncOfflineChunkToEpub = async (
    chunk: AudioBookChunkEntry,
    charOffset: number,
    smooth = false,
    options?: {
      textHint?: string;
      onlyIfOutOfView?: boolean;
      sourcePosition?: { spineIndex: number; chapterTextLength: number };
    },
  ) => {
    const engine = engineRef.current;
    if (!engine) return;
    const followMode = Boolean(options?.onlyIfOutOfView);
    const navEpoch = manualNavigationEpochRef.current;
    const isHidden = typeof document !== 'undefined' && document.hidden;
    const resolvedResult = !isHidden && engine.goToSectionOffset
      ? await runProgrammaticNavigation(async () => {
          if (
            followMode &&
            (navEpoch !== manualNavigationEpochRef.current ||
              manualActionInFlightRef.current ||
              isScrubbingBookPointerRef.current ||
              Date.now() < userScrollSuppressFollowUntilRef.current)
          ) {
            return null;
          }
          return engine.goToSectionOffset!(
            options?.sourcePosition?.spineIndex ?? chunk.spineIndex,
            charOffset,
            smooth,
            {
              textHint: options?.textHint,
              chapterLengthHint: options?.sourcePosition?.chapterTextLength ?? chunk.chapterTextLength,
              onlyIfOutOfView: options?.onlyIfOutOfView,
            },
          );
        })
      : await engine.resolveSectionOffsetLocation?.(
          options?.sourcePosition?.spineIndex ?? chunk.spineIndex,
          charOffset,
          options?.textHint,
          options?.sourcePosition?.chapterTextLength ?? chunk.chapterTextLength,
        ).then((loc) => (loc ? { location: loc, scrolled: false } : null));
    if (
      followMode &&
      (navEpoch !== manualNavigationEpochRef.current ||
        manualActionInFlightRef.current ||
        isScrubbingBookPointerRef.current ||
        Date.now() < userScrollSuppressFollowUntilRef.current)
    ) {
      return;
    }
    const resolved = resolvedResult?.location;
    if (!resolved) return;

    const tts = { locator: resolved.locator, offset: charOffset };
    ttsPositionRef.current = tts;
    latestLocationRef.current = resolved;
    lastSyncedOffsetRef.current = charOffset;
    lastSyncedSpineRef.current = options?.sourcePosition?.spineIndex ?? chunk.spineIndex;
    setLocation(resolved);

    if (
      isAudioBookFormat &&
      isBookProgressCompleted(resolved.progress, resolved.current, resolved.total, {
        isLastContentPage: resolved.isLastContentPage,
      })
    ) {
      markEbookCompleted();
    }

    const now = Date.now();
    if (!smooth || now - lastProgressSaveAtRef.current >= 4500) {
      lastProgressSaveAtRef.current = now;
      const audio = buildCurrentAudioResumePosition(chunk.index);
      void saveReaderProgress({
        fileKey,
        format,
        locator: resolved.locator,
        progress: resolved.progress,
        updatedAt: now,
        tts,
        ...(audio ? { audio } : {}),
        ...(ebookCompletedRef.current
          ? { isCompleted: true, completedAt: ebookCompletedAtRef.current ?? now }
          : {}),
      }).catch(() => undefined);
    }
  };

  const syncLivePlaybackPosition = async (
    currentTime: number,
    duration: number,
    chunk?: PreparedReaderChunk,
    unit?: PreparedReaderUnit,
    offlineChunk?: AudioBookChunkEntry,
    copyrightRewrite = false,
    streamDurationEstimateSec?: number,
    streamCompleted = false,
    sentenceCheckpoints?: {
      sourceSpans: SentenceSpan[];
      spokenSpans?: SentenceSpan[];
    },
    isDurationConfirmed = false,
  ) => {
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) {
      return;
    }

    const positionKey = chunk && unit
      ? `${chunk.unitId}:${chunk.startOffset}:${chunk.endOffset}`
      : '';
    if (
      streamDurationEstimateSec !== undefined &&
      positionKey &&
      activeOnlinePositionKeyRef.current !== positionKey
    ) {
      return;
    }

    const isOnlineStream = streamDurationEstimateSec !== undefined;
    const onlineMonotonic = isOnlineStream && chunk && unit
      ? resolveMonotonicOnlinePlaybackState({
          previousLock: onlineChunkProgressLockRef.current,
          positionKey,
          currentTimeSec: currentTime,
          durationSec: duration,
          estimatedDurationSec: streamDurationEstimateSec,
          chunkStartOffset: chunk.startOffset,
          chunkEndOffset: chunk.endOffset,
          streamCompleted,
          isDurationConfirmed,
          sentenceCheckpoints,
        })
      : null;
    if (onlineMonotonic) {
      onlineChunkProgressLockRef.current = onlineMonotonic.nextLock;
    }

    const displayDuration = onlineMonotonic ? onlineMonotonic.durationSec : (streamDurationEstimateSec ?? duration);
    const clampedTime = onlineMonotonic
      ? onlineMonotonic.currentTimeSec
      : Math.min(displayDuration, Math.max(0, currentTime));
    const chunkIndex = offlineChunk?.index ??
      (streamDurationEstimateSec !== undefined ? ttsCursorRef.current.chunkIndex : undefined);
    const prevUi = playbackProgressRef.current;
    if (
      !prevUi ||
      prevUi.chunkIndex !== chunkIndex ||
      Math.abs(prevUi.duration - displayDuration) >= 0.5 ||
      Math.abs(clampedTime - prevUi.currentTime) >= 0.25
    ) {
      const nextUi = { currentTime: clampedTime, duration: displayDuration, chunkIndex };
      playbackProgressRef.current = nextUi;
      setPlaybackProgress(nextUi);
    }

    const now = Date.now();
    if (
      isScrubbingBookPointerRef.current ||
      manualActionInFlightRef.current ||
      now < userScrollSuppressFollowUntilRef.current
    ) return;
    const followNavEpoch = manualNavigationEpochRef.current;
    if (!streamCompleted && now - playbackProgressSyncAtRef.current < 500) return;

    const measuredFraction = streamDurationEstimateSec !== undefined
      ? estimateOnlinePlaybackFraction(clampedTime, displayDuration)
      : estimateOnlinePlaybackFraction(clampedTime, duration);
    const fraction = onlineMonotonic
      ? onlineMonotonic.fraction
      : (streamDurationEstimateSec !== undefined && !streamCompleted
          ? Math.min(0.98, measuredFraction)
          : measuredFraction);
    if (offlineChunk) {
      if (now - lastProgressSaveAtRef.current >= 10000 && latestLocationRef.current && positionRestoreSettledRef.current) {
        lastProgressSaveAtRef.current = now;
        const audio = buildCurrentAudioResumePosition(offlineChunk.index);
        if (audio) {
          void saveReaderProgress({
            fileKey,
            format,
            locator: latestLocationRef.current.locator,
            progress: latestLocationRef.current.progress,
            updatedAt: now,
            ...(ttsPositionRef.current ? { tts: ttsPositionRef.current } : {}),
            audio,
            ...(ebookCompletedRef.current
              ? { isCompleted: true, completedAt: ebookCompletedAtRef.current ?? now }
              : {}),
          }, { immediate: true }).catch(() => undefined);
        }
      }
      const scriptText = offlineScriptsRef.current?.[offlineChunk.index] || '';
      const sourcePosition = mapAudioBookChunkFractionToSource(
        offlineChunk,
        fraction,
        scriptText.length || undefined,
        scriptText || undefined,
      );
      const spokenOffset = sourcePosition.charOffset;
      const sameSpine = lastSyncedSpineRef.current === sourcePosition.spineIndex;
      if (
        sameSpine &&
        lastSyncedOffsetRef.current >= 0 &&
        Math.abs(spokenOffset - lastSyncedOffsetRef.current) < 30 &&
        fraction < 0.96
      ) {
        return;
      }
      if (
        followNavEpoch !== manualNavigationEpochRef.current ||
        manualActionInFlightRef.current ||
        Date.now() < userScrollSuppressFollowUntilRef.current
      ) {
        return;
      }
      playbackProgressSyncAtRef.current = now;
      lastSyncedOffsetRef.current = spokenOffset;
      lastSyncedSpineRef.current = sourcePosition.spineIndex;
      const textHint = getSafeOfflineScriptTextHint(offlineChunk, scriptText, fraction);
      await syncOfflineChunkToEpub(offlineChunk, spokenOffset, true, {
        textHint,
        onlyIfOutOfView: true,
        sourcePosition,
      });
      return;
    }

    if (!chunk || !unit) {
      return;
    }
    const spokenOffset = onlineMonotonic
      ? onlineMonotonic.spokenOffset
      : copyrightRewrite
        ? Math.min(chunk.endOffset, Math.max(chunk.startOffset,
            Math.round(chunk.startOffset + (chunk.endOffset - chunk.startOffset) * fraction)))
        : Math.round(chunk.startOffset + (chunk.endOffset - chunk.startOffset) * fraction);
    const minDelta = sentenceCheckpoints && sentenceCheckpoints.sourceSpans.length > 0 ? 25 : 50;
    if (
      lastSyncedOffsetRef.current >= 0 &&
      (spokenOffset < lastSyncedOffsetRef.current ||
        (Math.abs(spokenOffset - lastSyncedOffsetRef.current) < minDelta && fraction < 0.96)) &&
      !streamCompleted
    ) {
      return;
    }

    playbackProgressSyncAtRef.current = now;
    lastSyncedOffsetRef.current = spokenOffset;
    const positionSyncRevision = ++onlinePositionSyncRevisionRef.current;

    try {
      const pos = await unit.source.positionAtOffset(spokenOffset);
      if (
        positionSyncRevision !== onlinePositionSyncRevisionRef.current ||
        followNavEpoch !== manualNavigationEpochRef.current ||
        activeOnlinePositionKeyRef.current !== positionKey ||
        isScrubbingBookPointerRef.current ||
        manualActionInFlightRef.current ||
        Date.now() < userScrollSuppressFollowUntilRef.current
      ) {
        return;
      }
      const isChapterStartFallback = isUnresolvedChapterStartFallback({
        spokenOffset,
        chunkStartOffset: chunk.startOffset,
        resolvedLocator: pos.locator,
        unitStartLocator: unit.source.locator,
      });
      const previousLocation = latestLocationRef.current;
      const mergedLocation: ReaderLocation = {
        ...pos,
        current: pos.current ?? previousLocation?.current,
        total: pos.total ?? previousLocation?.total,
        progress:
          previousLocation &&
          Number.isFinite(previousLocation.progress) &&
          pos.progress < previousLocation.progress &&
          previousLocation.progress - pos.progress < 0.15
            ? previousLocation.progress
            : pos.progress,
      };
      const nextTts = { locator: pos.locator, offset: pos.resumeOffset ?? spokenOffset };
      ttsPositionRef.current = nextTts;
      latestLocationRef.current = mergedLocation;
      setLocation(mergedLocation);

      if (!isChapterStartFallback && (typeof document === 'undefined' || !document.hidden)) {
        const unitFraction = pos.locatorProgress ?? (spokenOffset / Math.max(1, unit.source.text.length));
        void runProgrammaticNavigation(async () => {
          if (
            positionSyncRevision !== onlinePositionSyncRevisionRef.current ||
            followNavEpoch !== manualNavigationEpochRef.current ||
            manualActionInFlightRef.current ||
            isScrubbingBookPointerRef.current ||
            Date.now() < userScrollSuppressFollowUntilRef.current
          ) {
            return;
          }
          await engineRef.current?.syncTtsPosition?.(pos.locator, unitFraction);
        });
      }

      if (now - lastProgressSaveAtRef.current >= 15000) {
        lastProgressSaveAtRef.current = now;
        void saveReaderProgress({
          fileKey,
          format,
          locator: pos.locator,
          progress: pos.progress,
          updatedAt: now,
          tts: nextTts,
        }).catch(() => undefined);
      }
    } catch (error) {
      log.warn('[Reader TTS] Không thể đồng bộ vị trí trang theo audio:', error);
    }
  };

  const playReaderAudio = async (
    audioBlob: Blob,
    signal: AbortSignal,
    context?: {
      subtitle?: string;
      chunk?: PreparedReaderChunk;
      unit?: PreparedReaderUnit;
      offlineChunk?: AudioBookChunkEntry;
      startTimeSec?: number;
      startFraction?: number;
      base64?: string;
      preAssignedPlaybackId?: string;
      isPreQueued?: boolean;
      onPlaybackIdAssigned?: (playbackId: string) => void;
      onNativePlaybackStarted?: (playbackId: string) => void;
      isCopyrightRewrite?: boolean;
    },
  ): Promise<void> => {
    if (signal.aborted) throw new DOMException('Đã dừng đọc sách.', 'AbortError');

    if (isNativeBackgroundAudio) {
      // Assign playbackId upfront BEFORE async base64 / listener registration to prevent races.
      let activePlaybackId = context?.preAssignedPlaybackId || createPlaybackUuid();
      let usedPreAssignedFallback = !context?.isPreQueued;
      let fallbackFromPlaybackId: string | null = null;
      let fallbackDispatching = false;
      let directPlayDispatching = false;
      let cachedBase64 = context?.base64 || '';
      nativePlaybackIdRef.current = activePlaybackId;
      context?.onPlaybackIdAssigned?.(activePlaybackId);
      if (!context?.isPreQueued && !cachedBase64) {
        cachedBase64 = await blobToBase64(audioBlob);
        if (signal.aborted) throw new DOMException('Đã dừng đọc sách.', 'AbortError');
      }
      const bookTitle = title || filePath.split('/').pop() || 'Kho sách';
      const subtitle = context?.subtitle || 'Đang phát đọc sách';
      const listeners: Array<{ remove: () => Promise<void> }> = [];
      let cleanedUp = false;
      if (context?.chunk && context?.unit) {
        activeOnlinePlaybackContextRef.current = {
          playbackId: activePlaybackId,
          chunk: context.chunk,
          unit: context.unit,
          estimatedDurationSec: Math.max(1, (context.chunk.text.length * 75) / 1000),
          isCopyrightRewrite: context.isCopyrightRewrite,
          completedPrefixDurationSec: 0,
        };
      }

      const cleanupListeners = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (activeOnlinePlaybackContextRef.current?.playbackId === activePlaybackId) {
          activeOnlinePlaybackContextRef.current = null;
        }
        if (nativePlaybackIdRef.current === activePlaybackId) {
          nativePlaybackIdRef.current = null;
        }
        if (activeNativePlaybackRef.current?.playbackId === activePlaybackId) {
          activeNativePlaybackRef.current = null;
        }
        for (const handle of listeners) {
          void handle.remove().catch(() => undefined);
        }
      };

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let lastProgressEventAt = 0;
        let nativeStatePollTimer: number | null = null;
        const finishResolve = () => {
          if (settled) return;
          settled = true;
          if (nativeStatePollTimer !== null) window.clearInterval(nativeStatePollTimer);
          signal.removeEventListener('abort', handleAbort);
          cleanupListeners();
          resolve();
        };
        const finishReject = (error: unknown) => {
          if (settled) return;
          settled = true;
          if (nativeStatePollTimer !== null) window.clearInterval(nativeStatePollTimer);
          signal.removeEventListener('abort', handleAbort);
          cleanupListeners();
          reject(error);
        };
        const handleAbort = () => {
          log.tts('audio.playback.aborted', { format, audioBytes: audioBlob.size, native: true });
          void BackgroundReaderAudio.pauseAudio().catch(() => undefined);
          finishReject(new DOMException('Đã dừng đọc sách.', 'AbortError'));
        };
        const switchToFallbackPlaybackId = () => {
          const previousId = activePlaybackId;
          const nextId = createPlaybackUuid();
          usedPreAssignedFallback = true;
          fallbackFromPlaybackId = previousId;
          fallbackDispatching = true;
          activePlaybackId = nextId;
          nativePlaybackIdRef.current = nextId;
          context?.onPlaybackIdAssigned?.(nextId);
          if (activeNativePlaybackRef.current?.playbackId === previousId) {
            activeNativePlaybackRef.current.playbackId = nextId;
            activeNativePlaybackRef.current.isDispatching = true;
          }
          return { previousId, nextId };
        };
        const startDirectPlayAudio = async () => {
          if (settled) return;
          if (signal.aborted) {
            handleAbort();
            return;
          }
          directPlayDispatching = true;
          if (activeNativePlaybackRef.current?.playbackId === activePlaybackId) {
            activeNativePlaybackRef.current.isDispatching = true;
          }
          try {
            const base64ToPlay = cachedBase64 || await blobToBase64(audioBlob);
            cachedBase64 = base64ToPlay;
            if (settled) return;
            if (signal.aborted) {
              handleAbort();
              return;
            }
            log.tts('audio.playback.start', {
              format,
              audioBytes: audioBlob.size,
              mimeType: audioBlob.type,
              native: true,
            });
            await BackgroundReaderAudio.playAudio({
              playbackId: activePlaybackId,
              base64: base64ToPlay,
              mimeType: audioBlob.type || 'audio/wav',
              title: bookTitle,
              subtitle,
              ...(context?.startTimeSec && context.startTimeSec > 0.05
                ? { startTimeSec: context.startTimeSec }
                : {}),
            });
            context?.onNativePlaybackStarted?.(activePlaybackId);
          } finally {
            directPlayDispatching = false;
            fallbackDispatching = false;
            fallbackFromPlaybackId = null;
            if (activeNativePlaybackRef.current?.playbackId === activePlaybackId) {
              activeNativePlaybackRef.current.isDispatching = false;
            }
          }
          if (settled) return;
          if (signal.aborted) {
            handleAbort();
          }
        };

        signal.addEventListener('abort', handleAbort, { once: true });
        activeNativePlaybackRef.current = {
          playbackId: activePlaybackId,
          sawPlaying: false,
          isDispatching: !context?.isPreQueued,
          resolveEnded: finishResolve,
        };

        nativeStatePollTimer = window.setInterval(() => {
          if (settled) return;
          void BackgroundReaderAudio.getPlaybackState()
            .then((liveState) => {
              if (settled || signal.aborted || !liveState) return;
              const decision = resolveNativeActivePlaybackSnapshot(liveState, {
                activePlaybackId,
                sawPlaying: Boolean(activeNativePlaybackRef.current?.sawPlaying),
                isDispatching: directPlayDispatching || fallbackDispatching,
                fallbackFromPlaybackId: fallbackDispatching ? fallbackFromPlaybackId : null,
              });
              if (decision === 'ignore') return;
              if (decision === 'ended') {
                if (liveState.playbackId && liveState.playbackId !== activePlaybackId) {
                  log.tts('audio.native-state.playback-id-changed', {
                    format,
                    expectedPlaybackId: activePlaybackId,
                    livePlaybackId: liveState.playbackId,
                  });
                }
                finishResolve();
                return;
              }
              if (liveState.state === 'playing' || liveState.state === 'paused') {
                if (activeNativePlaybackRef.current?.playbackId === activePlaybackId && liveState.state === 'playing') {
                  activeNativePlaybackRef.current.sawPlaying = true;
                }
                const withinResumeGrace =
                  liveState.state === 'paused' &&
                  Date.now() - lastAudioResumeAtRef.current < 1200;
                const unstartedPausedSnapshot =
                  liveState.state === 'paused' &&
                  !activeNativePlaybackRef.current?.sawPlaying &&
                  liveState.duration <= 0 &&
                  liveState.currentTime <= 0;
                if (
                  ttsPlayerStatusRef.current !== liveState.state &&
                  !withinResumeGrace &&
                  !unstartedPausedSnapshot
                ) {
                  updateTtsPlayerState(
                    liveState.state,
                    liveState.state === 'paused' ? 'Đã tạm dừng.' : 'Đang phát.',
                  );
                }
                if (
                  (typeof document === 'undefined' || document.visibilityState === 'visible') &&
                  liveState.duration > 0 &&
                  !isScrubbingAudioPointerRef.current &&
                  Date.now() - lastProgressEventAt >= 1500
                ) {
                  lastProgressEventAt = Date.now();
                  void syncLivePlaybackPosition(
                    liveState.currentTime,
                    liveState.duration,
                    context?.chunk,
                    context?.unit,
                    context?.offlineChunk,
                    context?.isCopyrightRewrite,
                  );
                }
              }
            })
            .catch(() => undefined);
        }, 500);

        void (async () => {
          try {
            listeners.push(
              await BackgroundReaderAudio.addListener('playbackProgress', (event) => {
                if (event.playbackId !== activePlaybackId) return;
                lastProgressEventAt = Date.now();
                checkSleepTimerExpiration();
                if (activeNativePlaybackRef.current?.playbackId === activePlaybackId) {
                  activeNativePlaybackRef.current.sawPlaying = true;
                }
                void syncLivePlaybackPosition(
                  event.currentTime,
                  event.duration,
                  context?.chunk,
                  context?.unit,
                  context?.offlineChunk,
                  context?.isCopyrightRewrite,
                );
              }),
              await BackgroundReaderAudio.addListener('queuedAudioStarted', (event) => {
                if (event.afterPlaybackId !== activePlaybackId) return;
                log.tts('audio.playback.queued-started', {
                  format,
                  afterPlaybackId: event.afterPlaybackId,
                  nextPlaybackId: event.playbackId,
                  native: true,
                });
                finishResolve();
              }),
              await BackgroundReaderAudio.addListener('playbackEnded', (event) => {
                if (event.playbackId !== activePlaybackId) return;
                log.tts('audio.playback.ended', { format, audioBytes: audioBlob.size, native: true });
                finishResolve();
              }),
              await BackgroundReaderAudio.addListener('playbackError', (event) => {
                if (event.playbackId !== activePlaybackId) return;
                if (!usedPreAssignedFallback && !activeNativePlaybackRef.current?.sawPlaying) {
                  const { previousId, nextId } = switchToFallbackPlaybackId();
                  log.tts('audio.playback.queued-fallback', {
                    format,
                    playbackId: previousId,
                    fallbackPlaybackId: nextId,
                    reason: event.message || 'prequeued-playback-error',
                    native: true,
                  });
                  void startDirectPlayAudio().catch((err) => finishReject(err));
                  return;
                }
                log.tts('audio.playback.error', {
                  format,
                  audioBytes: audioBlob.size,
                  message: event.message,
                  native: true,
                });
                finishReject(new Error(event.message || 'Không phát được âm thanh nền trên thiết bị.'));
              }),
            );

            if (settled) {
              for (const handle of listeners.splice(0)) {
                void handle.remove().catch(() => undefined);
              }
              return;
            }
            if (signal.aborted) {
              handleAbort();
              return;
            }

            if (context?.isPreQueued && context?.preAssignedPlaybackId && !usedPreAssignedFallback) {
              const liveState = await BackgroundReaderAudio.getPlaybackState().catch(() => null);
              if (settled) return;
              if (signal.aborted) {
                handleAbort();
                return;
              }
              if (usedPreAssignedFallback) {
                return;
              }
              if (liveState && liveState.playbackId === activePlaybackId) {
                if (liveState.errorMessage) {
                  const { previousId, nextId } = switchToFallbackPlaybackId();
                  log.tts('audio.playback.queued-fallback', {
                    format,
                    playbackId: previousId,
                    fallbackPlaybackId: nextId,
                    reason: liveState.errorMessage,
                    native: true,
                  });
                } else {
                  const snapshotOutcome = getNativePlaybackSnapshotOutcome(liveState.state);
                  if (snapshotOutcome === 'ended' || liveState.endedPlaybackId === activePlaybackId) {
                    if (liveState.duration > 0) {
                      finishResolve();
                      return;
                    }
                    const { previousId, nextId } = switchToFallbackPlaybackId();
                    log.tts('audio.playback.queued-fallback', {
                      format,
                      playbackId: previousId,
                      fallbackPlaybackId: nextId,
                      reason: liveState.endedPlaybackId === activePlaybackId ? 'ended-before-attach' : 'idle-before-start',
                      native: true,
                    });
                  } else if (snapshotOutcome === 'active') {
                    if (
                      liveState.state === 'paused' &&
                      liveState.duration <= 0 &&
                      liveState.currentTime <= 0
                    ) {
                      const { previousId, nextId } = switchToFallbackPlaybackId();
                      log.tts('audio.playback.queued-fallback', {
                        format,
                        playbackId: previousId,
                        fallbackPlaybackId: nextId,
                        reason: 'paused-unprepared',
                        native: true,
                      });
                    } else {
                      if (activeNativePlaybackRef.current?.playbackId === activePlaybackId && liveState.state === 'playing') {
                        activeNativePlaybackRef.current.sawPlaying = true;
                      }
                      if (liveState.state === 'paused') {
                        updateTtsPlayerState('paused', 'Đã tạm dừng.');
                      } else if (ttsPlayerStatusRef.current !== 'playing') {
                        updateTtsPlayerState('playing', 'Đang phát.');
                      }
                      if (liveState.duration > 0 && !isScrubbingAudioPointerRef.current) {
                        lastProgressEventAt = Date.now();
                        void syncLivePlaybackPosition(
                          liveState.currentTime,
                          liveState.duration,
                          context?.chunk,
                          context?.unit,
                          context?.offlineChunk,
                          context?.isCopyrightRewrite,
                        );
                      }
                      context?.onNativePlaybackStarted?.(activePlaybackId);
                      return;
                    }
                  } else {
                    if (liveState.duration > 0 && !isScrubbingAudioPointerRef.current) {
                      lastProgressEventAt = Date.now();
                      void syncLivePlaybackPosition(
                        liveState.currentTime,
                        liveState.duration,
                        context?.chunk,
                        context?.unit,
                        context?.offlineChunk,
                        context?.isCopyrightRewrite,
                      );
                    }
                    context?.onNativePlaybackStarted?.(activePlaybackId);
                    return;
                  }
                }
              } else {
                const { previousId, nextId } = switchToFallbackPlaybackId();
                log.tts('audio.playback.queued-fallback', {
                  format,
                  playbackId: previousId,
                  fallbackPlaybackId: nextId,
                  reason: liveState?.playbackId ? `mismatch:${liveState.playbackId}` : 'no-live-state',
                  native: true,
                });
              }
            }

            if (settled) return;
            await startDirectPlayAudio();
          } catch (error) {
            finishReject(error);
          }
        })();
      });
      return;
    }

    const audioUrl = URL.createObjectURL(audioBlob);
    speechAudioUrlRef.current = audioUrl;
    const audio = new Audio(audioUrl);
    audio.volume = ttsSettingsRef.current.ambientBedEnabled === true ? 0.9 : 1.0;
    speechAudioRef.current = audio;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        audio.removeEventListener('ended', handleEnded);
        audio.removeEventListener('error', handleError);
        audio.removeEventListener('timeupdate', handleTimeUpdate);
        audio.removeEventListener('loadedmetadata', handleLoadedMetadata);
        signal.removeEventListener('abort', handleAbort);
        if (speechAudioRef.current === audio) speechAudioRef.current = null;
        if (speechAudioUrlRef.current === audioUrl) {
          URL.revokeObjectURL(audioUrl);
          speechAudioUrlRef.current = null;
        }
      };
      const handleLoadedMetadata = () => {
        if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
        const targetTime = context?.startTimeSec && context.startTimeSec > 0.05
          ? context.startTimeSec
          : context?.startFraction && context.startFraction > 0.03
            ? audio.duration * context.startFraction
            : 0;
        if (targetTime > 0.05) {
          audio.currentTime = Math.min(targetTime, Math.max(0, audio.duration - 0.3));
        }
        playbackProgressRef.current = {
          currentTime: audio.currentTime,
          duration: audio.duration,
          chunkIndex: context?.offlineChunk?.index,
        };
        setPlaybackProgress(playbackProgressRef.current);
      };
      const handleTimeUpdate = () => {
        void syncLivePlaybackPosition(
          audio.currentTime,
          audio.duration,
          context?.chunk,
          context?.unit,
          context?.offlineChunk,
          context?.isCopyrightRewrite,
        );
      };
      const handleEnded = () => {
        log.tts('audio.playback.ended', { format, audioBytes: audioBlob.size });
        cleanup();
        resolve();
      };
      const handleError = () => {
        log.tts('audio.playback.error', {
          format,
          audioBytes: audioBlob.size,
          audioErrorCode: audio.error?.code || null,
        });
        cleanup();
        reject(new Error('Không phát được âm thanh Gemini TTS trên thiết bị.'));
      };
      const handleAbort = () => {
        log.tts('audio.playback.aborted', { format, audioBytes: audioBlob.size });
        audio.pause();
        cleanup();
        reject(new DOMException('Đã dừng đọc sách.', 'AbortError'));
      };
      audio.addEventListener('loadedmetadata', handleLoadedMetadata, { once: true });
      audio.addEventListener('timeupdate', handleTimeUpdate);
      audio.addEventListener('ended', handleEnded, { once: true });
      audio.addEventListener('error', handleError, { once: true });
      signal.addEventListener('abort', handleAbort, { once: true });
      log.tts('audio.playback.start', {
        format,
        audioBytes: audioBlob.size,
        mimeType: audioBlob.type,
      });
      void audio.play().catch((error: unknown) => {
        log.tts('audio.playback.start-failure', {
          format,
          message: error instanceof Error ? error.message : String(error),
        });
        cleanup();
        reject(error);
      });
    });
  };

  const playOnlineStreamSession = async (
    streamResult: OnlineTtsStreamResult,
    signal: AbortSignal,
    context: {
      subtitle: string;
      chunk: PreparedReaderChunk;
      unit: PreparedReaderUnit;
      estimatedDurationSec: number;
      onPlaybackIdAssigned?: (playbackId: string) => void;
      onNativePlaybackStarted?: (playbackId: string) => void;
      onPlaybackProgress?: (info: {
        currentTimeSec: number;
        durationSec: number;
        activePlaybackId?: string;
        hasPendingSecondHalf?: boolean;
      }) => void;
    },
  ): Promise<number> => {
    if (signal.aborted) throw new DOMException('Đã dừng đọc sách.', 'AbortError');

    const sourceSpans = extractSentenceCheckpoints(context.chunk.text, context.chunk.startOffset);
    const spokenSpans = streamResult.spokenText
      ? extractSentenceCheckpoints(streamResult.spokenText)
      : undefined;
    const sentenceCheckpoints = { sourceSpans, spokenSpans };

    if (streamResult.kind === 'native-stream') {
      const firstHalfPlaybackId = streamResult.playbackId;
      let activePlaybackId = streamResult.playbackId;
      let completedPrefixDurationSec = 0;
      let chainedSecondHalfId: string | null = null;
      let secondHalfPromise: Promise<{ playbackId: string; queued: boolean; targetNotActive?: boolean }> | null = null;
      const observedDurationByPlaybackId = new Map<string, number>();
      const recordObservedDuration = (playbackId: string, duration: number) => {
        if (!playbackId || !Number.isFinite(duration) || duration <= 0) return;
        observedDurationByPlaybackId.set(
          playbackId,
          Math.max(observedDurationByPlaybackId.get(playbackId) || 0, duration),
        );
      };
      const switchToSecondHalf = (nextPlaybackId: string) => {
        if (activePlaybackId === firstHalfPlaybackId) {
          completedPrefixDurationSec = Math.max(
            completedPrefixDurationSec,
            observedDurationByPlaybackId.get(firstHalfPlaybackId) || 0,
          );
        }
        activePlaybackId = nextPlaybackId;
        nativePlaybackIdRef.current = activePlaybackId;
        activeOnlinePlaybackContextRef.current = {
          playbackId: activePlaybackId,
          chunk: context.chunk,
          unit: context.unit,
          estimatedDurationSec: context.estimatedDurationSec,
          isCopyrightRewrite: streamResult.isCopyrightRewrite,
          sentenceCheckpoints,
          completedPrefixDurationSec,
        };
        context.onPlaybackIdAssigned?.(activePlaybackId);
        if (activeNativePlaybackRef.current) {
          activeNativePlaybackRef.current.playbackId = activePlaybackId;
          activeNativePlaybackRef.current.sawPlaying = true;
        }
      };
      const totalObservedDuration = () =>
        Array.from(observedDurationByPlaybackId.values()).reduce((total, value) => total + value, 0);
      nativePlaybackIdRef.current = activePlaybackId;
      activeOnlinePlaybackContextRef.current = {
        playbackId: activePlaybackId,
        chunk: context.chunk,
        unit: context.unit,
        estimatedDurationSec: context.estimatedDurationSec,
        isCopyrightRewrite: streamResult.isCopyrightRewrite,
        sentenceCheckpoints,
        completedPrefixDurationSec,
      };
      context.onPlaybackIdAssigned?.(activePlaybackId);

      const listeners: Array<{ remove: () => Promise<void> }> = [];
      let cleanedUp = false;
      const cleanupListeners = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (activeOnlinePlaybackContextRef.current?.playbackId === activePlaybackId) {
          activeOnlinePlaybackContextRef.current = null;
        }
        if (nativePlaybackIdRef.current === activePlaybackId) {
          nativePlaybackIdRef.current = null;
        }
        if (activeNativePlaybackRef.current?.playbackId === activePlaybackId) {
          activeNativePlaybackRef.current = null;
        }
        for (const handle of listeners) {
          void handle.remove().catch(() => undefined);
        }
      };

      const startSecondHalfPreparation = (firstId: string) => {
        if (!streamResult.prepareSecondHalf || secondHalfPromise) return;
        secondHalfPromise = streamResult.prepareSecondHalf(firstId)
          .then((secondRes) => {
            if (secondRes.queued) {
              chainedSecondHalfId = secondRes.playbackId;
            }
            return secondRes;
          });
      };

      await new Promise<number>((resolve, reject) => {
        let settled = false;
        let lastProgressEventAt = 0;
        let nativeStatePollTimer: number | null = null;

        const finishResolve = () => {
          if (settled) return;
          settled = true;
          if (nativeStatePollTimer !== null) window.clearInterval(nativeStatePollTimer);
          signal.removeEventListener('abort', handleAbort);
          cleanupListeners();
          resolve(totalObservedDuration());
        };

        const finishReject = (error: unknown) => {
          if (settled) return;
          settled = true;
          if (nativeStatePollTimer !== null) window.clearInterval(nativeStatePollTimer);
          signal.removeEventListener('abort', handleAbort);
          cleanupListeners();
          reject(error);
        };

        const handleAbort = () => {
          log.tts('stream.playback.aborted', { format, playbackId: activePlaybackId, native: true });
          void BackgroundReaderAudio.cancelTtsStream({ playbackId: activePlaybackId }).catch(() => undefined);
          void BackgroundReaderAudio.pauseAudio().catch(() => undefined);
          finishReject(new DOMException('Đã dừng đọc sách.', 'AbortError'));
        };

        const handleFirstSegmentEnded = async () => {
          if (settled) return;
          if (secondHalfPromise) {
            try {
              const secondRes = await secondHalfPromise;
              if (settled || signal.aborted) return;
              if (secondRes.queued) {
                switchToSecondHalf(secondRes.playbackId);
                secondHalfPromise = null;
                return;
              }
              if (secondRes.targetNotActive) {
                secondHalfPromise = null;
                if (streamResult.prepareSecondHalf) {
                  const directSecond = await streamResult.prepareSecondHalf();
                  if (settled || signal.aborted) return;
                  switchToSecondHalf(directSecond.playbackId);
                  return;
                }
              }
            } catch (err) {
              finishReject(err);
              return;
            }
          }
          finishResolve();
        };

        signal.addEventListener('abort', handleAbort, { once: true });
        activeNativePlaybackRef.current = {
          playbackId: activePlaybackId,
          sawPlaying: !streamResult.queued,
          isDispatching: false,
          resolveEnded: finishResolve,
        };

        if (!streamResult.queued) {
          context.onNativePlaybackStarted?.(activePlaybackId);
          startSecondHalfPreparation(activePlaybackId);
        }

        nativeStatePollTimer = window.setInterval(() => {
          if (settled) return;
          void BackgroundReaderAudio.getPlaybackState()
            .then((liveState) => {
              if (settled || signal.aborted || !liveState) return;
              if (chainedSecondHalfId && liveState.playbackId === chainedSecondHalfId) {
                switchToSecondHalf(chainedSecondHalfId);
                chainedSecondHalfId = null;
                secondHalfPromise = null;
              }
              if (liveState.playbackId === activePlaybackId) {
                recordObservedDuration(activePlaybackId, liveState.duration);
              }
              const decision = resolveNativeActivePlaybackSnapshot(liveState, {
                activePlaybackId,
                sawPlaying: Boolean(activeNativePlaybackRef.current?.sawPlaying),
                isDispatching: false,
              });
              if (decision === 'ignore') return;
              if (decision === 'ended') {
                void handleFirstSegmentEnded();
                return;
              }
              if (liveState.state === 'playing' || liveState.state === 'paused') {
                if (activeNativePlaybackRef.current?.playbackId === activePlaybackId && liveState.state === 'playing') {
                  activeNativePlaybackRef.current.sawPlaying = true;
                }
                const withinResumeGrace =
                  liveState.state === 'paused' &&
                  Date.now() - lastAudioResumeAtRef.current < 1200;
                if (ttsPlayerStatusRef.current !== liveState.state && !withinResumeGrace) {
                  updateTtsPlayerState(
                    liveState.state,
                    liveState.state === 'paused' ? 'Đã tạm dừng.' : 'Đang phát.',
                  );
                }
                if (liveState.state === 'playing' && liveState.duration > 0) {
                  const elapsedSec = completedPrefixDurationSec + Math.max(0, liveState.currentTime || 0);
                  const hasPendingSecondHalf = Boolean(
                    streamResult.prepareSecondHalf && activePlaybackId === firstHalfPlaybackId,
                  );
                  const isDurConfirmed = isStreamingDurationFinal({
                    durationSec: liveState.duration,
                    durationFinal: liveState.durationFinal,
                    hasPendingSecondHalf,
                  });
                  const durSec = isDurConfirmed
                    ? completedPrefixDurationSec + liveState.duration
                    : Math.max(
                        context.estimatedDurationSec,
                        completedPrefixDurationSec + Math.max(0, liveState.duration || 0),
                      );
                  context.onPlaybackProgress?.({
                    currentTimeSec: elapsedSec,
                    durationSec: durSec,
                    activePlaybackId,
                    hasPendingSecondHalf,
                  });
                }
                if (
                  liveState.duration > 0 &&
                  !isScrubbingAudioPointerRef.current &&
                  Date.now() - lastProgressEventAt >= 800
                ) {
                  lastProgressEventAt = Date.now();
                  const hasPendingSecondHalf = Boolean(
                    streamResult.prepareSecondHalf && activePlaybackId === firstHalfPlaybackId,
                  );
                  const isDurConfirmed = isStreamingDurationFinal({
                    durationSec: liveState.duration,
                    durationFinal: liveState.durationFinal,
                    hasPendingSecondHalf,
                  });
                  const durSec = isDurConfirmed
                    ? completedPrefixDurationSec + liveState.duration
                    : Math.max(
                        context.estimatedDurationSec,
                        completedPrefixDurationSec + Math.max(0, liveState.duration || 0),
                      );
                  void syncLivePlaybackPosition(
                    completedPrefixDurationSec + liveState.currentTime,
                    durSec,
                    context.chunk,
                    context.unit,
                    undefined,
                    streamResult.isCopyrightRewrite,
                    context.estimatedDurationSec,
                    false,
                    sentenceCheckpoints,
                    isDurConfirmed,
                  );
                }
              }
            })
            .catch(() => undefined);
        }, 500);

        void (async () => {
          try {
            listeners.push(
              await BackgroundReaderAudio.addListener('playbackProgress', (event) => {
                if (event.playbackId !== activePlaybackId) return;
                lastProgressEventAt = Date.now();
                checkSleepTimerExpiration();
                recordObservedDuration(activePlaybackId, event.duration);
                if (activeNativePlaybackRef.current?.playbackId === activePlaybackId) {
                  activeNativePlaybackRef.current.sawPlaying = true;
                }
                const elapsedSec = completedPrefixDurationSec + Math.max(0, event.currentTime || 0);
                const hasPendingSecondHalf = Boolean(
                  streamResult.prepareSecondHalf && activePlaybackId === firstHalfPlaybackId,
                );
                const isDurConfirmed = isStreamingDurationFinal({
                  durationSec: event.duration,
                  durationFinal: event.durationFinal,
                  hasPendingSecondHalf,
                });
                const durSec = isDurConfirmed
                  ? completedPrefixDurationSec + event.duration
                  : Math.max(
                      context.estimatedDurationSec,
                      completedPrefixDurationSec + Math.max(0, event.duration || 0),
                    );
                context.onPlaybackProgress?.({
                  currentTimeSec: elapsedSec,
                  durationSec: durSec,
                  activePlaybackId,
                  hasPendingSecondHalf,
                });
                void syncLivePlaybackPosition(
                  elapsedSec,
                  durSec,
                  context.chunk,
                  context.unit,
                  undefined,
                  streamResult.isCopyrightRewrite,
                  context.estimatedDurationSec,
                  false,
                  sentenceCheckpoints,
                  isDurConfirmed,
                );
              }),
              await BackgroundReaderAudio.addListener('queuedAudioStarted', (event) => {
                if (chainedSecondHalfId && event.playbackId === chainedSecondHalfId && event.afterPlaybackId === activePlaybackId) {
                  switchToSecondHalf(chainedSecondHalfId);
                  chainedSecondHalfId = null;
                  secondHalfPromise = null;
                  return;
                }
                if (event.playbackId === activePlaybackId) {
                  if (activeNativePlaybackRef.current?.playbackId === activePlaybackId) {
                    activeNativePlaybackRef.current.sawPlaying = true;
                  }
                  context.onNativePlaybackStarted?.(activePlaybackId);
                  startSecondHalfPreparation(activePlaybackId);
                  return;
                }
                if (event.afterPlaybackId === activePlaybackId && !secondHalfPromise) {
                  finishResolve();
                }
              }),
              await BackgroundReaderAudio.addListener('playbackEnded', (event) => {
                if (event.playbackId !== activePlaybackId) return;
                void handleFirstSegmentEnded();
              }),
              await BackgroundReaderAudio.addListener('playbackError', (event) => {
                if (event.playbackId !== activePlaybackId) return;
                finishReject(new Error(event.message || 'Không phát được luồng âm thanh nền.'));
              }),
            );

            if (settled || signal.aborted) {
              for (const handle of listeners.splice(0)) {
                void handle.remove().catch(() => undefined);
              }
              return;
            }
            if (streamResult.queued) {
              const liveState = await BackgroundReaderAudio.getPlaybackState().catch(() => null);
              if (settled || signal.aborted) return;
              if (liveState?.playbackId === activePlaybackId) {
                recordObservedDuration(activePlaybackId, liveState.duration);
              }
              if (liveState?.playbackId === activePlaybackId) {
                if (activeNativePlaybackRef.current?.playbackId === activePlaybackId) {
                  activeNativePlaybackRef.current.sawPlaying = true;
                }
                context.onNativePlaybackStarted?.(activePlaybackId);
                startSecondHalfPreparation(activePlaybackId);
              } else if (liveState?.endedPlaybackId === activePlaybackId) {
                void handleFirstSegmentEnded();
              } else {
                // Target pre-queued stream is still queued behind previous chunk or ready soon
                context.onNativePlaybackStarted?.(activePlaybackId);
                startSecondHalfPreparation(activePlaybackId);
              }
            }
          } catch (error) {
            finishReject(error);
          }
        })();
      });
      return totalObservedDuration();
    }

    // Web progressive AudioContext PCM stream playback
    const playWebHandle = async (handle: WebPcmStreamHandle, prefixDurationSec = 0): Promise<number> => {
      speechStreamRef.current = handle;
      return await new Promise<number>((resolve, reject) => {
        let settled = false;
        const finishResolve = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', handleAbort);
          if (speechStreamRef.current === handle) speechStreamRef.current = null;
          resolve(handle.getDurationSec());
        };
        const finishReject = (err: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', handleAbort);
          handle.abort();
          if (speechStreamRef.current === handle) speechStreamRef.current = null;
          reject(err);
        };
        const handleAbort = () => {
          finishReject(new DOMException('Đã dừng đọc sách.', 'AbortError'));
        };
        signal.addEventListener('abort', handleAbort, { once: true });
        void handle.play({
          onProgress: (currentTime, duration) => {
            const elapsedSec = prefixDurationSec + Math.max(0, currentTime || 0);
            const hasPendingSecondHalf = Boolean(streamResult.openSecondHalf && prefixDurationSec === 0);
            const isDurConfirmed = isStreamingDurationFinal({
              durationSec: duration,
              durationFinal: handle.isNetworkComplete?.(),
              hasPendingSecondHalf,
            });
            const durSec = isDurConfirmed
              ? prefixDurationSec + duration
              : Math.max(
                  context.estimatedDurationSec,
                  prefixDurationSec + Math.max(0, duration || 0),
                );
            context.onPlaybackProgress?.({
              currentTimeSec: elapsedSec,
              durationSec: durSec,
              hasPendingSecondHalf,
            });
            void syncLivePlaybackPosition(
              elapsedSec,
              durSec,
              context.chunk,
              context.unit,
              undefined,
              streamResult.isCopyrightRewrite,
              context.estimatedDurationSec,
              false,
              sentenceCheckpoints,
              isDurConfirmed,
            );
          },
          onEnded: finishResolve,
          onError: finishReject,
        }).catch(finishReject);
      });
    };

    const secondHalfPromise = streamResult.openSecondHalf
      ? streamResult.openSecondHalf().catch((err) => err)
      : null;
    const firstHalfDuration = await playWebHandle(streamResult.handle, 0);
    if (signal.aborted) return firstHalfDuration;
    if (secondHalfPromise) {
      const firstHalfEndedAtMs = Date.now();
      const secondOutcome = await secondHalfPromise;
      if (secondOutcome instanceof Error) throw secondOutcome;
      if (signal.aborted) return firstHalfDuration;
      const splitPauseTargetMs =
        ttsSettingsRef.current.ambientBedEnabled === true
          ? AMBIENT_COPYRIGHT_SPLIT_PAUSE_MS
          : COPYRIGHT_SPLIT_PAUSE_MS;
      const remainingSplitPauseMs = splitPauseTargetMs - (Date.now() - firstHalfEndedAtMs);
      if (remainingSplitPauseMs > 0) {
        syncAmbientBed('between');
        const ok = await waitForTransitionPauseMs(remainingSplitPauseMs, signal);
        if (!ok || signal.aborted) return firstHalfDuration;
        syncAmbientBed('playing');
      }
      return firstHalfDuration + await playWebHandle(secondOutcome, firstHalfDuration);
    }
    return firstHalfDuration;
  };

  const playNativeOfflineQueue = async (params: {
    manifest: AudioBookManifest;
    startIndex: number;
    startTimeSec: number;
    startFraction: number;
    controller: AbortController;
    skipInitialSync: boolean;
  }): Promise<
    | { type: 'finished'; lastChunkIndex: number }
    | { type: 'need-chunk'; chunkIndex: number }
    | { type: 'stopped' }
  > => {
    const { manifest, startIndex, startTimeSec, startFraction, controller, skipInitialSync } = params;
    const initialChunk = manifest.chunks[startIndex];
    if (!initialChunk) {
      return { type: 'finished', lastChunkIndex: Math.max(0, manifest.chunks.length - 1) };
    }

    const queueSessionId = createPlaybackUuid();
    const initialPlaybackId = createPlaybackUuid();
    const initialLabel = formatOfflineChunkLabel(initialChunk, manifest.totalChunks);
    const estDurationSec = initialChunk.durationMs > 0 ? initialChunk.durationMs / 1000 : 0;
    const effectiveFraction = startTimeSec > 0 && initialChunk.durationMs > 0
      ? Math.min(0.95, (startTimeSec * 1000) / initialChunk.durationMs)
      : startFraction;
    const initialScript = offlineScriptsRef.current?.[initialChunk.index] || '';
    const initialSourcePosition = mapAudioBookChunkFractionToSource(
      initialChunk,
      effectiveFraction,
      initialScript.length || undefined,
    );
    const initialSyncOffset = initialSourcePosition.charOffset;

    setTtsChunkLabel(initialLabel);
    if (estDurationSec > 0) {
      const initialUi = {
        currentTime: Math.min(estDurationSec, Math.max(0, startTimeSec)),
        duration: estDurationSec,
        chunkIndex: initialChunk.index,
      };
      playbackProgressRef.current = initialUi;
      setPlaybackProgress(initialUi);
    }

    pausedAudioStaleRef.current = false;
    playbackProgressSyncAtRef.current = 0;
    nativePlaybackIdRef.current = initialPlaybackId;
    lastNativeQueueSyncCountRef.current = manifest.completedChunks;
    setActiveOnlineTtsModel('');
    updateTtsPlayerState('playing', 'Đang phát AudioBook offline.');

    if (
      !skipInitialSync &&
      !isScrubbingBookPointerRef.current &&
      !manualActionInFlightRef.current &&
      Date.now() >= userScrollSuppressFollowUntilRef.current
    ) {
      const chunkScript = offlineScriptsRef.current?.[initialChunk.index] || '';
      const syncHint = getSafeOfflineScriptTextHint(initialChunk, chunkScript, effectiveFraction);
      void syncOfflineChunkToEpub(initialChunk, initialSyncOffset, true, {
        textHint: syncHint,
        onlyIfOutOfView: true,
        sourcePosition: initialSourcePosition,
      });
    }

    return await new Promise((resolve, reject) => {
      let settled = false;
      let lastProgressEventAt = 0;
      let nativeQueueWatchdogTimer: number | null = null;
      const listeners: Array<{ remove: () => Promise<void> }> = [];

      const applyOfflineQueueChunkChange = (
        chunkIndex: number,
        playbackId: string,
        subtitle?: string,
        durationSec?: number,
        initialCurrentTimeSec?: number,
      ) => {
        const liveManifest = offlineManifestRef.current || manifest;
        const startedChunk = liveManifest.chunks[chunkIndex];
        if (playbackId) {
          nativePlaybackIdRef.current = playbackId;
        }
        offlineChunkIndexRef.current = chunkIndex;
        playbackProgressSyncAtRef.current = 0;
        lastSyncedOffsetRef.current = -1;
        lastSyncedSpineRef.current = -1;

        const label = startedChunk
          ? formatOfflineChunkLabel(startedChunk, liveManifest.totalChunks)
          : (subtitle || '');
        if (label) {
          setTtsChunkLabel(label);
        }
        if (startedChunk) {
          const scriptText = offlineScriptsRef.current?.[startedChunk.index] || '';
          syncAmbientBed(ttsPlayerStatusRef.current === 'playing' ? 'playing' : 'loading', {
            text: scriptText,
            subtitle: startedChunk.chapterTitle || label,
            chunkIndex: startedChunk.index,
            totalChunks: liveManifest.totalChunks,
            isChapterEnd:
              startedChunk.chapterTextLength > 0 &&
              startedChunk.charEnd >= startedChunk.chapterTextLength,
            isChapterOpening: startedChunk.charStart === 0,
            forceReanalyze: true,
          });
        }

        const durSec =
          durationSec && durationSec > 0
            ? durationSec
            : startedChunk && startedChunk.durationMs > 0
              ? startedChunk.durationMs / 1000
              : 0;
        if (durSec > 0 && !isScrubbingAudioPointerRef.current) {
          const safeCurrent = typeof initialCurrentTimeSec === 'number' && Number.isFinite(initialCurrentTimeSec)
            ? Math.min(durSec, Math.max(0, initialCurrentTimeSec))
            : 0;
          const nextUi = {
            currentTime: safeCurrent,
            duration: durSec,
            chunkIndex,
          };
          playbackProgressRef.current = nextUi;
          setPlaybackProgress(nextUi);
        }

        if (
          startedChunk &&
          !isScrubbingBookPointerRef.current &&
          !manualActionInFlightRef.current &&
          Date.now() >= userScrollSuppressFollowUntilRef.current
        ) {
          const safeFrac = durSec > 0 && typeof initialCurrentTimeSec === 'number' && initialCurrentTimeSec > 0
            ? Math.min(0.98, Math.max(0, initialCurrentTimeSec / durSec))
            : 0;
          const chunkScript = offlineScriptsRef.current?.[startedChunk.index] || '';
          const sourcePosition = mapAudioBookChunkFractionToSource(
            startedChunk,
            safeFrac,
            chunkScript.length || undefined,
          );
          const syncHint = getSafeOfflineScriptTextHint(startedChunk, chunkScript, safeFrac);
          void syncOfflineChunkToEpub(startedChunk, sourcePosition.charOffset, true, {
            textHint: syncHint,
            onlyIfOutOfView: true,
            sourcePosition,
          });
        }
      };

      const cleanup = () => {
        if (nativeQueueWatchdogTimer !== null) {
          window.clearInterval(nativeQueueWatchdogTimer);
          nativeQueueWatchdogTimer = null;
        }
        controller.signal.removeEventListener('abort', handleAbort);
        if (activeOfflineQueueRef.current?.queueSessionId === queueSessionId) {
          activeOfflineQueueRef.current = null;
        }
        for (const handle of listeners) {
          void handle.remove().catch(() => undefined);
        }
      };

      const settleResolve = (
        result:
          | { type: 'finished'; lastChunkIndex: number }
          | { type: 'need-chunk'; chunkIndex: number }
          | { type: 'stopped' },
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const settleReject = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const handleAbort = () => {
        void BackgroundReaderAudio.pauseAudio().catch(() => undefined);
        settleReject(new DOMException('Đã dừng đọc sách.', 'AbortError'));
      };

      controller.signal.addEventListener('abort', handleAbort, { once: true });
      activeOfflineQueueRef.current = {
        queueSessionId,
        resolveNeedChunk: (chunkIndex) => settleResolve({ type: 'need-chunk', chunkIndex }),
        resolveFinished: (lastChunkIndex) => settleResolve({ type: 'finished', lastChunkIndex }),
        resolveStopped: () => settleResolve({ type: 'stopped' }),
      };

      nativeQueueWatchdogTimer = window.setInterval(() => {
        if (settled || controller.signal.aborted) return;
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
        if (Date.now() - lastProgressEventAt < 1600) return;
        void BackgroundReaderAudio.getPlaybackState()
          .then((snapshot) => {
            if (settled || controller.signal.aborted || !snapshot) return;
            const liveManifest = offlineManifestRef.current || manifest;
            const resolution = resolveOfflineQueueResumeState(snapshot, queueSessionId, liveManifest);
            if (resolution.type === 'finished') {
              settleResolve({ type: 'finished', lastChunkIndex: offlineChunkIndexRef.current });
              return;
            }
            if (resolution.type === 'stopped') {
              settleResolve({ type: 'stopped' });
              return;
            }
            if (resolution.type === 'need-chunk') {
              settleResolve({ type: 'need-chunk', chunkIndex: resolution.chunkIndex });
              return;
            }
            if (resolution.type === 'sync') {
              const chunkChanged =
                resolution.chunkIndex !== offlineChunkIndexRef.current ||
                (Boolean(resolution.playbackId) && resolution.playbackId !== nativePlaybackIdRef.current);
              lastProgressEventAt = Date.now();
              if (resolution.playbackId) {
                nativePlaybackIdRef.current = resolution.playbackId;
              }
              offlineChunkIndexRef.current = resolution.chunkIndex;
              setTtsChunkLabel(resolution.subtitle);
              if (!isScrubbingAudioPointerRef.current && resolution.duration > 0) {
                const syncedUi = {
                  currentTime: resolution.currentTime,
                  duration: resolution.duration,
                  chunkIndex: resolution.chunkIndex,
                };
                playbackProgressRef.current = syncedUi;
                setPlaybackProgress(syncedUi);
              }
              if (ttsPlayerStatusRef.current !== resolution.status) {
                updateTtsPlayerState(
                  resolution.status,
                  resolution.status === 'paused' ? 'Đã tạm dừng.' : 'Đang phát AudioBook offline.',
                );
              }
              if (chunkChanged) {
                playbackProgressSyncAtRef.current = 0;
                lastSyncedOffsetRef.current = -1;
                lastSyncedSpineRef.current = -1;
                const chunk = liveManifest.chunks[resolution.chunkIndex];
                if (
                  chunk &&
                  !isScrubbingBookPointerRef.current &&
                  !manualActionInFlightRef.current &&
                  Date.now() >= userScrollSuppressFollowUntilRef.current
                ) {
                  const scriptText = offlineScriptsRef.current?.[chunk.index] || '';
                  const sourcePosition = mapAudioBookChunkFractionToSource(
                    chunk,
                    resolution.fraction,
                    scriptText.length || undefined,
                  );
                  const textHint = getSafeOfflineScriptTextHint(chunk, scriptText, resolution.fraction);
                  void syncOfflineChunkToEpub(chunk, sourcePosition.charOffset, true, {
                    textHint,
                    onlyIfOutOfView: true,
                    sourcePosition,
                  });
                }
              }
            }
          })
          .catch(() => undefined);
      }, 1000);

      void (async () => {
        try {
          listeners.push(
            await BackgroundReaderAudio.addListener('queueChunkStarted', (event) => {
              if (event.queueSessionId !== queueSessionId) return;
              lastProgressEventAt = Date.now();
              applyOfflineQueueChunkChange(
                event.chunkIndex,
                event.playbackId,
                event.subtitle,
                event.duration,
                0,
              );
              if (ttsPlayerStatusRef.current !== 'playing') {
                setActiveOnlineTtsModel('');
                updateTtsPlayerState('playing', 'Đang phát AudioBook offline.');
              } else {
                syncAmbientBed('playing');
              }
              persistCurrentProgressImmediate({
                chunkIndex: event.chunkIndex,
                timeSec: 0,
                ...(typeof event.duration === 'number' && Number.isFinite(event.duration) && event.duration > 0
                  ? { durationSec: event.duration }
                  : {}),
                updatedAt: Date.now(),
              });
            }),
            await BackgroundReaderAudio.addListener('playbackProgress', (event) => {
              if (event.queueSessionId && event.queueSessionId !== queueSessionId) return;
              checkSleepTimerExpiration();
              const matchesSession = event.queueSessionId === queueSessionId;
              let chunkChanged = false;
              if (matchesSession) {
                chunkChanged =
                  typeof event.chunkIndex === 'number' &&
                  event.chunkIndex >= 0 &&
                  (event.chunkIndex !== offlineChunkIndexRef.current ||
                    event.playbackId !== nativePlaybackIdRef.current);
                if (chunkChanged) {
                  applyOfflineQueueChunkChange(
                    event.chunkIndex!,
                    event.playbackId,
                    event.subtitle,
                    event.duration,
                    event.currentTime,
                  );
                }
                if (
                  (event.state === 'playing' || event.state === 'paused') &&
                  ttsPlayerStatusRef.current !== event.state
                ) {
                  updateTtsPlayerState(
                    event.state,
                    event.state === 'paused' ? 'Đã tạm dừng.' : 'Đang phát AudioBook offline.',
                  );
                }
              } else if (event.playbackId !== nativePlaybackIdRef.current) {
                return;
              }
              lastProgressEventAt = Date.now();
              const liveManifest = offlineManifestRef.current || manifest;
              const resolvedChunkIndex =
                typeof event.chunkIndex === 'number' && event.chunkIndex >= 0
                  ? event.chunkIndex
                  : offlineChunkIndexRef.current;
              const currentChunk = liveManifest.chunks[resolvedChunkIndex];
              if (matchesSession && event.state === 'paused') {
                const dur = event.duration > 0
                  ? event.duration
                  : (currentChunk && currentChunk.durationMs > 0 ? currentChunk.durationMs / 1000 : 0);
                const safeTime = dur > 0
                  ? Math.min(dur, Math.max(0, event.currentTime))
                  : Math.max(0, event.currentTime);
                offlineChunkIndexRef.current = resolvedChunkIndex;
                pendingStartTimeSecRef.current = safeTime;
                pendingStartFractionRef.current = dur > 0 ? Math.min(0.96, safeTime / dur) : 0;
                if (dur > 0 && !isScrubbingAudioPointerRef.current) {
                  const pausedUi = { currentTime: safeTime, duration: dur, chunkIndex: resolvedChunkIndex };
                  playbackProgressRef.current = pausedUi;
                  setPlaybackProgress(pausedUi);
                }
                void (async () => {
                  if (currentChunk) {
                    const frac = dur > 0 ? Math.min(0.98, Math.max(0, safeTime / dur)) : 0;
                    const scriptText = offlineScriptsRef.current?.[resolvedChunkIndex] || '';
                    const sourcePosition = mapAudioBookChunkFractionToSource(
                      currentChunk,
                      frac,
                      scriptText.length || undefined,
                    );
                    const textHint = getSafeOfflineScriptTextHint(currentChunk, scriptText, frac);
                    await syncOfflineChunkToEpub(currentChunk, sourcePosition.charOffset, false, {
                      textHint,
                      onlyIfOutOfView: true,
                      sourcePosition,
                    }).catch(() => undefined);
                  }
                  await persistCurrentProgressImmediate({
                    chunkIndex: resolvedChunkIndex,
                    timeSec: safeTime,
                    ...(dur > 0 ? { durationSec: dur } : {}),
                    updatedAt: Date.now(),
                  });
                  await Promise.all([
                    flushPendingLibraryJsonProgressSync(folderUri),
                    flushPendingFirestoreProgressSync(),
                  ]);
                })();
                return;
              }
              void syncLivePlaybackPosition(
                event.currentTime,
                event.duration,
                undefined,
                undefined,
                currentChunk,
                currentChunk?.isCopyrightRewrite,
              );
              if (matchesSession && chunkChanged) {
                const dur = event.duration > 0
                  ? event.duration
                  : (currentChunk && currentChunk.durationMs > 0 ? currentChunk.durationMs / 1000 : 0);
                const safeTime = dur > 0
                  ? Math.min(dur, Math.max(0, event.currentTime))
                  : Math.max(0, event.currentTime);
                void persistCurrentProgressImmediate({
                  chunkIndex: resolvedChunkIndex,
                  timeSec: safeTime,
                  ...(dur > 0 ? { durationSec: dur } : {}),
                  updatedAt: Date.now(),
                });
              }
            }),
            await BackgroundReaderAudio.addListener('queueNeedChunk', (event) => {
              if (event.queueSessionId !== queueSessionId) return;
              settleResolve({ type: 'need-chunk', chunkIndex: event.chunkIndex });
            }),
            await BackgroundReaderAudio.addListener('queueFinished', (event) => {
              if (event.queueSessionId !== queueSessionId) return;
              settleResolve({ type: 'finished', lastChunkIndex: event.lastChunkIndex });
            }),
            await BackgroundReaderAudio.addListener('playbackError', (event) => {
              if (event.playbackId !== nativePlaybackIdRef.current) return;
              settleReject(new Error(event.message || 'Không thể phát hàng đợi AudioBook nền.'));
            }),
          );

          if (settled) {
            for (const handle of listeners.splice(0)) {
              void handle.remove().catch(() => undefined);
            }
            return;
          }
          if (controller.signal.aborted) {
            handleAbort();
            return;
          }

          const initialChunk = (offlineManifestRef.current || manifest).chunks[startIndex];
          if (initialChunk) {
            syncAmbientBed(ttsPlayerStatusRef.current === 'playing' ? 'playing' : 'loading', {
              text: offlineScriptsRef.current?.[initialChunk.index] || '',
              subtitle: initialChunk.chapterTitle || formatOfflineChunkLabel(initialChunk, manifest.totalChunks),
              chunkIndex: initialChunk.index,
              totalChunks: manifest.totalChunks,
              isChapterEnd:
                initialChunk.chapterTextLength > 0 &&
                initialChunk.charEnd >= initialChunk.chapterTextLength,
              isChapterOpening: initialChunk.charStart === 0,
              forceReanalyze: true,
            });
          }

          await BackgroundReaderAudio.playOfflineQueue({
            queueSessionId,
            initialPlaybackId,
            folderUri: folderUri || '',
            bookDir: manifest.bookDir,
            title: safeTitle,
            startChunkIndex: startIndex,
            ...(startTimeSec > 0.05 ? { startTimeSec } : {}),
            items: buildOfflineQueueItems(offlineManifestRef.current || manifest, {
              ambientBedEnabled: ttsSettingsRef.current.ambientBedEnabled === true,
            }),
          });
        } catch (error) {
          settleReject(error);
        }
      })();
    });
  };

  const runOfflineManifestPlaylist = async (
    controller: AbortController,
    options?: { skipInitialEpubSync?: boolean },
  ) => {
    const bookTitle = safeTitle;
    let isFirstInRun = true;
    let bypassNativeQueueIndex: number | null = null;
    let pendingWebOfflinePause: { endedAtMs: number; pauseMs: number } | null = null;
    try {
      while (!controller.signal.aborted) {
        const manifest = offlineManifestRef.current;
        const index = offlineChunkIndexRef.current;
        const chunk = manifest?.chunks[index];
        if (!manifest || !chunk) {
          preloadedOfflineChunkRef.current = null;
          playbackProgressRef.current = null;
          setPlaybackProgress(null);
          clearSavedAudioResume();
          if (manifest) {
            clearPersistedNativeAudioPosition(manifest.bookDir);
          }
          persistCurrentProgressImmediate(null);
          markEbookCompleted();
          if (isNativeBackgroundAudio) {
            void BackgroundReaderAudio.stopSession().catch(() => undefined);
          }
          updateTtsPlayerState('finished', 'Đã nghe hết nội dung AudioBook.');
          return;
        }

        const startSec = pendingStartTimeSecRef.current;
        const startFraction = pendingStartFractionRef.current;
        pendingStartTimeSecRef.current = 0;
        pendingStartFractionRef.current = 0;
        const shouldSkipSync = isFirstInRun && Boolean(options?.skipInitialEpubSync);
        isFirstInRun = false;

        if (
          isNativeBackgroundAudio &&
          folderUri &&
          chunk.status === 'done' &&
          chunk.filePath &&
          bypassNativeQueueIndex !== index
        ) {
          pendingWebOfflinePause = null;
          preloadedOfflineChunkRef.current = null;
          void ensureOfflineScriptsLoaded(manifest);
          const outcome = await playNativeOfflineQueue({
            manifest,
            startIndex: index,
            startTimeSec: startSec,
            startFraction,
            controller,
            skipInitialSync: shouldSkipSync,
          });
          if (controller.signal.aborted) return;
          if (outcome.type === 'finished') {
            playbackProgressRef.current = null;
            setPlaybackProgress(null);
            clearSavedAudioResume();
            clearPersistedNativeAudioPosition(manifest.bookDir);
            persistCurrentProgressImmediate(null);
            markEbookCompleted();
            void BackgroundReaderAudio.stopSession().catch(() => undefined);
            updateTtsPlayerState('finished', 'Đã nghe hết nội dung AudioBook.');
            return;
          }
          if (outcome.type === 'stopped') {
            void BackgroundReaderAudio.stopSession().catch(() => undefined);
            updateTtsPlayerState('paused', 'Đã dừng phát đọc sách.');
            return;
          }
          offlineChunkIndexRef.current = outcome.chunkIndex;
          bypassNativeQueueIndex = outcome.chunkIndex;
          continue;
        }

        bypassNativeQueueIndex = null;
        const label = formatOfflineChunkLabel(chunk, manifest.totalChunks);
        setTtsChunkLabel(label);
        syncAmbientBed(ttsPlayerStatusRef.current === 'playing' ? 'playing' : 'loading', {
          text: offlineScriptsRef.current?.[chunk.index] || '',
          subtitle: chunk.chapterTitle || label,
          chunkIndex: chunk.index,
          totalChunks: manifest.totalChunks,
          isChapterEnd: chunk.chapterTextLength > 0 && chunk.charEnd >= chunk.chapterTextLength,
          isChapterOpening: chunk.charStart === 0,
          forceReanalyze: true,
        });

        const effectiveFraction = startSec > 0 && chunk.durationMs > 0
          ? Math.min(0.95, (startSec * 1000) / chunk.durationMs)
          : startFraction;
        const syncScript = offlineScriptsRef.current?.[chunk.index] || '';
        const syncSourcePosition = mapAudioBookChunkFractionToSource(
          chunk,
          effectiveFraction,
          syncScript.length || undefined,
        );
        const syncOffset = syncSourcePosition.charOffset;

        const preloadedEntry = preloadedOfflineChunkRef.current?.index === index
          ? preloadedOfflineChunkRef.current
          : null;
        if (preloadedEntry) {
          preloadedOfflineChunkRef.current = null;
        }

        if (!preloadedEntry && chunk.status !== 'done') {
          updateTtsPlayerState('loading', 'Đang tạo âm thanh đoạn chưa tải…');
          if (isNativeBackgroundAudio) {
            void BackgroundReaderAudio.updateMetadata({
              title: bookTitle,
              subtitle: `${label} · Đang tải…`,
              state: 'loading',
            }).catch(() => undefined);
          }
        } else if (!preloadedEntry) {
          updateTtsPlayerState('loading', 'Đang nạp đoạn offline…');
          if (isNativeBackgroundAudio) {
            void BackgroundReaderAudio.updateMetadata({
              title: bookTitle,
              subtitle: `${label} · Offline`,
              state: 'loading',
            }).catch(() => undefined);
          }
        }

        let audioBlob: Blob | null = null;
        let audioBase64: string | undefined;
        let isOfflineSource = false;

        if (chunk.status === 'done' && chunk.filePath) {
          const offlineFile = preloadedEntry
            ? await preloadedEntry.promise
            : await readOfflineAudioChunk(folderUri, manifest, chunk.index).catch(() => null);
          if (offlineFile) {
            audioBlob = offlineFile.blob;
            audioBase64 = offlineFile.base64;
            isOfflineSource = true;
          }
        }

        if (controller.signal.aborted) return;

        if (!audioBlob) {
          // Tier 2: Check IndexedDB cache via exact primaryCacheKey or v3 scoped key
          if (chunk.primaryCacheKey) {
            const cachedPrimaryBlob = await readReaderTtsCachedAudio(
              chunk.primaryCacheKey,
              createRequestId(),
              chunk.modelUsed || PRIMARY_TTS_MODEL,
              controller.signal,
              manifest.bookId,
            ).catch(() => null);
            if (cachedPrimaryBlob && cachedPrimaryBlob.size > 0) {
              audioBlob = cachedPrimaryBlob;
              isOfflineSource = true;
            }
          }
          if (!audioBlob) {
            const chunkScript = offlineScriptsRef.current?.[chunk.index] || '';
            const resolvedStyleHash = (await computeTtsStylePromptHash(manifest.voiceConfig)).slice(0, 12);
            const candidateModels = chunk.modelUsed
              ? [chunk.modelUsed]
              : (chunk.splitDepth ?? 0) > 0
                ? [FALLBACK_TTS_MODEL]
                : [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL];
            for (const candidateModel of candidateModels) {
              const scopedAliasKey = formatAudioBookChunkCacheKey({
                bookId: manifest.bookId,
                unitId: resolveAudioBookChunkUnitId(chunk),
                chunkIndex: chunk.index,
                parentChunkIndex: chunk.parentChunkIndex ?? chunk.index,
                splitDepth: chunk.splitDepth ?? 0,
                subIndex: chunk.subIndex ?? 0,
                rewriteVersion: chunk.rewriteVersion ?? 0,
                textHash: chunk.textHash || (chunkScript ? computeChunkTextHash(chunkScript) : undefined),
                mode: manifest.voiceConfig.mode,
                singleVoice: manifest.voiceConfig.singleVoice,
                narratorVoice: manifest.voiceConfig.narratorVoice,
                character1Voice: manifest.voiceConfig.character1Voice || manifest.voiceConfig.characterVoice,
                character2Voice: manifest.voiceConfig.character2Voice,
                presetId: manifest.voiceConfig.presetId,
                styleHash: resolvedStyleHash,
                model: candidateModel,
                cachePurpose: 'online',
              });
              const cachedAliasBlob = await readReaderTtsCachedAudio(
                scopedAliasKey,
                createRequestId(),
                candidateModel,
                controller.signal,
                manifest.bookId,
              ).catch(() => null);
              if (cachedAliasBlob && cachedAliasBlob.size > 0) {
                audioBlob = cachedAliasBlob;
                isOfflineSource = true;
                break;
              }
            }
          }
        }

        if (controller.signal.aborted) return;

        if (!audioBlob) {
          const availability = getAudioBookAvailability(manifest);
          if (availability === 'complete' || manifest.completedChunks >= manifest.totalChunks || chunk.status === 'done') {
            log.error('[AudioBook] Đã hoàn tất tải offline nhưng không tìm thấy tệp hoặc cache đoạn audio:', { bookId: manifest.bookId, chunkIndex: chunk.index, filePath: chunk.filePath });
            throw new Error(`Đã tải đủ đoạn offline nhưng không tìm thấy tệp hoặc cache cho đoạn ${chunk.index + 1}. Không gọi online TTS ở chế độ offline.`);
          }

          log.info('[Reader TTS] Manifest partial: bỏ qua chunk chưa tải offline thay vì chuyển sang TTS online.', {
            bookId: manifest.bookId,
            chunkIndex: chunk.index,
          });
          pendingWebOfflinePause = null;
          offlineChunkIndexRef.current = index + 1;
          continue;
        }

        if (controller.signal.aborted) return;

        if (
          !shouldSkipSync &&
          !isScrubbingBookPointerRef.current &&
          !manualActionInFlightRef.current &&
          Date.now() >= userScrollSuppressFollowUntilRef.current
        ) {
          const loadedScripts = offlineScriptsRef.current;
          const chunkScript = loadedScripts?.[chunk.index] || '';
          const syncHint = getSafeOfflineScriptTextHint(chunk, chunkScript, effectiveFraction);
          void syncOfflineChunkToEpub(chunk, syncOffset, true, {
            textHint: syncHint,
            onlyIfOutOfView: true,
            sourcePosition: syncSourcePosition,
          });
        }

        if (!isNativeBackgroundAudio) {
          const nextIndex = index + 1;
          const nextChunk = manifest.chunks[nextIndex];
          if (nextChunk && nextChunk.status === 'done' && nextChunk.filePath) {
            preloadedOfflineChunkRef.current = {
              index: nextIndex,
              promise: readOfflineAudioChunk(folderUri, manifest, nextIndex).catch(() => null),
            };
          } else {
            preloadedOfflineChunkRef.current = null;
          }
        } else {
          preloadedOfflineChunkRef.current = null;
        }

        const estDurationSec = chunk.durationMs > 0 ? chunk.durationMs / 1000 : 0;
        if (estDurationSec > 0) {
          const initialUi = {
            currentTime: Math.min(estDurationSec, Math.max(0, startSec)),
            duration: estDurationSec,
            chunkIndex: chunk.index,
          };
          playbackProgressRef.current = initialUi;
          setPlaybackProgress(initialUi);
        }

        if (pendingWebOfflinePause) {
          const remainingPauseMs =
            pendingWebOfflinePause.pauseMs - (Date.now() - pendingWebOfflinePause.endedAtMs);
          pendingWebOfflinePause = null;
          if (remainingPauseMs > 0) {
            syncAmbientBed('between');
            const ok = await waitForTransitionPauseMs(remainingPauseMs, controller.signal);
            if (!ok || controller.signal.aborted) return;
          }
        }

        pausedAudioStaleRef.current = false;
        playbackProgressSyncAtRef.current = 0;
        updateTtsPlayerState(
          'playing',
          isOfflineSource ? 'Đang phát AudioBook offline.' : 'Đang phát (đoạn chưa tải dùng TTS trực tuyến).',
        );
        syncAmbientBed('playing');

        await playReaderAudio(audioBlob, controller.signal, {
          subtitle: label,
          offlineChunk: chunk,
          startTimeSec: startSec,
          startFraction,
          base64: audioBase64,
          isCopyrightRewrite: chunk.isCopyrightRewrite,
        });
        if (controller.signal.aborted) return;
        const pauseAfterMs = resolveOfflineChunkPauseMs(chunk, manifest.chunks[index + 1] ?? null, {
          ambientBedEnabled: ttsSettingsRef.current.ambientBedEnabled === true,
        });
        pendingWebOfflinePause = pauseAfterMs > 0
          ? { endedAtMs: Date.now(), pauseMs: pauseAfterMs }
          : null;
        offlineChunkIndexRef.current = index + 1;
      }
    } catch (error) {
      if (isCopyrightFallbackAbort(error)) {
        const message =
          'Gemini không thể tạo âm thanh cho đoạn này do giới hạn bản quyền/trích dẫn. Đã dừng phát audio và chuyển sang chế độ đọc văn bản.';
        switchToTextReadingMode(message, 'online');
        return;
      }
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : 'Không thể phát AudioBook offline.';
        log.error('[AudioBook] Lỗi phát playlist offline:', error);
        if (isNativeBackgroundAudio) {
          void BackgroundReaderAudio.stopSession().catch(() => undefined);
        }
        updateTtsPlayerState('error', message);
      }
    } finally {
      if (speechAbortRef.current === controller) {
        speechAbortRef.current = null;
        if (controller.signal.aborted) {
          clearTtsAudio();
        }
      }
    }
  };

  const runTtsPlaylist = async (controller: AbortController) => {
    const TRANSIENT_RETRY_DELAYS_MS = [2000, 4000, 8000, 12000] as const;
    const waitRetryDelay = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (controller.signal.aborted) {
          reject(new DOMException('Đã dừng đọc sách.', 'AbortError'));
          return;
        }
        const timer = window.setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          window.clearTimeout(timer);
          controller.signal.removeEventListener('abort', onAbort);
          reject(new DOMException('Đã dừng đọc sách.', 'AbortError'));
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });

    const bookTitle = title || filePath.split('/').pop() || 'Kho sách';

    let cursor = { ...ttsCursorRef.current };
    let pendingOnlineTransitionPause: { endedAtMs: number; pauseMs: number } | null = null;
    try {
      while (!controller.signal.aborted) {
        const unit = ttsUnitsRef.current[cursor.unitIndex];
        const chunk = unit?.chunks[cursor.chunkIndex];
        if (!chunk) {
          playbackProgressRef.current = null;
          setPlaybackProgress(null);
          if (isNativeBackgroundAudio) {
            void BackgroundReaderAudio.stopSession().catch(() => undefined);
          }
          updateTtsPlayerState('finished', 'Đã đọc hết nội dung sách.');
          return;
        }
        ttsCursorRef.current = cursor;
        const label = `Đoạn ${cursor.chunkIndex + 1}/${unit.chunks.length}`;
        setTtsChunkLabel(label);
        const initialLoopAmbientPhase = pendingOnlineTransitionPause
          ? 'between'
          : (ttsPlayerStatusRef.current === 'playing' ? 'playing' : 'loading');
        syncAmbientBed(initialLoopAmbientPhase, {
          text: chunk.text,
          subtitle: label,
          chunkIndex: cursor.chunkIndex,
          totalChunks: unit.chunks.length,
          isChapterEnd: Boolean(chunk.isChapterEnd),
          isChapterOpening: cursor.chunkIndex === 0 && chunk.resumeOffset === 0,
          forceReanalyze: true,
        });
        log.tts('playlist.chunk.start', {
          format,
          sourceId: unit.source.id,
          chunkIndex: cursor.chunkIndex,
          chunkCount: unit.chunks.length,
          textCharacters: chunk.text.length,
          locator: chunk.locator,
          offset: chunk.resumeOffset,
        });
        let activeChunk = chunk;
        void saveTtsPosition(activeChunk);

        const getRemainingTransitionPauseMs = () =>
          pendingOnlineTransitionPause
            ? Math.max(0, pendingOnlineTransitionPause.pauseMs - (Date.now() - pendingOnlineTransitionPause.endedAtMs))
            : 0;

        let streamedResult!: OnlineTtsStreamResult;
        let currentPlaybackId = createPlaybackUuid();
        let actualDurationSec = 0;
        let effectiveLengthRatio = 1;
        let spokenLang = 'vi';
        let paceProfileKey = '';
        let activeBaseMsPerChar = getBaseMsPerCharacterForLanguage('vi');
        let lookaheadNextTargetPromise: Promise<{
          chunk: PreparedReaderChunk;
          cursor: { unitIndex: number; chunkIndex: number };
        } | null> | null = null;
        let chunkRetryIndex = 0;
        let retryPreferredModels: string[] | undefined;

        while (true) {
          let currentAttemptEstimatedDurationSec = 0;
          let streamObtained: OnlineTtsStreamResult | null = null;
          let streamPhaseStarted = false;
          try {
            const transitionPauseMs = getRemainingTransitionPauseMs();
            currentPlaybackId = createPlaybackUuid();
            const chunkAudioEntry = getChunkAudio(
              activeChunk,
              controller.signal,
              label,
              cursor.chunkIndex,
              {
                playbackId: currentPlaybackId,
                ...(transitionPauseMs > 0 ? { transitionPauseMs } : {}),
                bookTitle,
                ...(retryPreferredModels ? { preferredModels: retryPreferredModels } : {}),
              },
            );
            if (chunkAudioEntry.preAssignedPlaybackId) {
              currentPlaybackId = chunkAudioEntry.preAssignedPlaybackId;
            }

            if (!chunkAudioEntry.resolved && ttsPlayerStatusRef.current !== 'loading') {
              updateTtsPlayerState('loading', 'Đang kết nối luồng âm thanh…');
              if (isNativeBackgroundAudio) {
                void BackgroundReaderAudio.updateMetadata({
                  title: bookTitle,
                  subtitle: `${label} · Đang kết nối…`,
                  state: 'loading',
                }).catch(() => undefined);
              }
            }

            currentChunkDownloadRef.current = true;
            try {
              const candidate = await chunkAudioEntry.promise;
              if (candidate.kind === 'native-stream' && candidate.targetNotActive) {
                continue;
              }
              streamObtained = candidate;
            } finally {
              currentChunkDownloadRef.current = false;
            }

            if (controller.signal.aborted) {
              if (streamObtained.kind === 'web-stream') {
                streamObtained.handle.abort();
              } else {
                void BackgroundReaderAudio.cancelTtsStream({ playbackId: streamObtained.playbackId }).catch(() => undefined);
              }
              return;
            }

            streamedResult = streamObtained;
            if (streamedResult.kind === 'native-stream') {
              currentPlaybackId = streamedResult.playbackId;
              nativePlaybackIdRef.current = streamedResult.playbackId;
            }

            if (pendingOnlineTransitionPause) {
              const remainingOnlinePauseMs = getRemainingTransitionPauseMs();
              const alreadyPausedNatively =
                streamedResult.kind === 'native-stream' && streamedResult.queued;
              pendingOnlineTransitionPause = null;
              if (!alreadyPausedNatively && streamedResult.kind === 'web-stream' && remainingOnlinePauseMs > 0) {
                syncAmbientBed('between');
                const ok = await waitForTransitionPauseMs(remainingOnlinePauseMs, controller.signal);
                if (!ok || controller.signal.aborted) {
                  streamedResult.handle.abort();
                  return;
                }
              }
            }

            pausedAudioStaleRef.current = false;
            activeOnlineModelIdRef.current = streamedResult.model || '';
            const shortModelLabel = formatTtsModelShortName(streamedResult.model);
            setActiveOnlineTtsModel(shortModelLabel);
            updateTtsPlayerState(
              'playing',
              shortModelLabel ? `Đang phát trực tiếp · ${shortModelLabel}` : 'Đang phát trực tiếp',
            );
            syncAmbientBed('playing');
            const isTranslatedOnlineSession = shouldTranslateForeignToVietnamese(
              detectedBookLanguageRef.current,
              ttsSettingsRef.current.languageOverride,
            );
            spokenLang = isTranslatedOnlineSession
              ? 'vi'
              : (ttsSettingsRef.current.languageOverride || detectedBookLanguageRef.current || 'vi');
            effectiveLengthRatio = resolveEffectiveOnlineTextLengthRatio(
              streamedResult.translationLengthRatio,
              streamedResult.rewriteTextLengthRatio,
            );
            paceProfileKey = resolveOnlinePaceProfileKey(
              spokenLang,
              getEffectiveTtsSettings(ttsSettingsRef.current).mode,
              streamedResult.model,
            );
            activeBaseMsPerChar =
              onlinePlaybackMsPerCharacterMapRef.current[paceProfileKey] ??
              getBaseMsPerCharacterForLanguage(spokenLang);
            onlinePlaybackMsPerCharacterRef.current = activeBaseMsPerChar;
            const estimatedDurationSec = estimateOnlinePlaybackDurationSec(
              activeChunk.text.length * effectiveLengthRatio,
              activeBaseMsPerChar,
              spokenLang,
            );
            currentAttemptEstimatedDurationSec = estimatedDurationSec;
            const currentChunkSourceHash = computeChunkTextHash(activeChunk.text);
            const currentChunkTranslatedTail =
              translatedTailByHashRef.current.get(currentChunkSourceHash) ||
              lastTranslatedTailRef.current?.tail;
            if (isTranslatedOnlineSession && currentChunkTranslatedTail) {
              lastTranslatedTailRef.current = {
                unitId: activeChunk.sourceUnitId || activeChunk.unitId,
                chunkIndex: cursor.chunkIndex,
                tail: currentChunkTranslatedTail,
              };
            }

            type NextChunkTarget = {
              chunk: PreparedReaderChunk;
              cursor: { unitIndex: number; chunkIndex: number };
            } | null;
            let translationLookaheadStarted = false;
            let audioLookaheadStarted = false;

            const resolveNextTarget = (): Promise<NextChunkTarget> => {
              if (!lookaheadNextTargetPromise) {
                lookaheadNextTargetPromise = getAdjacentChunk(cursor, 1, {
                  suppressStatusUpdates: true,
                }).catch((error) => {
                  const isAbortError =
                    error instanceof DOMException
                      ? error.name === 'AbortError'
                      : (error as { name?: string } | null)?.name === 'AbortError';
                  if (!controller.signal.aborted && !isAbortError) {
                    log.warn('[Reader TTS] Không thể nạp trước đoạn tiếp theo:', error);
                  }
                  return null;
                });
              }
              return lookaheadNextTargetPromise;
            };

            const activeVoiceSettings = getEffectiveTtsSettings(ttsSettingsRef.current);
            const isDialogueVoiceMode = activeVoiceSettings.mode === 'dialogue';

            const startNextDialogueLookahead = (targetText: string, targetChunkIndex: number) => {
              if (!isDialogueVoiceMode) return;
              const dialogueAbort =
                lookaheadDialogueAbortRef.current && !lookaheadDialogueAbortRef.current.signal.aborted
                  ? lookaheadDialogueAbortRef.current
                  : new AbortController();
              lookaheadDialogueAbortRef.current = dialogueAbort;
              const onSessionAbort = () => dialogueAbort.abort();
              controller.signal.addEventListener('abort', onSessionAbort, { once: true });
              void prefetchReaderDialogueSegments(
                targetText,
                getEffectiveTtsSettings(ttsSettingsRef.current),
                dialogueAbort.signal,
                targetChunkIndex,
              )
                .catch((error) => {
                  if (!dialogueAbort.signal.aborted && !controller.signal.aborted) {
                    log.warn('[Reader TTS] Phân vai hội thoại sớm chưa thành công, sẽ thử lại khi mở audio:', error);
                  }
                })
                .finally(() => {
                  controller.signal.removeEventListener('abort', onSessionAbort);
                });
            };

            const startNextTranslationLookahead = () => {
              if (translationLookaheadStarted) return;
              translationLookaheadStarted = true;
              void (async () => {
                const nextTarget = await resolveNextTarget();
                if (
                  !nextTarget ||
                  controller.signal.aborted ||
                  !allowTtsPrefetchRef.current ||
                  ttsPlayerStatusRef.current !== 'playing'
                ) {
                  return;
                }
                const nextChunk = nextTarget.chunk;
                const nextSourceLang = nextChunk.text.trim().length >= 60
                  ? syncDetectedBookLanguageFromText(nextChunk.text, { isBodyText: true })
                  : detectedBookLanguageRef.current;
                if (!shouldTranslateForeignToVietnamese(nextSourceLang, ttsSettingsRef.current.languageOverride)) {
                  // Sách tiếng Việt / gốc (gồm PDF scan): chuẩn bị phân vai hội thoại sớm ở nền
                  startNextDialogueLookahead(nextChunk.text, nextTarget.cursor.chunkIndex);
                  return;
                }
                const lookaheadAbort =
                  lookaheadTranslationAbortRef.current && !lookaheadTranslationAbortRef.current.signal.aborted
                    ? lookaheadTranslationAbortRef.current
                    : new AbortController();
                lookaheadTranslationAbortRef.current = lookaheadAbort;
                const onSessionAbort = () => lookaheadAbort.abort();
                controller.signal.addEventListener('abort', onSessionAbort, { once: true });
                try {
                  const translated = await translateCleanChunkForTts({
                    bookId: resolvedBookId,
                    sourceText: nextChunk.text,
                    sourceLanguage: nextSourceLang,
                    profile: translationProfileRef.current,
                    openingSample: bookOpeningSampleRef.current || nextChunk.text,
                    bookTitle,
                    category,
                    chunkIndex: nextTarget.cursor.chunkIndex,
                    previousTranslatedTail: currentChunkTranslatedTail,
                    priority: 'prefetch',
                    signal: lookaheadAbort.signal,
                  });
                  if (!lookaheadAbort.signal.aborted) {
                    translationProfileRef.current = translated.profile;
                    setTranslationProfile(translated.profile);
                    translatedTailByHashRef.current.set(translated.sourceTextHash, translated.tailExcerpt);
                    startNextDialogueLookahead(translated.translatedText, nextTarget.cursor.chunkIndex);
                  }
                } catch (error) {
                  if (!lookaheadAbort.signal.aborted && !controller.signal.aborted) {
                    log.warn('[Reader TTS] Dịch trước đoạn tiếp theo không thành công, sẽ thử lại khi chuyển đoạn:', error);
                  }
                } finally {
                  controller.signal.removeEventListener('abort', onSessionAbort);
                }
              })();
            };

            const startNextAudioLookahead = (afterPlaybackId?: string) => {
              if (audioLookaheadStarted) return;
              audioLookaheadStarted = true;
              void (async () => {
                const nextTarget = await resolveNextTarget();
                if (
                  !nextTarget ||
                  controller.signal.aborted ||
                  !allowTtsPrefetchRef.current ||
                  ttsPlayerStatusRef.current !== 'playing'
                ) {
                  return;
                }
                const nextUnit = ttsUnitsRef.current[nextTarget.cursor.unitIndex];
                const nextLabel = nextUnit
                  ? `Đoạn ${nextTarget.cursor.chunkIndex + 1}/${nextUnit.chunks.length}`
                  : 'Đoạn tiếp theo';
                const transitionPauseMs = resolveOnlineInterChunkPauseMs(activeChunk, nextTarget.chunk, {
                  ambientBedEnabled: ttsSettingsRef.current.ambientBedEnabled === true,
                });
                prefetchNextChunkAudio(nextTarget.chunk, controller.signal, nextLabel, nextTarget.cursor.chunkIndex, {
                  afterPlaybackId,
                  transitionPauseMs,
                  bookTitle,
                  previousTranslatedTail: currentChunkTranslatedTail,
                });
              })();
            };

            activeChunkPlaybackRef.current = {
              currentTimeSec: 0,
              durationSec: estimatedDurationSec,
              activePlaybackId: currentPlaybackId,
            };
            streamPhaseStarted = true;

            // Nạp trước unit/OCR (+ dịch/phân vai) ở đầu đoạn và nối âm thanh thích ứng ở cuối đoạn cho TẤT CẢ phiên nghe online
            actualDurationSec = await playOnlineStreamSession(streamedResult, controller.signal, {
              subtitle: label,
              chunk: activeChunk,
              unit,
              estimatedDurationSec,
              onPlaybackIdAssigned: (assignedId) => {
                currentPlaybackId = assignedId;
                activeChunkPlaybackRef.current.activePlaybackId = assignedId;
              },
              onPlaybackProgress: ({ currentTimeSec, durationSec, activePlaybackId, hasPendingSecondHalf }) => {
                activeChunkPlaybackRef.current = {
                  currentTimeSec,
                  durationSec,
                  activePlaybackId: activePlaybackId || currentPlaybackId,
                };
                const latencyMs = isDialogueVoiceMode
                  ? firstAudioLatencyByModeRef.current.dialogue
                  : firstAudioLatencyByModeRef.current.single;
                const step = evaluateOnlineLookaheadStep({
                  enabled: true,
                  allowPrefetch: allowTtsPrefetchRef.current && ttsPlayerStatusRef.current === 'playing',
                  currentTimeSec,
                  durationSec,
                  translationStarted: translationLookaheadStarted,
                  audioStarted: audioLookaheadStarted,
                  hasPendingSecondHalf,
                  isDialogueMode: isDialogueVoiceMode,
                  isTranslated: isTranslatedOnlineSession,
                  firstAudioLatencyMs: latencyMs,
                });
                if (step.shouldStartTranslation) {
                  startNextTranslationLookahead();
                }
                if (step.shouldStartAudio) {
                  startNextAudioLookahead(activePlaybackId || currentPlaybackId);
                }
              },
            });
            break;
          } catch (error) {
            if (streamObtained?.kind === 'web-stream') {
              streamObtained.handle.abort();
            }
            if (
              controller.signal.aborted ||
              chunkRetryIndex >= TRANSIENT_RETRY_DELAYS_MS.length ||
              !isTransientOnlineTtsPlaybackError(error)
            ) {
              throw error;
            }
            const retryDelayMs = TRANSIENT_RETRY_DELAYS_MS[chunkRetryIndex];
            chunkRetryIndex += 1;

            if (streamPhaseStarted) {
              const playedSec = activeChunkPlaybackRef.current.currentTimeSec;
              const sliced = sliceOnlineChunkForContinuation(
                activeChunk,
                playedSec,
                currentAttemptEstimatedDurationSec,
              );
              if (sliced.continued) {
                activeChunk = sliced.chunk;
                onlineChunkProgressLockRef.current = null;
                void saveTtsPosition(activeChunk);
              }
            }

            const failedModel = streamObtained?.model || activeOnlineModelIdRef.current;
            if (
              shouldSwitchOnlineTtsFallbackModel(error) &&
              (!failedModel || failedModel === PRIMARY_TTS_MODEL)
            ) {
              retryPreferredModels = [FALLBACK_TTS_MODEL, PRIMARY_TTS_MODEL];
            }

            const retryLabel = `${label} · Kết nối tạm gián đoạn, thử lại (${chunkRetryIndex}/${TRANSIENT_RETRY_DELAYS_MS.length})…`;
            log.warn('[Reader TTS] Lỗi tạm thời khi kết nối/phát luồng online, sẽ tự thử lại:', {
              chunkIndex: cursor.chunkIndex,
              attempt: chunkRetryIndex,
              delayMs: retryDelayMs,
              midStream: streamPhaseStarted,
              fallbackModels: retryPreferredModels || null,
              message: error instanceof Error ? error.message : String(error),
            });
            updateTtsPlayerState('loading', retryLabel);
            if (isNativeBackgroundAudio) {
              void BackgroundReaderAudio.updateMetadata({
                title: bookTitle,
                subtitle: retryLabel,
                state: 'loading',
              }).catch(() => undefined);
            }
            await waitRetryDelay(retryDelayMs);
          }
        }
        if (controller.signal.aborted) return;
        const chunkEndedAtMs = Date.now();
        const updatedPaceRate = updateOnlinePlaybackMsPerCharacter(
          activeBaseMsPerChar,
          actualDurationSec,
          activeChunk.text.length,
          effectiveLengthRatio,
        );
        onlinePlaybackMsPerCharacterRef.current = updatedPaceRate;
        onlinePlaybackMsPerCharacterMapRef.current[paceProfileKey] = updatedPaceRate;
        saveLearnedOnlineMsPerCharMap(onlinePlaybackMsPerCharacterMapRef.current);
        if (actualDurationSec > 0) {
          const sourceSpans = extractSentenceCheckpoints(activeChunk.text, activeChunk.startOffset);
          const spokenSpans = streamedResult.spokenText
            ? extractSentenceCheckpoints(streamedResult.spokenText)
            : undefined;
          await syncLivePlaybackPosition(
            actualDurationSec,
            actualDurationSec,
            activeChunk,
            unit,
            undefined,
            streamedResult.isCopyrightRewrite,
            actualDurationSec,
            true,
            { sourceSpans, spokenSpans },
            true,
          );
        }

        const isNextAudioAlreadyReady = Boolean(prefetchedAudioRef.current?.resolved);
        if (!isNextAudioAlreadyReady) {
          updateTtsPlayerState('loading', 'Đang chuẩn bị đoạn tiếp theo…');
          if (isNativeBackgroundAudio) {
            void BackgroundReaderAudio.updateMetadata({
              title: bookTitle,
              subtitle: 'Đang chuẩn bị đoạn tiếp theo…',
              state: 'loading',
            }).catch(() => undefined);
          }
        } else if (ttsSettingsRef.current.ambientBedEnabled === true) {
          syncAmbientBed('between');
        }

        const next = (lookaheadNextTargetPromise ? await lookaheadNextTargetPromise : null) ??
          (await getAdjacentChunk(cursor, 1));
        if (!next) {
          log.tts('playlist.finished', {
            reason: 'no-adjacent-chunk',
            sourceId: unit.source.id,
            unitIndex: cursor.unitIndex,
            chunkIndex: cursor.chunkIndex,
          });
          setTtsNextChunkProgress(null);
          playbackProgressRef.current = null;
          setPlaybackProgress(null);
          if (isNativeBackgroundAudio) {
            void BackgroundReaderAudio.stopSession().catch(() => undefined);
          }
          setActiveOnlineTtsModel('');
          updateTtsPlayerState('finished', 'Đã đọc hết nội dung sách.');
          return;
        }

        const nextTransitionPauseMs = resolveOnlineInterChunkPauseMs(activeChunk, next.chunk, {
          ambientBedEnabled: ttsSettingsRef.current.ambientBedEnabled === true,
        });
        pendingOnlineTransitionPause = nextTransitionPauseMs > 0
          ? { endedAtMs: chunkEndedAtMs, pauseMs: nextTransitionPauseMs }
          : null;

        cursor = next.cursor;
        ttsCursorRef.current = cursor;
      }
    } catch (error) {
      if (isCopyrightFallbackAbort(error)) {
        const message =
          'Gemini không thể tạo âm thanh cho đoạn này do giới hạn bản quyền/trích dẫn. Đã dừng phát audio và chuyển sang chế độ đọc văn bản.';
        switchToTextReadingMode(message, 'online');
        return;
      }
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : 'Không thể đọc sách bằng Gemini TTS.';
        log.error('[Reader TTS] Không thể phát playlist:', error);
        if (isNativeBackgroundAudio) {
          void BackgroundReaderAudio.stopSession().catch(() => undefined);
        }
        setActiveOnlineTtsModel('');
        updateTtsPlayerState('error', message);
      }
    } finally {
      if (speechAbortRef.current === controller) {
        speechAbortRef.current = null;
        if (controller.signal.aborted) {
          clearTtsAudio();
          clearPrefetchedStream();
        }
      }
    }
  };

  const seekActiveAudioInPlace = async (targetSec: number) => {
    clearPrefetchedStream();
    const safeSec = Math.max(0, targetSec);
    pendingStartTimeSecRef.current = safeSec;
    playbackProgressSyncAtRef.current = 0;
    const prevUi = playbackProgressRef.current;
    if (prevUi) {
      const nextUi = { ...prevUi, currentTime: Math.min(prevUi.duration || safeSec, safeSec) };
      playbackProgressRef.current = nextUi;
      setPlaybackProgress(nextUi);
    }
    if (isNativeBackgroundAudio && nativePlaybackIdRef.current) {
      await BackgroundReaderAudio.seekTo({
        playbackId: nativePlaybackIdRef.current,
        timeSec: safeSec,
      }).catch(() => undefined);
    } else if (speechStreamRef.current) {
      speechStreamRef.current.seek(safeSec);
    } else if (speechAudioRef.current) {
      const dur = Number.isFinite(speechAudioRef.current.duration) ? speechAudioRef.current.duration : 0;
      speechAudioRef.current.currentTime = dur > 0 ? Math.min(safeSec, Math.max(0, dur - 0.25)) : safeSec;
    }
  };

  const handleAudioScrubCommit = async (targetSec: number) => {
    recordLibraryTabInteraction('ebook', Date.now());
    const manifest = offlineManifestRef.current;
    const isOfflineActive = isUsingOfflinePlayback(manifest);
    const chunk = isOfflineActive ? manifest?.chunks[offlineChunkIndexRef.current] : undefined;
    const dur = playbackProgressRef.current?.duration || (chunk && chunk.durationMs > 0 ? chunk.durationMs / 1000 : 0);
    const clampedSec = dur > 0 ? Math.min(Math.max(0, dur - 0.4), Math.max(0, targetSec)) : Math.max(0, targetSec);
    userScrollSuppressFollowUntilRef.current = 0;
    clearSavedAudioResume();

    const hasLiveAudio =
      !pausedAudioStaleRef.current &&
      (ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'paused') &&
      (isNativeBackgroundAudio
        ? nativePlaybackIdRef.current !== null
        : speechAudioRef.current !== null || speechStreamRef.current !== null);

    if (hasLiveAudio) {
      await seekActiveAudioInPlace(clampedSec);
    } else {
      pendingStartTimeSecRef.current = clampedSec;
      if (dur > 0) {
        pendingStartFractionRef.current = Math.min(0.96, clampedSec / dur);
        const nextUi = { currentTime: clampedSec, duration: dur, chunkIndex: chunk?.index };
        playbackProgressRef.current = nextUi;
        setPlaybackProgress(nextUi);
      }
    }

    if (chunk) {
      persistCurrentProgressImmediate({
        chunkIndex: chunk.index,
        timeSec: clampedSec,
        ...(dur > 0 ? { durationSec: dur } : {}),
        updatedAt: Date.now(),
      });
    }

    if (chunk && dur > 0) {
      const fraction = Math.min(0.96, Math.max(0, clampedSec / dur));
      const scriptText = offlineScriptsRef.current?.[chunk.index] || '';
      const sourcePosition = mapAudioBookChunkFractionToSource(
        chunk,
        fraction,
        scriptText.length || undefined,
      );
      const spokenOffset = sourcePosition.charOffset;
      const textHint = getSafeOfflineScriptTextHint(chunk, scriptText, fraction);
      await syncOfflineChunkToEpub(chunk, spokenOffset, true, {
        textHint,
        onlyIfOutOfView: false,
        sourcePosition,
      });
    }
  };

  const startReadingAloud = async (options?: { forceUseManifestFromCurrentPosition?: boolean }) => {
    if (ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading') return;
    recordLibraryTabInteraction('ebook', Date.now());
    setTextReadingFallbackNotice(null);
    userScrollSuppressFollowUntilRef.current = 0;
    const prevStatus = ttsPlayerStatusRef.current;
    const shouldReanchorFromViewport =
      Boolean(options?.forceUseManifestFromCurrentPosition) ||
      prevStatus !== 'paused' ||
      pausedAudioStaleRef.current ||
      !ttsPositionRef.current;

    if (prevStatus === 'finished') {
      ttsUnitsRef.current = [];
      ttsPositionRef.current = null;
      ttsCursorRef.current = { unitIndex: 0, chunkIndex: 0 };
      offlineChunkIndexRef.current = 0;
      pendingStartTimeSecRef.current = 0;
      pendingStartFractionRef.current = 0;
      pausedAudioStaleRef.current = false;
      clearSavedAudioResume();
      clearPersistedNativeAudioPosition();
      persistCurrentProgressImmediate(null);
      setTtsChunkLabel('');
      setActiveOnlineTtsModel('');
    }
    pausedAudioStaleRef.current = false;

    log.tts('player.play.request', {
      format,
      locator: latestLocationRef.current?.locator || undefined,
      hasSavedTtsPosition: Boolean(ttsPositionRef.current),
      shouldReanchorFromViewport,
    });
    allowTtsPrefetchRef.current = true;
    pauseAfterCurrentChunkDownloadRef.current = false;
    const controller = new AbortController();
    speechAbortRef.current = controller;
    updateTtsPlayerState('loading', 'Đang chuẩn bị nội dung…');
    if (isNativeBackgroundAudio) {
      void BackgroundReaderAudio.startSession({
        title: title || filePath.split('/').pop() || 'Kho sách',
        subtitle: 'Đang chuẩn bị nội dung…',
        state: 'loading',
      }).catch(() => undefined);
    }
    try {
      let manifest = offlineManifestRef.current;
      const shouldProbeAudioBook = Boolean(
        isAudioBookFormat && audioBookDir && !manifest && !audioBookMountProbeSettledRef.current,
      );
      const speculativeUnitSourcePromise =
        shouldProbeAudioBook && !ttsUnitsRef.current.length && engineRef.current
          ? engineRef.current
              .getCurrentTextUnit({
                signal: controller.signal,
                onStatus: (message) => {
                  if (!controller.signal.aborted && !offlineManifestRef.current) {
                    updateTtsPlayerState('loading', message);
                    if (isNativeBackgroundAudio) {
                      void BackgroundReaderAudio.updateMetadata({
                        title: safeTitle,
                        subtitle: message,
                        state: 'loading',
                      }).catch(() => undefined);
                    }
                  }
                },
              })
              .catch(() => null)
          : null;
      if (shouldProbeAudioBook) {
        const audioBookCheckStartedAt = Date.now();
        try {
          const pendingLookup = fastAudioBookLookupPromiseRef.current;
          const lookupPromise = pendingLookup ?? resolveAudioBookPackage(
            folderUri,
            {
              bookId: resolvedBookId,
              bookTitle: safeTitle,
              filePath,
              expectedBookDir: resolvedAudioBookDirRef.current || audioBookDir,
            },
            undefined,
            false,
            false,
          );
          const inspection = await Promise.race<AudioBookInspectionResult | null>([
            lookupPromise,
            new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 2000)),
          ]);
          log.tts('player.audiobook-check', {
            format,
            found: Boolean(inspection?.manifest),
            timedOut: inspection === null,
            reusedMountProbe: Boolean(pendingLookup),
            durationMs: Math.max(0, Date.now() - audioBookCheckStartedAt),
          });
          if (inspection?.manifest) {
            seedDetectedBookLanguageFromManifest(inspection.manifest);
            resolvedAudioBookDirRef.current = inspection.bookDir;
            offlineManifestRef.current = inspection.manifest;
            manifest = inspection.manifest;
            setAudioBookManifest(inspection.manifest);
            setAudioBookAvailability(inspection.status);
            setAudioBookDownload((previous) => ({
              ...previous,
              completedChunks: inspection.manifest!.completedChunks,
              totalChunks: inspection.manifest!.totalChunks,
              percent: inspection.manifest!.totalChunks > 0
                ? Math.round((inspection.manifest!.completedChunks / inspection.manifest!.totalChunks) * 100)
                : 0,
              manifest: inspection.manifest,
            }));
            if (inspection.status === 'complete') {
              setRemoteAudioBookFallbackNotice(null);
              setRemoteAudioBookRecheckHint(null);
              setRemoteAudioBookOverwriteConfirm(false);
              void onAudioBookStatusChanged?.(resolvedBookId, true).catch((error: unknown) => {
                log.warn('[AudioBook] Không thể lưu trạng thái hoàn tất vào thư viện ebook:', error);
              });
            }
          }
        } catch (error) {
          log.warn('[Reader TTS] Không thể đối chiếu lại manifest offline trước khi phát:', error);
        }
      }
      const hasLocalChunkAudioNow = Boolean(
        manifest?.chunks.some((entry) => entry.status === 'done' && Boolean(entry.filePath)),
      );
      if (
        isAudioBookFormat &&
        isRemoteAudioBookSyncing(initialBookProgress, {
          hasLocalPlayableAudio: hasLocalChunkAudioNow,
          localDeviceId: getCachedDeviceIdSync() || undefined,
        })
      ) {
        setRemoteAudioBookFallbackNotice('Đang chờ tệp AudioBook · Tạm đọc trực tuyến.');
      } else {
        setRemoteAudioBookFallbackNotice(null);
      }
      const hasOfflineAudio = hasPlayableOfflineAudio(manifest);
      const useOfflineManifest = Boolean(
        isAudioBookFormat &&
        manifest &&
        manifest.chunks.length > 0 &&
        (options?.forceUseManifestFromCurrentPosition || (hasOfflineAudio && isOfflineManifestCompatible(manifest))),
      );
      if (useOfflineManifest && manifest) {
        if (!hasOfflineAudio) {
          log.info('[Reader TTS] Người dùng chọn nghe offline nhưng manifest chưa có chunk audio khả dụng.', {
            bookId: manifest.bookId,
            completedChunks: manifest.completedChunks,
          });
          updateTtsPlayerState('paused', 'Chưa có đoạn AudioBook offline sẵn sàng. Hãy tải AudioBook trước.');
          return;
        }
        activePlaybackModeRef.current = 'offline';
        setActivePlaybackMode('offline');
        let resumedFromSavedAudio = false;
        let resumedFromNativeNeedsEpubSync = false;
        if (shouldReanchorFromViewport) {
          const savedResume = allowSavedAudioResumeRef.current ? savedAudioResumeRef.current : null;
          const savedChunk =
            savedResume && !options?.forceUseManifestFromCurrentPosition
              ? manifest.chunks[savedResume.chunkIndex]
              : undefined;
          if (savedResume && savedChunk && savedChunk.status === 'done') {
            resumedFromSavedAudio = true;
            resumedFromNativeNeedsEpubSync =
              savedAudioResumeFromNativeRef.current && !syncedNativeResumeToEpubRef.current;
            const chunkDurSec = savedChunk.durationMs > 0
              ? savedChunk.durationMs / 1000
              : (savedResume.durationSec && savedResume.durationSec > 0 ? savedResume.durationSec : 0);
            const resumedSec = chunkDurSec > 1
              ? Math.min(Math.max(0, chunkDurSec - 0.5), Math.max(0, savedResume.timeSec))
              : Math.max(0, savedResume.timeSec);
            offlineChunkIndexRef.current = savedChunk.index;
            pendingStartTimeSecRef.current = resumedSec;
            pendingStartFractionRef.current = chunkDurSec > 0
              ? Math.min(0.96, resumedSec / chunkDurSec)
              : 0;
            clearSavedAudioResume();
          } else {
            clearSavedAudioResume();
            clearPersistedNativeAudioPosition(manifest.bookDir);
            let anchor: Awaited<ReturnType<NonNullable<BookReaderEngine['getCurrentAnchorPosition']>>> = null;
            try {
              anchor = (await engineRef.current?.getCurrentAnchorPosition?.()) ?? null;
            } catch (anchorError) {
              log.warn('[Reader TTS] Không thể lấy vị trí neo hiện tại khi bắt đầu phát Offline:', anchorError);
              anchor = null;
            }
            if (controller.signal.aborted) return;
            if (anchor) {
              const mapped = mapViewportAnchorToManifestChunk(manifest, anchor, offlineScriptsRef.current);
              if (mapped) {
                offlineChunkIndexRef.current = mapped.chunk.index;
                pendingStartFractionRef.current = mapped.intraChunkFraction;
                pendingStartTimeSecRef.current =
                  mapped.chunk.status === 'done' && mapped.chunk.durationMs > 2500 && mapped.intraChunkFraction > 0.02
                    ? Math.min(
                        Math.max(0, mapped.chunk.durationMs / 1000 - 1.5),
                        (mapped.chunk.durationMs / 1000) * mapped.intraChunkFraction,
                      )
                    : 0;
                lastSyncedOffsetRef.current = anchor.charOffset;
                ttsPositionRef.current = { locator: anchor.locator, offset: anchor.charOffset };
              }
            }
          }
          void ensureOfflineScriptsLoaded(manifest).catch((error) => {
            log.warn('[Reader TTS] Không thể nạp script audiobook nền để đồng bộ chi tiết:', error);
          });
        }
        void runOfflineManifestPlaylist(controller, {
          skipInitialEpubSync:
            shouldReanchorFromViewport && (!resumedFromSavedAudio || !resumedFromNativeNeedsEpubSync),
        }).catch((err) => {
          if (!controller.signal.aborted) {
            log.error('[ReaderView] Lỗi không xử lý trong runOfflineManifestPlaylist:', err);
          }
        });
        return;
      }

      if (isAudioBookFormat && manifest && manifest.chunks.length > 0 && !useOfflineManifest) {
        log.info(
          hasOfflineAudio
            ? '[Reader TTS] Bỏ qua AudioBook offline do khác ngôn ngữ đọc đang chọn; chuyển sang TTS trực tuyến.'
            : '[Reader TTS] Manifest AudioBook offline chưa có chunk audio khả dụng; chuyển sang TTS trực tuyến.',
          {
            manifestLanguage: manifest.voiceConfig?.languageCode || 'vi',
            completedChunks: manifest.completedChunks,
            activeLanguage: resolveEffectiveLanguageCode(
              detectedBookLanguageRef.current,
              ttsSettingsRef.current.languageOverride,
            ),
            languageOverride: ttsSettingsRef.current.languageOverride || 'auto',
          },
        );
      }
      activePlaybackModeRef.current = 'online';
      setActivePlaybackMode('online');
      if (!ttsUnitsRef.current.length) {
        const unitLoadStartedAt = Date.now();
        const engine = engineRef.current;
        const source =
          (speculativeUnitSourcePromise ? await speculativeUnitSourcePromise : null) ??
          (await engine?.getCurrentTextUnit({
            signal: controller.signal,
            onStatus: (message) => {
              if (!controller.signal.aborted) {
                updateTtsPlayerState('loading', message);
              }
            },
          }));
        if (controller.signal.aborted) return;
        if (!source?.text.trim()) throw new Error('Sách không có nội dung văn bản đọc được từ vị trí hiện tại.');
        syncDetectedBookLanguageFromText(source.text, { isBodyText: true });
        const savedTts = ttsPositionRef.current;
        const startOffset = shouldReanchorFromViewport
          ? source.startOffset
          : savedTts?.locator === source.locator
            ? Math.max(source.startOffset, savedTts.offset)
            : source.startOffset;
        const unit = await prepareReaderUnit(source, startOffset, true);
        if (controller.signal.aborted) return;
        if (!unit.chunks.length) throw new Error('Không tìm thấy nội dung đọc được từ vị trí hiện tại.');
        if (source.jumpedFromFrontMatter && engine) {
          const startPos = await source.positionAtOffset(startOffset).catch(() => null);
          const targetLocator = startPos?.locator || source.locator;
          if (!controller.signal.aborted && targetLocator) {
            await runProgrammaticNavigation(() => {
              if (format === 'pdf' && engine.goToSectionOffset) {
                const targetPage = Number(targetLocator);
                if (Number.isInteger(targetPage) && targetPage >= 1) {
                  return engine.goToSectionOffset(targetPage, startPos?.resumeOffset ?? 0, false).then(() => undefined);
                }
              }
              return engine.goTo(targetLocator, { preserveAlignment: false });
            }).catch((error: unknown) => {
              log.warn('[Reader TTS] Không thể tự chuyển màn hình tới Chương 1:', error);
            });
            if (startPos) {
              latestLocationRef.current = startPos;
              setLocation(startPos);
            }
            ttsPositionRef.current = { locator: targetLocator, offset: startOffset };
            lastSyncedOffsetRef.current = startOffset;
          }
        } else {
          ttsPositionRef.current = { locator: source.locator, offset: startOffset };
          lastSyncedOffsetRef.current = startOffset;
        }
        log.tts('player.unit.loaded', {
          format,
          unitId: unit.source.id,
          locator: unit.source.locator,
          usesOcr: Boolean(unit.source.usesOcr),
          jumpedFromFrontMatter: Boolean(source.jumpedFromFrontMatter),
          startOffset,
          textChars: unit.source.text.length,
          chunkCount: unit.chunks.length,
          durationMs: Math.max(0, Date.now() - unitLoadStartedAt),
        });
        ttsUnitsRef.current = [unit];
        ttsCursorRef.current = { unitIndex: 0, chunkIndex: unit.firstChunkIndex };
      }
      if (controller.signal.aborted) return;
      void runTtsPlaylist(controller).catch((err) => {
        if (!controller.signal.aborted) {
          log.error('[ReaderView] Lỗi không xử lý trong runTtsPlaylist:', err);
        }
      });
    } catch (error) {
      if (isCopyrightFallbackAbort(error)) {
        const message =
          'Gemini không thể tạo âm thanh cho đoạn này do giới hạn bản quyền/trích dẫn. Đã dừng phát audio và chuyển sang chế độ đọc văn bản.';
        switchToTextReadingMode(message, 'online');
        return;
      }
      if (!controller.signal.aborted) {
        const rawMessage = error instanceof Error ? error.message : String(error || 'Không thể đọc sách bằng Gemini TTS.');
        const friendlyMessage = formatAudioBookErrorMessage(error);
        log.tts('player.play.initialization-failure', {
          format,
          message: rawMessage,
          locator: latestLocationRef.current?.locator || undefined,
        });
        if (isNativeBackgroundAudio) {
          void BackgroundReaderAudio.stopSession().catch(() => undefined);
        }
        updateTtsPlayerState('error', friendlyMessage);
      }
    } finally {
      if (controller.signal.aborted && speechAbortRef.current === controller) {
        speechAbortRef.current = null;
      }
    }
  };

  const syncAudioToReaderPosition = async (options?: {
    explicitManualNav?: boolean;
    epoch?: number;
  }) => {
    const requestId = ++syncAudioRequestIdRef.current;
    const explicitManualNav = Boolean(options?.explicitManualNav);
    const navEpoch = options?.epoch;
    const isStaleSync = () =>
      requestId !== syncAudioRequestIdRef.current ||
      (navEpoch !== undefined && navEpoch !== manualNavigationEpochRef.current);

    const engine = engineRef.current;
    if (!engine || isStaleSync()) return;
    const statusNow = ttsPlayerStatusRef.current;
    const wasPlaying = statusNow === 'playing' || statusNow === 'loading';
    const isPaused = statusNow === 'paused';
    const manifest = offlineManifestRef.current;
    const recentUiLayoutTransition = Date.now() - lastUiLayoutTransitionAtRef.current < 3500;

    if (isUsingOfflinePlayback(manifest) && manifest) {
      if (
        allowSavedAudioResumeRef.current &&
        !manualActionInFlightRef.current &&
        !userInteractedRef.current &&
        !explicitManualNav
      ) {
        return;
      }
      if (explicitManualNav) {
        allowSavedAudioResumeRef.current = false;
      }
      const anchor = await engine.getCurrentAnchorPosition?.().catch(() => null);
      if (isStaleSync()) return;
      if (!anchor) return;
      const mapped = mapViewportAnchorToManifestChunk(manifest, anchor, offlineScriptsRef.current);
      if (!mapped) return;
      if (!offlineScriptsRef.current) {
        void ensureOfflineScriptsLoaded(manifest).catch((error) => {
          log.warn('[Reader TTS] Không thể nạp script audiobook nền để đồng bộ chi tiết:', error);
        });
      }

      const chunkDurSec = mapped.chunk.durationMs > 0 ? mapped.chunk.durationMs / 1000 : 0;
      const targetStartSec =
        mapped.chunk.status === 'done' && chunkDurSec > 2.5 && mapped.intraChunkFraction > 0.02
          ? Math.min(Math.max(0, chunkDurSec - 1.5), chunkDurSec * mapped.intraChunkFraction)
          : 0;

      const currentIdx = offlineChunkIndexRef.current;
      const activePlaySec =
        playbackProgressRef.current?.chunkIndex === currentIdx
          ? playbackProgressRef.current.currentTime
          : pendingStartTimeSecRef.current;

      if (
        !explicitManualNav &&
        recentUiLayoutTransition &&
        !manualActionInFlightRef.current &&
        (wasPlaying || isPaused)
      ) {
        return;
      }

      if (
        wasPlaying &&
        !shouldSyncOfflineAudioOnManualNavigation({
          explicitManualNav,
          targetChunkIndex: mapped.chunk.index,
          currentChunkIndex: currentIdx,
          targetStartSec,
          activePlaySec,
          chunkDurationSec: chunkDurSec,
          anchorCharOffset: anchor.charOffset,
          lastSyncedOffset: lastSyncedOffsetRef.current,
        })
      ) {
        lastSyncedOffsetRef.current = anchor.charOffset;
        lastSyncedSpineRef.current = mapped.chunk.spineIndex;
        ttsPositionRef.current = { locator: anchor.locator, offset: anchor.charOffset };
        return;
      }

      const hasLivePlayback =
        isNativeBackgroundAudio
          ? nativePlaybackIdRef.current !== null
          : speechAudioRef.current !== null || speechStreamRef.current !== null;

      if (
        wasPlaying &&
        mapped.chunk.index === currentIdx &&
        chunkDurSec > 0 &&
        hasLivePlayback
      ) {
        lastSyncedOffsetRef.current = anchor.charOffset;
        lastSyncedSpineRef.current = mapped.chunk.spineIndex;
        ttsPositionRef.current = { locator: anchor.locator, offset: anchor.charOffset };
        userScrollSuppressFollowUntilRef.current = Math.max(
          userScrollSuppressFollowUntilRef.current,
          Date.now() + 1200,
        );
        await seekActiveAudioInPlace(targetStartSec);
        return;
      }

      const isFrontMatterSnap = mapped.matchedBy === 'spine-snap' && anchor.textLength === 0;
      const syncedProgressChunkMatches =
        playbackProgressRef.current?.chunkIndex === mapped.chunk.index;
      if (
        !wasPlaying &&
        mapped.chunk.index === currentIdx &&
        syncedProgressChunkMatches &&
        (
          (isFrontMatterSnap && Math.abs(playbackProgressRef.current?.currentTime ?? 0) < 1) ||
          (!isFrontMatterSnap &&
            lastSyncedOffsetRef.current >= 0 &&
            Math.abs(anchor.charOffset - lastSyncedOffsetRef.current) < (explicitManualNav ? 80 : 280))
        )
      ) {
        return;
      }

      if (
        isPaused &&
        mapped.chunk.index === currentIdx &&
        !pausedAudioStaleRef.current &&
        hasLivePlayback
      ) {
        pendingStartTimeSecRef.current = targetStartSec;
        pendingStartFractionRef.current = mapped.intraChunkFraction;
        ttsPositionRef.current = { locator: anchor.locator, offset: anchor.charOffset };
        lastSyncedOffsetRef.current = isFrontMatterSnap ? -1 : anchor.charOffset;
        lastSyncedSpineRef.current = mapped.chunk.spineIndex;
        if (chunkDurSec > 0) {
          await seekActiveAudioInPlace(targetStartSec);
        }
        return;
      }

      offlineChunkIndexRef.current = mapped.chunk.index;
      pendingStartTimeSecRef.current = targetStartSec;
      pendingStartFractionRef.current = mapped.intraChunkFraction;
      ttsPositionRef.current = { locator: anchor.locator, offset: anchor.charOffset };
      lastSyncedOffsetRef.current = isFrontMatterSnap ? -1 : anchor.charOffset;
      lastSyncedSpineRef.current = mapped.chunk.spineIndex;
      const nextLabel = `Đoạn ${mapped.chunk.index + 1}/${manifest.totalChunks}${mapped.chunk.chapterTitle ? ` · ${mapped.chunk.chapterTitle}` : ''}`;
      setTtsChunkLabel(nextLabel);

      if (chunkDurSec > 0) {
        const previewUi = {
          currentTime: targetStartSec,
          duration: chunkDurSec,
          chunkIndex: mapped.chunk.index,
        };
        playbackProgressRef.current = previewUi;
        setPlaybackProgress(previewUi);
      } else {
        playbackProgressRef.current = null;
        setPlaybackProgress(null);
      }

      if (isPaused) {
        speechAbortRef.current?.abort();
        speechAbortRef.current = null;
        clearTtsAudio();
        pausedAudioStaleRef.current = true;
        if (isNativeBackgroundAudio) {
          void BackgroundReaderAudio.pauseAudio().catch(() => undefined);
          void BackgroundReaderAudio.updateMetadata({
            title: safeTitle,
            subtitle: `${nextLabel} · Sẵn sàng`,
            state: 'paused',
          }).catch(() => undefined);
        }
        updateTtsPlayerState('paused', 'Đã đồng bộ theo trang mới — bấm Phát để nghe.');
        return;
      }

      if (wasPlaying) {
        speechAbortRef.current?.abort();
        speechAbortRef.current = null;
        clearTtsAudio();
        userScrollSuppressFollowUntilRef.current = Math.max(
          userScrollSuppressFollowUntilRef.current,
          Date.now() + 1200,
        );
        const controller = new AbortController();
        speechAbortRef.current = controller;
        updateTtsPlayerState('loading', 'Đang đồng bộ vị trí nghe mới…');
        void runOfflineManifestPlaylist(controller, { skipInitialEpubSync: true }).catch((err) => {
          if (!controller.signal.aborted) {
            log.error('[ReaderView] Lỗi không xử lý trong runOfflineManifestPlaylist:', err);
          }
        });
      } else if (statusNow === 'finished' || statusNow === 'error') {
        updateTtsPlayerState('idle', 'Đã đồng bộ theo trang mới — bấm Phát để nghe.');
      }
      return;
    }

    if (!wasPlaying && !isPaused) return;
    if (!explicitManualNav && recentUiLayoutTransition && !manualActionInFlightRef.current) return;

    const anchor = isAudioBookFormat
      ? await engine.getCurrentAnchorPosition?.().catch(() => null)
      : null;
    if (isStaleSync()) return;
    const currentUnit = anchor
      ? null
      : await engine.getCurrentTextUnit().catch(() => null);
    if (isStaleSync()) return;

    const syncOutcome = resolveOnlineSyncAction({
      units: ttsUnitsRef.current,
      cursor: ttsCursorRef.current,
      anchor: anchor
        ? {
            spineIndex: anchor.spineIndex,
            charOffset: anchor.charOffset,
            textLength: anchor.textLength,
            locator: anchor.locator,
          }
        : null,
      currentUnit: currentUnit
        ? {
            id: currentUnit.id,
            startOffset: currentUnit.startOffset,
            locator: currentUnit.locator,
          }
        : null,
      toleranceChars: 120,
    });

    if (syncOutcome.action === 'keep') {
      const activeChunk = ttsUnitsRef.current[ttsCursorRef.current.unitIndex]?.chunks[ttsCursorRef.current.chunkIndex];
      const shouldReanchorInsideChunk =
        anchor != null &&
        shouldReanchorOnlineInSameChunk({
          explicitManualNav,
          anchorSpineIndex: anchor.spineIndex,
          lastSyncedSpineIndex: lastSyncedSpineRef.current,
          anchorCharOffset: anchor.charOffset,
          lastSyncedOffset: lastSyncedOffsetRef.current,
          activeChunkStartOffset: activeChunk?.startOffset ?? 0,
        });
      if (!shouldReanchorInsideChunk) {
        if (anchor) {
          lastSyncedOffsetRef.current = anchor.charOffset;
          lastSyncedSpineRef.current = anchor.spineIndex;
        }
        return;
      }
    }

    if (syncOutcome.action === 'jump-chunk') {
      const targetUnit = ttsUnitsRef.current[syncOutcome.cursor.unitIndex];
      const targetChunk = targetUnit?.chunks[syncOutcome.cursor.chunkIndex];
      if (targetChunk) {
        ttsCursorRef.current = syncOutcome.cursor;
        ttsPositionRef.current = { locator: targetChunk.locator, offset: targetChunk.resumeOffset };
        lastSyncedOffsetRef.current = targetChunk.startOffset;
        if (anchor) {
          lastSyncedSpineRef.current = anchor.spineIndex;
        }
        onlineChunkProgressLockRef.current = null;
        speechAbortRef.current?.abort();
        speechAbortRef.current = null;
        clearTtsAudio();
        clearPrefetchedStream();
        setTtsChunkLabel(`Đoạn ${syncOutcome.cursor.chunkIndex + 1}/${targetUnit.chunks.length}`);
        if (!wasPlaying) {
          pausedAudioStaleRef.current = true;
          updateTtsPlayerState('paused', 'Đã đồng bộ theo trang mới — bấm Phát để nghe.');
          return;
        }
        userScrollSuppressFollowUntilRef.current = Math.max(
          userScrollSuppressFollowUntilRef.current,
          Date.now() + 1200,
        );
        const controller = new AbortController();
        speechAbortRef.current = controller;
        updateTtsPlayerState('loading', 'Đang chuyển tới đoạn đang đọc…');
        void runTtsPlaylist(controller).catch((err) => {
          if (!controller.signal.aborted) {
            log.error('[ReaderView] Lỗi không xử lý trong runTtsPlaylist:', err);
          }
        });
        return;
      }
    }

    if (!wasPlaying) {
      speechAbortRef.current?.abort();
      speechAbortRef.current = null;
      clearTtsAudio();
      clearPrefetchedStream();
      pausedAudioStaleRef.current = true;
      ttsUnitsRef.current = [];
      onlineChunkProgressLockRef.current = null;
      ttsPositionRef.current = anchor
        ? { locator: anchor.locator, offset: anchor.charOffset }
        : currentUnit
          ? { locator: currentUnit.locator, offset: currentUnit.startOffset }
          : null;
      lastSyncedOffsetRef.current = anchor
        ? anchor.charOffset
        : currentUnit
          ? currentUnit.startOffset
          : -1;
      lastSyncedSpineRef.current = anchor ? anchor.spineIndex : -1;
      return;
    }

    speechAbortRef.current?.abort();
    speechAbortRef.current = null;
    clearTtsAudio();
    clearPrefetchedStream();
    ttsUnitsRef.current = [];
    onlineChunkProgressLockRef.current = null;
    ttsPositionRef.current = anchor
      ? { locator: anchor.locator, offset: anchor.charOffset }
      : currentUnit
        ? { locator: currentUnit.locator, offset: currentUnit.startOffset }
        : null;
    lastSyncedOffsetRef.current = anchor
      ? anchor.charOffset
      : currentUnit
        ? currentUnit.startOffset
        : -1;
    lastSyncedSpineRef.current = anchor ? anchor.spineIndex : -1;
    ttsCursorRef.current = { unitIndex: 0, chunkIndex: 0 };
    userScrollSuppressFollowUntilRef.current = Math.max(
      userScrollSuppressFollowUntilRef.current,
      Date.now() + 1400,
    );
    updateTtsPlayerState('idle', 'Đang đồng bộ vị trí nghe mới…');
    if (isStaleSync()) return;
    await startReadingAloud();
  };

  syncAudioToReaderRef.current = syncAudioToReaderPosition;

  const syncOnlineSnapshotPosition = async (snap: BackgroundReaderPlaybackState | null) => {
    const onlineCtx = activeOnlinePlaybackContextRef.current;
    if (!snap || !onlineCtx) return;
    if (onlineCtx.playbackId && snap.playbackId && snap.playbackId !== onlineCtx.playbackId) {
      return;
    }
    const elapsedSec =
      onlineCtx.completedPrefixDurationSec + Math.max(0, Number.isFinite(snap.currentTime) ? snap.currentTime : 0);
    const durSec = Math.max(
      onlineCtx.estimatedDurationSec,
      onlineCtx.completedPrefixDurationSec + (Number.isFinite(snap.duration) && snap.duration > 0 ? snap.duration : 0),
    );
    if (!Number.isFinite(durSec) || durSec <= 0) return;
    const clampedElapsed = Math.min(durSec, Math.max(0, elapsedSec));
    if (!isScrubbingAudioPointerRef.current) {
      const nextUi = {
        currentTime: clampedElapsed,
        duration: durSec,
        chunkIndex: playbackProgressRef.current?.chunkIndex,
      };
      playbackProgressRef.current = nextUi;
      setPlaybackProgress(nextUi);
    }
    const fraction = estimateOnlinePlaybackFraction(clampedElapsed, durSec);
    const positionKey = `${onlineCtx.chunk.unitId}:${onlineCtx.chunk.startOffset}:${onlineCtx.chunk.endOffset}`;
    const onlineMonotonic = resolveMonotonicOnlinePlaybackState({
      previousLock: onlineChunkProgressLockRef.current,
      positionKey,
      currentTimeSec: clampedElapsed,
      durationSec: durSec,
      estimatedDurationSec: onlineCtx.estimatedDurationSec,
      chunkStartOffset: onlineCtx.chunk.startOffset,
      chunkEndOffset: onlineCtx.chunk.endOffset,
      streamCompleted: false,
      isDurationConfirmed: Boolean(snap.durationFinal),
      sentenceCheckpoints: onlineCtx.sentenceCheckpoints,
    });
    if (onlineMonotonic) {
      onlineChunkProgressLockRef.current = onlineMonotonic.nextLock;
    }
    const spokenOffset = onlineMonotonic
      ? onlineMonotonic.spokenOffset
      : Math.round(
          onlineCtx.chunk.startOffset +
            (onlineCtx.chunk.endOffset - onlineCtx.chunk.startOffset) * fraction,
        );
    try {
      const pos = await onlineCtx.unit.source.positionAtOffset(spokenOffset);
      const nextTts = { locator: pos.locator, offset: pos.resumeOffset ?? spokenOffset };
      ttsPositionRef.current = nextTts;
      latestLocationRef.current = pos;
      lastSyncedOffsetRef.current = spokenOffset;
      setLocation(pos);
    } catch {
      // Giữ nguyên vị trí gần nhất nếu không phân giải được offset online
    }
  };

  const applyNativeSnapshotOnPause = async (snap: BackgroundReaderPlaybackState | null) => {
    const manifest = offlineManifestRef.current;
    if (snap && snap.chunkIndex >= 0 && manifest && manifest.chunks[snap.chunkIndex]) {
      const resolvedChunkIndex = Math.floor(snap.chunkIndex);
      const chunk = manifest.chunks[resolvedChunkIndex];
      const fallbackDur =
        (playbackProgressRef.current?.chunkIndex === resolvedChunkIndex
          ? playbackProgressRef.current.duration
          : 0) || (chunk.durationMs > 0 ? chunk.durationMs / 1000 : 0);
      const duration = snap.duration > 0 ? snap.duration : fallbackDur;
      const rawTime = Number.isFinite(snap.currentTime) && snap.currentTime >= 0
        ? snap.currentTime
        : (playbackProgressRef.current?.chunkIndex === resolvedChunkIndex
            ? playbackProgressRef.current.currentTime
            : pendingStartTimeSecRef.current);
      const clampedTime = duration > 0 ? Math.min(duration, Math.max(0, rawTime)) : Math.max(0, rawTime);
      const prevProgress = playbackProgressRef.current;
      const chunkChanged = resolvedChunkIndex !== offlineChunkIndexRef.current;

      if (snap.playbackId) {
        nativePlaybackIdRef.current = snap.playbackId;
      }
      offlineChunkIndexRef.current = resolvedChunkIndex;
      pendingStartTimeSecRef.current = clampedTime;
      pendingStartFractionRef.current = duration > 0 ? Math.min(0.96, clampedTime / duration) : 0;
      setTtsChunkLabel(formatOfflineChunkLabel(chunk, manifest.totalChunks));
      if (duration > 0) {
        const nextUi = {
          currentTime: clampedTime,
          duration,
          chunkIndex: resolvedChunkIndex,
        };
        playbackProgressRef.current = nextUi;
        setPlaybackProgress(nextUi);
      }

      const frac = duration > 0 ? Math.min(0.98, Math.max(0, clampedTime / duration)) : 0;
      const scriptText = offlineScriptsRef.current?.[resolvedChunkIndex] || '';
      const sourcePosition = mapAudioBookChunkFractionToSource(
        chunk,
        frac,
        scriptText.length || undefined,
      );
      if (
        chunkChanged ||
        !ttsPositionRef.current ||
        Math.abs(sourcePosition.charOffset - lastSyncedOffsetRef.current) >= 15 ||
        Math.abs(clampedTime - (prevProgress?.currentTime ?? 0)) >= 0.5
      ) {
        const textHint = getSafeOfflineScriptTextHint(chunk, scriptText, frac);
        await syncOfflineChunkToEpub(chunk, sourcePosition.charOffset, false, {
          textHint,
          onlyIfOutOfView: true,
          sourcePosition,
        }).catch(() => undefined);
      }
      await persistCurrentProgressImmediate({
        chunkIndex: resolvedChunkIndex,
        timeSec: clampedTime,
        ...(duration > 0 ? { durationSec: duration } : {}),
        updatedAt: Date.now(),
      });
      await Promise.all([
        flushPendingLibraryJsonProgressSync(folderUri),
        flushPendingFirestoreProgressSync(),
      ]);
      return;
    }

    if (activeOnlinePlaybackContextRef.current && snap) {
      await syncOnlineSnapshotPosition(snap);
    } else if (snap && snap.duration > 0 && Number.isFinite(snap.currentTime) && playbackProgressRef.current) {
      const clampedTime = Math.min(snap.duration, Math.max(0, snap.currentTime));
      const resolvedChunkIndex =
        typeof snap.chunkIndex === 'number' && Number.isFinite(snap.chunkIndex) && snap.chunkIndex >= 0
          ? Math.floor(snap.chunkIndex)
          : playbackProgressRef.current.chunkIndex;
      const nextUi = {
        currentTime: clampedTime,
        duration: snap.duration,
        chunkIndex: resolvedChunkIndex,
      };
      if (typeof resolvedChunkIndex === 'number') {
        offlineChunkIndexRef.current = resolvedChunkIndex;
      }
      playbackProgressRef.current = nextUi;
      setPlaybackProgress(nextUi);
    }
    await persistCurrentProgressImmediate();
    await Promise.all([
      flushPendingLibraryJsonProgressSync(folderUri),
      flushPendingFirestoreProgressSync(),
    ]);
  };
  applyNativeSnapshotOnPauseRef.current = applyNativeSnapshotOnPause;

  const hasTtsVoiceSettingsChanged = (a: ReaderTtsSettings, b: ReaderTtsSettings): boolean => (
    a.mode !== b.mode ||
    a.region !== b.region ||
    a.presetId !== b.presetId ||
    a.presetManuallySelected !== b.presetManuallySelected ||
    a.stylePrompt !== b.stylePrompt ||
    a.singleVoice !== b.singleVoice ||
    a.characterVoice !== b.characterVoice ||
    a.stylePreset !== b.stylePreset ||
    a.narratorVoice !== b.narratorVoice ||
    a.character1Voice !== b.character1Voice ||
    a.character2Voice !== b.character2Voice ||
    a.style !== b.style ||
    (a.languageOverride || 'auto') !== (b.languageOverride || 'auto') ||
    (a.foreignGender || 'female') !== (b.foreignGender || 'female')
  );

  const pauseActivePlaybackInPlace = async (pausedMessage = 'Đã tạm dừng.') => {
    allowTtsPrefetchRef.current = false;
    adjacentUnitAbortRef.current?.abort();
    adjacentUnitAbortRef.current = null;
    if (!shouldPreservePrefetchedAudioOnPause(prefetchedAudioRef.current)) {
      clearPrefetchedStream();
    } else {
      if (prefetchRetryTimerRef.current !== null) {
        window.clearTimeout(prefetchRetryTimerRef.current);
        prefetchRetryTimerRef.current = null;
      }
      lookaheadTranslationAbortRef.current?.abort();
      lookaheadTranslationAbortRef.current = null;
      lookaheadDialogueAbortRef.current?.abort();
      lookaheadDialogueAbortRef.current = null;
    }
    if (isNativeBackgroundAudio) {
      await BackgroundReaderAudio.pauseAudio().catch(() => undefined);
      const snap = await BackgroundReaderAudio.getPlaybackState().catch(() => null);
      await applyNativeSnapshotOnPause(snap);
    } else {
      speechStreamRef.current?.pause();
      speechAudioRef.current?.pause();
      await persistCurrentProgressImmediate();
      await Promise.all([
        flushPendingLibraryJsonProgressSync(folderUri),
        flushPendingFirestoreProgressSync(),
      ]);
    }
    updateTtsPlayerState('paused', pausedMessage);
  };

  const pauseLoadingPlaybackSafely = async (pausedMessage = 'Đã tạm dừng.') => {
    pauseAfterCurrentChunkDownloadRef.current = false;
    allowTtsPrefetchRef.current = false;
    clearPrefetchedStream();
    pausedAudioStaleRef.current = true;
    if (isNativeBackgroundAudio) {
      await BackgroundReaderAudio.pauseAudio().catch(() => undefined);
      const snap = await BackgroundReaderAudio.getPlaybackState().catch(() => null);
      await applyNativeSnapshotOnPause(snap);
    } else {
      await persistCurrentProgressImmediate();
      await Promise.all([
        flushPendingLibraryJsonProgressSync(folderUri),
        flushPendingFirestoreProgressSync(),
      ]);
    }
    speechAbortRef.current?.abort();
    speechAbortRef.current = null;
    clearTtsAudio();
    updateTtsPlayerState('paused', pausedMessage);
  };

  const handleSleepTimerExpire = async () => {
    log.info('[SleepTimer] Hết giờ hẹn tắt app, tiến hành dừng phát và thoát app...');
    try {
      if (ttsPlayerStatusRef.current === 'playing') {
        await pauseActivePlaybackInPlace('Đã tạm dừng theo hẹn giờ tắt app.');
      } else if (ttsPlayerStatusRef.current === 'loading') {
        await pauseLoadingPlaybackSafely('Đã tạm dừng theo hẹn giờ tắt app.');
      }
    } catch (err) {
      log.warn('[SleepTimer] Lỗi khi tạm dừng phát âm thanh:', err);
    }

    if (isNativeBackgroundAudio) {
      try {
        await BackgroundReaderAudio.stopSession();
      } catch {}
    }

    syncAmbientBed('idle');

    try {
      await withTimeout(
        Promise.allSettled([
          flushPendingReaderProgressSave(fileKey, { immediateCloud: true }),
          flushPendingLibraryJsonProgressSync(folderUri),
          flushPendingFirestoreProgressSync(),
        ]),
        4000,
        'Quá thời gian chờ lưu tiến độ trước khi thoát app.',
      );
    } catch (err) {
      log.warn('[SleepTimer] Lỗi khi lưu tiến độ trước khi thoát app:', err);
    }

    if (Capacitor.isNativePlatform()) {
      try {
        await CapApp.exitApp();
      } catch (err) {
        log.warn('[SleepTimer] Không thể thoát app qua CapApp.exitApp:', err);
      }
    } else {
      updateTtsPlayerState('paused', 'Đã dừng nghe theo hẹn giờ tắt app.');
    }
  };
  handleSleepTimerExpireRef.current = handleSleepTimerExpire;

  const toggleTtsPlayback = async () => {
    recordLibraryTabInteraction('ebook', Date.now());
    if (ttsPlayerStatusRef.current === 'playing') {
      log.tts('player.pause.request', { format });
      await pauseActivePlaybackInPlace('Đã tạm dừng.');
      return;
    }
    if (ttsPlayerStatusRef.current === 'loading') {
      if (
        activePlaybackModeRef.current === 'offline' &&
        offlineManifestRef.current &&
        currentChunkDownloadRef.current &&
        speechAbortRef.current &&
        !speechAbortRef.current.signal.aborted
      ) {
        log.tts('player.pause-after-current-download.request', { format });
        allowTtsPrefetchRef.current = false;
        pauseAfterCurrentChunkDownloadRef.current = true;
        pausedAudioStaleRef.current = false;
        updateTtsPlayerState('loading', 'Đang hoàn tất chunk đang tải trước khi tạm dừng…');
        return;
      }
      log.tts('player.pause-during-load.request', { format });
      await pauseLoadingPlaybackSafely('Đã tạm dừng.');
      return;
    }
    if (
      !pausedAudioStaleRef.current &&
      speechAbortRef.current &&
      !speechAbortRef.current.signal.aborted &&
      (isNativeBackgroundAudio
        ? nativePlaybackIdRef.current !== null
        : speechAudioRef.current !== null || speechStreamRef.current !== null)
    ) {
      log.tts('player.resume.request', { format });
      lastAudioResumeAtRef.current = Date.now();
      allowTtsPrefetchRef.current = true;
      userScrollSuppressFollowUntilRef.current = 0;
      try {
        if (isNativeBackgroundAudio) {
          const resumeResult = await BackgroundReaderAudio.resumeAudio();
          if (resumeResult && resumeResult.resumed === false) {
            log.tts('player.resume.fallback-replay', {
              format,
              nativeState: resumeResult.state || 'idle',
            });
            pausedAudioStaleRef.current = true;
            nativePlaybackIdRef.current = null;
            speechAbortRef.current?.abort();
            speechAbortRef.current = null;
            clearPrefetchedStream();
            updateTtsPlayerState('paused', 'Đang nạp lại đoạn hiện tại…');
            await startReadingAloud();
            return;
          }
        } else if (speechStreamRef.current) {
          await speechStreamRef.current.resume();
        } else if (speechAudioRef.current) {
          await speechAudioRef.current.play();
        }
        updateTtsPlayerState('playing', 'Đang phát.');
      } catch (error) {
        log.tts('player.resume.fallback-replay', {
          format,
          reason: error instanceof Error ? error.message : String(error),
        });
        pausedAudioStaleRef.current = true;
        speechAbortRef.current?.abort();
        speechAbortRef.current = null;
        clearTtsAudio();
        updateTtsPlayerState('paused', 'Đang nạp lại đoạn hiện tại…');
        await startReadingAloud();
      }
      return;
    }
    await startReadingAloud();
  };

  const moveTtsChunk = async (direction: -1 | 1) => {
    recordLibraryTabInteraction('ebook', Date.now());
    const wasPlaying = ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading';
    setTextReadingFallbackNotice(null);
    userScrollSuppressFollowUntilRef.current = 0;
    log.tts('player.chunk-navigation.request', {
      format,
      direction,
      cursor: ttsCursorRef.current,
      wasPlaying,
    });
    speechAbortRef.current?.abort();
    speechAbortRef.current = null;
    clearTtsAudio();
    clearPrefetchedStream();
    pausedAudioStaleRef.current = true;
    if (isNativeBackgroundAudio && !wasPlaying) {
      void BackgroundReaderAudio.pauseAudio().catch(() => undefined);
    }
    updateTtsPlayerState(wasPlaying ? 'loading' : 'paused', direction < 0 ? 'Đang lùi đoạn…' : 'Đang chuyển đoạn…');

    chunkNavCoordinatorRef.current.requestMove(
      direction,
      wasPlaying,
      async ({ intentId, netDelta, wasPlaying: committedWasPlaying }) => {
        const isCurrentIntent = () => chunkNavCoordinatorRef.current.isLatest(intentId);
        if (!isCurrentIntent()) return;
        const navDirection: -1 | 1 = netDelta < 0 ? -1 : 1;
        try {
          const manifest = offlineManifestRef.current;
          if (isUsingOfflinePlayback(manifest) && manifest) {
            const currentIndex = offlineChunkIndexRef.current;
            const rawTargetIndex = currentIndex + netDelta;
            if (netDelta !== 0 && ((rawTargetIndex < 0 && currentIndex === 0) || (rawTargetIndex >= manifest.totalChunks && currentIndex === manifest.totalChunks - 1))) {
              updateTtsPlayerState('paused', navDirection < 0 ? 'Đang ở đoạn đầu.' : 'Đã đến cuối nội dung.');
              return;
            }
            const nextIndex = Math.max(0, Math.min(manifest.totalChunks - 1, rawTargetIndex));
            const targetChunk = manifest.chunks[nextIndex];
            offlineChunkIndexRef.current = nextIndex;
            pendingStartTimeSecRef.current = 0;
            pendingStartFractionRef.current = 0;
            clearSavedAudioResume();
            const scripts = offlineScriptsRef.current;
            const textHint = getSafeOfflineScriptTextHint(targetChunk, scripts?.[nextIndex] || '', 0);
            await syncOfflineChunkToEpub(targetChunk, targetChunk.charStart, true, {
              textHint,
              onlyIfOutOfView: false,
            });
            if (!isCurrentIntent()) return;
            const nextLabel = `Đoạn ${targetChunk.index + 1}/${manifest.totalChunks}${targetChunk.chapterTitle ? ` · ${targetChunk.chapterTitle}` : ''}`;
            setTtsChunkLabel(nextLabel);
            if (targetChunk.durationMs > 0) {
              const resetUi = {
                currentTime: 0,
                duration: targetChunk.durationMs / 1000,
                chunkIndex: targetChunk.index,
              };
              playbackProgressRef.current = resetUi;
              setPlaybackProgress(resetUi);
            } else {
              playbackProgressRef.current = null;
              setPlaybackProgress(null);
            }
            persistCurrentProgressImmediate({
              chunkIndex: targetChunk.index,
              timeSec: 0,
              ...(targetChunk.durationMs > 0 ? { durationSec: targetChunk.durationMs / 1000 } : {}),
              updatedAt: Date.now(),
            });
            pausedAudioStaleRef.current = !committedWasPlaying;
            updateTtsPlayerState('paused', navDirection < 0 ? 'Đã chuyển về đoạn trước.' : 'Đã chuyển sang đoạn sau.');
            if (committedWasPlaying && isCurrentIntent()) {
              const controller = new AbortController();
              speechAbortRef.current = controller;
              void runOfflineManifestPlaylist(controller, { skipInitialEpubSync: true }).catch((err) => {
                if (!controller.signal.aborted) {
                  log.error('[ReaderView] Lỗi không xử lý trong runOfflineManifestPlaylist:', err);
                }
              });
            }
            return;
          }

          if (!ttsUnitsRef.current.length) {
            const source = await engineRef.current?.getCurrentTextUnit({
              signal: speechAbortRef.current?.signal,
              onStatus: (message) => {
                if (isCurrentIntent()) {
                  updateTtsPlayerState('loading', message);
                }
              },
            });
            if (!isCurrentIntent()) return;
            if (!source?.text.trim()) throw new Error('Không tìm thấy văn bản ở vị trí sách hiện tại.');
            const startOffset = source.startOffset;
            const unit = await prepareReaderUnit(source, startOffset, true);
            if (!isCurrentIntent()) return;
            if (source.jumpedFromFrontMatter && engineRef.current) {
              const startPos = await source.positionAtOffset(startOffset).catch(() => null);
              const targetLocator = startPos?.locator || source.locator;
              if (targetLocator && isCurrentIntent()) {
                await runProgrammaticNavigation(() =>
                  engineRef.current!.goTo(targetLocator, { preserveAlignment: false }),
                ).catch(() => undefined);
                if (startPos) {
                  latestLocationRef.current = startPos;
                  setLocation(startPos);
                }
              }
            }
            ttsPositionRef.current = { locator: source.locator, offset: startOffset };
            lastSyncedOffsetRef.current = startOffset;
            ttsUnitsRef.current = [unit];
            ttsCursorRef.current = { unitIndex: 0, chunkIndex: unit.firstChunkIndex };
          }

          const stepCount = Math.abs(netDelta);
          let candidateCursor = ttsCursorRef.current;
          const initialUnit = ttsUnitsRef.current[candidateCursor.unitIndex];
          let target: { chunk: PreparedReaderChunk; cursor: { unitIndex: number; chunkIndex: number } } | null =
            initialUnit?.chunks[candidateCursor.chunkIndex]
              ? { chunk: initialUnit.chunks[candidateCursor.chunkIndex], cursor: candidateCursor }
              : null;

          if (stepCount > 0) {
            let movedTarget: typeof target = null;
            for (let step = 0; step < stepCount; step += 1) {
              const nextTarget = await getAdjacentChunk(candidateCursor, navDirection);
              if (!isCurrentIntent()) return;
              if (!nextTarget) break;
              movedTarget = nextTarget;
              candidateCursor = nextTarget.cursor;
            }
            if (!movedTarget) {
              log.tts('player.chunk-navigation.boundary', { format, direction: navDirection, netDelta });
              updateTtsPlayerState('paused', navDirection < 0 ? 'Đang ở đoạn đầu.' : 'Đã đến cuối nội dung.');
              return;
            }
            target = movedTarget;
          }

          if (!target) {
            updateTtsPlayerState('paused', 'Không xác định được đoạn đọc.');
            return;
          }

          ttsCursorRef.current = target.cursor;
          await saveTtsPosition(target.chunk);
          if (!isCurrentIntent()) return;
          const targetUnit = ttsUnitsRef.current[target.cursor.unitIndex];
          setTtsChunkLabel(`Đoạn ${target.cursor.chunkIndex + 1}/${targetUnit.chunks.length}`);
          log.tts('player.chunk-navigation.success', {
            format,
            direction: navDirection,
            netDelta,
            cursor: target.cursor,
            locator: target.chunk.locator,
          });
          pausedAudioStaleRef.current = !committedWasPlaying;
          updateTtsPlayerState('paused', navDirection < 0 ? 'Đã chuyển về đoạn trước.' : 'Đã chuyển sang đoạn sau.');
          if (committedWasPlaying && isCurrentIntent()) {
            await startReadingAloud();
          }
        } catch (error) {
          if (!isCurrentIntent() || isAbortLikeError(error)) return;
          const message = error instanceof Error ? error.message : 'Không thể chuyển đoạn nghe.';
          updateTtsPlayerState('error', message);
        }
      },
    );
  };

  const getForeignPreviewSample = (lang: BookLanguageCode): { text: string; phraseLabel: string } => {
    switch (lang) {
      case 'zh':
        return { text: '你好，欢迎收听这本有声书。', phraseLabel: 'Tiếng Trung' };
      case 'ja':
        return { text: 'こんにちは。この本の朗読をお聴きください。', phraseLabel: 'Tiếng Nhật' };
      case 'ko':
        return { text: '안녕하세요. 이 책의 오디오북을 함께 들어보세요.', phraseLabel: 'Tiếng Hàn' };
      case 'fr':
        return { text: 'Bonjour, bienvenue pour écouter ce livre avec une voix naturelle.', phraseLabel: 'Tiếng Pháp' };
      case 'de':
        return { text: 'Hallo, willkommen beim Anhören dieses Buches mit einer klaren Stimme.', phraseLabel: 'Tiếng Đức' };
      case 'es':
        return { text: 'Hola, bienvenido a escuchar este libro con una voz clara y natural.', phraseLabel: 'Tiếng Tây Ban Nha' };
      default:
        return { text: 'Hello, welcome to listening to this book in a clear natural voice.', phraseLabel: getLanguageDisplayLabel(lang) };
    }
  };

  const startVoicePreview = async (
    voiceOverride?: string,
    settingsOverride: ReaderTtsSettings = draftTtsSettings,
  ) => {
    if (ttsPlayerStatusRef.current === 'loading' || ttsPlayerStatusRef.current === 'playing') {
      cancelTtsSession(false, 'idle', 'Đã dừng nghe thử.');
      voicePreviewActiveRef.current = false;
      setIsVoicePreviewing(false);
      return;
    }
    const effectiveLang = resolveEffectiveLanguageCode(
      detectedBookLanguageRef.current,
      settingsOverride.languageOverride,
    );
    const isForeignPreview = effectiveLang !== 'vi';
    const previewVoice = isForeignPreview
      ? voiceOverride || getForeignVoiceForGender(settingsOverride.foreignGender)
      : voiceOverride || settingsOverride[
          settingsOverride.mode === 'dialogue' ? activeVoiceRole : 'singleVoice'
        ];
    voicePreviewActiveRef.current = true;
    voicePreviewUsedInSettingsRef.current = true;
    setIsVoicePreviewing(true);
    log.tts('voice-preview.start', {
      format,
      narratorVoice: previewVoice,
      mode: isForeignPreview ? 'single' : settingsOverride.mode,
      languageCode: effectiveLang,
    });
    cancelTtsSession(false, 'loading', `Đang tạo giọng thử (${previewVoice})…`);
    const controller = new AbortController();
    speechAbortRef.current = controller;
    try {
      const foreignSample = isForeignPreview ? getForeignPreviewSample(effectiveLang) : null;
      const previewText = foreignSample
        ? foreignSample.text
        : 'Xin chào, mời bạn cùng lắng nghe câu chuyện bằng giọng đọc miền Bắc.';
      const previewSettings = isForeignPreview
        ? resolveEffectiveTtsSettings(
            { ...settingsOverride, singleVoice: previewVoice },
            effectiveLang,
          )
        : {
            ...settingsOverride,
            languageCode: 'vi' as BookLanguageCode,
            singleVoice: previewVoice,
            narratorVoice: previewVoice,
            mode: 'single' as const,
          };
      const result = await generateReaderTtsAudio(
        previewText,
        previewSettings,
        controller.signal,
        {
          awaitCacheWrite: true,
          requireCacheWrite: true,
          cachePurpose: 'voice-preview',
        },
      );
      if (controller.signal.aborted) return;
      updateTtsPlayerState('playing', 'Đang phát thử giọng…');
      const voiceInfo = READER_TTS_VOICES.find((voice) => voice.id === previewVoice);
      const foreignInfo = FOREIGN_VOICE_OPTIONS.find((opt) => opt.voiceId === previewVoice);
      const previewSubtitle = isForeignPreview
        ? `Nghe thử · ${foreignInfo?.label || previewVoice} (${foreignSample?.phraseLabel || getLanguageDisplayLabel(effectiveLang)})`
        : `Nghe thử · ${previewVoice} (${voiceInfo?.gender === 'male' ? 'Nam' : 'Nữ'}) · Giọng miền Bắc`;
      await playReaderAudio(result.blob, controller.signal, {
        subtitle: previewSubtitle,
      });
      if (!controller.signal.aborted) {
        log.tts('voice-preview.success', { audioBytes: result.blob.size, model: result.model });
        if (isNativeBackgroundAudio) {
          void BackgroundReaderAudio.stopSession().catch(() => undefined);
        }
        updateTtsPlayerState('idle', 'Đã phát xong giọng thử.');
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        log.tts('voice-preview.failure', {
          message: error instanceof Error ? error.message : String(error),
        });
        if (isNativeBackgroundAudio) {
          void BackgroundReaderAudio.stopSession().catch(() => undefined);
        }
        updateTtsPlayerState('error', error instanceof Error ? error.message : 'Không thể nghe thử giọng.');
      }
    } finally {
      voicePreviewActiveRef.current = false;
      setIsVoicePreviewing(false);
      if (speechAbortRef.current === controller) speechAbortRef.current = null;
    }
  };

  const stopVoicePreview = (message = '') => {
    if (!voicePreviewActiveRef.current) return;
    voicePreviewActiveRef.current = false;
    setIsVoicePreviewing(false);
    cancelTtsSession(false, 'idle', message);
  };

  const getEffectiveTtsSettings = (base: ReaderTtsSettings = ttsSettings): ReaderTtsSettings => {
    const suggestedPreset = suggestTtsVoicePreset(category);
    const presetResolved = !base.presetManuallySelected && suggestedPreset
      ? applyReaderVoicePreset(base, suggestedPreset.id, false)
      : { ...base };
    const effectiveLanguage = resolveEffectiveLanguageCode(
      detectedBookLanguageRef.current,
      presetResolved.languageOverride,
    );
    return resolveEffectiveTtsSettings(presetResolved, effectiveLanguage);
  };

  const openTtsSettings = () => {
    voicePreviewUsedInSettingsRef.current = false;
    if (ttsPlayerStatusRef.current === 'playing') {
      void pauseActivePlaybackInPlace('Đã tạm dừng để cấu hình giọng đọc.');
    } else if (ttsPlayerStatusRef.current === 'loading') {
      void pauseLoadingPlaybackSafely('Đã tạm dừng để cấu hình giọng đọc.');
    }
    const suggestedPreset = suggestTtsVoicePreset(category);
    const settings = !ttsSettings.presetManuallySelected && suggestedPreset
      ? applyReaderVoicePreset(ttsSettings, suggestedPreset.id, false)
      : { ...ttsSettings };
    ttsSettingsOpenedDraftRef.current = settings;
    setDraftTtsSettings(settings);
    setManualVoiceLocked(false);
    if (settings.mode === 'dialogue') {
      setActiveVoiceRole('narratorVoice');
    }
    setActiveGenderTab('all');
    setTranslationEditorOpen(false);
    setTranslationProfileError('');
    setTranslationProfileMessage('');
    setAmbientMusicNotice(null);
    if (isNativeBackgroundAudio && settings.ambientMusicFolderUri) {
      const savedUri = settings.ambientMusicFolderUri;
      void EbookFolderPicker.listAudioFiles({ uri: savedUri })
        .then((res) => {
          setAmbientLocalTrackCount(res.count);
        })
        .catch(() => {
          setAmbientLocalTrackCount(undefined);
        });
    } else if (!isNativeBackgroundAudio) {
      setAmbientLocalTrackCount(
        localMusicFilesRef.current.length > 0 ? localMusicFilesRef.current.length : undefined,
      );
    }
    const currentLang = detectedBookLanguageRef.current;
    if (shouldTranslateForeignToVietnamese(currentLang, settings.languageOverride)) {
      void ensureTranslationProfileDraft(currentLang);
    } else if (translationProfileRef.current) {
      syncTranslationDraftFields(translationProfileRef.current);
    }
    setTtsSettingsOpen(true);
  };

  const handlePickAmbientMusicFolder = async () => {
    setAmbientMusicNotice(null);
    if (isNativeBackgroundAudio) {
      setIsPickingAmbientFolder(true);
      try {
        const picked = await EbookFolderPicker.pickFolder();
        if (picked?.cancelled || !picked?.uri) {
          return;
        }
        const scanned = await EbookFolderPicker.listAudioFiles({ uri: picked.uri });
        const folderName = (scanned.folderName || picked.folderName || 'Thư mục nhạc').trim();
        setAmbientLocalTrackCount(scanned.count);
        updateDraftTtsSettings({
          ambientMusicSource: 'local_folder',
          ambientMusicFolderUri: picked.uri,
          ambientMusicFolderName: folderName,
        });
        if (scanned.count > 0) {
          setAmbientMusicNotice({
            text: `Đã chọn "${folderName}" (${scanned.count} bài).`,
            tone: 'ok',
          });
        } else {
          setAmbientMusicNotice({
            text: 'Chưa thấy tệp nhạc hỗ trợ trong thư mục. Tạm dùng nhạc của app.',
            tone: 'warn',
          });
        }
      } catch (error) {
        log.warn?.('tts.ambient.pick_folder_failed', { error });
        setAmbientMusicNotice({
          text: 'Không thể đọc thư mục nhạc đã chọn. Vui lòng thử lại.',
          tone: 'warn',
        });
      } finally {
        setIsPickingAmbientFolder(false);
      }
      return;
    }
    ambientFolderInputRef.current?.click();
  };

  const handleWebAmbientFolderChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const rawFiles = Array.from(event.currentTarget.files || []);
    event.currentTarget.value = '';
    if (rawFiles.length === 0) return;
    const supportedFiles = filterSupportedLocalAudioFiles(rawFiles);
    if (supportedFiles.length === 0) {
      setAmbientMusicNotice({
        text: 'Không tìm thấy tệp nhạc phù hợp trong thư mục đã chọn.',
        tone: 'warn',
      });
      return;
    }
    localMusicFilesRef.current = supportedFiles;
    const folderName = extractFolderNameFromWebFiles(supportedFiles, 'Thư mục nhạc');
    setAmbientLocalTrackCount(supportedFiles.length);
    updateDraftTtsSettings({
      ambientMusicSource: 'local_folder',
      ambientMusicFolderUri: undefined,
      ambientMusicFolderName: folderName,
    });
    setAmbientMusicNotice({
      text: `Đã tải "${folderName}" (${supportedFiles.length} bài).`,
      tone: 'ok',
    });
  };

  const syncTranslationDraftFields = (profile: TranslationStyleProfile) => {
    setTranslationDraftGenre(profile.genreId);
    setTranslationDraftPronouns(profile.pronounRules);
    setTranslationDraftNotes(profile.userNotes);
  };

  const ensureTranslationProfileDraft = async (sourceLang: BookLanguageCode) => {
    if (sourceLang === 'vi') return;
    const existing = translationProfileRef.current || (await getTranslationProfile(resolvedBookId));
    if (existing && existing.sourceLanguage === sourceLang) {
      translationProfileRef.current = existing;
      setTranslationProfile(existing);
      syncTranslationDraftFields(existing);
      return;
    }
    const fallback = buildDefaultTranslationProfile({
      bookId: resolvedBookId,
      sourceLanguage: sourceLang,
      category,
    });
    syncTranslationDraftFields(fallback);
    if (!bookOpeningSampleRef.current || isAnalyzingTranslationProfile) return;
    setIsAnalyzingTranslationProfile(true);
    setTranslationProfileError('');
    try {
      const detected = await getOrCreateTranslationProfile({
        bookId: resolvedBookId,
        sourceLanguage: sourceLang,
        openingSample: bookOpeningSampleRef.current,
        bookTitle: safeTitle,
        category,
        priority: 'interactive',
      });
      translationProfileRef.current = detected;
      setTranslationProfile(detected);
      syncTranslationDraftFields(detected);
    } catch (error) {
      setTranslationProfileError(
        error instanceof Error ? error.message : 'Chưa thể tự nhận diện văn phong.',
      );
    } finally {
      setIsAnalyzingTranslationProfile(false);
    }
  };

  const handleReanalyzeTranslationProfile = async () => {
    const sourceLang = detectedBookLanguageRef.current;
    if (sourceLang === 'vi' || isAnalyzingTranslationProfile) return;
    const sample = bookOpeningSampleRef.current || '';
    if (sample.length < 40) {
      setTranslationProfileError('Chưa đủ nội dung mẫu để phân tích văn phong.');
      return;
    }
    setIsAnalyzingTranslationProfile(true);
    setTranslationProfileError('');
    setTranslationProfileMessage('');
    try {
      const updated = await analyzeBookTranslationProfile({
        bookId: resolvedBookId,
        sourceLanguage: sourceLang,
        openingSample: sample,
        bookTitle: safeTitle,
        category,
        existingProfile: translationProfileRef.current,
        preserveUserNotes: true,
        persist: true,
        priority: 'interactive',
      });
      translationProfileRef.current = updated;
      setTranslationProfile(updated);
      syncTranslationDraftFields(updated);
      lastTranslatedTailRef.current = null;
      clearPrefetchedStream();
      setTranslationProfileMessage('Đã phân tích lại văn phong và lưu cho các đoạn mới.');
    } catch (error) {
      setTranslationProfileError(
        error instanceof Error ? error.message : 'Không thể phân tích lại văn phong.',
      );
    } finally {
      setIsAnalyzingTranslationProfile(false);
    }
  };

  const handleSaveTranslationProfile = async () => {
    const sourceLang = detectedBookLanguageRef.current;
    if (sourceLang === 'vi') return;
    setTranslationProfileError('');
    setTranslationProfileMessage('');
    try {
      const saved = await updateTranslationProfile(
        resolvedBookId,
        sourceLang,
        {
          genreId: translationDraftGenre,
          pronounRules: translationDraftPronouns,
          userNotes: translationDraftNotes,
        },
        { category },
      );
      translationProfileRef.current = saved;
      setTranslationProfile(saved);
      syncTranslationDraftFields(saved);
      lastTranslatedTailRef.current = null;
      clearPrefetchedStream();
      setTranslationProfileMessage('Đã lưu hồ sơ dịch cho các đoạn nghe/tải mới.');
    } catch (error) {
      setTranslationProfileError(
        error instanceof Error ? error.message : 'Không thể lưu hồ sơ dịch.',
      );
    }
  };

  const closeTtsSettings = () => {
    stopVoicePreview('Đã dừng nghe thử.');
    setTtsSettingsOpen(false);
  };

  const skipPaused400ChunkInSheet = async (chunkIndex: number) => {
    if (!folderUri || !offlineManifestRef.current) return;
    try {
      const nextManifest = await skipPaused400Chunk(
        folderUri,
        offlineManifestRef.current,
        chunkIndex,
      );
      offlineManifestRef.current = nextManifest;
      setAudioBookManifest(nextManifest);
      const remainingPausedChunks = nextManifest.chunks
        .filter((chunk) => chunk.status === 'paused_400')
        .map((chunk) => chunk.index);
      setAudioBookDownload((previous) => ({
        ...previous,
        state: remainingPausedChunks.length > 0 ? 'paused_needs_retry' : 'paused',
        abortReason: remainingPausedChunks.length > 0 ? 'copyright_blocked' : undefined,
        paused400Chunks: remainingPausedChunks,
        message: remainingPausedChunks.length > 0
          ? 'Đã bỏ qua đoạn lỗi bản quyền 400 được chọn.'
          : 'Đã bỏ qua các đoạn lỗi bản quyền 400. Có thể nghe lại các đoạn đã tải.',
      }));
    } catch (error) {
      log.warn('[Reader] Không thể bỏ qua đoạn AudioBook lỗi 400:', error);
    }
  };

  const startAudioBookDownload = async (
    voiceOverride?: AudioBookVoiceConfig,
    options?: {
      continueOnPaused400?: boolean;
      paused400Policy?: 'pause' | 'skip';
      allowOverwriteRemoteSync?: boolean;
    },
  ) => {
    if (!isAudioBookFormat || !audioBookDir) return;
    if (downloadAbortRef.current) return;

    const hasLocalManifestAudio = Boolean(
      offlineManifestRef.current?.chunks.some((entry) => entry.status === 'done' && Boolean(entry.filePath)),
    );
    if (
      !options?.allowOverwriteRemoteSync &&
      isRemoteAudioBookSyncing(initialBookProgress, {
        hasLocalPlayableAudio: hasLocalManifestAudio,
        localDeviceId: getCachedDeviceIdSync() || undefined,
      })
    ) {
      setRemoteAudioBookOverwriteConfirm(true);
      setAudioBookSheetOpen(true);
      return;
    }

    setRemoteAudioBookOverwriteConfirm(false);
    setRemoteAudioBookRecheckHint(null);
    setRemoteAudioBookFallbackNotice(null);
    setTextReadingFallbackNotice(null);
    stopVoicePreview('Đã dừng nghe thử để tải AudioBook.');
    const chosenVoiceConfig = voiceOverride || toAudioBookVoiceConfig(getEffectiveTtsSettings(ttsSettingsRef.current));
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setAudioBookDeleteConfirm(false);
    setAudioBookDownload((prev) => ({
      ...prev,
      state: 'preparing',
      abortReason: undefined,
      message: offlineManifestRef.current ? 'Đang kiểm tra các đoạn còn thiếu…' : 'Đang chuẩn bị tải AudioBook…',
    }));

    let startFromChunkIndex: number | undefined = undefined;
    let startFromAnchor: ViewportManifestAnchor | null = null;
    if (downloadPrioritizeCurrent) {
      if (offlineChunkIndexRef.current > 0) {
        startFromChunkIndex = offlineChunkIndexRef.current;
      } else if (engineRef.current?.getCurrentAnchorPosition) {
        try {
          const anchor = await engineRef.current.getCurrentAnchorPosition();
          if (anchor) {
            if (offlineManifestRef.current) {
              const scripts = await ensureOfflineScriptsLoaded(offlineManifestRef.current).catch(() => null);
              const mapped = mapViewportAnchorToManifestChunk(offlineManifestRef.current, anchor, scripts || []);
              if (mapped) {
                startFromChunkIndex = mapped.chunk.index;
              }
            } else {
              startFromAnchor = anchor;
            }
          }
        } catch {}
      }
    }

    let backgroundNotificationRequested = false;
    let backgroundNotificationActive = false;
    let backgroundNotificationUnavailable = false;
    try {
      if (isNativeBackgroundAudio) {
        try {
          backgroundNotificationRequested = true;
          await BackgroundReaderAudio.startAudioBookDownloadNotification({
            title: safeTitle,
            completedChunks: offlineManifestRef.current?.completedChunks || 0,
            totalChunks: offlineManifestRef.current?.totalChunks || 0,
            percent: audioBookDownload.percent,
            currentChunkIndex: -1,
            currentChunkPercent: 0,
          });
          backgroundNotificationActive = true;
        } catch (error) {
          backgroundNotificationUnavailable = true;
          log.error('[AudioBook] Không thể khởi chạy notification tải nền:', error);
          setAudioBookDownload((previous) => ({
            ...previous,
            message: 'Không bật được notification nền; hãy giữ ứng dụng mở để tiếp tục tải ổn định.',
          }));
        }
      }
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
      let precomputedEpubBlueprint: AudioBookBlueprint | null = null;
      if (!offlineManifestRef.current && format === 'epub') {
        if (cachedEpubBlueprintRef.current) {
          precomputedEpubBlueprint = cachedEpubBlueprintRef.current;
        } else if (epubBlueprintPromiseRef.current) {
          precomputedEpubBlueprint = await epubBlueprintPromiseRef.current.catch(() => null);
          if (controller.signal.aborted) {
            return;
          }
          if (!precomputedEpubBlueprint && cachedEpubBlueprintRef.current) {
            precomputedEpubBlueprint = cachedEpubBlueprintRef.current;
          }
        }
      }
      const sourceEpubBuffer = epubBufferRef.current;
      const finalManifest = await runAudioBookDownload({
        folderUri,
        bookId: resolvedBookId,
        bookTitle: safeTitle,
        sourceFilePath: filePath,
        bookDir: offlineManifestRef.current?.bookDir || resolvedAudioBookDirRef.current || audioBookDir,
        epubBuffer: sourceEpubBuffer,
        precomputedBlueprint: precomputedEpubBlueprint,
        onSourceBufferReturned: (buffer) => {
          if (epubBufferRef.current === sourceEpubBuffer) {
            epubBufferRef.current = buffer;
          }
        },
        voiceConfig: chosenVoiceConfig,
        getVoiceConfig: () => toAudioBookVoiceConfig(getEffectiveTtsSettings(ttsSettingsRef.current)),
        compressionMode: audioBookCompressionMode,
        existingManifest: offlineManifestRef.current,
        signal: controller.signal,
        startFromChunkIndex: downloadPrioritizeCurrent ? startFromChunkIndex : 0,
        startFromAnchor: downloadPrioritizeCurrent ? startFromAnchor : null,
        onlyFromCurrentPosition: downloadPrioritizeCurrent,
        maxConcurrency: getModelWorkerCount(
          PRIMARY_TTS_MODEL,
          getEffectiveGeminiKeys().length,
        ),
        continueOnPaused400: options?.continueOnPaused400,
        paused400Policy: options?.paused400Policy,
        sourceLanguage: detectedBookLanguageRef.current,
        bookCategory: category,
        openingSample: bookOpeningSampleRef.current || undefined,
        translationProfile: translationProfileRef.current,
        onProgress: (snapshot) => {
          const normalizedSnapshot =
            snapshot.state === 'error' && snapshot.abortReason !== 'copyright_blocked'
              ? { ...snapshot, message: formatAudioBookErrorMessage(snapshot.message) }
              : snapshot;
          setAudioBookDownload(
            backgroundNotificationUnavailable
              ? {
                  ...normalizedSnapshot,
                  message: `${normalizedSnapshot.message} · Notification nền không khả dụng`,
                }
              : normalizedSnapshot,
          );
          if (backgroundNotificationActive) {
            void BackgroundReaderAudio.updateAudioBookDownloadNotification({
              title: safeTitle,
              completedChunks: snapshot.completedChunks,
              totalChunks: snapshot.totalChunks,
              percent: snapshot.percent,
              currentChunkIndex: snapshot.currentChunkIndex,
              currentChunkPercent: snapshot.currentChunkPercent || 0,
            }).catch((error: unknown) => {
              log.warn('[AudioBook] Không thể cập nhật notification tiến trình:', error);
              backgroundNotificationActive = false;
              backgroundNotificationUnavailable = true;
              setAudioBookDownload((previous) => ({
                ...previous,
                message: `${previous.message} · Notification nền không khả dụng`,
              }));
            });
          }
          if (snapshot.manifest) {
            seedDetectedBookLanguageFromManifest(snapshot.manifest);
            offlineManifestRef.current = snapshot.manifest;
            setAudioBookManifest(snapshot.manifest);
            setAudioBookAvailability(getAudioBookAvailability(snapshot.manifest));
            if (
              isNativeBackgroundAudio &&
              activeOfflineQueueRef.current &&
              snapshot.manifest.completedChunks > lastNativeQueueSyncCountRef.current
            ) {
              lastNativeQueueSyncCountRef.current = snapshot.manifest.completedChunks;
              void BackgroundReaderAudio.updateOfflineQueue({
                queueSessionId: activeOfflineQueueRef.current.queueSessionId,
                items: buildOfflineQueueItems(snapshot.manifest, {
                  ambientBedEnabled: ttsSettingsRef.current.ambientBedEnabled === true,
                }),
              }).catch(() => undefined);
            }
          }
        },
      });
      offlineManifestRef.current = finalManifest;
      setAudioBookManifest(finalManifest);
      setAudioBookAvailability(getAudioBookAvailability(finalManifest));
      if (getAudioBookAvailability(finalManifest) === 'complete') {
        try {
          await onAudioBookStatusChanged?.(resolvedBookId, true);
        } catch (error) {
          log.error('[AudioBook] Không thể cập nhật trạng thái audiobook trong JSON ebook:', error);
          setAudioBookDownload((previous) => ({
            ...previous,
            message: `${previous.message} · Không thể cập nhật trạng thái audiobook trong JSON.`,
          }));
        }
      }
      if (
        isNativeBackgroundAudio &&
        activeOfflineQueueRef.current &&
        finalManifest.completedChunks > lastNativeQueueSyncCountRef.current
      ) {
        lastNativeQueueSyncCountRef.current = finalManifest.completedChunks;
        void BackgroundReaderAudio.updateOfflineQueue({
          queueSessionId: activeOfflineQueueRef.current.queueSessionId,
          items: buildOfflineQueueItems(finalManifest, {
            ambientBedEnabled: ttsSettingsRef.current.ambientBedEnabled === true,
          }),
        }).catch(() => undefined);
      }
    } catch (error) {
      if (isCopyrightFallbackAbort(error)) {
        const msg =
          'Đã tạm dừng đoạn gặp lỗi bản quyền (400). Các đoạn đã tải vẫn được giữ an toàn; bạn có thể bấm "Thử lại đoạn lỗi (400)" hoặc phát offline các đoạn sẵn có.';
        setAudioBookDownload((prev) => ({
          ...prev,
          state: 'paused_needs_retry',
          abortReason: 'copyright_blocked',
          message: msg,
        }));
      } else if (controller.signal.aborted || isAbortLikeError(error)) {
        setAudioBookDownload((prev) => ({
          ...prev,
          state: 'paused',
          message: `Đã tạm dừng (${prev.completedChunks}/${prev.totalChunks} đoạn).`,
        }));
      } else {
        const msg = formatAudioBookErrorMessage(error);
        setAudioBookDownload((prev) => ({
          ...prev,
          state: 'error',
          abortReason: 'error',
          message: /vẫn được giữ an toàn/i.test(msg)
            ? msg
            : `${msg} Các đoạn đã tải vẫn được giữ an toàn để tiếp tục sau.`,
        }));
      }
    } finally {
      if (backgroundNotificationRequested) {
        void BackgroundReaderAudio.stopAudioBookDownloadNotification().catch((error: unknown) => {
          log.warn('[AudioBook] Không thể đóng notification tải nền:', error);
        });
      }
      if (downloadAbortRef.current === controller) {
        downloadAbortRef.current = null;
      }
    }
  };

  const pauseAudioBookDownload = () => {
    const controller = downloadAbortRef.current;
    if (!controller || controller.signal.aborted) return;
    setAudioBookDownload((prev) => ({ ...prev, state: 'pausing', message: 'Đang tạm dừng…' }));
    controller.abort();
  };

  const handleDeleteAudioBook = async () => {
    const activeBookDir = offlineManifestRef.current?.bookDir || resolvedAudioBookDirRef.current || audioBookDir;
    if (!activeBookDir) return;
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
    if (ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading') {
      cancelTtsSession(false, 'paused', 'Đã tạm dừng để xóa gói offline.');
    }
    try {
      await deleteAudioBookPackageData(folderUri, activeBookDir);
      deleteCachedAudioBookManifest(folderUri, activeBookDir);
      if (audioBookDir && audioBookDir !== activeBookDir) {
        deleteCachedAudioBookManifest(folderUri, audioBookDir);
      }
      offlineManifestRef.current = null;
      offlineScriptsRef.current = null;
      offlineChunkIndexRef.current = 0;
      cachedEpubBlueprintRef.current = null;
      epubBlueprintPromiseRef.current = null;
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
      setAudioBookPreview({
        status: 'idle',
        totalChunks: 0,
        startChunkIndex: 0,
        isEstimate: false,
      });
      pendingStartTimeSecRef.current = 0;
      clearSavedAudioResume();
      persistCurrentProgressImmediate(null);
      setAudioBookManifest(null);
      setAudioBookAvailability('none');
      setAudioBookDeleteConfirm(false);
      setAudioBookDownload({
        state: 'idle',
        completedChunks: 0,
        totalChunks: 0,
        percent: 0,
        avgChunkDurationMs: 0,
        estimatedRemainingMs: null,
        currentChunkIndex: 0,
        message: 'Đã xóa gói AudioBook offline.',
        manifest: null,
      });
      updateTtsPlayerState('idle', 'Đã xóa gói offline; phát lại bằng TTS trực tuyến.');
      try {
        await onAudioBookStatusChanged?.(resolvedBookId, false);
      } catch (error) {
        log.error('[AudioBook] Không thể cập nhật trạng thái audiobook trong JSON ebook:', error);
        setAudioBookDownload((previous) => ({
          ...previous,
          message: 'Đã xóa gói AudioBook nhưng không thể cập nhật trạng thái trong JSON; hãy quét lại thư mục ebook.',
        }));
      }
    } catch (error) {
      setAudioBookDownload((prev) => ({
        ...prev,
        state: 'error',
        message: error instanceof Error ? error.message : 'Không thể xóa gói AudioBook.',
      }));
    }
  };

  const recheckRemoteAudioBook = async () => {
    if (!isAudioBookFormat || !audioBookDir || isRecheckingRemoteAudioBook) return;
    setIsRecheckingRemoteAudioBook(true);
    setRemoteAudioBookRecheckHint(null);
    try {
      const inspection = await resolveAudioBookPackage(
        folderUri,
        {
          bookId: resolvedBookId,
          bookTitle: safeTitle,
          filePath,
          expectedBookDir: resolvedAudioBookDirRef.current || audioBookDir,
        },
        undefined,
        true,
        false,
      );
      if (
        inspection.manifest &&
        inspection.manifest.chunks.some((entry) => entry.status === 'done' && Boolean(entry.filePath))
      ) {
        seedDetectedBookLanguageFromManifest(inspection.manifest);
        resolvedAudioBookDirRef.current = inspection.bookDir;
        offlineManifestRef.current = inspection.manifest;
        setAudioBookManifest(inspection.manifest);
        setAudioBookAvailability(inspection.status);
        setRemoteAudioBookOverwriteConfirm(false);
        setRemoteAudioBookRecheckHint(null);
        setRemoteAudioBookFallbackNotice(null);
        const total = inspection.manifest.totalChunks;
        const completed = inspection.manifest.completedChunks;
        setAudioBookDownload((prev) => ({
          ...prev,
          state: 'idle',
          completedChunks: completed,
          totalChunks: total,
          percent: total > 0 ? Math.round((completed / total) * 100) : 0,
          message:
            inspection.status === 'complete'
              ? `Đã tải sẵn ${total} đoạn AudioBook offline.`
              : `Đã tải ${completed}/${total} đoạn. Có thể tiếp tục tải hoặc nghe ngay.`,
          manifest: inspection.manifest,
        }));
        if (inspection.status === 'complete') {
          if (isOfflineManifestCompatible(inspection.manifest)) {
            updateTtsPlayerState('idle', 'Sẵn sàng nghe AudioBook offline (không cần mạng).');
          }
          void onAudioBookStatusChanged?.(resolvedBookId, true).catch((error: unknown) => {
            log.warn('[AudioBook] Không thể lưu trạng thái hoàn tất vào thư viện ebook:', error);
          });
        }
        return;
      }
      setRemoteAudioBookRecheckHint('Chưa có tệp mới.');
    } catch (error) {
      log.warn('[AudioBook] Không thể kiểm tra lại tệp AudioBook cục bộ:', error);
      setRemoteAudioBookRecheckHint('Không kiểm tra được thư mục.');
    } finally {
      setIsRecheckingRemoteAudioBook(false);
    }
  };

  const openAudioBookSheet = () => {
    setAudioBookDeleteConfirm(false);
    setRemoteAudioBookOverwriteConfirm(false);
    setRemoteAudioBookRecheckHint(null);
    if (offlineManifestRef.current && !downloadAbortRef.current) {
      setAudioBookDownload((prev) => ({
        ...prev,
        completedChunks: offlineManifestRef.current!.completedChunks,
        totalChunks: offlineManifestRef.current!.totalChunks,
        percent: offlineManifestRef.current!.totalChunks > 0
          ? Math.round((offlineManifestRef.current!.completedChunks / offlineManifestRef.current!.totalChunks) * 100)
          : 0,
        manifest: offlineManifestRef.current,
      }));
    }
    setAudioBookSheetOpen(true);
  };

  const closeAudioBookSheet = () => {
    stopVoicePreview('Đã dừng nghe thử.');
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setRemoteAudioBookOverwriteConfirm(false);
    setRemoteAudioBookRecheckHint(null);
    setAudioBookSheetOpen(false);
  };

  useEffect(() => {
    if (!audioBookSheetOpen) {
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
      return;
    }
    if (!isAudioBookFormat || status !== 'ready') return;
    if (offlineManifestRef.current || downloadAbortRef.current) return;
    const pendingRemoteSync =
      isRemoteAudioBookSyncing(initialBookProgress, {
        hasLocalPlayableAudio: false,
        localDeviceId: getCachedDeviceIdSync() || undefined,
      });
    if (pendingRemoteSync && !remoteAudioBookOverwriteConfirm) return;

    let cancelled = false;
    const previewController = new AbortController();
    previewAbortRef.current?.abort();
    previewAbortRef.current = previewController;

    const refreshPreview = async () => {
      if (format === 'epub') {
        const resolveEpubStartIndex = async (blueprint: AudioBookBlueprint): Promise<number> => {
          try {
            const anchor = await engineRef.current?.getCurrentAnchorPosition?.();
            if (anchor) {
              const mapped = mapViewportAnchorToManifestChunk(blueprint.manifest, anchor, blueprint.scripts);
              if (mapped) {
                return Math.min(Math.max(0, mapped.chunk.index), Math.max(0, blueprint.manifest.totalChunks - 1));
              }
            }
          } catch {}
          return 0;
        };

        if (cachedEpubBlueprintRef.current) {
          const cached = cachedEpubBlueprintRef.current;
          const startChunkIndex = await resolveEpubStartIndex(cached);
          if (!cancelled && !previewController.signal.aborted) {
            setAudioBookPreview({
              status: 'ready',
              totalChunks: cached.manifest.totalChunks,
              startChunkIndex,
              isEstimate: false,
            });
          }
          return;
        }

        if (!epubBufferRef.current && !epubBlueprintPromiseRef.current) {
          return;
        }

        setAudioBookPreview((prev) =>
          prev.status === 'ready' && !prev.isEstimate
            ? prev
            : { status: 'loading', totalChunks: 0, startChunkIndex: 0, isEstimate: false },
        );

        let task = epubBlueprintPromiseRef.current;
        if (!task) {
          const sourceBuffer = epubBufferRef.current;
          if (!sourceBuffer) return;
          const voiceConfig = toAudioBookVoiceConfig(getEffectiveTtsSettings(ttsSettingsRef.current));
          task = buildAudioBookBlueprintFromEpub(sourceBuffer, {
            bookId: resolvedBookId,
            bookTitle: safeTitle,
            sourceFilePath: filePath,
            bookDir: resolvedAudioBookDirRef.current || audioBookDir,
            voiceConfig,
            compressionMode: audioBookCompressionMode,
            onSourceBufferReturned: (returnedBuffer) => {
              if (epubBufferRef.current === sourceBuffer) {
                epubBufferRef.current = returnedBuffer;
              }
            },
          })
            .then((blueprint) => {
              cachedEpubBlueprintRef.current = blueprint;
              return blueprint;
            })
            .catch((error: unknown) => {
              log.warn('[AudioBook] Không thể tính trước số đoạn EPUB:', error);
              return null;
            })
            .finally(() => {
              if (epubBlueprintPromiseRef.current === task) {
                epubBlueprintPromiseRef.current = null;
              }
            });
          epubBlueprintPromiseRef.current = task;
        }

        const blueprint = await task;
        if (cancelled || previewController.signal.aborted || offlineManifestRef.current || downloadAbortRef.current) {
          return;
        }
        if (!blueprint) {
          setAudioBookPreview({
            status: 'error',
            totalChunks: 0,
            startChunkIndex: 0,
            isEstimate: false,
            errorMessage: 'Không tính trước được số đoạn.',
          });
          return;
        }
        const startChunkIndex = await resolveEpubStartIndex(blueprint);
        if (!cancelled && !previewController.signal.aborted) {
          setAudioBookPreview({
            status: 'ready',
            totalChunks: blueprint.manifest.totalChunks,
            startChunkIndex,
            isEstimate: false,
          });
        }
        return;
      }

      if (format === 'pdf') {
        const pdfBuffer = epubBufferRef.current;
        if (!pdfBuffer) return;
        const currentPage =
          Number(latestLocationRef.current?.current || latestLocationRef.current?.locator) || 1;
        setAudioBookPreview({
          status: 'loading',
          totalChunks: 0,
          startChunkIndex: 0,
          isEstimate: true,
        });
        try {
          const estimate = await estimatePdfAudioBookChunks(pdfBuffer, {
            folderUri,
            bookDir: resolvedAudioBookDirRef.current || audioBookDir,
            currentPage,
            signal: previewController.signal,
          });
          if (cancelled || previewController.signal.aborted || offlineManifestRef.current || downloadAbortRef.current) {
            return;
          }
          setAudioBookPreview({
            status: estimate.totalChunks > 0 ? 'ready' : 'error',
            totalChunks: estimate.totalChunks,
            startChunkIndex: estimate.startChunkIndex,
            isEstimate: true,
            ...(estimate.totalChunks === 0 ? { errorMessage: 'Chưa ước tính được số đoạn PDF.' } : {}),
          });
        } catch (error) {
          if (cancelled || previewController.signal.aborted || isAbortLikeError(error)) return;
          log.warn('[AudioBook] Không thể ước tính số đoạn PDF:', error);
          setAudioBookPreview({
            status: 'error',
            totalChunks: 0,
            startChunkIndex: 0,
            isEstimate: true,
            errorMessage: 'Chưa ước tính được số đoạn PDF.',
          });
        }
      }
    };

    void refreshPreview();

    return () => {
      cancelled = true;
      previewController.abort();
      if (previewAbortRef.current === previewController) {
        previewAbortRef.current = null;
      }
    };
  }, [
    audioBookSheetOpen,
    audioBookManifest,
    audioBookDownload.state,
    remoteAudioBookOverwriteConfirm,
    status,
    format,
    isAudioBookFormat,
    folderUri,
    audioBookDir,
    resolvedBookId,
    safeTitle,
    filePath,
    initialBookProgress,
  ]);

  useEffect(() => {
    if (!audioBookSheetOpen) return;
    return registerBackButtonHandler(() => {
      closeAudioBookSheet();
      return true;
    });
  }, [audioBookSheetOpen]);

  useEffect(() => {
    if (!ttsSettingsOpen) return;
    return registerBackButtonHandler(() => {
      closeTtsSettings();
      return true;
    });
  }, [ttsSettingsOpen]);

  useEffect(() => {
    return subscribeSleepTimer(setSleepTimerState);
  }, []);

  useEffect(() => {
    if (!sleepTimerModalOpen) return;
    return registerBackButtonHandler(() => {
      setSleepTimerModalOpen(false);
      return true;
    });
  }, [sleepTimerModalOpen]);

  const updateDraftTtsSettings = (updates: Partial<ReaderTtsSettings>) => {
    stopVoicePreview('Đã dừng nghe thử để áp dụng lựa chọn mới.');
    if (
      updates.singleVoice ||
      updates.narratorVoice ||
      updates.characterVoice ||
      updates.character1Voice ||
      updates.character2Voice
    ) {
      setManualVoiceLocked(true);
    }
    setDraftTtsSettings((current) => {
      const updated = { ...current, ...updates };
      if (
        updates.singleVoice ||
        updates.narratorVoice ||
        updates.characterVoice ||
        updates.character1Voice ||
        updates.character2Voice
      ) {
        updated.presetManuallySelected = true;
      }
      if (updates.characterVoice) {
        updated.character1Voice = updates.characterVoice;
      }
      if (updates.character1Voice && !updates.characterVoice) {
        updated.characterVoice = updates.character1Voice;
      }
      return updated;
    });
  };

  const applyGenderPresetVoice = (gender: 'male' | 'female') => {
    if (manualVoiceLocked) return;
    setDraftTtsSettings((current) => {
      const preset = getTtsVoicePreset(current.presetId);
      const profile = preset.singleVoiceProfiles?.[gender];
      const candidates = [
        profile?.voiceId,
        ...preset.suggestedVoices,
        preset.singleVoice,
        preset.narratorVoice,
        preset.characterVoices[0],
      ].filter((voiceId): voiceId is string => Boolean(voiceId));
      const matchingVoice = candidates
        .map((voiceId) => READER_TTS_VOICES.find((voice) => voice.id === voiceId))
        .find((voice) => voice?.gender === gender);
      if (!matchingVoice) return current;
      return {
        ...current,
        singleVoice: matchingVoice.id,
        presetManuallySelected: true,
      };
    });
  };

  const saveDraftTtsSettings = () => {
    try {
      const previous = ttsSettingsRef.current;
      const openedBaseline = ttsSettingsOpenedDraftRef.current;
      const autoLightsOutChanged =
        (previous.autoLightsOut !== false) !== (draftTtsSettings.autoLightsOut !== false);
      const ambientBedChanged =
        Boolean(previous.ambientBedEnabled) !== Boolean(draftTtsSettings.ambientBedEnabled) ||
        (previous.ambientMusicSource || 'synth') !== (draftTtsSettings.ambientMusicSource || 'synth') ||
        (previous.ambientMusicFolderUri || '') !== (draftTtsSettings.ambientMusicFolderUri || '') ||
        (previous.ambientMusicFolderName || '') !== (draftTtsSettings.ambientMusicFolderName || '') ||
        normalizeAmbientVolumePercent(previous.ambientVolumePercent) !==
          normalizeAmbientVolumePercent(draftTtsSettings.ambientVolumePercent);
      const voiceChangedFromPrevious = hasTtsVoiceSettingsChanged(previous, draftTtsSettings);
      const voiceChangedFromOpened = openedBaseline
        ? hasTtsVoiceSettingsChanged(openedBaseline, draftTtsSettings)
        : voiceChangedFromPrevious;
      const noVoiceChange =
        !voiceChangedFromPrevious ||
        (!voiceChangedFromOpened && !manualVoiceLocked);

      if (noVoiceChange && !voicePreviewUsedInSettingsRef.current) {
        stopVoicePreview();
        if (autoLightsOutChanged || ambientBedChanged) {
          const merged: ReaderTtsSettings = {
            ...previous,
            autoLightsOut: draftTtsSettings.autoLightsOut,
            ambientBedEnabled: draftTtsSettings.ambientBedEnabled === true,
            ambientMusicSource:
              draftTtsSettings.ambientMusicSource === 'local_folder' ? 'local_folder' : 'synth',
            ambientMusicFolderUri: draftTtsSettings.ambientMusicFolderUri,
            ambientMusicFolderName: draftTtsSettings.ambientMusicFolderName,
            ambientVolumePercent: normalizeAmbientVolumePercent(draftTtsSettings.ambientVolumePercent),
          };
          saveReaderTtsSettings(merged);
          setTtsSettings(merged);
          ttsSettingsRef.current = merged;
          if (ambientBedChanged) {
            const livePhase: AmbientPlaybackPhase =
              ttsPlayerStatusRef.current === 'playing'
                ? 'playing'
                : ttsPlayerStatusRef.current === 'loading'
                  ? 'loading'
                  : ttsPlayerStatusRef.current === 'paused'
                    ? 'paused'
                    : 'idle';
            syncAmbientBed(livePhase, { settingsOverride: merged, forceReanalyze: true });
            if (
              isNativeBackgroundAudio &&
              activeOfflineQueueRef.current &&
              offlineManifestRef.current
            ) {
              void BackgroundReaderAudio.updateOfflineQueue({
                queueSessionId: activeOfflineQueueRef.current.queueSessionId,
                items: buildOfflineQueueItems(offlineManifestRef.current, {
                  ambientBedEnabled: merged.ambientBedEnabled === true,
                }),
              }).catch(() => undefined);
            }
          }
          onTtsPrefsChanged?.();
        }
        if (ttsPlayerStatusRef.current === 'paused') {
          updateTtsPlayerState('paused', 'Đã tạm dừng — bấm Phát để nghe tiếp.');
        }
        setTtsSettingsOpen(false);
        return;
      }

      stopVoicePreview();
      ambientAudioService.stop();
      chunkNavCoordinatorRef.current.invalidate();
      speechAbortRef.current?.abort();
      speechAbortRef.current = null;
      currentChunkDownloadRef.current = false;
      onlinePositionSyncRevisionRef.current += 1;
      activeOnlinePositionKeyRef.current = '';
      onlineChunkProgressLockRef.current = null;
      pauseAfterCurrentChunkDownloadRef.current = false;
      allowTtsPrefetchRef.current = false;
      adjacentUnitAbortRef.current?.abort();
      adjacentUnitAbortRef.current = null;
      pausedAudioStaleRef.current = true;
      preloadedOfflineChunkRef.current = null;
      clearTtsAudio();
      clearPrefetchedStream();
      if (isNativeBackgroundAudio) {
        void BackgroundReaderAudio.stopSession().catch(() => undefined);
      }
      if (bookOpeningSampleRef.current.trim().length >= 40) {
        const refreshedDetected = detectLanguageFromText(bookOpeningSampleRef.current);
        detectedBookLanguageRef.current = refreshedDetected;
        setDetectedBookLanguage(refreshedDetected);
      } else if (
        offlineManifestRef.current?.sourceLanguage &&
        offlineManifestRef.current.sourceLanguage !== 'vi'
      ) {
        detectedBookLanguageRef.current = offlineManifestRef.current.sourceLanguage;
        setDetectedBookLanguage(offlineManifestRef.current.sourceLanguage);
      }
      saveReaderTtsSettings(draftTtsSettings);
      setTtsSettings(draftTtsSettings);
      ttsSettingsRef.current = draftTtsSettings;
      const newVoiceConfig = toAudioBookVoiceConfig(getEffectiveTtsSettings(draftTtsSettings));
      const hasExistingManifestAudio = Boolean(
        offlineManifestRef.current &&
        (offlineManifestRef.current.completedChunks > 0 ||
          getAudioBookAvailability(offlineManifestRef.current) !== 'none'),
      );
      if (offlineManifestRef.current && !hasExistingManifestAudio) {
        offlineManifestRef.current = {
          ...offlineManifestRef.current,
          voiceConfig: newVoiceConfig,
        };
        setAudioBookManifest((prev) => (prev ? { ...prev, voiceConfig: newVoiceConfig } : prev));
      }
      activePlaybackModeRef.current = null;
      setActivePlaybackMode(null);
      ttsUnitsRef.current = [];
      ttsCursorRef.current = { unitIndex: 0, chunkIndex: 0 };
      lastTranslatedTailRef.current = null;
      onlinePlaybackMsPerCharacterRef.current = getBaseMsPerCharacterForLanguage(
        draftTtsSettings.languageOverride || detectedBookLanguageRef.current || 'vi',
      );
      ttsChunkMsPerCharacterRef.current = null;
      playbackProgressRef.current = null;
      setPlaybackProgress(null);
      setTtsChunkLabel('');
      setActiveOnlineTtsModel('');
      activeOnlineModelIdRef.current = '';
      if (
        ttsPlayerStatusRef.current === 'playing' ||
        ttsPlayerStatusRef.current === 'loading' ||
        ttsPlayerStatusRef.current === 'paused' ||
        ttsPlayerStatusRef.current === 'finished'
      ) {
        updateTtsPlayerState('idle', 'Đã áp dụng cấu hình giọng đọc mới.');
      }
      setTtsSettingsOpen(false);
      onTtsPrefsChanged?.();
    } catch (error) {
      updateTtsPlayerState('error', error instanceof Error ? error.message : 'Không thể lưu cấu hình giọng đọc.');
    }
  };

  toggleTtsPlaybackRef.current = toggleTtsPlayback;
  moveTtsChunkRef.current = moveTtsChunk;
  cancelTtsSessionRef.current = cancelTtsSession;

  useEffect(() => {
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      const session = navigator.mediaSession;
      if (typeof MediaMetadata !== 'undefined') {
        session.metadata = new MediaMetadata({
          title: title || filePath.split('/').pop() || 'Kho sách',
          artist: ttsChunkLabel || 'Đọc sách thành tiếng',
          album: 'Kho sách',
        });
      }
      session.playbackState = ttsPlayerStatus === 'playing' || ttsPlayerStatus === 'loading'
        ? 'playing'
        : ttsPlayerStatus === 'paused'
          ? 'paused'
          : 'none';
    }
  }, [filePath, title, ttsChunkLabel, ttsPlayerStatus]);

  useEffect(() => {
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      const session = navigator.mediaSession;
      session.setActionHandler('play', () => {
        if (ttsPlayerStatusRef.current === 'paused' || ttsPlayerStatusRef.current === 'idle') {
          void toggleTtsPlaybackRef.current();
        }
      });
      session.setActionHandler('pause', () => {
        if (ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading') {
          void toggleTtsPlaybackRef.current();
        }
      });
      session.setActionHandler('previoustrack', () => {
        void moveTtsChunkRef.current(-1);
      });
      session.setActionHandler('nexttrack', () => {
        void moveTtsChunkRef.current(1);
      });
      return () => {
        session.setActionHandler('play', null);
        session.setActionHandler('pause', null);
        session.setActionHandler('previoustrack', null);
        session.setActionHandler('nexttrack', null);
      };
    }
  }, []);

  reconcileNativePlaybackOnResumeRef.current = async () => {
    if (isNativeBackgroundAudio) {
      const snapshot = await BackgroundReaderAudio.getPlaybackState().catch(() => null);
      const activeQueue = activeOfflineQueueRef.current;
      if (activeQueue) {
        const resolution = resolveOfflineQueueResumeState(
          snapshot,
          activeQueue.queueSessionId,
          offlineManifestRef.current,
        );
        if (resolution.type === 'finished') {
          activeQueue.resolveFinished(offlineChunkIndexRef.current);
          return;
        }
        if (resolution.type === 'stopped') {
          activeQueue.resolveStopped();
          return;
        }
        if (resolution.type === 'need-chunk') {
          activeQueue.resolveNeedChunk(resolution.chunkIndex);
          return;
        }
        if (resolution.type === 'sync') {
          const chunkChanged = resolution.chunkIndex !== offlineChunkIndexRef.current;
          offlineChunkIndexRef.current = resolution.chunkIndex;
          if (resolution.playbackId) {
            nativePlaybackIdRef.current = resolution.playbackId;
          }
          playbackProgressSyncAtRef.current = 0;
          if (chunkChanged) {
            lastSyncedOffsetRef.current = -1;
          }
          setTtsChunkLabel(resolution.subtitle);
          if (!isScrubbingAudioPointerRef.current) {
            const syncedUi = {
              currentTime: resolution.currentTime,
              duration: resolution.duration,
              chunkIndex: resolution.chunkIndex,
            };
            playbackProgressRef.current = syncedUi;
            setPlaybackProgress(syncedUi);
          }
          if (ttsPlayerStatusRef.current !== resolution.status) {
            updateTtsPlayerState(
              resolution.status,
              resolution.status === 'paused' ? 'Đã tạm dừng.' : 'Đang phát AudioBook offline.',
            );
          }
          const manifest = offlineManifestRef.current;
          const chunk = manifest?.chunks[resolution.chunkIndex];
          if (manifest && chunk && !isScrubbingBookPointerRef.current && !manualActionInFlightRef.current) {
            const scripts = await Promise.race([
              ensureOfflineScriptsLoaded(manifest),
              new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 1200)),
            ]).catch(() => null);
            const scriptText = scripts?.[chunk.index] || '';
            const textHint = getSafeOfflineScriptTextHint(chunk, scriptText, resolution.fraction);
            await syncOfflineChunkToEpub(chunk, resolution.charOffset, false, {
              textHint,
              onlyIfOutOfView: false,
            }).catch(() => undefined);
          }
          await persistCurrentProgressImmediate({
            chunkIndex: resolution.chunkIndex,
            timeSec: resolution.currentTime,
            ...(resolution.duration > 0 ? { durationSec: resolution.duration } : {}),
            updatedAt: Date.now(),
          });
          await Promise.all([
            flushPendingLibraryJsonProgressSync(folderUri),
            flushPendingFirestoreProgressSync(),
          ]);
          return;
        }
      }

      if (snapshot) {
        if (snapshot.stoppedByUser && speechAbortRef.current) {
          cancelTtsSessionRef.current(false, 'paused', 'Đã dừng phát đọc sách.');
          return;
        }
        const activeSingle = activeNativePlaybackRef.current;
        if (activeSingle) {
          const decision = resolveNativeActivePlaybackSnapshot(snapshot, {
            activePlaybackId: activeSingle.playbackId,
            sawPlaying: activeSingle.sawPlaying,
            isDispatching: Boolean(activeSingle.isDispatching),
            treatLoadingAfterPlayingAsEnded: true,
          });
          if (decision === 'ended') {
            activeSingle.resolveEnded();
            return;
          }
          if (decision === 'sync' && (snapshot.state === 'playing' || snapshot.state === 'paused')) {
            if (snapshot.state === 'playing') {
              activeSingle.sawPlaying = true;
            }
            if (ttsPlayerStatusRef.current !== snapshot.state) {
              updateTtsPlayerState(
                snapshot.state,
                snapshot.state === 'paused' ? 'Đã tạm dừng.' : 'Đang phát.',
              );
            }
            await syncOnlineSnapshotPosition(snapshot);
            if (snapshot.state === 'paused') {
              await persistCurrentProgressImmediate();
              await Promise.all([
                flushPendingLibraryJsonProgressSync(folderUri),
                flushPendingFirestoreProgressSync(),
              ]);
            }
          }
        }
      }
    }

    const latestTtsLocator = ttsPositionRef.current?.locator;
    if (
      latestTtsLocator &&
      (ttsPlayerStatusRef.current === 'playing' ||
        ttsPlayerStatusRef.current === 'loading' ||
        ttsPlayerStatusRef.current === 'paused')
    ) {
      const engine = engineRef.current;
      if (engine) {
        void runProgrammaticNavigation(() => engine.goTo(latestTtsLocator)).catch(() => undefined);
      }
    }
  };

  useEffect(() => {
    let lastReconcileTriggerAt = 0;
    let followUpTimer: number | null = null;
    const scheduleResumeReconcile = () => {
      const now = Date.now();
      if (now - lastReconcileTriggerAt < 120) return;
      lastReconcileTriggerAt = now;
      void reconcileNativePlaybackOnResumeRef.current().catch(() => undefined);
      if (followUpTimer !== null) {
        window.clearTimeout(followUpTimer);
      }
      followUpTimer = window.setTimeout(() => {
        followUpTimer = null;
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          void reconcileNativePlaybackOnResumeRef.current().catch(() => undefined);
        }
      }, 350);
    };

    const persistLatestBeforeBackground = () => {
      if (
        isNativeBackgroundAudio &&
        !pausedAudioStaleRef.current &&
        (ttsPlayerStatusRef.current === 'playing' ||
          ttsPlayerStatusRef.current === 'loading' ||
          ttsPlayerStatusRef.current === 'paused')
      ) {
        void BackgroundReaderAudio.getPlaybackState()
          .then(async (snap) => {
            if (snap && !pausedAudioStaleRef.current) {
              await applyNativeSnapshotOnPauseRef.current(snap);
            } else {
              await persistCurrentProgressImmediate();
            }
            await flushPendingReaderProgressSave(fileKey, { immediateCloud: true });
            await Promise.all([
              flushPendingLibraryJsonProgressSync(folderUri),
              flushPendingFirestoreProgressSync(),
            ]);
          })
          .catch(() => undefined);
        return;
      }
      void (async () => {
        try {
          await persistCurrentProgressImmediate();
          await flushPendingReaderProgressSave(fileKey, { immediateCloud: true });
          await Promise.allSettled([
            flushPendingLibraryJsonProgressSync(folderUri),
            flushPendingFirestoreProgressSync(),
          ]);
        } catch (err) {
          log.warn('[ReaderProgress] Lỗi lưu vị trí khi đưa app xuống nền:', err);
        }
      })();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        persistLatestBeforeBackground();
        return;
      }
      if (document.visibilityState !== 'visible') return;
      checkSleepTimerExpiration();
      scheduleResumeReconcile();
    };
    const handleFocus = () => {
      if (document.visibilityState !== 'visible') return;
      checkSleepTimerExpiration();
      scheduleResumeReconcile();
    };
    const handlePageShow = () => {
      checkSleepTimerExpiration();
      scheduleResumeReconcile();
    };
    const handlePageHide = () => {
      persistLatestBeforeBackground();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('pagehide', handlePageHide);

    let disposed = false;
    let appStateHandle: { remove: () => Promise<void> } | null = null;
    if (Capacitor.isNativePlatform()) {
      void CapApp.addListener('appStateChange', ({ isActive }) => {
        if (!isActive) {
          persistLatestBeforeBackground();
          return;
        }
        checkSleepTimerExpiration();
        scheduleResumeReconcile();
      }).then((handle) => {
        if (disposed) {
          void handle.remove().catch(() => undefined);
          return;
        }
        appStateHandle = handle;
      }).catch(() => undefined);
    }

    if (!isNativeBackgroundAudio) {
      return () => {
        disposed = true;
        if (followUpTimer !== null) window.clearTimeout(followUpTimer);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
        window.removeEventListener('focus', handleFocus);
        window.removeEventListener('pageshow', handlePageShow);
        window.removeEventListener('pagehide', handlePageHide);
        void appStateHandle?.remove().catch(() => undefined);
      };
    }

    let listenerHandle: { remove: () => Promise<void> } | null = null;
    void BackgroundReaderAudio.addListener('mediaAction', ({ action }) => {
      if (action === 'play') {
        if (ttsPlayerStatusRef.current === 'paused' || ttsPlayerStatusRef.current === 'idle') {
          void toggleTtsPlaybackRef.current();
        }
      } else if (action === 'pause') {
        if (ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading') {
          void toggleTtsPlaybackRef.current();
        } else if (ttsPlayerStatusRef.current === 'paused') {
          void BackgroundReaderAudio.getPlaybackState()
            .then((snap) => (snap ? applyNativeSnapshotOnPauseRef.current(snap) : undefined))
            .catch(() => undefined);
        }
      } else if (action === 'next') {
        void moveTtsChunkRef.current(1);
      } else if (action === 'previous') {
        void moveTtsChunkRef.current(-1);
      } else if (action === 'stop') {
        void (async () => {
          const snap = await BackgroundReaderAudio.getPlaybackState().catch(() => null);
          await applyNativeSnapshotOnPauseRef.current(snap);
          await flushPendingReaderProgressSave(fileKey, { immediateCloud: true });
          await Promise.all([
            flushPendingLibraryJsonProgressSync(folderUri),
            flushPendingFirestoreProgressSync(),
          ]);
          cancelTtsSessionRef.current(false, 'paused', 'Đã dừng phát đọc sách.');
        })();
      }
    }).then((handle) => {
      if (disposed) {
        void handle.remove().catch(() => undefined);
        return;
      }
      listenerHandle = handle;
    }).catch(() => undefined);

    return () => {
      disposed = true;
      if (followUpTimer !== null) window.clearTimeout(followUpTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('pagehide', handlePageHide);
      void appStateHandle?.remove().catch(() => undefined);
      void listenerHandle?.remove().catch(() => undefined);
    };
  }, [isNativeBackgroundAudio]);

  useEffect(() => () => {
    chunkNavCoordinatorRef.current.dispose();
    adjacentUnitAbortRef.current?.abort();
    adjacentUnitAbortRef.current = null;
    speechAbortRef.current?.abort();
    speechStreamRef.current?.abort();
    speechStreamRef.current = null;
    speechAudioRef.current?.pause();
    if (speechAudioUrlRef.current) {
      URL.revokeObjectURL(speechAudioUrlRef.current);
      speechAudioUrlRef.current = null;
    }
    clearPrefetchedStream();
    ambientAudioService.stop();
    if (isNativeBackgroundAudio) {
      void BackgroundReaderAudio.stopSession().catch(() => undefined);
    }
  }, [isNativeBackgroundAudio]);

  const handleCloseReader = () => {
    if (isClosingReaderRef.current) return;
    isClosingReaderRef.current = true;
    downloadAbortRef.current?.abort();
    cancelTtsSession(false, 'idle', '');
    // saveReaderProgress ghi nhận cloudSyncHook và đưa dữ liệu vào hàng đợi đồng bộ (sync)
    // trước await đầu tiên; các tác vụ flush đĩa/SAF/Cloud sẽ chạy nền sau khi đóng UI ngay lập tức.
    void persistCurrentProgressImmediate().catch((err) => {
      log.warn('[Reader] Lỗi khi lưu vị trí trước khi đóng:', err);
    });
    onClose();
  };

  const displayedBookProgressPercent = scrubbingProgress ?? Math.min(1000, Math.max(0, Math.round(location.progress * 1000)));
  const progressLabel = format === 'pdf' && location.total
    ? `${location.current || 1} / ${location.total}`
    : `${Math.round(displayedBookProgressPercent / 10)}%`;
  const isDownloadingAudioBook =
    audioBookDownload.state === 'downloading' ||
    audioBookDownload.state === 'preparing' ||
    audioBookDownload.state === 'pausing';
  const isPausingAudioBook = audioBookDownload.state === 'pausing';
  const displayTotalChunks = Math.max(audioBookDownload.totalChunks, audioBookManifest?.totalChunks || 0);
  const displayCompletedChunks = Math.max(audioBookDownload.completedChunks, audioBookManifest?.completedChunks || 0);
  const audioBookRangeSummary = getAudioBookRangeSummary(audioBookManifest);
  const isPartialRangeMode =
    audioBookAvailability !== 'complete' &&
    audioBookRangeSummary.isPartialFromPosition &&
    downloadPrioritizeCurrent;
  const isRangeComplete =
    audioBookAvailability !== 'complete' &&
    audioBookRangeSummary.isRangeComplete;
  const effectiveDisplayCompleted = isPartialRangeMode
    ? audioBookRangeSummary.rangeCompleted
    : displayCompletedChunks;
  const effectiveDisplayTotal = isPartialRangeMode
    ? audioBookRangeSummary.rangeTotal
    : displayTotalChunks;
  const displayPercent = isPartialRangeMode
    ? audioBookRangeSummary.rangePercent
    : displayTotalChunks > 0
      ? Math.round((displayCompletedChunks / displayTotalChunks) * 100)
      : audioBookDownload.percent;
  const activeAudioBookChunk =
    isDownloadingAudioBook && audioBookDownload.currentChunkIndex < displayTotalChunks
      ? audioBookDownload.currentChunkIndex + 1
      : 0;
  const effectiveEtaRemainingMs =
    audioBookDownload.estimatedRemainingMs ??
    (audioBookManifest && !isDownloadingAudioBook && audioBookAvailability === 'partial' && !isRangeComplete
      ? estimateRemainingDownloadMs(audioBookManifest)
      : null);
  const etaLabel = formatEtaVietnamese(effectiveEtaRemainingMs);
  const showFullscreenPlayerBar = !controlsVisible && status === 'ready';
  const isFullscreenAudioActive =
    ttsPlayerStatus === 'playing' || ttsPlayerStatus === 'loading' || ttsPlayerStatus === 'paused';
  const hasLocalPlayableAudioBook =
    audioBookAvailability === 'complete' ||
    audioBookAvailability === 'partial' ||
    Boolean(
      audioBookManifest?.chunks.some((entry) => entry.status === 'done' && Boolean(entry.filePath)),
    );
  const isRemoteAudioBookPendingSync =
    isAudioBookFormat &&
    !isDownloadingAudioBook &&
    isRemoteAudioBookSyncing(initialBookProgress, {
      hasLocalPlayableAudio: hasLocalPlayableAudioBook,
      localDeviceId: getCachedDeviceIdSync() || undefined,
    });
  const isFullscreenOfflineReady =
    isAudioBookFormat &&
    isUsingOfflinePlayback(audioBookManifest) &&
    (audioBookAvailability === 'complete' || isRangeComplete || audioBookAvailability === 'partial');
  const fullscreenBarSurfaceClass =
    theme === 'dark'
      ? 'border-slate-700/90 bg-slate-900/95 text-slate-100'
      : theme === 'sepia'
        ? 'border-[#d6c8ad]/90 bg-[#f4ecd8]/95 text-[#433b2c]'
        : 'border-slate-200/90 bg-white/95 text-slate-800';
  const fullscreenBarMutedTextClass =
    theme === 'dark'
      ? 'text-slate-400'
      : theme === 'sepia'
        ? 'text-[#73654d]'
        : 'text-slate-500';
  const fullscreenBarIconHoverClass =
    theme === 'dark'
      ? 'text-slate-200 hover:bg-slate-800'
      : theme === 'sepia'
        ? 'text-[#433b2c] hover:bg-[#e8dcc2]'
        : 'text-slate-700 hover:bg-slate-100';
  const fullscreenBarOfflineBadgeClass =
    theme === 'dark'
      ? 'bg-emerald-500/20 text-emerald-300'
      : 'bg-emerald-500/15 text-emerald-700';
  const fullscreenBarModelBadgeClass =
    theme === 'dark'
      ? 'bg-sky-500/20 text-sky-300'
      : 'bg-sky-500/15 text-sky-700';
  const dispatchReaderSurfaceTap = (
    clientX: number,
    target: EventTarget | null,
    bounds: DOMRect,
    tapSource: 'touch' | 'click' = 'click',
  ) => {
    const now = Date.now();
    if (
      !shouldAcceptReaderTap({
        now,
        suppressUntil: suppressReaderClickUntilRef.current,
        lastTapAt: lastHandledReaderTapAtRef.current,
        lastTouchTapAt: lastTouchTapAtRef.current,
        isSyntheticClick: tapSource === 'click',
      })
    ) {
      return;
    }
    if (isInteractiveReaderTarget(target, window)) {
      return;
    }
    lastHandledReaderTapAtRef.current = now;
    if (tapSource === 'touch') {
      lastTouchTapAtRef.current = now;
    }
    const action = classifyReaderTapSegment(clientX, bounds.left, bounds.width);
    if (action === 'previous') {
      void runEngineAction((engine) => engine.previous());
    } else if (action === 'toggle-controls') {
      toggleOrSetControlsVisible((visible) => !visible, tapSource);
    } else {
      void runEngineAction((engine) => engine.next());
    }
  };

  const commitBookScrub = async (rawSliderVal: number) => {
    if (bookScrubCommitTimerRef.current !== null) {
      window.clearTimeout(bookScrubCommitTimerRef.current);
      bookScrubCommitTimerRef.current = null;
    }
    isScrubbingBookPointerRef.current = false;
    const clampedVal = Math.min(1000, Math.max(0, Math.round(rawSliderVal)));
    const commitId = ++bookScrubCommitIdRef.current;
    bookScrubTargetRef.current = clampedVal;
    setScrubbingProgress(clampedVal);

    const progress = clampedVal / 1000;
    try {
      await runEngineAction(
        async (engine) => {
          if (commitId !== bookScrubCommitIdRef.current) return;
          await engine.goToProgress(progress);
        },
        { skipAudioSync: () => commitId !== bookScrubCommitIdRef.current },
      );
    } finally {
      if (commitId === bookScrubCommitIdRef.current && !isScrubbingBookPointerRef.current) {
        bookScrubTargetRef.current = null;
        setScrubbingProgress(null);
      }
    }
  };

  const commitAudioScrub = async (sec: number) => {
    if (audioScrubCommitTimerRef.current !== null) {
      window.clearTimeout(audioScrubCommitTimerRef.current);
      audioScrubCommitTimerRef.current = null;
    }
    isScrubbingAudioPointerRef.current = false;
    const commitId = ++audioScrubCommitIdRef.current;
    audioScrubTargetRef.current = sec;
    setScrubbingAudioSec(sec);

    if (playbackProgress) {
      const nextUi = {
        ...playbackProgress,
        currentTime: sec,
      };
      playbackProgressRef.current = nextUi;
      setPlaybackProgress(nextUi);
    }
    try {
      await handleAudioScrubCommit(sec);
    } finally {
      if (commitId === audioScrubCommitIdRef.current && !isScrubbingAudioPointerRef.current) {
        audioScrubTargetRef.current = null;
        setScrubbingAudioSec(null);
      }
    }
  };

  const topControlsVisible = status !== 'ready' || controlsVisible;
  const handleControlOverlayClickCapture = (event: React.MouseEvent<HTMLElement>) => {
    const shownAt = lastTouchShowControlsAtRef.current;
    if (shownAt > 0 && Date.now() - shownAt < 320) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return (
    <section
      className={`fixed inset-0 z-[100] flex flex-col overflow-hidden font-sans ${
        theme === 'dark' ? 'bg-[#110f0d] text-[#f0eae1]' :
          theme === 'sepia' ? 'bg-[#f4ecd8] text-[#433b2c]' : 'bg-canvas text-ink'
      }`}
      aria-label={`Trình đọc sách: ${safeTitle}`}
    >
      <div className="pointer-events-none absolute inset-x-0 top-0 z-[70] flex flex-col">
        <div
          aria-hidden={!topControlsVisible}
          onClickCapture={handleControlOverlayClickCapture}
          className={`transition-all duration-200 ease-out ${
            topControlsVisible
              ? 'pointer-events-auto translate-y-0 opacity-100 visible'
              : 'pointer-events-none -translate-y-2 opacity-0 invisible'
          }`}
        >
          <header
            className={`z-10 flex min-h-14 shrink-0 items-center gap-2 border-b px-3 pb-2 shadow-sm backdrop-blur-md ${
              theme === 'dark'
                ? 'border-[#2f2923] bg-[#1b1815]/95 text-[#f0eae1]'
                : theme === 'sepia'
                  ? 'border-[#d8c8aa] bg-[#ece0c6]/95 text-[#3d3122]'
                  : 'border-header-border bg-header-bg/95 text-header-ink'
            }`}
            style={{ paddingTop: 'calc(var(--sat) + 0.5rem)' }}
          >
            <button
              type="button"
              onClick={handleCloseReader}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full hover:bg-black/10 dark:hover:bg-white/10"
              aria-label="Quay lại"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-sm font-bold">{safeTitle}</h1>
              <p className={`text-[11px] ${
                theme === 'dark'
                  ? 'text-[#b5aa9d]'
                  : theme === 'sepia'
                    ? 'text-[#6c5b43]'
                    : 'text-header-muted'
              }`}>{progressLabel}</p>
            </div>
          </header>

          {status === 'ready' && (
            <div className={`relative z-50 isolate flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 shadow-sm backdrop-blur-md ${
              theme === 'dark'
                ? 'border-[#2f2923] bg-[#1b1815]/95 text-[#f0eae1]'
                : theme === 'sepia'
                  ? 'border-[#d8c8aa] bg-[#f4ecd8]/95 text-[#433422]'
                  : 'border-line bg-surface/95 text-ink'
            }`}>
              {contents.length > 0 && (
                <div className="relative shrink-0">
                  <button
                    type="button"
                    aria-label="Mục lục"
                    aria-expanded={contentsOpen}
                    title="Mục lục"
                    onClick={() => setContentsOpen((open) => !open)}
                    className={`flex h-10 w-10 touch-manipulation items-center justify-center rounded-lg border ${
                      theme === 'dark'
                        ? 'border-[#3a332c] text-[#f0eae1] hover:bg-[#24201c]'
                        : theme === 'sepia'
                          ? 'border-[#d2c2a3] text-[#433422] hover:bg-[#e9ddc3]'
                          : 'border-line text-ink hover:bg-surface-muted'
                    }`}
                  >
                    <List className="h-5 w-5" />
                  </button>
                  {contentsOpen && (
                    <>
                      <div
                        className="fixed inset-0 z-40"
                        onClick={() => setContentsOpen(false)}
                        aria-hidden="true"
                      />
                      <div
                        className={`absolute left-0 top-full z-50 mt-2 max-h-[60vh] w-72 max-w-[85vw] overflow-y-auto rounded-2xl border p-1.5 shadow-2xl ${
                          theme === 'dark'
                            ? 'border-[#3a332c] bg-[#1b1815]'
                            : theme === 'sepia'
                              ? 'border-[#d2c2a3] bg-[#fbf6e9]'
                              : 'border-line bg-surface'
                        }`}
                        role="menu"
                        aria-label="Mục lục sách"
                        onClick={(event) => event.stopPropagation()}
                      >
                        {contents.map((item, index) => (
                          <button
                            key={`${item.locator}-${index}`}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setSelectedTocLocator(item.locator);
                              setContentsOpen(false);
                              void runEngineAction((engine) => engine.goTo(item.locator));
                            }}
                            className={`block min-h-11 w-full truncate rounded-xl py-2 pr-3 text-left text-sm ${
                              selectedTocLocator === item.locator
                                ? 'bg-accent-soft font-semibold text-accent'
                                : theme === 'dark'
                                  ? 'text-[#e5ddd2] hover:bg-[#24201c]'
                                  : theme === 'sepia'
                                    ? 'text-[#433422] hover:bg-[#e9ddc3]'
                                    : 'text-ink-muted hover:bg-surface-muted'
                            }`}
                            style={{ paddingLeft: `${12 + Math.min(item.depth, 3) * 12}px` }}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              )}
              <div className="ml-auto flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setContentsOpen(false);
                    setScreenDimmed((prev) => !prev);
                  }}
                  aria-label={screenDimmed ? 'Bật lại đèn màn hình' : 'Tắt đèn màn hình để nghe'}
                  title={screenDimmed ? 'Bật đèn màn hình' : 'Tắt đèn màn hình (chế độ nghe)'}
                  aria-pressed={screenDimmed}
                  className={`flex h-10 w-10 touch-manipulation items-center justify-center rounded-lg border transition ${
                    screenDimmed
                      ? 'border-amber-300 bg-amber-50 text-amber-600'
                      : theme === 'dark'
                        ? 'border-[#3a332c] text-[#f0eae1] hover:bg-[#24201c]'
                        : theme === 'sepia'
                          ? 'border-[#d2c2a3] text-[#433422] hover:bg-[#e9ddc3]'
                          : 'border-line text-ink hover:bg-surface-muted'
                  }`}
                >
                  {screenDimmed ? <LightbulbOff className="h-4 w-4" /> : <Lightbulb className="h-4 w-4" />}
                </button>
                <button
                  type="button"
                  onClick={openTtsSettings}
                  aria-label="Cấu hình AI đọc sách"
                  title="Cấu hình AI đọc sách"
                  className={`flex h-10 w-10 touch-manipulation items-center justify-center rounded-lg border ${
                    theme === 'dark'
                      ? 'border-[#3a332c] text-[#f0eae1] hover:bg-[#24201c]'
                      : theme === 'sepia'
                        ? 'border-[#d2c2a3] text-[#433422] hover:bg-[#e9ddc3]'
                        : 'border-line text-ink hover:bg-surface-muted'
                  }`}
                >
                  <Volume2 className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => adjustTextSize(-1)}
                  aria-label={format === 'pdf' ? 'Thu nhỏ trang' : 'Giảm cỡ chữ'}
                  title={format === 'pdf' ? 'Thu nhỏ trang' : 'Giảm cỡ chữ'}
                  className={`flex h-10 w-10 touch-manipulation items-center justify-center rounded-lg border ${
                    theme === 'dark'
                      ? 'border-[#3a332c] text-[#f0eae1] hover:bg-[#24201c]'
                      : theme === 'sepia'
                        ? 'border-[#d2c2a3] text-[#433422] hover:bg-[#e9ddc3]'
                        : 'border-line text-ink hover:bg-surface-muted'
                  }`}
                >
                  <Minus className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => adjustTextSize(1)}
                  aria-label={format === 'pdf' ? 'Phóng to trang' : 'Tăng cỡ chữ'}
                  title={format === 'pdf' ? 'Phóng to trang' : 'Tăng cỡ chữ'}
                  className={`flex h-10 w-10 touch-manipulation items-center justify-center rounded-lg border ${
                    theme === 'dark'
                      ? 'border-[#3a332c] text-[#f0eae1] hover:bg-[#24201c]'
                      : theme === 'sepia'
                        ? 'border-[#d2c2a3] text-[#433422] hover:bg-[#e9ddc3]'
                        : 'border-line text-ink hover:bg-surface-muted'
                  }`}
                >
                  <Plus className="h-4 w-4" />
                </button>
              </div>
              <div className={`flex shrink-0 rounded-lg p-0.5 ${
                theme === 'dark'
                  ? 'bg-[#24201c]'
                  : theme === 'sepia'
                    ? 'bg-[#e6dac0]'
                    : 'bg-surface-muted'
              }`} role="group" aria-label="Giao diện đọc">
                {READER_THEMES.map((option) => {
                  const ThemeIcon = option.value === 'light' ? Sun :
                    option.value === 'sepia' ? BookOpen : Moon;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => {
                        setTheme(option.value);
                        persistReaderPrefs({ theme: option.value });
                      }}
                      aria-label={option.label}
                      title={option.label}
                      aria-pressed={theme === option.value}
                      className={`flex h-10 w-10 touch-manipulation items-center justify-center rounded-md ${
                        theme === option.value
                          ? theme === 'dark'
                            ? 'bg-[#352f29] text-accent shadow-sm'
                            : 'bg-white text-accent shadow-sm'
                          : theme === 'dark'
                            ? 'text-[#b5aa9d] hover:bg-white/10'
                            : theme === 'sepia'
                              ? 'text-[#6c5b43] hover:bg-white/50'
                              : 'text-ink-muted hover:bg-surface/70'
                      }`}
                    >
                      <ThemeIcon className="h-4 w-4" />
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {status === 'ready' && textReadingFallbackNotice && (
          <div
            role="alert"
            className={`pointer-events-auto z-20 flex shrink-0 items-start gap-2.5 border-b px-3 py-2 text-xs ${
              theme === 'dark'
                ? 'border-amber-800/70 bg-amber-950/90 text-amber-100'
                : theme === 'sepia'
                  ? 'border-amber-300 bg-amber-50/95 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/90 dark:text-amber-100'
                  : 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/90 dark:text-amber-100'
            }`}
          >
            <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="min-w-0 flex-1">
              <p className="font-bold">Đã chuyển sang chế độ đọc văn bản</p>
              <p className="mt-0.5 leading-snug opacity-90">{textReadingFallbackNotice}</p>
            </div>
            <button
              type="button"
              onClick={() => setTextReadingFallbackNotice(null)}
              aria-label="Đóng thông báo chuyển chế độ đọc văn bản"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full hover:bg-black/10 dark:hover:bg-white/10"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {status === 'ready' && remoteAudioBookFallbackNotice && !textReadingFallbackNotice && (
          <div
            role="status"
            className={`pointer-events-auto z-20 flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs ${
              theme === 'dark'
                ? 'border-amber-800/70 bg-amber-950/85 text-amber-100'
                : theme === 'sepia'
                  ? 'border-amber-300 bg-amber-50/95 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/85 dark:text-amber-100'
                  : 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/85 dark:text-amber-100'
            }`}
          >
            <Headphones className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <p className="min-w-0 flex-1 truncate font-medium">{remoteAudioBookFallbackNotice}</p>
            <button
              type="button"
              onClick={() => setRemoteAudioBookFallbackNotice(null)}
              aria-label="Đóng thông báo chờ đồng bộ AudioBook"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-black/10 dark:hover:bg-white/10"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          className={`relative flex min-h-0 flex-1 flex-col ${
            status === 'ready' ? '' : 'pointer-events-none'
          }`}
          aria-hidden={status !== 'ready'}
        >

          <div
            ref={contentRef}
            className={`reader-content relative min-h-0 flex-1 box-border overscroll-contain ${
              theme === 'dark'
                ? 'bg-[#110f0d]'
                : theme === 'sepia'
                  ? 'bg-[#f4ecd8]'
                  : 'bg-white'
            } ${
              format === 'pdf'
                ? 'overflow-auto scroll-auto touch-pan-x touch-pan-y'
                : 'overflow-hidden touch-pan-y'
            }`}
            onPointerDown={(event) => {
              userInteractedRef.current = true;
              const point = { x: event.clientX, y: event.clientY };
              contentGestureStartRef.current = point;
              contentTapOriginRef.current = point;
            }}
            onPointerMove={(event) => {
              const current = { x: event.clientX, y: event.clientY };
              const threshold = Date.now() < controlsTransitionUntilRef.current
                ? READER_TAP_JITTER_THRESHOLD_PX
                : READER_SCROLL_DRAG_THRESHOLD_PX;
              if (event.buttons > 0 && hasExceededDragThreshold(contentGestureStartRef.current, current, threshold)) {
                const clearSuppress = hasExceededDragThreshold(
                  contentGestureStartRef.current,
                  current,
                  READER_TAP_JITTER_THRESHOLD_PX,
                );
                contentGestureStartRef.current = current;
                if (clearSuppress && Date.now() >= controlsTransitionUntilRef.current) {
                  uiTransitionSuppressSyncUntilRef.current = 0;
                }
                programmaticNavUntilRef.current = 0;
                userScrollSuppressFollowUntilRef.current = Date.now() + 900;
              }
            }}
            onPointerUp={() => {
              contentGestureStartRef.current = null;
            }}
            onPointerCancel={() => {
              contentGestureStartRef.current = null;
              contentTapOriginRef.current = null;
            }}
            onTouchStart={(event) => {
              userInteractedRef.current = true;
              const touch = event.touches[0];
              const point = touch ? { x: touch.clientX, y: touch.clientY } : null;
              contentGestureStartRef.current = point;
              contentTapOriginRef.current = point;
              if (event.touches.length === 1 && touch && !pdfPinchStateRef.current) {
                surfaceTapStartRef.current = {
                  x: touch.clientX,
                  y: touch.clientY,
                  at: Date.now(),
                  moved: false,
                };
              } else {
                surfaceTapStartRef.current = null;
              }
            }}
            onTouchMove={(event) => {
              if (pdfPinchStateRef.current || event.touches.length >= 2) {
                surfaceTapStartRef.current = null;
                return;
              }
              const touch = event.touches[0];
              if (!touch) return;
              const current = { x: touch.clientX, y: touch.clientY };
              if (
                surfaceTapStartRef.current &&
                hasExceededDragThreshold(surfaceTapStartRef.current, current, READER_TAP_JITTER_THRESHOLD_PX)
              ) {
                surfaceTapStartRef.current.moved = true;
              }
              const threshold = Date.now() < controlsTransitionUntilRef.current
                ? READER_TAP_JITTER_THRESHOLD_PX
                : READER_SCROLL_DRAG_THRESHOLD_PX;
              if (hasExceededDragThreshold(contentGestureStartRef.current, current, threshold)) {
                const clearSuppress = hasExceededDragThreshold(
                  contentGestureStartRef.current,
                  current,
                  READER_TAP_JITTER_THRESHOLD_PX,
                );
                contentGestureStartRef.current = current;
                if (clearSuppress && Date.now() >= controlsTransitionUntilRef.current) {
                  uiTransitionSuppressSyncUntilRef.current = 0;
                }
                manualNavigationEpochRef.current += 1;
                pendingExplicitManualSyncEpochRef.current = -1;
                programmaticNavUntilRef.current = 0;
                userScrollSuppressFollowUntilRef.current = Math.max(
                  userScrollSuppressFollowUntilRef.current,
                  Date.now() + 1200,
                );
              }
            }}
            onTouchEnd={(event) => {
              contentGestureStartRef.current = null;
              const pendingTap = surfaceTapStartRef.current;
              surfaceTapStartRef.current = null;
              if (
                pendingTap &&
                !pendingTap.moved &&
                !pdfPinchStateRef.current &&
                event.touches.length === 0 &&
                event.changedTouches.length === 1 &&
                Date.now() - pendingTap.at <= 650
              ) {
                const changed = event.changedTouches[0];
                if (
                  changed &&
                  !hasExceededDragThreshold(
                    pendingTap,
                    { x: changed.clientX, y: changed.clientY },
                    READER_TAP_JITTER_THRESHOLD_PX,
                  )
                ) {
                  contentTapOriginRef.current = null;
                  dispatchReaderSurfaceTap(
                    changed.clientX,
                    event.target,
                    event.currentTarget.getBoundingClientRect(),
                    'touch',
                  );
                }
              }
            }}
            onTouchCancel={() => {
              contentGestureStartRef.current = null;
              contentTapOriginRef.current = null;
              surfaceTapStartRef.current = null;
            }}
            onWheel={() => {
              userInteractedRef.current = true;
              uiTransitionSuppressSyncUntilRef.current = 0;
              manualNavigationEpochRef.current += 1;
              pendingExplicitManualSyncEpochRef.current = -1;
              programmaticNavUntilRef.current = 0;
              userScrollSuppressFollowUntilRef.current = Date.now() + 1200;
            }}
            onScroll={() => {
              if (!isUiTransitionSyncSuppressed() && !isProgrammaticNavigationActive()) {
                userScrollSuppressFollowUntilRef.current = Date.now() + 1200;
              }
            }}
            onClick={(event) => {
              const tapOrigin = contentTapOriginRef.current;
              contentTapOriginRef.current = null;
              if (
                hasExceededDragThreshold(
                  tapOrigin,
                  { x: event.clientX, y: event.clientY },
                  READER_TAP_JITTER_THRESHOLD_PX,
                )
              ) {
                return;
              }
              dispatchReaderSurfaceTap(
                event.clientX,
                event.target,
                event.currentTarget.getBoundingClientRect(),
                'click',
              );
            }}
          >
            <canvas ref={canvasRef} className="hidden" />
          </div>

          {showFullscreenPlayerBar && (
            <div
              className={`pointer-events-none fixed inset-x-0 z-30 flex px-3 ${
                fullscreenPlayerMinimized ? 'justify-end' : 'justify-center'
              }`}
              style={{ bottom: 'calc(var(--sab) + 0.75rem)' }}
            >
              {fullscreenPlayerMinimized ? (
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setFullscreenPlayerMinimized(false);
                    setFullscreenPlayerActivityTick((tick) => tick + 1);
                  }}
                  onTouchStart={(event) => event.stopPropagation()}
                  onTouchEnd={(event) => event.stopPropagation()}
                  aria-label={
                    isFullscreenAudioActive
                      ? 'Mở thanh điều khiển nghe sách'
                      : 'Mở nút nghe sách'
                  }
                  title={
                    isFullscreenAudioActive
                      ? 'Mở thanh điều khiển nghe sách'
                      : 'Mở nút nghe sách'
                  }
                  className={`pointer-events-auto relative flex h-10 w-10 items-center justify-center rounded-full border shadow-md backdrop-blur-md transition-opacity ${
                    isFullscreenAudioActive ? 'opacity-85 hover:opacity-100' : 'opacity-65 hover:opacity-100'
                  } ${fullscreenBarSurfaceClass}`}
                >
                  {ttsPlayerStatus === 'loading' ? (
                    <LoaderCircle className="h-4 w-4 animate-spin text-accent" />
                  ) : ttsPlayerStatus === 'playing' ? (
                    <Volume2 className="h-4 w-4 text-accent" />
                  ) : ttsPlayerStatus === 'paused' ? (
                    <Pause className="h-4 w-4" />
                  ) : isAudioBookFormat && isDownloadingAudioBook ? (
                    <LoaderCircle className="h-4 w-4 animate-spin text-accent" />
                  ) : isFullscreenOfflineReady ? (
                    <Headphones className="h-4 w-4 text-accent-2" />
                  ) : (
                    <Headphones className="h-4 w-4" />
                  )}
                  {(ttsPlayerStatus === 'playing' || ttsPlayerStatus === 'loading') && (
                    <span
                      aria-hidden="true"
                      className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-accent ring-2 ring-white/80"
                    />
                  )}
                </button>
              ) : isFullscreenAudioActive ? (
                <div
                  onClick={(event) => event.stopPropagation()}
                  onTouchStart={(event) => event.stopPropagation()}
                  onTouchEnd={(event) => event.stopPropagation()}
                  className={`pointer-events-auto w-full max-w-md overflow-hidden rounded-2xl border shadow-lg backdrop-blur-md ${fullscreenBarSurfaceClass}`}
                >
                  <div className="flex items-center gap-1 px-2 py-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setFullscreenPlayerActivityTick((tick) => tick + 1);
                        void moveTtsChunk(-1);
                      }}
                      aria-label="Đoạn nghe trước"
                      className={`flex h-10 w-9 shrink-0 items-center justify-center rounded-xl transition ${fullscreenBarIconHoverClass}`}
                    >
                      <ChevronLeft className="h-5 w-5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setFullscreenPlayerActivityTick((tick) => tick + 1);
                        void toggleTtsPlayback();
                      }}
                      aria-label={ttsPlayerStatus === 'playing' || ttsPlayerStatus === 'loading' ? 'Tạm dừng nghe' : 'Tiếp tục nghe'}
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent text-white shadow-xs transition hover:bg-accent-hover"
                    >
                      {ttsPlayerStatus === 'loading'
                        ? <LoaderCircle className="h-4 w-4 animate-spin" />
                        : ttsPlayerStatus === 'playing'
                          ? <Pause className="h-4 w-4 fill-current" />
                          : <Play className="h-4 w-4 fill-current" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleOrSetControlsVisible(true)}
                      className="min-w-0 flex-1 px-1.5 text-left"
                      aria-label="Mở bảng điều khiển nghe sách"
                    >
                      <div className="flex items-center gap-1.5">
                        <p className="truncate text-xs font-bold">
                          {ttsChunkLabel || (isFullscreenOfflineReady ? 'AudioBook Offline' : 'Đang nghe')}
                        </p>
                        {isFullscreenOfflineReady ? (
                          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold ${fullscreenBarOfflineBadgeClass}`}>
                            Offline
                          </span>
                        ) : activeOnlineTtsModel ? (
                          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold ${fullscreenBarModelBadgeClass}`}>
                            {activeOnlineTtsModel}
                          </span>
                        ) : null}
                      </div>
                      <p className={`truncate text-[10px] font-medium tabular-nums ${fullscreenBarMutedTextClass}`}>
                        {playbackProgress && playbackProgress.duration > 0
                          ? `${formatAudioTime(playbackProgress.currentTime)} / ${formatAudioTime(playbackProgress.duration)}`
                          : ttsPlayerMessage || (ttsPlayerStatus === 'paused' ? 'Đã tạm dừng' : ttsPlayerStatus === 'loading' ? 'Đang chuẩn bị…' : 'Đang phát')}
                      </p>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setFullscreenPlayerActivityTick((tick) => tick + 1);
                        void moveTtsChunk(1);
                      }}
                      aria-label="Đoạn nghe sau"
                      className={`flex h-10 w-9 shrink-0 items-center justify-center rounded-xl transition ${fullscreenBarIconHoverClass}`}
                    >
                      <ChevronRight className="h-5 w-5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setFullscreenPlayerActivityTick((tick) => tick + 1);
                        setSleepTimerModalOpen(true);
                      }}
                      aria-label={
                        sleepTimerState.isActive
                          ? `Hẹn giờ tắt: còn ${formatSleepTimerRemaining(sleepTimerState.remainingSeconds)}`
                          : 'Hẹn giờ tắt app'
                      }
                      title={
                        sleepTimerState.isActive
                          ? `Hẹn giờ tắt: còn ${formatSleepTimerRemaining(sleepTimerState.remainingSeconds)}`
                          : 'Hẹn giờ tắt app'
                      }
                      className={`flex h-10 shrink-0 items-center justify-center rounded-xl transition ${
                        sleepTimerState.isActive
                          ? 'px-2 text-accent font-bold gap-1 bg-accent/15'
                          : `w-9 ${fullscreenBarIconHoverClass}`
                      }`}
                    >
                      <Timer className="h-4 w-4" />
                      {sleepTimerState.isActive && (
                        <span className="text-[10px] tabular-nums font-semibold">
                          {formatSleepTimerShortBadge(sleepTimerState.remainingSeconds)}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleOrSetControlsVisible(true)}
                      aria-label="Hiện thanh công cụ"
                      className={`flex h-10 w-9 shrink-0 items-center justify-center rounded-xl transition ${fullscreenBarIconHoverClass}`}
                    >
                      <ChevronUp className="h-4 w-4" />
                    </button>
                  </div>
                  {playbackProgress && playbackProgress.duration > 0 && (
                    <div className="h-1 w-full bg-slate-500/15">
                      <div
                        className="h-full bg-accent transition-all duration-200"
                        style={{
                          width: `${Math.min(100, Math.max(0, (playbackProgress.currentTime / Math.max(1, playbackProgress.duration)) * 100))}%`,
                        }}
                      />
                    </div>
                  )}
                </div>
              ) : (
                <div
                  onClick={(event) => event.stopPropagation()}
                  onTouchStart={(event) => event.stopPropagation()}
                  onTouchEnd={(event) => event.stopPropagation()}
                  className={`pointer-events-auto flex items-center gap-1.5 rounded-full border py-1 pl-1.5 pr-1.5 shadow-lg backdrop-blur-md ${fullscreenBarSurfaceClass}`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setFullscreenPlayerActivityTick((tick) => tick + 1);
                      void toggleTtsPlayback();
                    }}
                    aria-label={
                      isFullscreenOfflineReady
                        ? 'Nghe AudioBook Offline'
                        : ttsPlayerStatus === 'error'
                          ? 'Thử nghe lại'
                          : 'Nghe online'
                    }
                    className={`flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-bold text-white shadow-xs transition ${
                      ttsPlayerStatus === 'error'
                        ? 'bg-rose-600 hover:bg-rose-700'
                        : isFullscreenOfflineReady
                          ? 'bg-accent-2 hover:bg-accent-2-hover'
                          : 'bg-accent hover:bg-accent-hover'
                    }`}
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    <span>
                      {ttsPlayerStatus === 'error'
                        ? 'Thử lại'
                        : isFullscreenOfflineReady
                          ? 'Nghe offline'
                          : 'Nghe'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFullscreenPlayerActivityTick((tick) => tick + 1);
                      setSleepTimerModalOpen(true);
                    }}
                    aria-label={
                      sleepTimerState.isActive
                        ? `Hẹn giờ tắt: còn ${formatSleepTimerRemaining(sleepTimerState.remainingSeconds)}`
                        : 'Hẹn giờ tắt app'
                    }
                    title={
                      sleepTimerState.isActive
                        ? `Hẹn giờ tắt: còn ${formatSleepTimerRemaining(sleepTimerState.remainingSeconds)}`
                        : 'Hẹn giờ tắt app'
                    }
                    className={`flex h-9 shrink-0 items-center justify-center rounded-full transition ${
                      sleepTimerState.isActive
                        ? 'px-2.5 text-accent font-bold gap-1 bg-accent/15'
                        : `w-9 ${fullscreenBarIconHoverClass}`
                    }`}
                  >
                    <Timer className="h-3.5 w-3.5" />
                    {sleepTimerState.isActive && (
                      <span className="text-[10px] tabular-nums font-semibold">
                        {formatSleepTimerShortBadge(sleepTimerState.remainingSeconds)}
                      </span>
                    )}
                  </button>
                  {isAudioBookFormat && isDownloadingAudioBook && (
                    <button
                      type="button"
                      onClick={openAudioBookSheet}
                      aria-label="Tiến độ tải AudioBook"
                      className={`flex h-9 items-center gap-1 rounded-full px-2 text-[11px] font-bold tabular-nums transition ${fullscreenBarIconHoverClass}`}
                    >
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin text-accent" />
                      <span>{displayPercent}%</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => toggleOrSetControlsVisible(true)}
                    aria-label="Hiện thanh công cụ"
                    className={`flex h-9 w-9 items-center justify-center rounded-full transition ${fullscreenBarIconHoverClass}`}
                  >
                    <ChevronUp className="h-4 w-4" />
                  </button>
                </div>
              )}
            </div>
          )}

          {status === 'ready' && (
            <div
              aria-hidden={!controlsVisible}
              onClickCapture={handleControlOverlayClickCapture}
              className={`absolute inset-x-0 bottom-0 z-40 transition-all duration-200 ease-out ${
                controlsVisible
                  ? 'pointer-events-auto translate-y-0 opacity-100 visible'
                  : 'pointer-events-none translate-y-2 opacity-0 invisible'
              }`}
            >
              <footer
                className={`border-t px-3 pt-2 shadow-[0_-4px_12px_rgba(15,23,42,0.06)] backdrop-blur-md ${
                  theme === 'dark'
                    ? 'border-[#2f2923] bg-[#1b1815]/95 text-[#f0eae1]'
                    : theme === 'sepia'
                      ? 'border-[#d8c8aa] bg-[#f4ecd8]/95 text-[#433422]'
                      : 'border-line bg-surface/95 text-ink'
                }`}
                style={{ paddingBottom: 'calc(var(--sab) + 0.5rem)' }}
              >
              {isAudioBookFormat && isDownloadingAudioBook && !audioBookSheetOpen && (
                <div className="mb-2 flex items-center gap-2.5 rounded-xl border border-accent/30 bg-accent-soft px-2.5 py-2">
                  <button
                    type="button"
                    onClick={openAudioBookSheet}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex items-center justify-between gap-2 whitespace-nowrap text-[11px] font-bold leading-normal text-ink">
                      <span className="min-w-0 truncate">
                        {isPausingAudioBook
                          ? `Đang tạm dừng AudioBook · ${displayCompletedChunks}/${displayTotalChunks}`
                          : `Đang tải AudioBook · ${displayCompletedChunks}/${displayTotalChunks} (${displayPercent}%)${audioBookDownload.currentModel ? ` · ${formatTtsModelShortName(audioBookDownload.currentModel)}` : ''}`}
                      </span>
                      <span className="max-w-[45%] shrink-0 truncate font-semibold text-accent">
                        {etaLabel || 'Đang ước lượng…'}
                      </span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-accent/20">
                      <div
                        className="h-full rounded-full bg-accent transition-all duration-300"
                        style={{ width: `${displayPercent}%` }}
                      />
                    </div>
                    <p className="mt-1 truncate whitespace-nowrap py-0.5 text-[10px] font-semibold leading-normal tabular-nums text-ink-muted">
                      {activeAudioBookChunk > 0
                        ? `Đoạn ${activeAudioBookChunk}/${displayTotalChunks} · ~${audioBookDownload.currentChunkPercent || 0}%`
                        : 'Đang chuẩn bị đoạn…'}
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={pauseAudioBookDownload}
                    disabled={isPausingAudioBook}
                    aria-label={isPausingAudioBook ? 'Đang tạm dừng tải sách nói' : 'Tạm dừng tải sách nói'}
                    className="flex h-9 shrink-0 items-center gap-1 rounded-lg border border-accent/35 bg-surface px-2.5 text-xs font-bold text-accent hover:opacity-90 disabled:opacity-60"
                  >
                    {isPausingAudioBook
                      ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                      : <Pause className="h-3.5 w-3.5" />}
                    <span>{isPausingAudioBook ? 'Đang dừng' : 'Dừng'}</span>
                  </button>
                </div>
              )}
              <div className={`mb-2 rounded-xl px-2 py-1.5 ${
                theme === 'dark'
                  ? 'bg-[#24201c]'
                  : theme === 'sepia'
                    ? 'bg-[#ece0c6]'
                    : 'bg-surface-muted'
              }`}>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void moveTtsChunk(-1)}
                    aria-label="Đoạn nghe trước"
                    disabled={status !== 'ready'}
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg disabled:opacity-40 ${
                      theme === 'dark'
                        ? 'text-[#f0eae1] hover:bg-white/10'
                        : theme === 'sepia'
                          ? 'text-[#433422] hover:bg-white/40'
                          : 'text-ink hover:bg-surface'
                    }`}
                  >
                    <ChevronLeft className="h-5 w-5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void toggleTtsPlayback()}
                    aria-label={ttsPlayerStatus === 'playing' || ttsPlayerStatus === 'loading' ? 'Tạm dừng nghe' : 'Nghe sách'}
                    disabled={status !== 'ready'}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent text-white shadow-sm hover:bg-accent-hover disabled:opacity-40"
                  >
                    {ttsPlayerStatus === 'loading'
                      ? <LoaderCircle className="h-4 w-4 animate-spin" />
                      : ttsPlayerStatus === 'playing'
                        ? <Pause className="h-4 w-4 fill-current" />
                        : <Play className="h-4 w-4 fill-current" />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <p className={`truncate text-xs font-bold ${
                        theme === 'dark' ? 'text-[#f0eae1]' : theme === 'sepia' ? 'text-[#433422]' : 'text-ink'
                      }`}>
                        {ttsChunkLabel || (audioBookAvailability === 'complete' ? 'Nghe AudioBook Offline' : 'Đọc sách thành tiếng')}
                      </p>
                      {activeOnlineTtsModel && (
                        <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                          {activeOnlineTtsModel}
                        </span>
                      )}
                    </div>
                    <p
                      role="status"
                      className={`truncate text-[11px] ${
                        ttsPlayerStatus === 'error'
                          ? 'text-rose-600'
                          : theme === 'dark'
                            ? 'text-[#b5aa9d]'
                            : theme === 'sepia'
                              ? 'text-[#6c5b43]'
                              : 'text-ink-subtle'
                      }`}
                    >
                      {ttsPlayerMessage || (
                        audioBookAvailability === 'complete'
                          ? 'Đã tải đủ · phát không cần mạng'
                          : isRangeComplete
                            ? `Đã tải đủ phần còn lại (${audioBookRangeSummary.rangeCompleted}/${audioBookRangeSummary.rangeTotal} đoạn) · sẵn sàng phát`
                            : audioBookAvailability === 'partial'
                              ? isPartialRangeMode
                                ? `Đã tải ${audioBookRangeSummary.rangeCompleted}/${audioBookRangeSummary.rangeTotal} đoạn còn lại · sẵn sàng phát`
                                : `Đã tải ${audioBookManifest?.completedChunks || 0}/${audioBookManifest?.totalChunks || 0} đoạn · sẵn sàng phát`
                              : isRemoteAudioBookPendingSync
                                ? 'Chờ đồng bộ AudioBook'
                                : 'Bắt đầu từ vị trí sách đang mở'
                      )}
                    </p>
                    {ttsNextChunkProgress && (
                      <p className="truncate text-[10px] font-semibold tabular-nums text-accent">
                        Kế tiếp {ttsNextChunkProgress.label} ·{' '}
                        {ttsNextChunkProgress.percent < 100
                          ? `${ttsNextChunkProgress.percent}%`
                          : 'Sẵn sàng'}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void moveTtsChunk(1)}
                    aria-label="Đoạn nghe sau"
                    disabled={status !== 'ready'}
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg disabled:opacity-40 ${
                      theme === 'dark'
                        ? 'text-[#f0eae1] hover:bg-white/10'
                        : theme === 'sepia'
                          ? 'text-[#433422] hover:bg-white/40'
                          : 'text-ink hover:bg-surface'
                    }`}
                  >
                    <ChevronRight className="h-5 w-5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setSleepTimerModalOpen(true)}
                    aria-label={
                      sleepTimerState.isActive
                        ? `Hẹn giờ tắt: còn ${formatSleepTimerRemaining(sleepTimerState.remainingSeconds)}`
                        : 'Hẹn giờ tắt app'
                    }
                    title={
                      sleepTimerState.isActive
                        ? `Hẹn giờ tắt: còn ${formatSleepTimerRemaining(sleepTimerState.remainingSeconds)}`
                        : 'Hẹn giờ tắt app'
                    }
                    className={`relative flex h-10 shrink-0 items-center justify-center rounded-lg border transition ${
                      sleepTimerState.isActive
                        ? 'border-accent/40 bg-accent-soft text-accent font-bold px-2.5 gap-1.5'
                        : theme === 'dark'
                          ? 'border-[#3a332c] text-[#f0eae1] hover:bg-white/10 w-10'
                          : theme === 'sepia'
                            ? 'border-[#d2c2a3] text-[#433422] hover:bg-white/40 w-10'
                            : 'border-line text-ink hover:bg-surface w-10'
                    }`}
                  >
                    <Timer className="h-4 w-4" />
                    {sleepTimerState.isActive && (
                      <span className="text-[11px] tabular-nums font-semibold">
                        {formatSleepTimerShortBadge(sleepTimerState.remainingSeconds)}
                      </span>
                    )}
                  </button>
                  {isAudioBookFormat && (
                    <button
                      type="button"
                      onClick={openAudioBookSheet}
                      disabled={status !== 'ready'}
                      title={
                        audioBookAvailability === 'complete'
                          ? 'Đã tải AudioBook Offline'
                          : isRangeComplete
                            ? 'Đã tải xong phần còn lại'
                            : audioBookAvailability === 'partial'
                              ? 'Tiếp tục tải sách nói'
                              : isRemoteAudioBookPendingSync
                                ? 'Chờ đồng bộ AudioBook từ máy khác'
                                : 'Tải sách nói offline'
                      }
                      aria-label={
                        audioBookAvailability === 'complete'
                          ? 'Đã tải AudioBook Offline'
                          : isRangeComplete
                            ? 'Đã tải xong phần còn lại'
                            : audioBookAvailability === 'partial'
                              ? 'Tiếp tục tải sách nói'
                              : isRemoteAudioBookPendingSync
                                ? 'AudioBook đang chờ đồng bộ từ máy khác'
                                : 'Tải sách nói offline'
                      }
                      className={`relative flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg border text-xs font-bold transition disabled:opacity-40 ${
                        isRemoteAudioBookPendingSync
                          ? 'w-10 sm:w-auto sm:px-2.5'
                          : !isDownloadingAudioBook && audioBookAvailability !== 'complete' && !isRangeComplete && audioBookAvailability !== 'partial'
                            ? 'w-10 sm:w-auto sm:px-2.5'
                            : 'px-2.5'
                      } ${
                        audioBookAvailability === 'complete' || isRangeComplete
                          ? 'border-accent-2/40 bg-accent-2-soft text-accent-2'
                          : isDownloadingAudioBook
                            ? 'border-accent/40 bg-accent-soft text-accent'
                            : audioBookAvailability === 'partial' || isRemoteAudioBookPendingSync
                              ? theme === 'dark'
                                ? 'border-amber-700/80 bg-amber-950/60 text-amber-300'
                                : 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700/80 dark:bg-amber-950/60 dark:text-amber-300'
                              : theme === 'dark'
                                ? 'border-[#3a332c] bg-[#24201c] text-[#f0eae1] hover:bg-[#2f2923]'
                                : theme === 'sepia'
                                  ? 'border-[#d2c2a3] bg-[#fbf6e9] text-[#433422] hover:bg-[#e9ddc3]'
                                  : 'border-line bg-surface text-ink hover:bg-surface-muted'
                      }`}
                    >
                      {isDownloadingAudioBook ? (
                        <>
                          <LoaderCircle className="h-4 w-4 animate-spin" />
                          <span>{isPausingAudioBook ? 'Dừng…' : `${displayPercent}%`}</span>
                        </>
                      ) : audioBookAvailability === 'complete' || isRangeComplete ? (
                        <>
                          <Headphones className="h-4 w-4" />
                          <span>Offline</span>
                        </>
                      ) : audioBookAvailability === 'partial' ? (
                        <>
                          <HardDriveDownload className="h-4 w-4" />
                          <span>{displayPercent}%</span>
                        </>
                      ) : isRemoteAudioBookPendingSync ? (
                        <>
                          <Headphones className="h-4 w-4" />
                          <span className="hidden sm:inline">Chờ đồng bộ</span>
                          <span
                            aria-hidden="true"
                            className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-amber-500 sm:hidden"
                          />
                        </>
                      ) : (
                        <>
                          <Download className="h-4 w-4" />
                          <span className="hidden sm:inline">Tải Audio</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
                {playbackProgress && playbackProgress.duration > 0 && (() => {
                  const displayedAudioSec = Math.min(
                    Math.round(playbackProgress.duration),
                    Math.round(scrubbingAudioSec ?? playbackProgress.currentTime),
                  );
                  return (
                    <div className="mt-1.5 flex items-center gap-2 px-1">
                      <span className="w-9 shrink-0 text-right text-[10px] font-semibold tabular-nums text-slate-500">
                        {formatAudioTime(displayedAudioSec)}
                      </span>
                      <input
                        type="range"
                        min="0"
                        max={Math.max(1, Math.round(playbackProgress.duration))}
                        step="1"
                        value={displayedAudioSec}
                        aria-label="Tua trong đoạn đang nghe"
                        onPointerDown={() => {
                          isScrubbingAudioPointerRef.current = true;
                          if (audioScrubCommitTimerRef.current !== null) {
                            window.clearTimeout(audioScrubCommitTimerRef.current);
                            audioScrubCommitTimerRef.current = null;
                          }
                          audioScrubTargetRef.current = null;
                        }}
                        onChange={(event) => {
                          const sec = Number(event.target.value);
                          audioScrubTargetRef.current = sec;
                          setScrubbingAudioSec(sec);
                          if (audioScrubCommitTimerRef.current !== null) {
                            window.clearTimeout(audioScrubCommitTimerRef.current);
                            audioScrubCommitTimerRef.current = null;
                          }
                          if (!isScrubbingAudioPointerRef.current) {
                            audioScrubCommitTimerRef.current = window.setTimeout(() => {
                              void commitAudioScrub(sec);
                            }, 48);
                          }
                        }}
                        onPointerUp={(event) => {
                          if (!isScrubbingAudioPointerRef.current) return;
                          isScrubbingAudioPointerRef.current = false;
                          const domVal = Number(event.currentTarget.value);
                          const pendingVal = audioScrubTargetRef.current;
                          if (pendingVal !== null) {
                            void commitAudioScrub(pendingVal);
                          } else {
                            if (audioScrubCommitTimerRef.current !== null) {
                              window.clearTimeout(audioScrubCommitTimerRef.current);
                            }
                            audioScrubCommitTimerRef.current = window.setTimeout(() => {
                              void commitAudioScrub(audioScrubTargetRef.current ?? domVal);
                            }, 48);
                          }
                        }}
                        onPointerCancel={() => {
                          isScrubbingAudioPointerRef.current = false;
                          const pendingVal = audioScrubTargetRef.current;
                          if (pendingVal !== null) {
                            void commitAudioScrub(pendingVal);
                          }
                        }}
                        className="h-6 min-w-0 flex-1 touch-none cursor-pointer accent-[var(--accent)]"
                      />
                      <span className={`w-9 shrink-0 text-[10px] font-semibold tabular-nums ${
                        theme === 'dark' ? 'text-[#b5aa9d]' : theme === 'sepia' ? 'text-[#6c5b43]' : 'text-ink-subtle'
                      }`}>
                        {formatAudioTime(playbackProgress.duration)}
                      </span>
                    </div>
                  );
                })()}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void runEngineAction((engine) => engine.previous())}
                  aria-label="Trang trước"
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                    theme === 'dark'
                      ? 'text-[#f0eae1] hover:bg-white/10'
                      : theme === 'sepia'
                        ? 'text-[#433422] hover:bg-black/5'
                        : 'text-ink hover:bg-surface-muted'
                  }`}
                >
                  <ChevronLeft className="h-5 w-5" />
                </button>
                <input
                  type="range"
                  min="0"
                  max="1000"
                  value={displayedBookProgressPercent}
                  aria-label="Tiến độ đọc"
                  onPointerDown={() => {
                    isScrubbingBookPointerRef.current = true;
                    userInteractedRef.current = true;
                    userScrollSuppressFollowUntilRef.current = Date.now() + 900;
                    if (bookScrubCommitTimerRef.current !== null) {
                      window.clearTimeout(bookScrubCommitTimerRef.current);
                      bookScrubCommitTimerRef.current = null;
                    }
                    bookScrubTargetRef.current = null;
                  }}
                  onChange={(event) => {
                    const nextVal = Number(event.target.value);
                    userScrollSuppressFollowUntilRef.current = Date.now() + 900;
                    bookScrubTargetRef.current = nextVal;
                    setScrubbingProgress(nextVal);
                    if (bookScrubCommitTimerRef.current !== null) {
                      window.clearTimeout(bookScrubCommitTimerRef.current);
                      bookScrubCommitTimerRef.current = null;
                    }
                    if (!isScrubbingBookPointerRef.current) {
                      bookScrubCommitTimerRef.current = window.setTimeout(() => {
                        void commitBookScrub(nextVal);
                      }, 48);
                    }
                  }}
                  onPointerUp={(event) => {
                    if (!isScrubbingBookPointerRef.current) return;
                    isScrubbingBookPointerRef.current = false;
                    const domVal = Number(event.currentTarget.value);
                    const pendingVal = bookScrubTargetRef.current;
                    if (pendingVal !== null) {
                      void commitBookScrub(pendingVal);
                    } else {
                      if (bookScrubCommitTimerRef.current !== null) {
                        window.clearTimeout(bookScrubCommitTimerRef.current);
                      }
                      bookScrubCommitTimerRef.current = window.setTimeout(() => {
                        void commitBookScrub(bookScrubTargetRef.current ?? domVal);
                      }, 48);
                    }
                  }}
                  onPointerCancel={() => {
                    isScrubbingBookPointerRef.current = false;
                    const pendingVal = bookScrubTargetRef.current;
                    if (pendingVal !== null) {
                      void commitBookScrub(pendingVal);
                    }
                  }}
                  className="h-8 min-w-0 flex-1 touch-none cursor-pointer accent-[var(--accent)]"
                />
                <button
                  type="button"
                  onClick={() => void runEngineAction((engine) => engine.next())}
                  aria-label="Trang sau"
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                    theme === 'dark'
                      ? 'text-[#f0eae1] hover:bg-white/10'
                      : theme === 'sepia'
                        ? 'text-[#433422] hover:bg-black/5'
                        : 'text-ink hover:bg-surface-muted'
                  }`}
                >
                  <ChevronRight className="h-5 w-5" />
                </button>
              </div>
                {saveError && <p className="pb-1 text-center text-[11px] text-rose-600">{saveError}</p>}
              </footer>
            </div>
          )}
        </div>

        {status === 'loading' && (
          <div className={`absolute inset-0 z-[60] flex flex-col items-center justify-center gap-3 px-6 text-center ${
            theme === 'dark'
              ? 'bg-[#110f0d] text-[#f0eae1]'
              : theme === 'sepia'
                ? 'bg-[#f4ecd8] text-[#433b2c]'
                : 'bg-canvas text-ink'
          }`}>
            <LoaderCircle className="h-8 w-8 animate-spin text-accent" />
            <p className="text-sm font-semibold">{loadingMessage}</p>
            <p className="max-w-sm text-xs opacity-70">Tệp được đọc cục bộ trên thiết bị.</p>
          </div>
        )}

        {status === 'error' && (
          <div className={`absolute inset-0 z-[60] flex flex-col items-center justify-center gap-4 px-6 text-center ${
            theme === 'dark'
              ? 'bg-[#110f0d] text-[#f0eae1]'
              : theme === 'sepia'
                ? 'bg-[#f4ecd8] text-[#433b2c]'
                : 'bg-canvas text-ink'
          }`}>
            <BookOpen className="h-10 w-10 text-rose-500" />
            <p className="max-w-md text-sm opacity-90">{errorMessage}</p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setRetryIndex((value) => value + 1)}
                className="flex items-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-white hover:bg-accent-hover"
              >
                <RotateCcw className="h-4 w-4" />
                Thử lại
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-line-strong px-4 py-2.5 text-sm font-semibold hover:bg-surface-muted"
              >
                Quay lại
              </button>
            </div>
          </div>
        )}
      </div>
      {ttsSettingsOpen && (() => {
        const draftLanguageOverride: LanguageOverrideMode = draftTtsSettings.languageOverride || 'auto';
        const effectiveDraftLanguage = resolveEffectiveLanguageCode(
          detectedBookLanguage,
          draftLanguageOverride,
        );
        const isForeignDraft = effectiveDraftLanguage !== 'vi';
        const selectedForeignGender = draftTtsSettings.foreignGender || DEFAULT_FOREIGN_VOICE_GENDER;
        const selectedForeignOption = FOREIGN_VOICE_OPTIONS.find(
          (opt) => opt.gender === selectedForeignGender,
        ) || FOREIGN_VOICE_OPTIONS[0];
        const currentRole = draftTtsSettings.mode === 'dialogue'
          ? activeVoiceRole
          : 'singleVoice';
        const selectedVoiceId = isForeignDraft
          ? selectedForeignOption.voiceId
          : currentRole === 'singleVoice'
            ? draftTtsSettings.singleVoice
            : draftTtsSettings[currentRole];
        const selectedPreset = getTtsVoicePreset(draftTtsSettings.presetId);
        const suggestedPreset = suggestTtsVoicePreset(category);
        const dialogueVoices = [draftTtsSettings.narratorVoice, draftTtsSettings.character1Voice];
        const unavailableVoiceIds = draftTtsSettings.mode === 'dialogue'
          ? dialogueVoices.filter((voiceId, index) => dialogueVoices.indexOf(voiceId) !== index ||
              (currentRole === 'narratorVoice' && index !== 0) ||
              (currentRole === 'character1Voice' && index !== 1))
          : [];
        const filteredVoices = READER_TTS_VOICES.filter(
          (voice) => activeGenderTab === 'all' || voice.gender === activeGenderTab,
        );
        const isPreviewBusy = ttsPlayerStatus === 'loading' || ttsPlayerStatus === 'playing';
        const selectedVoice = READER_TTS_VOICES.find((voice) => voice.id === selectedVoiceId);
        const presetVoiceSummary = draftTtsSettings.mode === 'single'
          ? `${selectedVoice?.name || draftTtsSettings.singleVoice} (${selectedVoice?.gender === 'male' ? 'Nam' : 'Nữ'})${selectedVoice?.bestFor ? ` · ${selectedVoice.bestFor}` : ''}`
          : `Dẫn: ${draftTtsSettings.narratorVoice} · Nhân vật chính: ${draftTtsSettings.character1Voice}`;
        const palette = theme === 'dark'
          ? {
              panel: 'bg-[#1b1815] text-[#f0eae1]',
              surface: 'bg-[#1b1815]',
              raised: 'bg-[#24201c]',
              border: 'border-[#332c25]',
              muted: 'text-[#a39686]',
              text: 'text-[#f0eae1]',
              card: 'bg-[#24201c] border-[#332c25]',
              selected: 'bg-accent-soft border-accent text-accent',
              buttonMuted: 'text-[#c9bfb2]',
            }
          : theme === 'sepia'
            ? {
                panel: 'bg-[#f4ecd8] text-[#433422]',
                surface: 'bg-[#f4ecd8]',
                raised: 'bg-[#e9ddc3]',
                border: 'border-[#d2c2a3]',
                muted: 'text-[#79694f]',
                text: 'text-[#433422]',
                card: 'bg-[#fbf6e9] border-[#d2c2a3]',
                selected: 'bg-accent-soft border-accent text-[#433422]',
                buttonMuted: 'text-[#64543e]',
              }
            : {
                panel: 'bg-surface text-ink',
                surface: 'bg-surface',
                raised: 'bg-surface-muted',
                border: 'border-line',
                muted: 'text-ink-subtle',
                text: 'text-ink',
                card: 'bg-surface border-line',
                selected: 'bg-accent-soft border-accent text-accent',
                buttonMuted: 'text-ink-muted',
              };

        return (
          <div
            className="fixed inset-0 z-[120] flex items-end justify-center bg-black/60 p-0 backdrop-blur-xs animate-in fade-in duration-200 sm:items-center sm:p-4"
            onClick={closeTtsSettings}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="reader-tts-title"
              onClick={(event) => event.stopPropagation()}
              className={`flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border shadow-2xl sm:rounded-2xl ${palette.panel} ${palette.border}`}
              style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
            >
              <header className="flex shrink-0 items-center justify-between gap-3 border-b border-header-border bg-header-bg px-4 py-2 text-header-ink">
                <h2 id="reader-tts-title" className="min-w-0 text-sm font-extrabold">
                  AI đọc sách
                </h2>
                <button
                  type="button"
                  onClick={closeTtsSettings}
                  aria-label="Đóng cấu hình giọng đọc"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-header-muted hover:bg-surface-muted hover:text-header-ink"
                >
                  <X className="h-4 w-4" />
                </button>
              </header>

              <div className={`min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-3 py-2 ${palette.surface}`}>
                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className={`text-xs font-bold ${palette.text}`}>Ngôn ngữ</span>
                    <span className={`text-[10.5px] font-medium ${palette.muted}`}>
                      Gốc: {getLanguageDisplayLabel(detectedBookLanguage)}
                    </span>
                  </div>
                  <div className={`grid grid-cols-3 gap-1 rounded-xl p-1 ${palette.raised}`}>
                    {([
                      { value: 'auto' as const, label: 'Tự động' },
                      { value: 'vi' as const, label: 'Tiếng Việt' },
                      { value: 'foreign' as const, label: 'Ngoại ngữ' },
                    ]).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={draftLanguageOverride === opt.value}
                        onClick={() => {
                          updateDraftTtsSettings({ languageOverride: opt.value });
                          if (shouldTranslateForeignToVietnamese(detectedBookLanguageRef.current, opt.value)) {
                            void ensureTranslationProfileDraft(detectedBookLanguageRef.current);
                          }
                        }}
                        className={`min-h-9 rounded-lg px-2 text-xs font-bold transition ${
                          draftLanguageOverride === opt.value
                            ? 'bg-accent text-white shadow-sm'
                            : palette.buttonMuted
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2 ${palette.card}`}>
                  <div className="min-w-0 flex-1">
                    <div className={`text-xs font-bold ${palette.text}`}>Tắt đèn tự động</div>
                    <p className={`text-[10.5px] leading-snug ${palette.muted}`}>
                      {shouldTranslateForeignToVietnamese(detectedBookLanguage, draftLanguageOverride)
                        ? 'Giữ sáng khi đang dịch'
                        : 'Tối màn hình sau 15s không chạm'}
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={draftTtsSettings.autoLightsOut !== false}
                    aria-label="Tắt đèn tự động"
                    onClick={() =>
                      updateDraftTtsSettings({
                        autoLightsOut: draftTtsSettings.autoLightsOut === false,
                      })
                    }
                    className={`relative inline-flex h-7 w-12 shrink-0 touch-manipulation items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      draftTtsSettings.autoLightsOut !== false
                        ? 'border-accent bg-accent'
                        : theme === 'dark'
                          ? 'border-[#4a4138] bg-[#332c25]'
                          : 'border-line-strong bg-surface-muted'
                    }`}
                  >
                    <span
                      className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                        draftTtsSettings.autoLightsOut !== false ? 'translate-x-6' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>

                <div className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2 ${palette.card}`}>
                  <div className={`min-w-0 flex-1 text-xs font-bold ${palette.text}`}>Nhạc nền</div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={draftTtsSettings.ambientBedEnabled === true}
                    aria-label="Nhạc nền"
                    onClick={() =>
                      updateDraftTtsSettings({
                        ambientBedEnabled: draftTtsSettings.ambientBedEnabled !== true,
                      })
                    }
                    className={`relative inline-flex h-7 w-12 shrink-0 touch-manipulation items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      draftTtsSettings.ambientBedEnabled === true
                        ? 'border-accent bg-accent'
                        : theme === 'dark'
                          ? 'border-[#4a4138] bg-[#332c25]'
                          : 'border-line-strong bg-surface-muted'
                    }`}
                  >
                    <span
                      className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                        draftTtsSettings.ambientBedEnabled === true ? 'translate-x-6' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                </div>

                {draftTtsSettings.ambientBedEnabled === true && (() => {
                  const useLocalFolder = draftTtsSettings.ambientMusicSource === 'local_folder';
                  const draftAmbientVolumePercent = normalizeAmbientVolumePercent(
                    draftTtsSettings.ambientVolumePercent,
                  );
                  const hasConfiguredFolder = isNativeBackgroundAudio
                    ? Boolean(draftTtsSettings.ambientMusicFolderUri)
                    : localMusicFilesRef.current.length > 0;
                  const folderLabel = formatLocalMusicFolderLabel(
                    draftTtsSettings.ambientMusicFolderName,
                    hasConfiguredFolder ? ambientLocalTrackCount : undefined,
                  );

                  return (
                    <div className={`space-y-2 rounded-xl border px-3 py-2 ${palette.card}`}>
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <div className={`flex items-center gap-1.5 text-xs font-bold ${palette.text}`}>
                            <Volume2 className="h-3.5 w-3.5 shrink-0 text-accent" />
                            <span>Âm lượng</span>
                          </div>
                          <div className="flex items-center gap-2">
                            {draftAmbientVolumePercent !== DEFAULT_AMBIENT_VOLUME_PERCENT && (
                              <button
                                type="button"
                                onClick={() =>
                                  updateDraftTtsSettings({
                                    ambientVolumePercent: DEFAULT_AMBIENT_VOLUME_PERCENT,
                                  })
                                }
                                className="rounded px-1.5 py-0.5 text-[10px] font-bold text-accent hover:bg-accent/10"
                              >
                                Mặc định
                              </button>
                            )}
                            <span className={`min-w-[38px] text-right text-xs font-bold tabular-nums ${palette.text}`}>
                              {draftAmbientVolumePercent}%
                            </span>
                          </div>
                        </div>
                        <input
                          type="range"
                          min={MIN_AMBIENT_VOLUME_PERCENT}
                          max={MAX_AMBIENT_VOLUME_PERCENT}
                          step={5}
                          value={draftAmbientVolumePercent}
                          aria-label="Âm lượng nhạc nền"
                          onChange={(event) =>
                            updateDraftTtsSettings({
                              ambientVolumePercent: normalizeAmbientVolumePercent(Number(event.target.value)),
                            })
                          }
                          className="h-7 w-full touch-none cursor-pointer accent-[var(--accent)]"
                        />
                      </div>

                      <div className={`flex items-center justify-between gap-3 border-t pt-2 ${palette.border}`}>
                        <div className={`min-w-0 flex-1 text-xs font-bold ${palette.text}`}>
                          Thư mục riêng
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={useLocalFolder}
                          aria-label="Nhạc từ thư mục"
                          onClick={() => {
                            setAmbientMusicNotice(null);
                            updateDraftTtsSettings({
                              ambientMusicSource: useLocalFolder ? 'synth' : 'local_folder',
                            });
                          }}
                          className={`relative inline-flex h-7 w-12 shrink-0 touch-manipulation items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                            useLocalFolder
                              ? 'border-accent bg-accent'
                              : theme === 'dark'
                                ? 'border-[#4a4138] bg-[#332c25]'
                                : 'border-line-strong bg-surface-muted'
                          }`}
                        >
                          <span
                            className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                              useLocalFolder ? 'translate-x-6' : 'translate-x-0.5'
                            }`}
                          />
                        </button>
                      </div>

                      {useLocalFolder && (
                        <>
                          <input
                            ref={ambientFolderInputRef}
                            type="file"
                            multiple
                            accept={LOCAL_AUDIO_ACCEPT_ATTR}
                            className="hidden"
                            onChange={handleWebAmbientFolderChange}
                            {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
                          />
                          <button
                            type="button"
                            disabled={isPickingAmbientFolder}
                            onClick={() => void handlePickAmbientMusicFolder()}
                            className={`flex min-h-[40px] w-full touch-manipulation items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors disabled:opacity-60 ${palette.raised} ${palette.border}`}
                          >
                            {isPickingAmbientFolder ? (
                              <LoaderCircle className="h-4 w-4 shrink-0 animate-spin text-accent" />
                            ) : (
                              <FolderOpen className="h-4 w-4 shrink-0 text-accent" />
                            )}
                            <span className={`min-w-0 flex-1 truncate text-xs font-medium ${hasConfiguredFolder ? palette.text : palette.muted}`}>
                              {folderLabel}
                            </span>
                            <span className="shrink-0 text-[11px] font-bold text-accent">
                              {hasConfiguredFolder ? 'Đổi' : 'Chọn'}
                            </span>
                          </button>

                          {ambientMusicNotice && ambientMusicNotice.tone === 'warn' && (
                            <p className={`text-[11px] ${theme === 'dark' ? 'text-amber-300' : 'text-amber-800'}`}>
                              {ambientMusicNotice.text}
                            </p>
                          )}
                        </>
                      )}
                    </div>
                  );
                })()}

                {shouldTranslateForeignToVietnamese(detectedBookLanguage, draftLanguageOverride) && (() => {
                  const activeProfile =
                    translationProfile && translationProfile.sourceLanguage === detectedBookLanguage
                      ? translationProfile
                      : buildDefaultTranslationProfile({
                          bookId: resolvedBookId,
                          sourceLanguage: detectedBookLanguage,
                          category,
                        });
                  const summaryLine = `${getLanguageDisplayLabel(detectedBookLanguage)} → Việt · ${formatProfileSummaryLine(activeProfile)}`;
                  return (
                    <div className={`border-t pt-2.5 ${palette.border}`}>
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className={`text-xs font-bold ${palette.text}`}>Dịch sang tiếng Việt</div>
                          <p className={`mt-0.5 truncate text-[10.5px] ${palette.muted}`}>
                            {isAnalyzingTranslationProfile ? 'Đang nhận diện văn phong…' : summaryLine}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            if (!translationEditorOpen) {
                              syncTranslationDraftFields(activeProfile);
                            }
                            setTranslationEditorOpen((open) => !open);
                          }}
                          className={`inline-flex min-h-[38px] shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 text-xs font-semibold transition ${palette.raised} ${palette.text} hover:opacity-90`}
                        >
                          <span>{translationEditorOpen ? 'Thu gọn' : 'Văn phong'}</span>
                          {translationEditorOpen ? (
                            <ChevronUp className="h-4 w-4 shrink-0" />
                          ) : (
                            <ChevronDown className="h-4 w-4 shrink-0" />
                          )}
                        </button>
                      </div>

                      {translationEditorOpen && (
                        <div className={`mt-2 space-y-2 rounded-xl p-2.5 ${palette.raised}`}>
                          <label className="block">
                            <span className={`mb-1 block text-[11px] font-semibold ${palette.muted}`}>
                              Thể loại
                            </span>
                            <select
                              value={translationDraftGenre}
                              onChange={(e) => setTranslationDraftGenre(e.target.value as EpubGenreId)}
                              className={`min-h-[40px] w-full rounded-lg border px-2.5 text-xs font-medium outline-none focus:border-accent ${palette.card} ${palette.text}`}
                            >
                              {TTS_TRANSLATION_GENRES.map((genre) => (
                                <option key={genre.id} value={genre.id}>
                                  {genre.label}
                                </option>
                              ))}
                            </select>
                          </label>

                          <label className="block">
                            <span className={`mb-1 block text-[11px] font-semibold ${palette.muted}`}>
                              Xưng hô &amp; thuật ngữ
                            </span>
                            <textarea
                              rows={2}
                              value={translationDraftPronouns}
                              onChange={(e) => setTranslationDraftPronouns(e.target.value)}
                              placeholder="VD: Kể chuyện: tôi; giữ nguyên tên riêng…"
                              className={`w-full rounded-lg border px-2.5 py-1.5 text-xs leading-relaxed outline-none focus:border-accent ${palette.card} ${palette.text}`}
                            />
                          </label>

                          <label className="block">
                            <span className={`mb-1 block text-[11px] font-semibold ${palette.muted}`}>
                              Ghi chú
                            </span>
                            <textarea
                              rows={2}
                              value={translationDraftNotes}
                              onChange={(e) => setTranslationDraftNotes(e.target.value)}
                              placeholder="VD: Câu ngắn, văn phong cổ điển…"
                              className={`w-full rounded-lg border px-2.5 py-1.5 text-xs leading-relaxed outline-none focus:border-accent ${palette.card} ${palette.text}`}
                            />
                          </label>

                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              disabled={isAnalyzingTranslationProfile}
                              onClick={() => void handleReanalyzeTranslationProfile()}
                              className={`inline-flex min-h-[38px] items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-xs font-semibold transition disabled:opacity-60 ${palette.card} ${palette.text}`}
                            >
                              {isAnalyzingTranslationProfile ? (
                                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <RotateCcw className="h-3.5 w-3.5" />
                              )}
                              <span>Phân tích lại</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleSaveTranslationProfile()}
                              className="inline-flex min-h-[38px] items-center justify-center whitespace-nowrap rounded-lg bg-accent px-4 text-xs font-bold text-white transition hover:bg-accent-hover"
                            >
                              Lưu
                            </button>
                          </div>

                          {translationProfileError && (
                            <p className="text-[11px] font-medium text-rose-500">
                              {translationProfileError}
                            </p>
                          )}
                          {translationProfileMessage && (
                            <p className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                              <Check className="h-3.5 w-3.5 shrink-0" />
                              <span>{translationProfileMessage}</span>
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {isForeignDraft ? (
                  <div className="space-y-2 pb-10">
                    <p className={`text-[11px] leading-snug ${palette.muted}`}>
                      Giọng đọc tự nhiên theo ngôn ngữ gốc ({getLanguageDisplayLabel(effectiveDraftLanguage)}).
                    </p>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {FOREIGN_VOICE_OPTIONS.map((option) => {
                        const active = option.gender === selectedForeignGender;
                        const badgeColor = option.gender === 'male'
                          ? theme === 'dark' ? 'bg-blue-950 text-blue-200 border-blue-800' : 'bg-blue-50 text-blue-700 border-blue-200'
                          : theme === 'dark' ? 'bg-pink-950 text-pink-200 border-pink-800' : 'bg-pink-50 text-pink-700 border-pink-200';
                        return (
                          <button
                            key={option.gender}
                            type="button"
                            aria-pressed={active}
                            onClick={() => updateDraftTtsSettings({ foreignGender: option.gender })}
                            className={`flex min-h-[60px] flex-col justify-center rounded-xl border px-3 py-2.5 text-left transition ${
                              active ? palette.selected : `${palette.card} hover:border-accent/60`
                            }`}
                          >
                            <span className="flex items-center justify-between gap-2">
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span className="truncate text-xs font-extrabold">{option.label}</span>
                                <span className={`shrink-0 rounded-full border px-1.5 py-0 text-[9px] font-bold leading-4 ${badgeColor}`}>
                                  {option.voiceId}
                                </span>
                              </span>
                              {active && <Check className="h-4 w-4 shrink-0 text-accent" />}
                            </span>
                            <span className={`mt-1 block text-[11px] leading-snug ${palette.muted}`}>
                              {option.description}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <>
                    <div className={`grid grid-cols-2 gap-1 rounded-xl p-1 ${palette.raised}`}>
                      {([
                        { value: 'single' as const, label: 'Độc thoại' },
                        { value: 'dialogue' as const, label: 'Hội thoại' },
                      ]).map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          aria-pressed={draftTtsSettings.mode === option.value}
                          onClick={() => updateDraftTtsSettings({ mode: option.value })}
                          className={`min-h-9 rounded-lg px-2 text-xs font-bold transition ${
                            draftTtsSettings.mode === option.value
                              ? 'bg-accent text-white shadow-sm'
                              : palette.buttonMuted
                          }`}
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {TTS_VOICE_PRESETS.map((preset) => {
                        const active = preset.id === draftTtsSettings.presetId;
                        const isSuggested = suggestedPreset?.id === preset.id;
                        const shortLabel = PRESET_SHORT_LABELS[preset.id] || preset.name;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            aria-pressed={active}
                            aria-label={`Áp dụng preset ${preset.name}${isSuggested ? ', gợi ý theo thể loại sách' : ''}`}
                            onClick={() => {
                              stopVoicePreview('Đã dừng nghe thử để áp dụng preset.');
                              setManualVoiceLocked(false);
                              setActiveGenderTab('all');
                              setDraftTtsSettings((current) => applyReaderVoicePreset(current, preset.id, true));
                            }}
                            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-bold transition ${
                              active ? palette.selected : `${palette.card} hover:border-accent/60`
                            }`}
                          >
                            <span>{shortLabel}</span>
                            {isSuggested && (
                              <span className="text-[9px] font-extrabold text-amber-500" title="Gợi ý theo thể loại">
                                ★
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {draftTtsSettings.mode === 'dialogue' && (
                      <div className={`grid grid-cols-2 gap-1 rounded-xl p-1 ${palette.raised}`}>
                        {([
                          {
                            key: 'narratorVoice' as const,
                            label: 'Dẫn chuyện',
                            voiceId: draftTtsSettings.narratorVoice,
                          },
                          {
                            key: 'character1Voice' as const,
                            label: 'Nhân vật chính',
                            voiceId: draftTtsSettings.character1Voice,
                          },
                        ]).map((role) => {
                          const roleVoice = READER_TTS_VOICES.find((voice) => voice.id === role.voiceId);
                          const active = activeVoiceRole === role.key;
                          return (
                            <button
                              key={role.key}
                              type="button"
                              aria-pressed={active}
                              onClick={() => {
                                stopVoicePreview('Đã dừng nghe thử.');
                                setActiveVoiceRole(role.key);
                              }}
                              className={`flex min-h-9 flex-col items-center justify-center rounded-lg px-1 py-1 text-center transition ${
                                active ? 'bg-accent text-white shadow-xs' : palette.buttonMuted
                              }`}
                            >
                              <span className="text-[10px] font-bold">{role.label}</span>
                              <span className={`max-w-full truncate text-[9px] ${active ? 'text-white/80' : palette.muted}`}>
                                {roleVoice?.name || role.voiceId}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div>
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className={`truncate text-xs font-bold ${palette.text}`}>
                          {draftTtsSettings.mode === 'dialogue'
                            ? activeVoiceRole === 'narratorVoice'
                              ? 'Giọng dẫn chuyện'
                              : 'Giọng nhân vật chính'
                            : 'Giọng đọc'}
                        </span>
                        <div className={`flex shrink-0 gap-0.5 rounded-lg p-0.5 ${palette.raised}`}>
                          {([
                            { id: 'all' as const, label: 'Tất cả' },
                            { id: 'male' as const, label: 'Nam' },
                            { id: 'female' as const, label: 'Nữ' },
                          ]).map((filter) => (
                            <button
                              key={filter.id}
                              type="button"
                              aria-pressed={activeGenderTab === filter.id}
                              onClick={() => {
                                setActiveGenderTab(filter.id);
                                if (filter.id !== 'all') {
                                  applyGenderPresetVoice(filter.id);
                                }
                              }}
                              className={`min-h-7 rounded-md px-2 text-[11px] font-bold transition ${
                                activeGenderTab === filter.id
                                  ? 'bg-accent text-white shadow-xs'
                                  : palette.buttonMuted
                              }`}
                            >
                              {filter.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5 pb-16">
                        {filteredVoices.map((voice) => {
                          const active = voice.id === selectedVoiceId;
                          const isMale = voice.gender === 'male';
                          const voiceColor = isMale
                            ? theme === 'dark' ? 'bg-blue-950 text-blue-200 border-blue-800' : 'bg-blue-50 text-blue-700 border-blue-200'
                            : theme === 'dark' ? 'bg-pink-950 text-pink-200 border-pink-800' : 'bg-pink-50 text-pink-700 border-pink-200';
                          const unavailable = unavailableVoiceIds.includes(voice.id) && voice.id !== selectedVoiceId;
                          return (
                            <button
                              key={voice.id}
                              type="button"
                              aria-pressed={active}
                              disabled={unavailable}
                              onClick={() => updateDraftTtsSettings(
                                currentRole === 'singleVoice'
                                  ? { singleVoice: voice.id }
                                  : currentRole === 'character1Voice'
                                    ? { character1Voice: voice.id, characterVoice: voice.id }
                                    : { [currentRole]: voice.id },
                              )}
                              className={`flex flex-col justify-center rounded-xl border px-2.5 py-1.5 text-left transition disabled:cursor-not-allowed disabled:opacity-45 ${
                                active ? palette.selected : `${palette.card} hover:border-accent/60`
                              }`}
                            >
                              <span className="flex items-center justify-between gap-1">
                                <span className="flex min-w-0 items-center gap-1">
                                  <span className="truncate text-xs font-extrabold">{voice.name}</span>
                                  <span className={`shrink-0 rounded-full border px-1.5 py-0 text-[9px] font-bold leading-4 ${voiceColor}`}>
                                    {isMale ? 'Nam' : 'Nữ'}
                                  </span>
                                </span>
                                {active && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
                              </span>
                              <span className={`mt-0.5 block truncate text-[10px] leading-tight ${palette.muted}`}>
                                {voice.tone}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </>
                )}
              </div>

              <footer className={`shrink-0 border-t px-3 pt-2 ${palette.border} ${palette.surface}`}>
                <p className={`mb-1.5 truncate text-[11px] ${palette.muted}`}>
                  {isForeignDraft ? (
                    <>
                      <span className={`font-bold ${palette.text}`}>{getLanguageDisplayLabel(effectiveDraftLanguage)}</span> · {selectedForeignOption.label} ({selectedForeignOption.voiceId})
                    </>
                  ) : (
                    <>
                      <span className={`font-bold ${palette.text}`}>{PRESET_SHORT_LABELS[selectedPreset.id] || selectedPreset.name}</span> · {presetVoiceSummary}
                    </>
                  )}
                </p>
                {ttsPlayerMessage && (
                  <p
                    role="status"
                    aria-live="polite"
                    className={`mb-1.5 line-clamp-1 text-[10px] ${
                      ttsPlayerStatus === 'error' ? 'text-rose-600' : palette.muted
                    }`}
                  >
                    {ttsPlayerMessage}
                  </p>
                )}
                <div className="flex gap-2 pb-2">
                  <button
                    type="button"
                    onClick={() => void startVoicePreview(selectedVoiceId, draftTtsSettings)}
                    className={`flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 text-xs font-bold ${
                      isPreviewBusy
                        ? 'border-amber-300 bg-amber-50 text-amber-800'
                        : 'border-accent/35 bg-accent-soft text-accent'
                    }`}
                  >
                    {ttsPlayerStatus === 'loading' ? (
                      <><LoaderCircle className="h-4 w-4 animate-spin" /><span>Dừng thử</span></>
                    ) : ttsPlayerStatus === 'playing' ? (
                      <><Pause className="h-4 w-4 fill-current" /><span>Dừng thử</span></>
                    ) : (
                      <><Play className="h-4 w-4 fill-current" /><span>Nghe thử</span></>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={saveDraftTtsSettings}
                    className="flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-3 text-xs font-bold text-white hover:bg-accent-hover"
                  >
                    <Check className="h-4 w-4" />
                    <span>Lưu</span>
                  </button>
                </div>
              </footer>
            </section>
          </div>
        );
      })()}
      {audioBookSheetOpen && (
        <AudioBookDownloadSheet
          theme={theme}
          safeTitle={safeTitle}
          format={format === 'pdf' ? 'pdf' : format === 'epub' ? 'epub' : 'unknown'}
          ttsSettings={ttsSettings}
          getEffectiveTtsSettings={getEffectiveTtsSettings}
          audioBookManifest={audioBookManifest}
          audioBookAvailability={audioBookAvailability}
          audioBookCompressionMode={audioBookCompressionMode}
          setAudioBookCompressionMode={setAudioBookCompressionMode}
          audioBookDownload={audioBookDownload}
          audioBookPreview={audioBookPreview}
          audioBookRangeSummary={audioBookRangeSummary}
          isPartialRangeMode={isPartialRangeMode}
          isRangeComplete={isRangeComplete}
          displayTotalChunks={displayTotalChunks}
          displayCompletedChunks={displayCompletedChunks}
          effectiveDisplayCompleted={effectiveDisplayCompleted}
          effectiveDisplayTotal={effectiveDisplayTotal}
          displayPercent={displayPercent}
          activeAudioBookChunk={activeAudioBookChunk}
          etaLabel={etaLabel}
          isDownloadingAudioBook={isDownloadingAudioBook}
          isPausingAudioBook={isPausingAudioBook}
          isOfflineManifestCompatible={isOfflineManifestCompatible}
          downloadPrioritizeCurrent={downloadPrioritizeCurrent}
          setDownloadPrioritizeCurrent={setDownloadPrioritizeCurrent}
          currentOfflineChunkIndex={offlineChunkIndexRef.current}
          isRemoteAudioBookPendingSync={isRemoteAudioBookPendingSync}
          remoteAudioBookUpdatedBy={initialBookProgress?.audioBookUpdatedBy}
          remoteAudioBookRecheckHint={remoteAudioBookRecheckHint}
          isRecheckingRemoteAudioBook={isRecheckingRemoteAudioBook}
          remoteAudioBookOverwriteConfirm={remoteAudioBookOverwriteConfirm}
          setRemoteAudioBookOverwriteConfirm={setRemoteAudioBookOverwriteConfirm}
          audioBookDeleteConfirm={audioBookDeleteConfirm}
          setAudioBookDeleteConfirm={setAudioBookDeleteConfirm}
          isTtsCurrentlyPlaying={ttsPlayerStatusRef.current === 'playing'}
          closeAudioBookSheet={closeAudioBookSheet}
          openTtsSettings={openTtsSettings}
          onTtsPrefsChanged={onTtsPrefsChanged}
          skipPaused400ChunkInSheet={skipPaused400ChunkInSheet}
          startAudioBookDownload={startAudioBookDownload}
          pauseAudioBookDownload={pauseAudioBookDownload}
          handleDeleteAudioBook={handleDeleteAudioBook}
          recheckRemoteAudioBook={recheckRemoteAudioBook}
          startReadingAloud={startReadingAloud}
        />
      )}
      {sleepTimerModalOpen && (() => {
        const modalPalette = theme === 'dark'
          ? {
              panel: 'bg-[#1b1815] text-[#f0eae1]',
              surface: 'bg-[#1b1815]',
              raised: 'bg-[#24201c] border-[#332c25]',
              border: 'border-[#332c25]',
              muted: 'text-[#a39686]',
              chipBg: 'bg-[#24201c]',
              chipActive: 'bg-accent text-white font-bold',
              chipIdle: 'text-[#c9bfb2] hover:bg-white/10',
            }
          : theme === 'sepia'
            ? {
                panel: 'bg-[#f4ecd8] text-[#433422]',
                surface: 'bg-[#f4ecd8]',
                raised: 'bg-[#ebe1c8]/85 border-[#d2c2a3]',
                border: 'border-[#ddd0b4]',
                muted: 'text-[#79694f]',
                chipBg: 'bg-[#e6dac0]',
                chipActive: 'bg-accent text-white font-bold',
                chipIdle: 'text-[#5b4b36] hover:bg-white/40',
              }
            : {
                panel: 'bg-surface text-ink',
                surface: 'bg-surface',
                raised: 'bg-surface-muted border-line',
                border: 'border-line',
                muted: 'text-ink-subtle',
                chipBg: 'bg-surface-muted',
                chipActive: 'bg-accent text-white font-bold',
                chipIdle: 'text-ink-muted hover:bg-surface',
              };

        const PRESET_MINUTES = [15, 30, 45, 60, 90];

        return (
          <div
            className="fixed inset-0 z-[125] flex items-end justify-center bg-slate-950/60 p-0 backdrop-blur-xs animate-in fade-in duration-200 sm:items-center sm:p-4"
            onClick={() => setSleepTimerModalOpen(false)}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="sleep-timer-title"
              onClick={(event) => event.stopPropagation()}
              className={`flex max-h-[92dvh] w-full max-w-sm flex-col overflow-hidden rounded-t-3xl border shadow-2xl sm:rounded-2xl ${modalPalette.panel} ${modalPalette.border}`}
              style={{ paddingBottom: 'calc(var(--sab) + 0.75rem)' }}
            >
              <header className={`flex items-center justify-between border-b px-4 py-3.5 ${modalPalette.border}`}>
                <div className="flex items-center gap-2">
                  <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-soft text-accent">
                    <Timer className="h-4 w-4" />
                  </div>
                  <div>
                    <h3 id="sleep-timer-title" className="text-sm font-bold">
                      Hẹn giờ tắt
                    </h3>
                    <p className={`text-[11px] ${modalPalette.muted}`}>
                      {sleepTimerState.isActive ? 'Đang đếm ngược' : 'Dừng phát & thoát app'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSleepTimerModalOpen(false)}
                  aria-label="Đóng"
                  className={`flex h-8 w-8 items-center justify-center rounded-lg transition ${modalPalette.chipIdle}`}
                >
                  <X className="h-4 w-4" />
                </button>
              </header>

              <div className="p-4 space-y-4">
                {sleepTimerState.isActive ? (
                  <div className="space-y-4">
                    <div className={`flex flex-col items-center justify-center rounded-2xl border p-5 text-center ${modalPalette.raised}`}>
                      <span className="text-xs font-semibold text-accent uppercase tracking-wider">
                        Còn lại
                      </span>
                      <span className="mt-1 text-3xl font-extrabold tabular-nums text-accent">
                        {formatSleepTimerRemaining(sleepTimerState.remainingSeconds)}
                      </span>
                      <p className={`mt-2 text-xs ${modalPalette.muted}`}>
                        Hết giờ sẽ lưu vị trí, dừng và thoát app.
                      </p>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => extendSleepTimer(15)}
                        className={`flex h-10 items-center justify-center rounded-xl border font-bold text-xs transition ${modalPalette.raised} hover:border-accent/40`}
                      >
                        +15 phút
                      </button>
                      <button
                        type="button"
                        onClick={() => extendSleepTimer(30)}
                        className={`flex h-10 items-center justify-center rounded-xl border font-bold text-xs transition ${modalPalette.raised} hover:border-accent/40`}
                      >
                        +30 phút
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        cancelSleepTimer();
                      }}
                      className="flex h-11 w-full items-center justify-center gap-1.5 rounded-xl border border-rose-300 bg-rose-50 text-xs font-bold text-rose-700 transition hover:bg-rose-100 dark:border-rose-800/60 dark:bg-rose-950/40 dark:text-rose-300"
                    >
                      Tắt hẹn giờ
                    </button>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div>
                      <label className={`block text-xs font-semibold mb-2 ${modalPalette.muted}`}>
                        Chọn nhanh
                      </label>
                      <div className="grid grid-cols-5 gap-1.5">
                        {PRESET_MINUTES.map((m) => {
                          const isSelected = sleepTimerMinutes === m;
                          return (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setSleepTimerMinutes(m)}
                              className={`flex h-9 items-center justify-center rounded-xl text-xs font-bold transition ${
                                isSelected
                                  ? modalPalette.chipActive
                                  : `${modalPalette.chipBg} ${modalPalette.chipIdle}`
                              }`}
                            >
                              {m}p
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div>
                      <label className={`block text-xs font-semibold mb-2 ${modalPalette.muted}`}>
                        Tùy chỉnh
                      </label>
                      <div className={`flex items-center justify-between rounded-xl border p-1.5 ${modalPalette.raised}`}>
                        <button
                          type="button"
                          onClick={() => setSleepTimerMinutes((curr) => Math.max(5, curr - 5))}
                          aria-label="Giảm 5 phút"
                          className={`flex h-9 w-10 items-center justify-center rounded-lg font-bold text-base transition ${modalPalette.chipIdle}`}
                        >
                          -
                        </button>
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            min="1"
                            max="720"
                            value={sleepTimerMinutes}
                            onChange={(e) => {
                              const val = parseInt(e.target.value, 10);
                              if (!isNaN(val)) {
                                setSleepTimerMinutes(Math.max(1, Math.min(720, val)));
                              }
                            }}
                            className="w-16 bg-transparent text-center text-lg font-extrabold tabular-nums outline-hidden focus:ring-0"
                          />
                          <span className={`text-xs font-semibold ${modalPalette.muted}`}>phút</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setSleepTimerMinutes((curr) => Math.min(720, curr + 5))}
                          aria-label="Tăng 5 phút"
                          className={`flex h-9 w-10 items-center justify-center rounded-lg font-bold text-base transition ${modalPalette.chipIdle}`}
                        >
                          +
                        </button>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        startSleepTimer(sleepTimerMinutes, () => {
                          void handleSleepTimerExpireRef.current?.();
                        });
                        setSleepTimerModalOpen(false);
                      }}
                      className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-accent text-xs font-bold text-white shadow-sm transition hover:bg-accent-hover active:scale-[0.99]"
                    >
                      <Timer className="h-4 w-4" />
                      <span>Hẹn tắt ({sleepTimerMinutes} phút)</span>
                    </button>
                  </div>
                )}
              </div>
            </section>
          </div>
        );
      })()}
      {screenDimmed &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="button"
            tabIndex={0}
            aria-label="Chạm vào màn hình để bật lại đèn"
            onClick={() => setScreenDimmed(false)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                setScreenDimmed(false);
              }
            }}
            className="fixed inset-0 z-[9999] flex cursor-pointer touch-manipulation select-none flex-col items-center justify-center gap-2 bg-[#000000] text-white/15"
          >
            <Lightbulb className="h-6 w-6" />
            <span className="text-xs font-medium">Chạm để bật đèn</span>
            {isDownloadingAudioBook && (
              <span className="text-[11px] text-white/15 tabular-nums">
                Đang tải AudioBook · {displayPercent}%
              </span>
            )}
          </div>,
          document.body,
        )}
    </section>
  );
};
