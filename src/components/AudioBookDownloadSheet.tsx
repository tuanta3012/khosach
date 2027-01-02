import React from 'react';
import {
  ChevronRight,
  Download,
  Headphones,
  LoaderCircle,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type { ReaderTheme } from '../services/bookReaderEngine';
import {
  getManifestAudioFormatBreakdown,
  toAudioBookVoiceConfig,
  type AudioBookAvailabilityStatus,
  type AudioBookDownloadPreview,
  type AudioBookDownloadProgressSnapshot,
  type AudioBookManifest,
  type AudioBookRangeSummary,
  type AudioBookVoiceConfig,
} from '../services/audioBookService';
import {
  AUDIOBOOK_COMPRESSION_PRESETS,
  getAudioBookCompressionPreset,
  saveAudioBookCompressionMode,
  type AudioBookCompressionMode,
} from '../services/audioPackager';
import { READER_TTS_VOICES, type ReaderTtsSettings } from '../services/readerTtsService';
import {
  PRIMARY_TTS_MODEL,
  formatTtsModelShortName,
} from '../services/readerTtsCoordinator';
import { getLanguageDisplayLabel } from '../utils/languageDetection';
import { formatRemoteAudioBookSyncNotice } from '../utils/readerViewHelpers';

export interface AudioBookDownloadSheetProps {
  theme: ReaderTheme;
  safeTitle: string;
  format: 'epub' | 'pdf' | 'unknown';
  ttsSettings: ReaderTtsSettings;
  getEffectiveTtsSettings: (base?: ReaderTtsSettings) => ReaderTtsSettings;
  audioBookManifest: AudioBookManifest | null;
  audioBookAvailability: AudioBookAvailabilityStatus;
  audioBookCompressionMode: AudioBookCompressionMode;
  setAudioBookCompressionMode: (mode: AudioBookCompressionMode) => void;
  audioBookDownload: AudioBookDownloadProgressSnapshot;
  audioBookPreview?: AudioBookDownloadPreview;
  audioBookRangeSummary: AudioBookRangeSummary;
  isPartialRangeMode: boolean;
  isRangeComplete: boolean;
  displayTotalChunks: number;
  displayCompletedChunks: number;
  effectiveDisplayCompleted: number;
  effectiveDisplayTotal: number;
  displayPercent: number;
  activeAudioBookChunk: number;
  etaLabel: string;
  isDownloadingAudioBook: boolean;
  isPausingAudioBook: boolean;
  isOfflineManifestCompatible: (manifest: AudioBookManifest | null | undefined) => boolean;
  downloadPrioritizeCurrent: boolean;
  setDownloadPrioritizeCurrent: (value: boolean) => void;
  currentOfflineChunkIndex: number;
  isRemoteAudioBookPendingSync: boolean;
  remoteAudioBookUpdatedBy?: string;
  remoteAudioBookRecheckHint: string | null;
  isRecheckingRemoteAudioBook: boolean;
  remoteAudioBookOverwriteConfirm: boolean;
  setRemoteAudioBookOverwriteConfirm: (value: boolean) => void;
  audioBookDeleteConfirm: boolean;
  setAudioBookDeleteConfirm: (value: boolean) => void;
  isTtsCurrentlyPlaying: boolean;
  closeAudioBookSheet: () => void;
  openTtsSettings: () => void;
  onTtsPrefsChanged?: () => void;
  skipPaused400ChunkInSheet: (chunkIndex: number) => Promise<void>;
  startAudioBookDownload: (
    voiceOverride?: AudioBookVoiceConfig,
    options?: {
      continueOnPaused400?: boolean;
      paused400Policy?: 'pause' | 'skip';
      allowOverwriteRemoteSync?: boolean;
    },
  ) => Promise<void>;
  pauseAudioBookDownload: () => void;
  handleDeleteAudioBook: () => Promise<void>;
  recheckRemoteAudioBook: () => Promise<void>;
  startReadingAloud: (options?: { forceUseManifestFromCurrentPosition?: boolean }) => Promise<void>;
}

export const AudioBookDownloadSheet: React.FC<AudioBookDownloadSheetProps> = ({
  theme,
  safeTitle,
  format,
  ttsSettings,
  getEffectiveTtsSettings,
  audioBookManifest,
  audioBookAvailability,
  audioBookCompressionMode,
  setAudioBookCompressionMode,
  audioBookDownload,
  audioBookPreview,
  audioBookRangeSummary,
  isPartialRangeMode,
  isRangeComplete,
  displayTotalChunks,
  displayCompletedChunks,
  effectiveDisplayCompleted,
  effectiveDisplayTotal,
  displayPercent,
  activeAudioBookChunk,
  etaLabel,
  isDownloadingAudioBook,
  isPausingAudioBook,
  isOfflineManifestCompatible,
  downloadPrioritizeCurrent,
  setDownloadPrioritizeCurrent,
  currentOfflineChunkIndex,
  isRemoteAudioBookPendingSync,
  remoteAudioBookUpdatedBy,
  remoteAudioBookRecheckHint,
  isRecheckingRemoteAudioBook,
  remoteAudioBookOverwriteConfirm,
  setRemoteAudioBookOverwriteConfirm,
  audioBookDeleteConfirm,
  setAudioBookDeleteConfirm,
  isTtsCurrentlyPlaying,
  closeAudioBookSheet,
  openTtsSettings,
  onTtsPrefsChanged,
  skipPaused400ChunkInSheet,
  startAudioBookDownload,
  pauseAudioBookDownload,
  handleDeleteAudioBook,
  recheckRemoteAudioBook,
  startReadingAloud,
}) => {
  const sheetPalette = theme === 'dark'
    ? {
        panel: 'bg-[#1b1815] text-[#f0eae1]',
        surface: 'bg-[#1b1815]',
        raised: 'bg-[#24201c]/80 border-[#332c25]',
        border: 'border-[#332c25]',
        muted: 'text-[#a39686]',
        text: 'text-[#f0eae1]',
        segmentBg: 'bg-[#24201c]',
        segmentIdle: 'text-[#c9bfb2] hover:text-[#f0eae1]',
        segmentActive: 'bg-accent text-white shadow-xs',
        trackBg: 'bg-[#2b251f]',
        dangerOutline: 'border-rose-800 text-rose-400 hover:bg-rose-950/40',
        amberBanner: 'border-amber-500/40 bg-amber-950/40 text-amber-200',
        amberIcon: 'text-amber-400',
        roseBanner: 'border-rose-500/40 bg-rose-950/40 text-rose-200',
        roseText: 'text-rose-200',
        amberText: 'text-amber-200',
        previewMarker: 'border-[#4a4138] bg-[#2f2923]',
      }
    : theme === 'sepia'
      ? {
          panel: 'bg-[#f4ecd8] text-[#433422]',
          surface: 'bg-[#f4ecd8]',
          raised: 'bg-[#ebe1c8]/75 border-[#d2c2a3]',
          border: 'border-[#ddd0b4]',
          muted: 'text-[#79694f]',
          text: 'text-[#433422]',
          segmentBg: 'bg-[#e6dac0]',
          segmentIdle: 'text-[#5b4b36] hover:text-[#433422]',
          segmentActive: 'bg-accent text-white shadow-xs',
          trackBg: 'bg-[#dfd2b5]',
          dangerOutline: 'border-rose-300 text-rose-700 hover:bg-rose-50/70',
          amberBanner: 'border-amber-300 bg-amber-100/70 text-amber-950 dark:border-amber-500/35 dark:bg-amber-950/40 dark:text-amber-200',
          amberIcon: 'text-amber-700 dark:text-amber-400',
          roseBanner: 'border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/40 dark:text-rose-200',
          roseText: 'text-rose-900 dark:text-rose-200',
          amberText: 'text-amber-900 dark:text-amber-200',
          previewMarker: 'border-[#c5b392] bg-[#dfd2b5]',
        }
      : {
          panel: 'bg-surface text-ink',
          surface: 'bg-surface',
          raised: 'bg-surface-muted border-line',
          border: 'border-line',
          muted: 'text-ink-subtle',
          text: 'text-ink',
          segmentBg: 'bg-surface-muted',
          segmentIdle: 'text-ink-muted hover:text-ink',
          segmentActive: 'bg-accent text-white shadow-xs',
          trackBg: 'bg-line',
          dangerOutline: 'border-rose-200 text-rose-600 hover:bg-rose-50 dark:border-rose-800 dark:text-rose-400 dark:hover:bg-rose-950/40',
          amberBanner: 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-500/35 dark:bg-amber-950/40 dark:text-amber-200',
          amberIcon: 'text-amber-600 dark:text-amber-400',
          roseBanner: 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/40 dark:bg-rose-950/40 dark:text-rose-200',
          roseText: 'text-rose-900 dark:text-rose-200',
          amberText: 'text-amber-900 dark:text-amber-200',
          previewMarker: 'border-line-strong bg-line dark:border-[#4a4138] dark:bg-[#2f2923]',
        };

  const activeManifest = audioBookManifest;
  const effectiveVoiceSettings = getEffectiveTtsSettings(ttsSettings);
  const commonVoiceConfig = toAudioBookVoiceConfig(effectiveVoiceSettings);
  const isFullComplete =
    audioBookAvailability === 'complete' ||
    (displayTotalChunks > 0 && displayCompletedChunks >= displayTotalChunks);
  const isShowingRangeComplete = isPartialRangeMode && isRangeComplete;
  const isComplete = isFullComplete || isShowingRangeComplete;
  const hasManifestLanguageMismatch = Boolean(
    activeManifest &&
    activeManifest.completedChunks > 0 &&
    !isOfflineManifestCompatible(activeManifest),
  );
  const storedVoiceLanguage = activeManifest?.voiceConfig?.languageCode || 'vi';
  const targetVoiceLanguage = commonVoiceConfig.languageCode || 'vi';
  const displayVoiceConfig =
    (isComplete || hasManifestLanguageMismatch) && activeManifest?.voiceConfig && !isDownloadingAudioBook
      ? activeManifest.voiceConfig
      : commonVoiceConfig;
  const manifestFormatBreakdown = getManifestAudioFormatBreakdown(activeManifest);
  const mixedFormatLabel = manifestFormatBreakdown.extensions
    .map((ext) => (ext === 'mp3' ? 'MP3 48 kbps' : ext === 'ogg' ? 'Opus' : ext.toUpperCase()))
    .join(' + ');
  const narratorObj = READER_TTS_VOICES.find((v) => v.id === displayVoiceConfig.narratorVoice);
  const char1VoiceId = displayVoiceConfig.character1Voice || displayVoiceConfig.characterVoice;
  const char1Obj = READER_TTS_VOICES.find((v) => v.id === char1VoiceId);
  const singleObj = READER_TTS_VOICES.find((v) => v.id === displayVoiceConfig.singleVoice);
  const displayVoiceLanguage = displayVoiceConfig.languageCode || 'vi';
  const voiceSummary = displayVoiceLanguage !== 'vi'
    ? `${getLanguageDisplayLabel(displayVoiceLanguage)} · Giọng ${(displayVoiceConfig.foreignGender || 'female') === 'male' ? 'Nam' : 'Nữ'} (${displayVoiceConfig.singleVoice})`
    : displayVoiceConfig.mode === 'dialogue'
      ? `Hội thoại · ${narratorObj?.name || displayVoiceConfig.narratorVoice} & ${char1Obj?.name || char1VoiceId}`
      : `Độc thoại · ${singleObj?.name || displayVoiceConfig.singleVoice}`;
  const activePreset = getAudioBookCompressionPreset(audioBookCompressionMode);
  const compressionModes: AudioBookCompressionMode[] = ['light', 'medium', 'max'];
  const displayedRawModel =
    audioBookDownload.currentModel ||
    activeManifest?.chunks.filter((c) => c.status === 'done' && c.modelUsed).pop()?.modelUsed ||
    (isDownloadingAudioBook ? PRIMARY_TTS_MODEL : undefined);
  const displayedModelName = formatTtsModelShortName(displayedRawModel);
  const compactDownloadMessage = (audioBookDownload.message || '').replace(/\s+/g, ' ').trim();
  const isPaused400AudioBook =
    audioBookDownload.state === 'paused_needs_retry' ||
    Boolean(activeManifest?.chunks.some((c) => c.status === 'paused_400'));
  const isErrorAudioBook = audioBookDownload.state === 'error' || isPaused400AudioBook;
  const hasPartialProgress = audioBookAvailability === 'partial' || displayCompletedChunks > 0;
  const isCompactPendingSyncView =
    isRemoteAudioBookPendingSync &&
    !remoteAudioBookOverwriteConfirm &&
    !hasPartialProgress &&
    !isDownloadingAudioBook &&
    !isErrorAudioBook;
  const rangeStartDisplay = audioBookRangeSummary.startIndex + 1;
  const relativeActiveChunk =
    isPartialRangeMode && activeAudioBookChunk > 0
      ? Math.max(1, activeAudioBookChunk - audioBookRangeSummary.startIndex)
      : activeAudioBookChunk;
  const isPreviewMode =
    !activeManifest &&
    !isDownloadingAudioBook &&
    !isErrorAudioBook &&
    (!isRemoteAudioBookPendingSync || remoteAudioBookOverwriteConfirm);
  const isPreviewLoading = isPreviewMode && audioBookPreview?.status === 'loading';
  const isPreviewReady =
    isPreviewMode &&
    audioBookPreview?.status === 'ready' &&
    audioBookPreview.totalChunks > 0;
  const previewTotalChunks = isPreviewReady ? audioBookPreview!.totalChunks : 0;
  const previewStartIndex = isPreviewReady && downloadPrioritizeCurrent
    ? Math.min(Math.max(0, audioBookPreview!.startChunkIndex), Math.max(0, previewTotalChunks - 1))
    : 0;
  const previewDownloadChunks = isPreviewReady
    ? Math.max(0, previewTotalChunks - previewStartIndex)
    : 0;
  const previewPrefix = audioBookPreview?.isEstimate ? '~' : '';
  const isPreviewError = isPreviewMode && audioBookPreview?.status === 'error';

  const headerProgressLabel = isPreviewLoading
    ? 'Đang tính số đoạn…'
    : isPreviewReady
      ? downloadPrioritizeCurrent && previewStartIndex > 0
        ? `Cần tải ${previewPrefix}${previewDownloadChunks}/${previewPrefix}${previewTotalChunks} đoạn`
        : `Tổng ${previewPrefix}${previewTotalChunks} đoạn cần tải`
      : `${effectiveDisplayCompleted}/${effectiveDisplayTotal || 0} đoạn (${displayPercent}%)`;

  const headerStatusLabel = isFullComplete
    ? 'Hoàn tất'
    : isShowingRangeComplete
      ? 'Hoàn tất phần còn lại'
      : isPausingAudioBook
        ? 'Đang dừng…'
        : audioBookDownload.state === 'preparing'
          ? 'Đang chuẩn bị…'
          : isDownloadingAudioBook
            ? (etaLabel || 'Đang tải…')
            : isPaused400AudioBook
              ? 'Tạm dừng (400)'
              : isErrorAudioBook
                ? 'Tạm gián đoạn'
                : hasPartialProgress
                  ? (etaLabel ? `Tạm dừng · ${etaLabel}` : 'Đang tạm dừng')
                  : isPreviewLoading
                    ? 'Đang tính…'
                    : isPreviewReady
                      ? (audioBookPreview?.isEstimate ? 'Ước tính' : 'Sẵn sàng tải')
                      : isPreviewError
                        ? 'Chưa tính được'
                        : isRemoteAudioBookPendingSync
                          ? 'Chờ đồng bộ'
                          : 'Sẵn sàng tải';
  const chunkDetailLabel = isFullComplete
    ? `Đã tải đủ ${displayTotalChunks} đoạn offline`
    : isShowingRangeComplete
      ? `Đã tải đủ ${audioBookRangeSummary.rangeTotal} đoạn (${rangeStartDisplay}–${displayTotalChunks}/${displayTotalChunks})`
      : isPausingAudioBook
        ? `Đang lưu (${effectiveDisplayCompleted}/${effectiveDisplayTotal || 0} đoạn)`
        : audioBookDownload.state === 'preparing'
          ? (displayTotalChunks > 0
              ? isPartialRangeMode
                ? `Đang kiểm tra đoạn ${rangeStartDisplay}–${displayTotalChunks}…`
                : `Đang kiểm tra ${displayTotalChunks} đoạn…`
              : (format === 'pdf' ? 'Đang phân tích và OCR trang PDF…' : 'Đang phân tích chương EPUB…'))
          : isDownloadingAudioBook
            ? (activeAudioBookChunk > 0
                ? isPartialRangeMode
                  ? `Đoạn ${relativeActiveChunk}/${effectiveDisplayTotal || 0} (tổng ${activeAudioBookChunk}/${displayTotalChunks}) · ~${audioBookDownload.currentChunkPercent || 0}%`
                  : `Đoạn ${activeAudioBookChunk}/${displayTotalChunks || 0} · ~${audioBookDownload.currentChunkPercent || 0}%`
                : `Đang khởi chạy (${effectiveDisplayCompleted}/${effectiveDisplayTotal || 0})…`)
            : isPaused400AudioBook
              ? `Đoạn ${(audioBookDownload.paused400Chunks?.[0] ?? audioBookDownload.currentChunkIndex) + 1}/${displayTotalChunks || 0} cần thử lại (giữ ${effectiveDisplayCompleted} đoạn)`
              : isErrorAudioBook
                ? (audioBookDownload.currentChunkIndex < displayTotalChunks && displayTotalChunks > 0
                    ? `Lỗi tại đoạn ${audioBookDownload.currentChunkIndex + 1}/${displayTotalChunks}`
                    : hasPartialProgress
                      ? `Đã lưu ${effectiveDisplayCompleted}/${effectiveDisplayTotal || 0} đoạn`
                      : 'Chưa hoàn tất tải')
                : hasPartialProgress
                  ? isPartialRangeMode
                    ? `Còn ${audioBookRangeSummary.remainingInRange} đoạn (từ đoạn ${rangeStartDisplay}–${displayTotalChunks})`
                    : `Còn ${Math.max(0, displayTotalChunks - displayCompletedChunks)} đoạn chưa tải`
                  : isPreviewLoading
                    ? (format === 'pdf' ? 'Đang quét nhanh số trang PDF (không tốn OCR)…' : 'Đang phân tích chương EPUB…')
                    : isPreviewReady
                      ? audioBookPreview?.isEstimate
                        ? 'Ước tính từ văn bản PDF (số thực tế có thể đổi sau OCR)'
                        : previewStartIndex > 0
                          ? `Bỏ qua đoạn 1–${previewStartIndex} · tải đoạn ${previewStartIndex + 1}–${previewTotalChunks}`
                          : `Tải từ đoạn 1–${previewTotalChunks} về máy`
                      : isPreviewError
                        ? (audioBookPreview?.errorMessage || 'Chưa tính trước được số đoạn; bấm tải để phân tích.')
                        : isRemoteAudioBookPendingSync
                          ? ''
                          : 'Sẵn sàng tải về máy';
  const showRangeBar = isPartialRangeMode && audioBookRangeSummary.startIndex > 0;
  const barStartPercent = showRangeBar ? audioBookRangeSummary.startPercent : 0;
  const barFillPercent = showRangeBar ? audioBookRangeSummary.completedPercent : displayPercent;
  const previewStartPercent =
    !showRangeBar && isPreviewReady && downloadPrioritizeCurrent && previewStartIndex > 0
      ? Math.min(95, (previewStartIndex / previewTotalChunks) * 100)
      : !showRangeBar &&
          downloadPrioritizeCurrent &&
          audioBookAvailability === 'none' &&
          displayTotalChunks > 0 &&
          currentOfflineChunkIndex > 0
        ? Math.min(95, (currentOfflineChunkIndex / displayTotalChunks) * 100)
        : 0;
  const checkboxSubtitle = isPreviewReady
    ? downloadPrioritizeCurrent
      ? previewStartIndex > 0
        ? `Từ đoạn ${previewPrefix}${previewStartIndex + 1} đến hết sách (${previewPrefix}${previewDownloadChunks} đoạn)`
        : `Tải từ đầu đến hết sách (${previewPrefix}${previewTotalChunks} đoạn)`
      : `Tải đầy đủ từ đầu sách (${previewPrefix}${previewTotalChunks} đoạn)`
    : downloadPrioritizeCurrent
      ? currentOfflineChunkIndex > 0
        ? `Bắt đầu từ đoạn ${currentOfflineChunkIndex + 1} đến hết sách`
        : 'Tự lấy vị trí đang đọc và tải đến hết sách'
      : 'Bỏ chọn: tải đầy đủ từ đầu sách (đoạn 1)';

  return (
    <div
      className="fixed inset-0 z-[120] flex items-end justify-center bg-slate-950/60 p-0 backdrop-blur-xs animate-in fade-in duration-200 sm:items-center sm:p-4"
      onClick={closeAudioBookSheet}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="audiobook-sheet-title"
        onClick={(event) => event.stopPropagation()}
        className={`flex max-h-[88dvh] w-full max-w-md flex-col overflow-hidden rounded-t-3xl border shadow-2xl sm:rounded-2xl ${sheetPalette.panel} ${sheetPalette.border}`}
        style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
      >
        <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-slate-400/35 sm:hidden" />

        <header className={`flex shrink-0 items-center justify-between gap-2.5 border-b px-4 py-2.5 ${sheetPalette.border}`}>
          <div className="min-w-0">
            <h2 id="audiobook-sheet-title" className="truncate whitespace-nowrap text-[15px] font-bold tracking-tight">
              Tải AudioBook Offline
            </h2>
            <p className={`truncate whitespace-nowrap text-xs ${sheetPalette.muted}`}>{safeTitle}</p>
          </div>
          <button
            type="button"
            onClick={closeAudioBookSheet}
            aria-label="Đóng bảng tải AudioBook"
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-black/5 dark:hover:bg-white/10 ${sheetPalette.muted}`}
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </header>

        <div className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 ${sheetPalette.surface}`}>
          {isCompactPendingSyncView ? (
            <div className="space-y-2.5 py-3">
              <div
                role="status"
                className={`flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-xs leading-snug ${sheetPalette.amberBanner}`}
              >
                <Headphones className={`mt-0.5 h-4 w-4 shrink-0 ${sheetPalette.amberIcon}`} />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">
                    {formatRemoteAudioBookSyncNotice(remoteAudioBookUpdatedBy)}
                  </p>
                  {remoteAudioBookRecheckHint && (
                    <p className="mt-0.5 text-[11px] opacity-85">{remoteAudioBookRecheckHint}</p>
                  )}
                </div>
              </div>

              <div className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2 ${sheetPalette.raised}`}>
                <div className="min-w-0 flex-1">
                  <span className={`block text-[11px] ${sheetPalette.muted}`}>Giọng đọc</span>
                  <span className={`block truncate text-xs font-semibold ${sheetPalette.text}`}>
                    {voiceSummary}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    closeAudioBookSheet();
                    openTtsSettings();
                  }}
                  className="flex h-8 shrink-0 items-center gap-0.5 pl-1 text-xs font-bold text-accent"
                >
                  <span>Đổi</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ) : (
            <div className={`divide-y ${sheetPalette.border}`}>
              <div>
                <div className="flex min-h-[44px] items-center justify-between gap-3 py-2">
                  <div className="min-w-0 flex-1">
                    <span className={`block text-[11px] font-medium ${sheetPalette.muted}`}>
                      {hasManifestLanguageMismatch ? 'Giọng đọc bản offline hiện có' : 'Giọng đọc'}
                    </span>
                    <span className={`mt-0.5 block break-words text-xs font-semibold leading-snug ${sheetPalette.text}`}>
                      {voiceSummary}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      closeAudioBookSheet();
                      openTtsSettings();
                    }}
                    className="flex h-9 shrink-0 items-center gap-0.5 pl-2 text-xs font-bold text-accent"
                  >
                    <span>Đổi giọng</span>
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </div>
                {hasManifestLanguageMismatch && (
                  <div className={`mb-2 rounded-xl border px-3 py-1.5 text-[11px] leading-relaxed ${sheetPalette.amberBanner}`}>
                    Bản offline hiện có dùng <strong>{getLanguageDisplayLabel(storedVoiceLanguage)}</strong>, khác với cấu hình đang chọn (<strong>{getLanguageDisplayLabel(targetVoiceLanguage)}</strong>). App sẽ đọc trực tuyến theo cấu hình mới hoặc bạn có thể tải lại.
                  </div>
                )}
              </div>

              {manifestFormatBreakdown.isMixed && !isDownloadingAudioBook ? (
                <div className="py-2.5">
                  <div className="flex items-center justify-between text-xs font-bold">
                    <span className={sheetPalette.text}>Định dạng AudioBook</span>
                    <span className={`text-[11px] tabular-nums ${sheetPalette.muted}`}>
                      {mixedFormatLabel}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="py-2.5">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className={`text-xs font-bold ${sheetPalette.text}`}>Nén AudioBook</span>
                    <span className={`text-[11px] tabular-nums ${sheetPalette.muted}`}>
                      Opus .ogg · {activePreset.estimatedMbPerHour}
                    </span>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label="Chế độ nén AudioBook Opus"
                    className={`grid grid-cols-3 gap-1 rounded-xl p-1 ${sheetPalette.segmentBg}`}
                  >
                    {compressionModes.map((modeKey) => {
                      const preset = AUDIOBOOK_COMPRESSION_PRESETS[modeKey];
                      const selected = audioBookCompressionMode === modeKey;
                      return (
                        <button
                          key={modeKey}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={isDownloadingAudioBook}
                          onClick={() => {
                            const saved = saveAudioBookCompressionMode(modeKey);
                            setAudioBookCompressionMode(saved);
                            onTtsPrefsChanged?.();
                          }}
                          className={`flex min-h-[42px] flex-col items-center justify-center rounded-lg px-2 py-1 text-center transition disabled:opacity-60 ${
                            selected ? sheetPalette.segmentActive : sheetPalette.segmentIdle
                          }`}
                        >
                          <span className="text-xs font-bold leading-tight">{preset.label}</span>
                          <span className="mt-0.5 text-[10px] tabular-nums leading-tight opacity-85">
                            {preset.opusBitrateKbps} kbps
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {audioBookAvailability !== 'complete' && (!isRemoteAudioBookPendingSync || remoteAudioBookOverwriteConfirm) && (
                <label className="flex min-h-[44px] cursor-pointer touch-manipulation items-start gap-2.5 py-2">
                  <input
                    type="checkbox"
                    checked={downloadPrioritizeCurrent}
                    disabled={isDownloadingAudioBook}
                    onChange={(event) => setDownloadPrioritizeCurrent(event.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 rounded border-line-strong accent-[var(--accent)] disabled:opacity-60"
                  />
                  <span className="min-w-0 flex-1">
                    <span className={`block text-xs font-bold leading-snug ${sheetPalette.text}`}>
                      Tải từ vị trí hiện tại đến hết sách
                    </span>
                    <span className={`mt-0.5 block truncate whitespace-nowrap py-0.5 text-[11px] leading-normal tabular-nums ${sheetPalette.muted}`}>
                      {checkboxSubtitle}
                    </span>
                  </span>
                </label>
              )}

              <div className="py-2.5">
                <div className="flex items-center justify-between gap-2 whitespace-nowrap text-xs font-bold leading-normal tabular-nums">
                  <span className="flex min-w-0 items-center gap-1.5 truncate py-0.5">
                    {isPreviewLoading && (
                      <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                    )}
                    <span className="min-w-0 truncate">{headerProgressLabel}</span>
                  </span>
                  <span
                    className={`max-w-[52%] shrink-0 truncate py-0.5 ${
                      isComplete
                        ? 'text-accent-2'
                        : isErrorAudioBook
                          ? 'text-rose-600 dark:text-rose-400'
                          : isRemoteAudioBookPendingSync
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-accent'
                    }`}
                  >
                    {headerStatusLabel}
                  </span>
                </div>
                <div className={`relative mt-1.5 h-2 w-full overflow-hidden rounded-full ${sheetPalette.trackBg}`}>
                  {(showRangeBar || previewStartPercent > 0) && (
                    <div
                      aria-hidden="true"
                      className={`absolute inset-y-0 left-0 border-r ${sheetPalette.previewMarker}`}
                      style={{ width: `${showRangeBar ? barStartPercent : previewStartPercent}%` }}
                    />
                  )}
                  <div
                    className={`absolute inset-y-0 transition-all duration-300 ${
                      showRangeBar ? 'rounded-r-full' : 'rounded-full'
                    } ${
                      isComplete
                        ? 'bg-accent-2'
                        : isErrorAudioBook
                          ? 'bg-rose-500'
                          : 'bg-accent'
                    }`}
                    style={{
                      left: `${barStartPercent}%`,
                      width: `${barFillPercent}%`,
                    }}
                  />
                </div>
                {showRangeBar && (
                  <div className={`mt-1 flex items-center justify-between gap-2 whitespace-nowrap text-[10px] leading-normal tabular-nums ${sheetPalette.muted}`}>
                    <span className="min-w-0 truncate">Bỏ qua: 1–{audioBookRangeSummary.startIndex}</span>
                    <span className="shrink-0 truncate">Phạm vi: {rangeStartDisplay}–{displayTotalChunks}</span>
                  </div>
                )}
                {(chunkDetailLabel || displayedModelName || isDownloadingAudioBook) && (
                  <div className="mt-1.5 flex items-center justify-between gap-2 whitespace-nowrap text-[11px] leading-normal tabular-nums">
                    <span className={`min-w-0 truncate py-0.5 ${sheetPalette.muted}`}>
                      {chunkDetailLabel || '\u00A0'}
                    </span>
                    {displayedModelName && (
                      <span className="shrink-0 rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold leading-tight text-accent">
                        {displayedModelName}
                      </span>
                    )}
                  </div>
                )}
                {isErrorAudioBook ? (
                  <div
                    role="alert"
                    className={`mt-2 rounded-xl border px-3 py-2 text-[11px] leading-relaxed break-words ${sheetPalette.roseBanner}`}
                  >
                    {audioBookDownload.message || 'Tải AudioBook offline tạm gián đoạn.'}
                    {isPaused400AudioBook && (
                      <div className="mt-2 space-y-1.5">
                        {activeManifest?.chunks
                          .filter((chunk) => chunk.status === 'paused_400')
                          .map((chunk) => (
                            <div
                              key={chunk.entryId || `${chunk.index}-${chunk.splitDepth || 0}-${chunk.subIndex || 0}`}
                              className="flex items-center justify-between gap-2"
                            >
                              <span>Đoạn {chunk.index + 1} · tạm dừng 400</span>
                              <button
                                type="button"
                                onClick={() => void skipPaused400ChunkInSheet(chunk.index)}
                                className="shrink-0 rounded-lg border border-current px-2 py-1 text-[10px] font-bold"
                              >
                                Bỏ qua
                              </button>
                            </div>
                          ))}
                        <div className="flex flex-wrap gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => void startAudioBookDownload(undefined, { continueOnPaused400: true })}
                            className="rounded-lg border border-current px-2.5 py-1 text-[10px] font-bold"
                          >
                            Tải tiếp đoạn khác
                          </button>
                          <button
                            type="button"
                            onClick={() => void startAudioBookDownload(undefined, { paused400Policy: 'skip' })}
                            className="rounded-lg border border-current/60 px-2.5 py-1 text-[10px] font-semibold"
                          >
                            Tự bỏ qua lỗi 400
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ) : isRemoteAudioBookPendingSync ? (
                  <div
                    role="status"
                    className={`mt-2 rounded-xl border px-3 py-2 text-xs leading-snug ${sheetPalette.amberBanner}`}
                  >
                    <p className="font-medium">
                      {formatRemoteAudioBookSyncNotice(remoteAudioBookUpdatedBy)}
                    </p>
                    {remoteAudioBookRecheckHint && (
                      <p className="mt-0.5 text-[11px] opacity-85">{remoteAudioBookRecheckHint}</p>
                    )}
                  </div>
                ) : (
                  <p
                    title={compactDownloadMessage || undefined}
                    className={`mt-1 block w-full min-w-0 truncate whitespace-nowrap py-0.5 text-[11px] leading-normal tabular-nums ${sheetPalette.muted}`}
                  >
                    {compactDownloadMessage || '\u00A0'}
                  </p>
                )}
              </div>

              {audioBookDeleteConfirm && (
                <div className={`py-2.5 ${sheetPalette.roseText}`}>
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-xs font-bold">Xóa gói AudioBook đã tải?</p>
                    <div className="flex shrink-0 gap-2">
                      <button
                        type="button"
                        onClick={() => setAudioBookDeleteConfirm(false)}
                        className={`h-9 rounded-xl border px-3 text-xs font-bold ${sheetPalette.raised} ${sheetPalette.text}`}
                      >
                        Hủy
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteAudioBook()}
                        className="h-9 rounded-xl bg-rose-600 px-3 text-xs font-bold text-white hover:bg-rose-700"
                      >
                        Xóa
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {isRemoteAudioBookPendingSync && remoteAudioBookOverwriteConfirm && (
                <div className={`py-2.5 ${sheetPalette.amberText}`}>
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-xs font-bold">Tạo bản mới trên máy này?</p>
                    <div className="flex shrink-0 gap-2">
                      <button
                        type="button"
                        onClick={() => setRemoteAudioBookOverwriteConfirm(false)}
                        className={`h-9 rounded-xl border px-3 text-xs font-bold ${sheetPalette.raised} ${sheetPalette.text}`}
                      >
                        Hủy
                      </button>
                      <button
                        type="button"
                        onClick={() => void startAudioBookDownload(undefined, { allowOverwriteRemoteSync: true })}
                        className="h-9 rounded-xl bg-accent px-3 text-xs font-bold text-white hover:bg-accent-hover"
                      >
                        Tải lại
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <footer className={`shrink-0 border-t px-4 py-2.5 ${sheetPalette.border} ${sheetPalette.surface}`}>
          <div className="flex gap-2">
            {(audioBookAvailability === 'complete' || isShowingRangeComplete) && !isDownloadingAudioBook ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    closeAudioBookSheet();
                    if (!isTtsCurrentlyPlaying) {
                      void startReadingAloud({ forceUseManifestFromCurrentPosition: true });
                    }
                  }}
                  className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-accent-2 px-3 text-xs sm:text-sm font-bold text-white hover:bg-accent-2-hover active:scale-[0.98] transition-transform"
                >
                  <Play className="h-4 w-4 fill-current shrink-0" />
                  <span>Nghe offline</span>
                </button>
                {hasManifestLanguageMismatch && (
                  <button
                    type="button"
                    onClick={() => void startAudioBookDownload(commonVoiceConfig)}
                    className="flex h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent px-3 text-xs sm:text-sm font-bold text-white hover:bg-accent-hover active:scale-[0.98] transition-transform"
                  >
                    <Download className="h-4 w-4 shrink-0" />
                    <span className="truncate">Tải lại ({getLanguageDisplayLabel(targetVoiceLanguage)})</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setAudioBookDeleteConfirm(true)}
                  aria-label="Xóa AudioBook đã tải"
                  className={`flex h-11 items-center justify-center gap-1.5 rounded-xl border px-3 sm:px-4 text-xs sm:text-sm font-bold ${sheetPalette.dangerOutline}`}
                >
                  <Trash2 className="h-4 w-4 shrink-0" />
                  <span>Xóa</span>
                </button>
              </>
            ) : isDownloadingAudioBook ? (
              <button
                type="button"
                onClick={pauseAudioBookDownload}
                disabled={isPausingAudioBook}
                className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-amber-500 px-4 text-sm font-bold text-white hover:bg-amber-600 disabled:opacity-70 active:scale-[0.98] transition-transform"
              >
                {isPausingAudioBook
                  ? <LoaderCircle className="h-4 w-4 animate-spin" />
                  : <Pause className="h-4 w-4 fill-current" />}
                <span>{isPausingAudioBook ? 'Đang tạm dừng…' : 'Tạm dừng'}</span>
              </button>
            ) : hasPartialProgress ? (
              <>
                <button
                  type="button"
                  onClick={() => void startAudioBookDownload()}
                  className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-accent px-4 text-sm font-bold text-white hover:bg-accent-hover active:scale-[0.98] transition-transform"
                >
                  <Download className="h-4 w-4" />
                  <span className="tabular-nums">
                    {isPaused400AudioBook
                      ? `Thử lại (400) · ${displayPercent}%`
                      : isErrorAudioBook
                        ? `Thử tải tiếp · ${displayPercent}%`
                        : hasManifestLanguageMismatch
                          ? `Tải lại (${getLanguageDisplayLabel(targetVoiceLanguage)})`
                          : isRangeComplete && !downloadPrioritizeCurrent
                            ? `Tải bù từ đầu · ${displayPercent}%`
                            : `Tải tiếp · ${displayPercent}%`}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setAudioBookDeleteConfirm(true)}
                  aria-label="Xóa AudioBook đã tải"
                  className={`flex h-11 items-center justify-center gap-1.5 rounded-xl border px-3.5 text-sm font-bold ${sheetPalette.dangerOutline}`}
                >
                  <Trash2 className="h-4 w-4" />
                  <span>Xóa</span>
                </button>
              </>
            ) : isRemoteAudioBookPendingSync ? (
              <>
                <button
                  type="button"
                  onClick={() => void recheckRemoteAudioBook()}
                  disabled={isRecheckingRemoteAudioBook}
                  className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-accent px-4 text-sm font-bold text-white hover:bg-accent-hover disabled:opacity-70 active:scale-[0.98] transition-transform"
                >
                  {isRecheckingRemoteAudioBook
                    ? <LoaderCircle className="h-4 w-4 animate-spin" />
                    : <RotateCcw className="h-4 w-4" />}
                  <span>{isRecheckingRemoteAudioBook ? 'Đang kiểm tra…' : 'Kiểm tra lại'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRemoteAudioBookOverwriteConfirm(true)}
                  className={`flex h-11 items-center justify-center gap-1.5 rounded-xl border px-4 text-sm font-bold ${sheetPalette.raised} ${sheetPalette.text}`}
                >
                  <Download className="h-4 w-4" />
                  <span>Tải lại</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => void startAudioBookDownload()}
                className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-accent px-4 text-sm font-bold text-white hover:bg-accent-hover active:scale-[0.98] transition-transform"
              >
                <Download className="h-4 w-4" />
                <span className="truncate tabular-nums">
                  {isPaused400AudioBook
                    ? 'Thử lại đoạn lỗi (400)'
                    : isErrorAudioBook
                      ? 'Thử tải lại'
                      : isPreviewReady && previewDownloadChunks > 0
                        ? `Tải AudioBook (${previewPrefix}${previewDownloadChunks} đoạn)`
                        : 'Tải AudioBook'}
                </span>
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  );
};
