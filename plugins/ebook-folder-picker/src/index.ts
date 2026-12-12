import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export interface PickedEbookFolder {
  cancelled?: boolean;
  uri?: string;
  folderName?: string;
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
}

export interface AudioBookFileReadResult {
  exists: boolean;
  content?: string;
  mimeType?: string;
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

export interface EbookFolderPickerPlugin {
  pickFolder(): Promise<PickedEbookFolder>;
  listEbooks(options: { uri: string }): Promise<EbookFolderContents>;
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
  readLibraryMetadata(options: { uri: string }): Promise<{ exists: boolean; content?: string }>;
  writeLibraryMetadata(options: { uri: string; content: string }): Promise<void>;
  readAudioBookFile(options: {
    uri: string;
    bookDir: string;
    fileName: string;
    encoding?: 'utf8' | 'base64';
  }): Promise<AudioBookFileReadResult>;
  writeAudioBookFile(options: {
    uri: string;
    bookDir: string;
    fileName: string;
    content: string;
    encoding?: 'utf8' | 'base64';
    mimeType?: string;
  }): Promise<{ written: boolean; sizeBytes: number }>;
  deleteAudioBookPackage(options: { uri: string; bookDir: string }): Promise<{ deleted: boolean }>;
  compressAudioToM4a(options: {
    base64: string;
    mimeType?: string;
    sampleRate?: number;
    channels?: number;
    bitrateKbps?: number;
  }): Promise<AudioBookCompressionResult>;
  deleteEbook(options: { uri: string; relativePath: string }): Promise<void>;
  cacheEbook(options: { uri: string; relativePath: string }): Promise<CachedEbookFile>;
  deleteCachedEbook(options: { fileName: string }): Promise<void>;
  addListener(
    eventName: 'scanProgress',
    listenerFunc: (progress: EbookFolderScanProgress) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'metadataReadProgress',
    listenerFunc: (progress: EbookMetadataReadProgress) => void
  ): Promise<PluginListenerHandle>;
}

export interface BackgroundReaderPlaybackProgress {
  playbackId: string;
  currentTime: number;
  duration: number;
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

export interface BackgroundReaderAudioPlugin {
  startSession(options: { title: string; subtitle: string; state?: string }): Promise<void>;
  updateMetadata(options: { title?: string; subtitle?: string; state?: string }): Promise<void>;
  playAudio(options: {
    base64: string;
    mimeType?: string;
    title: string;
    subtitle: string;
    startTimeSec?: number;
  }): Promise<BackgroundReaderPlaybackId>;
  pauseAudio(): Promise<void>;
  resumeAudio(): Promise<void>;
  stopSession(): Promise<void>;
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
}

export interface ScreenAwakePlugin {
  setEnabled(options: { enabled: boolean }): Promise<void>;
}

export const EbookFolderPicker = registerPlugin<EbookFolderPickerPlugin>('EbookFolderPicker');
export const BackgroundReaderAudio = registerPlugin<BackgroundReaderAudioPlugin>('BackgroundReaderAudio');
export const ScreenAwake = registerPlugin<ScreenAwakePlugin>('ScreenAwake');
