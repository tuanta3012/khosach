import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export interface PickedEbookFolder {
  cancelled?: boolean;
  uri?: string;
  folderName?: string;
  reused?: boolean;
}

export interface EbookFolderContents {
  folderName: string;
  files: string[];
  modifiedAt: Record<string, number>;
}

export interface EpubMetadata {
  title?: string;
  author?: string;
  publisher?: string;
  category?: string;
  summary?: string;
  coverUrl?: string;
}

export interface EpubMetadataReadResult {
  relativePath: string;
  metadata?: EpubMetadata;
  modifiedAt?: number;
  error?: string;
  warning?: string;
}

export interface EbookFolderScanProgress {
  scannedItems: number;
  ebookCount: number;
}

export interface EbookMetadataReadProgress {
  processed: number;
  total: number;
}

export interface CachedEbookFile {
  fileName: string;
  cacheUri?: string;
  sizeBytes?: number;
  lastModified?: number;
}

export interface AudioBookFileReadResult {
  exists: boolean;
  content?: string;
  mimeType?: string;
}

export interface AudioBookPackageFile {
  fileName: string;
  sizeBytes: number;
}

export interface AudioBookPackageScan {
  bookDir: string;
  manifestContent?: string;
  files: AudioBookPackageFile[];
}

export interface AudioBookCompressionResult {
  compressed: boolean;
  base64?: string;
  mimeType?: string;
  extension?: string;
  durationMs?: number;
  sampleRate?: number;
  channels?: number;
  bitrateKbps?: number;
  reason?: string;
}

export interface EbookDeleteFailure {
  relativePath: string;
  error: string;
}

export interface EbookDeleteResult {
  deletedPaths: string[];
  failures: EbookDeleteFailure[];
}

export interface EbookFolderPickerPlugin {
  pickFolder(): Promise<PickedEbookFolder>;
  ensureDefaultEbooksFolder(): Promise<PickedEbookFolder>;
  listEbooks(options: { uri: string }): Promise<EbookFolderContents>;
  listAudioFiles(options: { uri: string }): Promise<{ folderName: string; count: number; files: Array<{ name: string; uri: string }> }>;
  readEpubMetadata(options: { uri: string; relativePaths: string[] }): Promise<{ items: EpubMetadataReadResult[] }>;
  writeEpubMetadata(options: {
    uri: string;
    relativePath: string;
    title: string;
    author: string;
    publisher: string;
    category: string;
    summary: string;
    coverUrl: string;
    updateCover?: boolean;
  }): Promise<{ modifiedAt: number; written: boolean }>;
  readLibraryMetadata(options: { uri: string; fileName?: string }): Promise<{ exists: boolean; content?: string }>;
  writeLibraryMetadata(options: { uri: string; content: string; fileName?: string }): Promise<void>;
  listLibraryMetadataFiles(options: { uri: string }): Promise<{ files: string[] }>;
  deleteLibraryFile(options: { uri: string; fileName: string }): Promise<{ deleted: boolean }>;
  getDeviceIdentity(): Promise<{ deviceName: string; shortDeviceId: string }>;
  readAudioBookFile(options: {
    uri: string;
    bookDir: string;
    fileName: string;
    encoding?: 'utf8' | 'base64';
  }): Promise<AudioBookFileReadResult>;
  scanAudioBookPackages(options: {
    uri: string;
    bookDirs?: string[];
    scanAll?: boolean;
  }): Promise<{ packages: AudioBookPackageScan[] }>;
  writeAudioBookFile(options: {
    uri: string;
    bookDir: string;
    fileName: string;
    content: string;
    encoding?: 'utf8' | 'base64';
    mimeType?: string;
  }): Promise<{ written: boolean; sizeBytes: number }>;
  writeAudioBookFiles(options: {
    uri: string;
    bookDir: string;
    files: Array<{
      fileName: string;
      content: string;
      encoding?: 'utf8' | 'base64';
      mimeType?: string;
    }>;
  }): Promise<{ written: number; totalBytes: number }>;
  deleteAudioBookFile(options: {
    uri: string;
    bookDir: string;
    fileName: string;
  }): Promise<{ deleted: boolean }>;
  deleteAudioBookPackage(options: { uri: string; bookDir: string }): Promise<{ deleted: boolean }>;
  compressAudioToM4a(options: {
    requestId?: string;
    base64: string;
    mimeType?: string;
    sampleRate?: number;
    channels?: number;
    bitrateKbps?: number;
  }): Promise<AudioBookCompressionResult>;
  compressAudioToOpus(options: {
    requestId?: string;
    base64: string;
    mimeType?: string;
    sampleRate?: number;
    channels?: number;
    bitrateKbps?: number;
  }): Promise<AudioBookCompressionResult>;
  synthesizeEdgeTts(options: {
    requestId?: string;
    ssml: string;
    turns?: EdgeTtsTurnPayload[];
  }): Promise<EdgeTtsSynthesizeResult>;
  deleteEbook(options: { uri: string; relativePath: string }): Promise<void>;
  deleteEbooks(options: { uri: string; relativePaths: string[] }): Promise<EbookDeleteResult>;
  cacheEbook(options: { uri: string; relativePath: string }): Promise<CachedEbookFile>;
  deleteCachedEbook(options: { fileName: string }): Promise<void>;
  downloadEbookToFolder(options: DownloadEbookToFolderOptions): Promise<DownloadEbookToFolderResult>;
  cancelDownload(options: { requestId: string }): Promise<void>;
  cancelAudioCompression(options: { requestId: string }): Promise<void>;
  addListener(
    eventName: 'scanProgress',
    listenerFunc: (progress: EbookFolderScanProgress) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'metadataReadProgress',
    listenerFunc: (progress: EbookMetadataReadProgress) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'ebookDownloadProgress',
    listenerFunc: (progress: EbookDownloadProgressEvent) => void
  ): Promise<PluginListenerHandle>;
}

export interface DownloadEbookToFolderOptions {
  uri: string;
  downloadUrl: string;
  fileName: string;
  expectedFormat: 'epub' | 'pdf';
  requestId?: string;
  cookieHeader?: string;
  headers?: Record<string, string>;
}

export interface DownloadEbookToFolderResult {
  saved: boolean;
  relativePath: string;
  fileName: string;
  sizeBytes: number;
  modifiedAt?: number;
}

export interface EbookDownloadProgressEvent {
  requestId: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  saving?: boolean;
}

export interface BackgroundReaderPlaybackProgress {
  playbackId: string;
  currentTime: number;
  duration: number;
  durationFinal?: boolean;
  queueSessionId?: string;
  chunkIndex?: number;
  subtitle?: string;
  state?: 'idle' | 'loading' | 'playing' | 'paused';
}

export interface BackgroundReaderPlaybackId {
  playbackId: string;
}

export interface BackgroundReaderPlaybackError {
  playbackId: string;
  message: string;
}

export interface BackgroundReaderMediaAction {
  action: 'play' | 'pause' | 'next' | 'previous' | 'stop';
}

export interface OfflineAudioQueueItem {
  index: number;
  filePath: string;
  subtitle: string;
  durationMs?: number;
  pauseAfterMs?: number;
}

export interface BackgroundReaderQueueEvent {
  queueSessionId: string;
  playbackId: string;
  chunkIndex: number;
  subtitle: string;
  duration?: number;
}

export interface BackgroundReaderQueueNeedChunkEvent {
  queueSessionId: string;
  playbackId: string;
  chunkIndex: number;
  subtitle: string;
  reason?: string;
}

export interface BackgroundReaderQueueFinishedEvent {
  queueSessionId: string;
  lastChunkIndex: number;
}

export interface BackgroundReaderQueuedAudioStartedEvent {
  playbackId: string;
  afterPlaybackId: string;
  subtitle: string;
}

export interface BackgroundReaderPlaybackState {
  state: 'idle' | 'loading' | 'playing' | 'paused';
  playbackId: string;
  queueSessionId: string;
  chunkIndex: number;
  currentTime: number;
  duration: number;
  durationFinal?: boolean;
  queueFinished?: boolean;
  stoppedByUser?: boolean;
  errorMessage?: string;
  endedPlaybackId?: string;
}

export interface PersistedOfflineAudioPosition {
  exists: boolean;
  chunkIndex?: number;
  timeSec?: number;
  durationSec?: number;
  completed?: boolean;
  updatedAt?: number;
}

export interface OfflineAudioPositionEntry {
  folderUri: string;
  bookDir: string;
  chunkIndex: number;
  timeSec: number;
  durationSec?: number;
  completed?: boolean;
  updatedAt: number;
}

export interface AudioBookDownloadNotificationProgress {
  title: string;
  completedChunks: number;
  totalChunks: number;
  percent: number;
  currentChunkIndex: number;
  currentChunkPercent: number;
}

export interface EdgeTtsTurnPayload {
  ssml: string;
  pauseAfterMs?: number;
}

export interface EdgeTtsSynthesizeResult {
  base64: string;
  mimeType: string;
  durationMs: number;
  compressed?: boolean;
}

export interface BackgroundReaderTtsStreamOptions {
  playbackId?: string;
  engine?: 'gemini' | 'edge';
  url?: string;
  headers?: Record<string, string>;
  body?: string;
  edgeSsml?: string;
  edgeTurns?: EdgeTtsTurnPayload[];
  title: string;
  subtitle: string;
  startTimeSec?: number;
  transitionPauseMs?: number;
}

export interface BackgroundReaderTtsQueueStreamOptions {
  playbackId: string;
  afterPlaybackId: string;
  engine?: 'gemini' | 'edge';
  url?: string;
  headers?: Record<string, string>;
  body?: string;
  edgeSsml?: string;
  edgeTurns?: EdgeTtsTurnPayload[];
  title: string;
  subtitle: string;
  transitionPauseMs?: number;
}

export interface BackgroundReaderTtsStreamResult {
  playbackId: string;
  started: boolean;
  aborted?: boolean;
  queued?: boolean;
  status?: number;
  retryAfterHeader?: string;
  responseBody?: string;
  errorMessage?: string;
}

export interface BackgroundReaderAudioPlugin {
  startSession(options: { title: string; subtitle: string; state?: string }): Promise<void>;
  updateMetadata(options: { title?: string; subtitle?: string; state?: string }): Promise<void>;
  playAudio(options: {
    playbackId?: string;
    base64: string;
    mimeType?: string;
    title: string;
    subtitle: string;
    startTimeSec?: number;
  }): Promise<BackgroundReaderPlaybackId>;
  queueNextAudio(options: {
    playbackId: string;
    afterPlaybackId: string;
    base64: string;
    mimeType?: string;
    title: string;
    subtitle: string;
  }): Promise<{ queued: boolean }>;
  startTtsStream(options: BackgroundReaderTtsStreamOptions): Promise<BackgroundReaderTtsStreamResult>;
  queueNextTtsStream(options: BackgroundReaderTtsQueueStreamOptions): Promise<BackgroundReaderTtsStreamResult>;
  cancelTtsStream(options: { playbackId?: string }): Promise<void>;
  playOfflineQueue(options: {
    queueSessionId: string;
    initialPlaybackId?: string;
    folderUri: string;
    bookDir: string;
    title: string;
    startChunkIndex: number;
    startTimeSec?: number;
    items: OfflineAudioQueueItem[];
  }): Promise<{ queueSessionId: string; playbackId: string; chunkIndex: number }>;
  updateOfflineQueue(options: {
    queueSessionId: string;
    items: OfflineAudioQueueItem[];
  }): Promise<{ updated: boolean }>;
  skipOfflineQueueTo(options: {
    queueSessionId: string;
    chunkIndex: number;
    startTimeSec?: number;
  }): Promise<{ queueSessionId: string; playbackId: string; chunkIndex: number }>;
  getPlaybackState(): Promise<BackgroundReaderPlaybackState>;
  pauseAudio(): Promise<void>;
  resumeAudio(): Promise<{ resumed?: boolean; state?: string }>;
  seekTo(options: { playbackId?: string; timeSec: number }): Promise<void>;
  setAmbientBed(options: {
    enabled: boolean;
    preset?: string;
    variation?: number;
    speakingVolume?: number;
    pauseVolume?: number;
    crossfadeMs?: number;
    playbackPhase?: string;
    musicSource?: 'synth' | 'local_folder';
    localFolderUri?: string;
  }): Promise<void>;
  skipAmbientTrack(): Promise<void>;
  ensureDefaultAmbientPack(options?: {
    downloadUrl?: string;
  }): Promise<{ ready: boolean; downloaded: boolean; trackCount: number; error?: string }>;
  stopSession(): Promise<void>;
  setSleepTimer(options: {
    durationMs: number;
    targetEndTimeMs: number;
  }): Promise<{ active: boolean; targetEndTimeMs: number }>;
  cancelSleepTimer(): Promise<{ active: boolean }>;
  getSleepTimerState(): Promise<{ active: boolean; targetEndTimeMs: number }>;
  getLastOfflinePosition(options: {
    folderUri: string;
    bookDir: string;
  }): Promise<PersistedOfflineAudioPosition>;
  getAllOfflinePositions(): Promise<{ positions: OfflineAudioPositionEntry[] }>;
  clearLastOfflinePosition(options: {
    folderUri: string;
    bookDir: string;
  }): Promise<void>;
  startAudioBookDownloadNotification(options: AudioBookDownloadNotificationProgress): Promise<void>;
  updateAudioBookDownloadNotification(options: AudioBookDownloadNotificationProgress): Promise<void>;
  stopAudioBookDownloadNotification(): Promise<void>;
  addListener(
    eventName: 'playbackProgress',
    listenerFunc: (event: BackgroundReaderPlaybackProgress) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'playbackEnded',
    listenerFunc: (event: BackgroundReaderPlaybackId) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'playbackError',
    listenerFunc: (event: BackgroundReaderPlaybackError) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'mediaAction',
    listenerFunc: (event: BackgroundReaderMediaAction) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'queueChunkStarted',
    listenerFunc: (event: BackgroundReaderQueueEvent) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'queueNeedChunk',
    listenerFunc: (event: BackgroundReaderQueueNeedChunkEvent) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'queueFinished',
    listenerFunc: (event: BackgroundReaderQueueFinishedEvent) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'queuedAudioStarted',
    listenerFunc: (event: BackgroundReaderQueuedAudioStartedEvent) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'sleepTimerExpired',
    listenerFunc: (event: { expiredAt: number }) => void
  ): Promise<PluginListenerHandle>;
}

export interface ScreenAwakePlugin {
  setEnabled(options: { enabled: boolean }): Promise<void>;
  setBrightness(options: { brightness: number }): Promise<void>;
  setLightsOut(options: { enabled: boolean }): Promise<void>;
  setSystemBars(options: {
    statusBarColor?: string;
    navigationBarColor?: string;
    lightStatusBars?: boolean;
    lightNavigationBars?: boolean;
  }): Promise<void>;
}

export const EbookFolderPicker = registerPlugin<EbookFolderPickerPlugin>('EbookFolderPicker');
export const BackgroundReaderAudio = registerPlugin<BackgroundReaderAudioPlugin>('BackgroundReaderAudio');
export const ScreenAwake = registerPlugin<ScreenAwakePlugin>('ScreenAwake');
