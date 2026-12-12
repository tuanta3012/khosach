import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  List,
  LoaderCircle,
  Minus,
  Moon,
  Pause,
  Plus,
  Play,
  RotateCcw,
  Sun,
  Volume2,
  X,
} from 'lucide-react';
import { BackgroundReaderAudio, EbookFolderPicker } from '@khosach/ebook-folder-picker';
import {
  createBookReaderEngine,
  getReaderFormat,
  type BookReaderEngine,
  type ReaderContentsItem,
  type ReaderFormat,
  type ReaderLocation,
  type ReaderTextUnit,
  type ReaderTapAction,
  type ReaderTheme,
} from '../services/bookReaderEngine';
import {
  loadReaderProgress,
  recordReaderOpened,
  saveReaderProgress,
  type ReaderProgress,
} from '../utils/readerProgressStorage';
import { registerBackButtonHandler } from '../services/backButtonService';
import {
  READER_TTS_VOICES,
  blobToBase64,
  chunkReaderText,
  generateReaderTtsAudio,
  loadReaderTtsSettings,
  saveReaderTtsSettings,
  type ReaderTtsSettings,
} from '../services/readerTtsService';
import type { ReaderTextChunk } from '../services/readerTextChunker';
import { log } from '../utils/logger';
import { useKeepScreenAwake } from '../hooks/useKeepScreenAwake';

interface ReaderViewProps {
  title: string;
  filePath: string;
  folderUri?: string;
  onClose: () => void;
  onReaderOpened?: (openedAt: number) => Promise<void>;
}

const READER_THEMES: Array<{ value: ReaderTheme; label: string }> = [
  { value: 'light', label: 'Sáng' },
  { value: 'sepia', label: 'Sepia' },
  { value: 'dark', label: 'Tối' },
];

type TtsPlayerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'error' | 'finished';

interface PreparedReaderChunk extends ReaderTextChunk {
  unitId: string;
  locator: string;
  progress: number;
  current?: number;
  total?: number;
  resumeOffset: number;
}

interface PreparedReaderUnit {
  source: ReaderTextUnit;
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

function getReaderErrorMessage(error: unknown, format: ReaderFormat): string {
  const detail = error instanceof Error ? error.message : 'Lỗi không xác định.';
  if (format === 'pdf') {
    return `Không thể đọc tệp PDF. Hãy kiểm tra tệp có bị hỏng hoặc được bảo vệ hay không. (${detail})`;
  }
  if (format === 'epub') {
    return `Không thể đọc tệp EPUB. Hãy kiểm tra tệp có bị hỏng hoặc được bảo vệ hay không. (${detail})`;
  }
  return 'Định dạng ebook này chưa được hỗ trợ.';
}

function destroyReaderEngineSafely(engine: BookReaderEngine | null, reason: string): void {
  if (!engine) return;
  try {
    engine.destroy();
  } catch (error) {
    console.error(`[Reader] Không thể dọn trình đọc (${reason}):`, error);
  }
}

export const ReaderView: React.FC<ReaderViewProps> = ({
  title,
  filePath,
  folderUri,
  onClose,
  onReaderOpened,
}) => {
  const format = useMemo(() => getReaderFormat(filePath), [filePath]);
  const fileKey = useMemo(() => JSON.stringify([folderUri || '', filePath]), [folderUri, filePath]);
  const contentRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<BookReaderEngine | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const latestLocationRef = useRef<ReaderLocation | null>(null);
  const userInteractedRef = useRef(false);
  const progressRestoreRef = useRef<Promise<void> | null>(null);
  const speechAbortRef = useRef<AbortController | null>(null);
  const speechAudioRef = useRef<HTMLAudioElement | null>(null);
  const speechAudioUrlRef = useRef<string | null>(null);
  const nativePlaybackIdRef = useRef<string | null>(null);
  const playbackProgressSyncAtRef = useRef(0);
  const lastSyncedOffsetRef = useRef(-1);
  const lastProgressSaveAtRef = useRef(0);
  const toggleTtsPlaybackRef = useRef<() => Promise<void>>(async () => undefined);
  const moveTtsChunkRef = useRef<(direction: -1 | 1) => Promise<void>>(async () => undefined);
  const cancelTtsSessionRef = useRef<(clearCursor: boolean, status: TtsPlayerStatus, message: string) => void>(() => undefined);
  const ttsPositionRef = useRef<ReaderProgress['tts'] | null>(null);
  const ttsUnitsRef = useRef<PreparedReaderUnit[]>([]);
  const ttsCursorRef = useRef({ unitIndex: 0, chunkIndex: 0 });
  const ttsNavigationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const prefetchedAudioRef = useRef<{
    key: string;
    promise: ReturnType<typeof generateReaderTtsAudio>;
  } | null>(null);
  const ttsPlayerStatusRef = useRef<TtsPlayerStatus>('idle');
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
  const [contents, setContents] = useState<ReaderContentsItem[]>([]);
  const [theme, setTheme] = useState<ReaderTheme>('light');
  const [fontSize, setFontSize] = useState(18);
  const [pdfZoom, setPdfZoom] = useState(1);
  const [selectedTocLocator, setSelectedTocLocator] = useState('');
  const [contentsOpen, setContentsOpen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [saveError, setSaveError] = useState('');
  const [retryIndex, setRetryIndex] = useState(0);
  const [ttsSettings, setTtsSettings] = useState<ReaderTtsSettings>(loadReaderTtsSettings);
  const [draftTtsSettings, setDraftTtsSettings] = useState<ReaderTtsSettings>(loadReaderTtsSettings);
  const [ttsSettingsOpen, setTtsSettingsOpen] = useState(false);
  const [activeGenderTab, setActiveGenderTab] = useState<'all' | 'male' | 'female'>('all');
  const [activeVoiceRole, setActiveVoiceRole] = useState<'narratorVoice' | 'characterVoice'>('narratorVoice');
  const voicePreviewActiveRef = useRef(false);
  const [ttsPlayerStatus, setTtsPlayerStatus] = useState<TtsPlayerStatus>('idle');
  const [ttsPlayerMessage, setTtsPlayerMessage] = useState('');
  const [ttsChunkLabel, setTtsChunkLabel] = useState('');
  useKeepScreenAwake(true);

  const updateTtsPlayerState = (nextStatus: TtsPlayerStatus, message: string) => {
    const previousStatus = ttsPlayerStatusRef.current;
    ttsPlayerStatusRef.current = nextStatus;
    setTtsPlayerStatus(nextStatus);
    setTtsPlayerMessage(message);
    if (previousStatus !== nextStatus || message) {
      log.tts('player.state', {
        from: previousStatus,
        to: nextStatus,
        message,
        format,
        locator: latestLocationRef.current?.locator || undefined,
      });
    }
  };

  const clearTtsAudio = () => {
    nativePlaybackIdRef.current = null;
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

  const cancelTtsSession = (clearCursor: boolean, status: TtsPlayerStatus, message: string) => {
    if (speechAbortRef.current || ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading') {
      log.tts('player.session.cancel', {
        clearCursor,
        status,
        format,
        locator: latestLocationRef.current?.locator || undefined,
      });
    }
    speechAbortRef.current?.abort();
    speechAbortRef.current = null;
    clearTtsAudio();
    if (isNativeBackgroundAudio) {
      void BackgroundReaderAudio.stopSession().catch(() => undefined);
    }
    prefetchedAudioRef.current = null;
    if (clearCursor) {
      ttsPositionRef.current = null;
      ttsUnitsRef.current = [];
      ttsCursorRef.current = { unitIndex: 0, chunkIndex: 0 };
      lastSyncedOffsetRef.current = -1;
      setTtsChunkLabel('');
    }
    updateTtsPlayerState(status, message);
  };

  useEffect(() => {
    let cancelled = false;
    let cachedFileName: string | null = null;
    let engine: BookReaderEngine | null = null;
    let positionRestoreSettled = false;
    let pendingLocation: ReaderLocation | null = null;
    const attemptId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

    const reportSaveError = (error: unknown) => {
      console.error(`[Reader][${attemptId}] phase=progress.save event=failure`, error);
      setSaveError('Không lưu được vị trí đọc.');
    };

    const scheduleProgressSave = (nextLocation: ReaderLocation) => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        const startedAt = Date.now();
        const tts = ttsPositionRef.current;
        console.info(`[Reader][${attemptId}] phase=progress.save event=start`);
        void saveReaderProgress({
          fileKey,
          format,
          locator: nextLocation.locator,
          progress: nextLocation.progress,
          updatedAt: Date.now(),
          ...(tts ? { tts } : {}),
        }).then(() => {
          console.info(`[Reader][${attemptId}] phase=progress.save event=success durationMs=${Date.now() - startedAt}`);
        }).catch(reportSaveError);
      }, 700);
    };

    const persistLocation = (nextLocation: ReaderLocation) => {
      latestLocationRef.current = nextLocation;
      setLocation(nextLocation);
      setSaveError('');
      log.tts('reader.location.changed', {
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
      scheduleProgressSave(nextLocation);
    };

    async function traceStage<T>(
      stage: string,
      operation: () => Promise<T>,
      timeoutMs: number,
      timeoutMessage: string,
    ): Promise<T> {
      const startedAt = Date.now();
      console.info(`[Reader][${attemptId}] phase=${stage} event=start`);
      try {
        const result = await withTimeout(operation(), timeoutMs, timeoutMessage);
        console.info(`[Reader][${attemptId}] phase=${stage} event=success durationMs=${Date.now() - startedAt}`);
        return result;
      } catch (error) {
        console.error(
          `[Reader][${attemptId}] phase=${stage} event=failure durationMs=${Date.now() - startedAt}`,
          error,
        );
        throw error;
      }
    }

    const updateLoadingStage = (message: string) => {
      setLoadingMessage(message);
      console.info(`[Reader][${attemptId}] stage="${message}" format=${format}`);
    };

    const loadReader = async () => {
      userInteractedRef.current = false;
      progressRestoreRef.current = null;
      latestLocationRef.current = null;
      ttsPositionRef.current = null;
      ttsUnitsRef.current = [];
      setStatus('loading');
      setErrorMessage('');
      setContents([]);
      setContentsOpen(false);
      setSelectedTocLocator('');
      setLocation({ locator: '', progress: 0 });
      updateLoadingStage('Đang chuẩn bị mở ebook…');
      console.info(`[Reader][${attemptId}] event=open format=${format}`);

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

        updateLoadingStage('Đang sao chép tệp từ thư mục…');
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
              console.error('[Reader] Không thể dọn tệp ebook tạm sau timeout:', cleanupError);
            });
          throw error;
        });
        cachedFileName = cacheResult.fileName;
        if (cancelled) {
          await EbookFolderPicker.deleteCachedEbook({ fileName: cachedFileName })
            .catch((error: unknown) => {
              console.error('[Reader] Không thể dọn tệp ebook tạm:', error);
            });
          cachedFileName = null;
          return;
        }

        updateLoadingStage('Đang nạp dữ liệu tệp…');
        const cacheUri = await traceStage(
          'cache.uri',
          () => Filesystem.getUri({
            path: cacheResult.fileName,
            directory: Directory.Cache,
          }),
          15000,
          'Quá thời gian truy cập tệp tạm trên thiết bị.',
        );
        const controller = new AbortController();
        let response: Response;
        let source: ArrayBuffer;
        try {
          response = await traceStage(
            'file.fetch',
            () => fetch(Capacitor.convertFileSrc(cacheUri.uri), { signal: controller.signal }),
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
          console.info(`[Reader][${attemptId}] phase=file.read bytes=${source.byteLength}`);
        } finally {
          controller.abort();
        }
        if (cancelled) return;

        updateLoadingStage('Đang khôi phục vị trí đọc…');
        const progressPromise = traceStage(
          'progress.load',
          () => loadReaderProgress(fileKey),
          10000,
          'Quá thời gian đọc vị trí đã lưu.',
        ).catch((error: unknown) => {
          console.warn(`[Reader][${attemptId}] phase=progress.load fallback=first-page`, error);
          if (!cancelled) setSaveError('Không tải được vị trí cũ; tiếp tục từ đầu.');
          return null;
        });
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
          (action: ReaderTapAction) => {
            log.tts('reader.tap-navigation', { format, action });
            if (action === 'toggle-controls') {
              setControlsVisible((visible) => !visible);
              return;
            }
            const currentEngine = engineRef.current;
            if (!currentEngine) return;
            cancelTtsSession(true, 'idle', '');
            userInteractedRef.current = true;
            const restore = progressRestoreRef.current;
            void Promise.resolve(restore)
              .catch(() => undefined)
              .then(() => action === 'previous'
                ? currentEngine.previous()
                : currentEngine.next())
              .catch((error: unknown) => {
                console.error('[Reader] Thao tác chạm chuyển vị trí thất bại:', error);
                setSaveError('Không thể chuyển đến vị trí này.');
              });
          },
        );
        engine = activeEngine;
        engineRef.current = activeEngine;
        updateLoadingStage('Đang phân tích nội dung sách…');
        await traceStage(
          'engine.open',
          () => activeEngine.open(source, null),
          90000,
          'Quá thời gian phân tích ebook. Tệp có thể bị lỗi hoặc quá lớn.',
        );
        if (cancelled) return;

        setContents(activeEngine.getContents());
        setStatus('ready');
        console.info(`[Reader][${attemptId}] event=ready format=${format}`);
        const openedAt = Date.now();
        void recordReaderOpened(fileKey, format, openedAt).catch((error: unknown) => {
          console.error('[ReaderProgress] Không thể cập nhật thời gian mở sách:', error);
          if (!cancelled) setSaveError('Không lưu được thời gian mở sách.');
        });
        if (format === 'epub' && onReaderOpened) {
          void onReaderOpened(openedAt).catch((error: unknown) => {
            console.error('[ReaderProgress] Không thể lưu thời gian mở ebook vào JSON:', error);
            if (!cancelled) setSaveError('Không lưu được nhật ký mở ebook vào file JSON.');
          });
        }
        void progressPromise.then(async (savedProgress) => {
          if (cancelled || engineRef.current !== activeEngine) return;

          if (savedProgress?.format === format && savedProgress.locator && !userInteractedRef.current) {
            const openingLocation = pendingLocation;
            pendingLocation = null;
            try {
              console.info(`[Reader][${attemptId}] phase=progress.restore event=start`);
              const restore = traceStage(
                'progress.restore',
                () => activeEngine.goTo(savedProgress.locator),
                20000,
                'Quá thời gian khôi phục vị trí đọc.',
              );
              progressRestoreRef.current = restore;
              try {
                await restore;
              } finally {
                if (progressRestoreRef.current === restore) {
                  progressRestoreRef.current = null;
                }
              }
              const restoredEventLocation = pendingLocation;
              pendingLocation = null;
              const restoredProgress = Number.isFinite(savedProgress.progress)
                ? Math.min(1, Math.max(0, savedProgress.progress))
                : restoredEventLocation?.progress ?? openingLocation?.progress ?? 0;
              const restoredLocation: ReaderLocation = {
                locator: savedProgress.locator,
                progress: restoredProgress,
                ...(restoredEventLocation?.current !== undefined
                  ? { current: restoredEventLocation.current }
                  : {}),
                ...(restoredEventLocation?.total !== undefined
                  ? { total: restoredEventLocation.total }
                  : {}),
              };
              latestLocationRef.current = restoredLocation;
              setLocation(restoredLocation);
              positionRestoreSettled = true;
              ttsPositionRef.current =
                savedProgress.tts?.locator === savedProgress.locator ? savedProgress.tts : null;
              log.tts('reader.progress.restored', {
                format,
                locator: savedProgress.locator,
                progress: restoredProgress,
                hasTtsCursor: Boolean(ttsPositionRef.current),
                ttsOffset: ttsPositionRef.current?.offset,
              });
            } catch (error) {
              positionRestoreSettled = true;
              pendingLocation = null;
              console.error(`[Reader][${attemptId}] phase=progress.restore fallback=current-position`, error);
              setSaveError('Không thể khôi phục vị trí cũ; tiếp tục tại vị trí hiện tại.');
              if (openingLocation) scheduleProgressSave(openingLocation);
              return;
            }
          } else {
            console.info(
              `[Reader][${attemptId}] phase=progress.restore event=skipped reason=${
                userInteractedRef.current ? 'user-interaction' : 'no-matching-position'
              }`,
            );
          }

          positionRestoreSettled = true;
          if (pendingLocation) scheduleProgressSave(pendingLocation);
        });
      } catch (error) {
        if (cancelled) return;
        destroyReaderEngineSafely(engine, 'mở sách thất bại');
        engine = null;
        engineRef.current = null;
        if (cachedFileName) {
          void EbookFolderPicker.deleteCachedEbook({ fileName: cachedFileName })
            .catch((cleanupError: unknown) => {
              console.error('[Reader] Không thể dọn tệp ebook tạm:', cleanupError);
            });
          cachedFileName = null;
        }
        console.error(`[Reader][${attemptId}] event=open-failure format=${format}`, error);
        setErrorMessage(getReaderErrorMessage(error, format));
        setStatus('error');
      }
    };

    void loadReader();

    return () => {
      cancelled = true;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (latestLocationRef.current) {
        if (positionRestoreSettled) {
          void saveReaderProgress({
            fileKey,
            format,
            locator: latestLocationRef.current.locator,
            progress: latestLocationRef.current.progress,
            updatedAt: Date.now(),
            ...(ttsPositionRef.current ? { tts: ttsPositionRef.current } : {}),
          }).catch(reportSaveError);
        }
      }
      destroyReaderEngineSafely(engine, 'đóng màn hình');
      if (engineRef.current === engine) engineRef.current = null;
      if (cachedFileName) {
        void EbookFolderPicker.deleteCachedEbook({ fileName: cachedFileName })
          .catch((error: unknown) => {
            console.error('[Reader] Không thể dọn tệp ebook tạm:', error);
          });
      }
    };
  }, [fileKey, filePath, folderUri, format, onReaderOpened, retryIndex]);

  useEffect(() => {
    if (status !== 'ready') return;
    engineRef.current?.setTheme(theme);
  }, [status, theme]);

  useEffect(() => {
    if (status !== 'ready') return;
    engineRef.current?.setFontSize(format === 'pdf' ? pdfZoom : fontSize);
  }, [fontSize, format, pdfZoom, status]);

  useEffect(() => {
    const contentElement = contentRef.current;
    if (!contentElement || (format !== 'pdf' && format !== 'epub') || status !== 'ready') return;
    if (typeof ResizeObserver === 'undefined') return;
    let rafId = 0;
    const observer = new ResizeObserver(() => {
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        engineRef.current?.resize?.();
      });
    });
    observer.observe(contentElement);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [format, status]);

  const runEngineAction = async (action: (engine: BookReaderEngine) => Promise<void>) => {
    const engine = engineRef.current;
    if (!engine) return;
    log.tts('reader.manual-navigation', {
      format,
      fromLocator: latestLocationRef.current?.locator || undefined,
    });
    cancelTtsSession(true, 'idle', '');
    userInteractedRef.current = true;
    try {
      await progressRestoreRef.current?.catch(() => undefined);
      await action(engine);
    } catch (error) {
      console.error('[Reader] Thao tác đọc sách thất bại:', error);
      setSaveError('Không thể chuyển đến vị trí này.');
    }
  };

  const adjustTextSize = (direction: -1 | 1) => {
    const engine = engineRef.current;
    if (!engine) return;
    if (format === 'pdf') {
      const nextZoom = Math.min(2.2, Math.max(0.7, pdfZoom + direction * 0.15));
      setPdfZoom(nextZoom);
      return;
    }
    const nextSize = Math.min(30, Math.max(12, fontSize + direction * 2));
    setFontSize(nextSize);
  };

  const prepareReaderUnit = async (
    source: ReaderTextUnit,
    startOffset = source.startOffset,
  ): Promise<PreparedReaderUnit> => {
    if (startOffset >= source.text.length) {
      log.tts('reader.unit.empty-from-position', {
        format,
        sourceId: source.id,
        textCharacters: source.text.length,
        startOffset,
      });
      return { source, chunks: [], firstChunkIndex: 0 };
    }
    const textChunks = chunkReaderText(source.text);
    let firstChunkIndex = textChunks.findIndex((chunk) => chunk.endOffset > startOffset);
    if (firstChunkIndex < 0 && textChunks.length) firstChunkIndex = textChunks.length - 1;
    if (firstChunkIndex > 0 || (firstChunkIndex === 0 && startOffset > textChunks[0].startOffset)) {
      const currentChunk = textChunks[firstChunkIndex];
      textChunks[firstChunkIndex] = {
        ...currentChunk,
        text: source.text.slice(startOffset, currentChunk.endOffset),
        startOffset,
      };
    }
    const chunks = await Promise.all(textChunks.map(async (chunk) => {
      const position = await source.positionAtOffset(chunk.startOffset);
      return {
        ...chunk,
        unitId: source.id,
        locator: position.locator,
        progress: position.progress,
        current: position.current,
        total: position.total,
        resumeOffset: position.resumeOffset ?? chunk.startOffset,
      };
    }));
    log.tts('reader.unit.prepared', {
      format,
      sourceId: source.id,
      textCharacters: source.text.length,
      startOffset,
      chunkCount: chunks.length,
      chunkLengths: chunks.map((chunk) => chunk.text.length),
    });
    return { source, chunks, firstChunkIndex: Math.max(0, firstChunkIndex) };
  };

  const ensureAdjacentUnit = async (
    unitIndex: number,
    direction: -1 | 1,
  ): Promise<{ unit: PreparedReaderUnit; index: number } | null> => {
    const units = ttsUnitsRef.current;
    if (direction > 0) {
      if (units[unitIndex + 1]) return { unit: units[unitIndex + 1], index: unitIndex + 1 };
      const current = units[unitIndex];
      if (!current || unitIndex !== units.length - 1) return null;
      const source = await engineRef.current?.getAdjacentTextUnit(current.source.id, 1);
      if (!source) return null;
      const next = await prepareReaderUnit(source);
      if (!next.chunks.length) return null;
      units.push(next);
      return { unit: next, index: units.length - 1 };
    }

    if (unitIndex > 0 && units[unitIndex - 1]) {
      return { unit: units[unitIndex - 1], index: unitIndex - 1 };
    }
    const current = units[unitIndex];
    if (!current || unitIndex !== 0) return null;
    const source = await engineRef.current?.getAdjacentTextUnit(current.source.id, -1);
    if (!source) return null;
    const previous = await prepareReaderUnit(source);
    if (!previous.chunks.length) return null;
    units.unshift(previous);
    ttsCursorRef.current = {
      ...ttsCursorRef.current,
      unitIndex: ttsCursorRef.current.unitIndex + 1,
    };
    return { unit: previous, index: 0 };
  };

  const getAdjacentChunk = async (
    cursor: { unitIndex: number; chunkIndex: number },
    direction: -1 | 1,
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
    const adjacent = await ensureAdjacentUnit(cursor.unitIndex, direction);
    if (!adjacent) return null;
    const chunkIndex = direction > 0 ? 0 : adjacent.unit.chunks.length - 1;
    return {
      chunk: adjacent.unit.chunks[chunkIndex],
      cursor: { unitIndex: adjacent.index, chunkIndex },
    };
  };

  const getAudioKey = (chunk: PreparedReaderChunk) =>
    `${chunk.unitId}:${chunk.startOffset}:${JSON.stringify(ttsSettings)}`;

  const getChunkAudio = (
    chunk: PreparedReaderChunk,
    signal: AbortSignal,
  ): ReturnType<typeof generateReaderTtsAudio> => {
    const key = getAudioKey(chunk);
    if (prefetchedAudioRef.current?.key === key) {
      const prefetched = prefetchedAudioRef.current.promise;
      prefetchedAudioRef.current = null;
      return prefetched;
    }
    return generateReaderTtsAudio(chunk.text, ttsSettings, signal);
  };

  const saveTtsPosition = async (chunk: PreparedReaderChunk) => {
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
        console.error('[Reader TTS] Không thể lưu vị trí nghe:', error);
        log.tts('reader.position.sync.failure', {
          format,
          locator: chunk.locator,
          message: error instanceof Error ? error.message : String(error),
        });
        setSaveError('Không lưu được vị trí nghe sách.');
      }
      if (!isCurrentPosition()) return;
      if (typeof document === 'undefined' || !document.hidden) {
        const engine = engineRef.current;
        if (engine) await engine.goTo(chunk.locator);
      }
    });
    ttsNavigationQueueRef.current = operation;
    await operation;
  };

  const syncLivePlaybackPosition = async (
    currentTime: number,
    duration: number,
    chunk?: PreparedReaderChunk,
    unit?: PreparedReaderUnit,
  ) => {
    if (!chunk || !unit || !Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) {
      return;
    }
    const now = Date.now();
    if (now - playbackProgressSyncAtRef.current < 1800) return;

    const fraction = Math.min(1, Math.max(0, currentTime / duration));
    const spokenOffset = Math.round(chunk.startOffset + (chunk.endOffset - chunk.startOffset) * fraction);
    if (
      lastSyncedOffsetRef.current >= 0 &&
      Math.abs(spokenOffset - lastSyncedOffsetRef.current) < 160 &&
      fraction < 0.96
    ) {
      return;
    }

    playbackProgressSyncAtRef.current = now;
    lastSyncedOffsetRef.current = spokenOffset;

    try {
      const pos = await unit.source.positionAtOffset(spokenOffset);
      const nextTts = { locator: pos.locator, offset: pos.resumeOffset ?? spokenOffset };
      ttsPositionRef.current = nextTts;
      latestLocationRef.current = pos;
      setLocation(pos);

      if (typeof document === 'undefined' || !document.hidden) {
        const unitFraction = pos.locatorProgress ?? (spokenOffset / Math.max(1, unit.source.text.length));
        void engineRef.current?.syncTtsPosition?.(pos.locator, unitFraction);
      }

      if (now - lastProgressSaveAtRef.current >= 5000) {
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
      console.warn('[Reader TTS] Không thể đồng bộ vị trí trang theo audio:', error);
    }
  };

  const playReaderAudio = async (
    audioBlob: Blob,
    signal: AbortSignal,
    context?: {
      subtitle?: string;
      chunk?: PreparedReaderChunk;
      unit?: PreparedReaderUnit;
    },
  ): Promise<void> => {
    if (signal.aborted) throw new DOMException('Đã dừng đọc sách.', 'AbortError');

    if (isNativeBackgroundAudio) {
      const base64 = await blobToBase64(audioBlob);
      if (signal.aborted) throw new DOMException('Đã dừng đọc sách.', 'AbortError');
      const bookTitle = title || filePath.split('/').pop() || 'Kho sách';
      const subtitle = context?.subtitle || 'Đang phát đọc sách';

      let activePlaybackId = '';
      const listeners: Array<{ remove: () => Promise<void> }> = [];
      let cleanedUp = false;

      const cleanupListeners = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (nativePlaybackIdRef.current === activePlaybackId) {
          nativePlaybackIdRef.current = null;
        }
        for (const handle of listeners) {
          void handle.remove().catch(() => undefined);
        }
      };

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finishResolve = () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', handleAbort);
          cleanupListeners();
          resolve();
        };
        const finishReject = (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', handleAbort);
          cleanupListeners();
          reject(error);
        };
        const handleAbort = () => {
          log.tts('audio.playback.aborted', { format, audioBytes: audioBlob.size, native: true });
          void BackgroundReaderAudio.pauseAudio().catch(() => undefined);
          finishReject(new DOMException('Đã dừng đọc sách.', 'AbortError'));
        };
        signal.addEventListener('abort', handleAbort, { once: true });

        void (async () => {
          try {
            listeners.push(
              await BackgroundReaderAudio.addListener('playbackProgress', (event) => {
                if (event.playbackId !== activePlaybackId) return;
                void syncLivePlaybackPosition(
                  event.currentTime,
                  event.duration,
                  context?.chunk,
                  context?.unit,
                );
              }),
              await BackgroundReaderAudio.addListener('playbackEnded', (event) => {
                if (event.playbackId !== activePlaybackId) return;
                log.tts('audio.playback.ended', { format, audioBytes: audioBlob.size, native: true });
                finishResolve();
              }),
              await BackgroundReaderAudio.addListener('playbackError', (event) => {
                if (event.playbackId !== activePlaybackId) return;
                log.tts('audio.playback.error', {
                  format,
                  audioBytes: audioBlob.size,
                  message: event.message,
                  native: true,
                });
                finishReject(new Error(event.message || 'Không phát được âm thanh nền trên thiết bị.'));
              }),
            );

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
            const started = await BackgroundReaderAudio.playAudio({
              base64,
              mimeType: audioBlob.type || 'audio/wav',
              title: bookTitle,
              subtitle,
            });
            activePlaybackId = started.playbackId;
            nativePlaybackIdRef.current = started.playbackId;
            if (signal.aborted) {
              handleAbort();
            }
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
    speechAudioRef.current = audio;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        audio.removeEventListener('ended', handleEnded);
        audio.removeEventListener('error', handleError);
        audio.removeEventListener('timeupdate', handleTimeUpdate);
        signal.removeEventListener('abort', handleAbort);
        if (speechAudioRef.current === audio) speechAudioRef.current = null;
        if (speechAudioUrlRef.current === audioUrl) {
          URL.revokeObjectURL(audioUrl);
          speechAudioUrlRef.current = null;
        }
      };
      const handleTimeUpdate = () => {
        void syncLivePlaybackPosition(
          audio.currentTime,
          audio.duration,
          context?.chunk,
          context?.unit,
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

  const runTtsPlaylist = async (controller: AbortController) => {
    let cursor = { ...ttsCursorRef.current };
    const bookTitle = title || filePath.split('/').pop() || 'Kho sách';
    try {
      while (!controller.signal.aborted) {
        const unit = ttsUnitsRef.current[cursor.unitIndex];
        const chunk = unit?.chunks[cursor.chunkIndex];
        if (!chunk) {
          if (isNativeBackgroundAudio) {
            void BackgroundReaderAudio.stopSession().catch(() => undefined);
          }
          updateTtsPlayerState('finished', 'Đã đọc hết nội dung sách.');
          return;
        }
        ttsCursorRef.current = cursor;
        const label = `Đoạn ${cursor.chunkIndex + 1}/${unit.chunks.length}`;
        setTtsChunkLabel(label);
        log.tts('playlist.chunk.start', {
          format,
          sourceId: unit.source.id,
          chunkIndex: cursor.chunkIndex,
          chunkCount: unit.chunks.length,
          textCharacters: chunk.text.length,
          locator: chunk.locator,
          offset: chunk.resumeOffset,
        });
        updateTtsPlayerState('loading', 'Đang tải âm thanh…');
        if (isNativeBackgroundAudio) {
          void BackgroundReaderAudio.updateMetadata({
            title: bookTitle,
            subtitle: `${label} · Đang tải âm thanh…`,
            state: 'loading',
          }).catch(() => undefined);
        }
        await saveTtsPosition(chunk);
        const audio = await getChunkAudio(chunk, controller.signal);
        if (controller.signal.aborted) return;

        const nextChunkPromise = getAdjacentChunk(cursor, 1).then((next) => {
          if (!next || controller.signal.aborted) return next;
          const key = getAudioKey(next.chunk);
          const promise = generateReaderTtsAudio(next.chunk.text, ttsSettings, controller.signal);
          prefetchedAudioRef.current = { key, promise };
          log.tts('playlist.prefetch.start', {
            sourceId: ttsUnitsRef.current[next.cursor.unitIndex]?.source.id,
            chunkIndex: next.cursor.chunkIndex,
            textCharacters: next.chunk.text.length,
          });
          void promise.catch((error: unknown) => {
            if (!controller.signal.aborted) {
              log.tts('playlist.prefetch.failure', {
                sourceId: ttsUnitsRef.current[next.cursor.unitIndex]?.source.id,
                chunkIndex: next.cursor.chunkIndex,
                message: error instanceof Error ? error.message : String(error),
              });
              console.warn('[Reader TTS] Nạp trước đoạn kế tiếp thất bại:', error);
            }
          });
          return next;
        });
        void nextChunkPromise.catch(() => undefined);
        updateTtsPlayerState('playing', audio.cached
          ? 'Đang phát (đã dùng cache cục bộ).'
          : `Đang phát · ${audio.model}`);
        await playReaderAudio(audio.blob, controller.signal, {
          subtitle: label,
          chunk,
          unit,
        });
        if (controller.signal.aborted) return;
        const next = await nextChunkPromise;
        if (!next) {
          if (isNativeBackgroundAudio) {
            void BackgroundReaderAudio.stopSession().catch(() => undefined);
          }
          updateTtsPlayerState('finished', 'Đã đọc hết nội dung sách.');
          return;
        }
        cursor = next.cursor;
        ttsCursorRef.current = cursor;
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : 'Không thể đọc sách bằng Gemini TTS.';
        console.error('[Reader TTS] Không thể phát playlist:', error);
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
          prefetchedAudioRef.current = null;
        }
      }
    }
  };

  const startReadingAloud = async () => {
    if (ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading') return;
    if (ttsPlayerStatusRef.current === 'finished') {
      ttsUnitsRef.current = [];
      ttsPositionRef.current = null;
      ttsCursorRef.current = { unitIndex: 0, chunkIndex: 0 };
      setTtsChunkLabel('');
    }
    log.tts('player.play.request', {
      format,
      locator: latestLocationRef.current?.locator || undefined,
      hasSavedTtsPosition: Boolean(ttsPositionRef.current),
    });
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
      if (!ttsUnitsRef.current.length) {
        const engine = engineRef.current;
        const source = await engine?.getCurrentTextUnit();
        if (controller.signal.aborted) return;
        if (!source?.text.trim()) throw new Error('Không tìm thấy văn bản ở vị trí sách hiện tại.');
        const savedTts = ttsPositionRef.current;
        const startOffset = savedTts?.locator === source.locator
          ? Math.max(source.startOffset, savedTts.offset)
          : source.startOffset;
        const unit = await prepareReaderUnit(source, startOffset);
        if (controller.signal.aborted) return;
        if (!unit.chunks.length) throw new Error('Không tìm thấy nội dung để đọc từ vị trí hiện tại.');
        ttsUnitsRef.current = [unit];
        ttsCursorRef.current = { unitIndex: 0, chunkIndex: unit.firstChunkIndex };
      }
      if (controller.signal.aborted) return;
      void runTtsPlaylist(controller);
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = error instanceof Error ? error.message : 'Không thể đọc sách bằng Gemini TTS.';
        log.tts('player.play.initialization-failure', {
          format,
          message,
          locator: latestLocationRef.current?.locator || undefined,
        });
        if (isNativeBackgroundAudio) {
          void BackgroundReaderAudio.stopSession().catch(() => undefined);
        }
        updateTtsPlayerState('error', message);
      }
    } finally {
      if (controller.signal.aborted && speechAbortRef.current === controller) {
        speechAbortRef.current = null;
      }
    }
  };

  const toggleTtsPlayback = async () => {
    if (ttsPlayerStatusRef.current === 'playing') {
      log.tts('player.pause.request', { format });
      if (isNativeBackgroundAudio) {
        await BackgroundReaderAudio.pauseAudio().catch(() => undefined);
      } else {
        speechAudioRef.current?.pause();
      }
      updateTtsPlayerState('paused', 'Đã tạm dừng.');
      return;
    }
    if (ttsPlayerStatusRef.current === 'loading') {
      log.tts('player.pause-during-load.request', { format });
      speechAbortRef.current?.abort();
      speechAbortRef.current = null;
      prefetchedAudioRef.current = null;
      clearTtsAudio();
      if (isNativeBackgroundAudio) {
        await BackgroundReaderAudio.pauseAudio().catch(() => undefined);
      }
      updateTtsPlayerState('paused', 'Đã tạm dừng.');
      return;
    }
    if (
      speechAbortRef.current &&
      !speechAbortRef.current.signal.aborted &&
      (isNativeBackgroundAudio ? nativePlaybackIdRef.current !== null : speechAudioRef.current !== null)
    ) {
      log.tts('player.resume.request', { format });
      try {
        if (isNativeBackgroundAudio) {
          await BackgroundReaderAudio.resumeAudio();
        } else if (speechAudioRef.current) {
          await speechAudioRef.current.play();
        }
        updateTtsPlayerState('playing', 'Đang phát.');
      } catch (error) {
        updateTtsPlayerState(
          'error',
          error instanceof Error ? error.message : 'Không thể tiếp tục phát âm thanh.',
        );
      }
      return;
    }
    await startReadingAloud();
  };

  const moveTtsChunk = async (direction: -1 | 1) => {
    const wasPlaying = ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading';
    log.tts('player.chunk-navigation.request', {
      format,
      direction,
      cursor: ttsCursorRef.current,
      wasPlaying,
    });
    speechAbortRef.current?.abort();
    speechAbortRef.current = null;
    clearTtsAudio();
    prefetchedAudioRef.current = null;
    if (isNativeBackgroundAudio && !wasPlaying) {
      void BackgroundReaderAudio.pauseAudio().catch(() => undefined);
    }
    try {
      if (!ttsUnitsRef.current.length) {
        const source = await engineRef.current?.getCurrentTextUnit();
        if (!source?.text.trim()) throw new Error('Không tìm thấy văn bản ở vị trí sách hiện tại.');
        const savedTts = ttsPositionRef.current;
        const startOffset = savedTts?.locator === source.locator
          ? Math.max(source.startOffset, savedTts.offset)
          : source.startOffset;
        const unit = await prepareReaderUnit(source, startOffset);
        ttsUnitsRef.current = [unit];
        ttsCursorRef.current = { unitIndex: 0, chunkIndex: unit.firstChunkIndex };
      }
      const target = await getAdjacentChunk(ttsCursorRef.current, direction);
      if (!target) {
        log.tts('player.chunk-navigation.boundary', { format, direction });
        updateTtsPlayerState('paused', direction < 0 ? 'Đang ở đoạn đầu.' : 'Đã đến cuối nội dung.');
        return;
      }
      ttsCursorRef.current = target.cursor;
      await saveTtsPosition(target.chunk);
      const targetUnit = ttsUnitsRef.current[target.cursor.unitIndex];
      setTtsChunkLabel(`Đoạn ${target.cursor.chunkIndex + 1}/${targetUnit.chunks.length}`);
      log.tts('player.chunk-navigation.success', {
        format,
        direction,
        cursor: target.cursor,
        locator: target.chunk.locator,
      });
      updateTtsPlayerState('paused', direction < 0 ? 'Đã chuyển về đoạn trước.' : 'Đã chuyển sang đoạn sau.');
      if (wasPlaying) await startReadingAloud();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Không thể chuyển đoạn nghe.';
      updateTtsPlayerState('error', message);
    }
  };

  const startVoicePreview = async (voiceOverride?: string) => {
    if (ttsPlayerStatusRef.current === 'loading' || ttsPlayerStatusRef.current === 'playing') {
      cancelTtsSession(false, 'idle', 'Đã dừng nghe thử.');
      voicePreviewActiveRef.current = false;
      return;
    }
    const previewVoice = voiceOverride || draftTtsSettings[
      draftTtsSettings.mode === 'dialogue' ? activeVoiceRole : 'singleVoice'
    ];
    voicePreviewActiveRef.current = true;
    log.tts('voice-preview.start', {
      format,
      narratorVoice: previewVoice,
      mode: draftTtsSettings.mode,
    });
    cancelTtsSession(false, 'loading', `Đang tạo giọng thử (${previewVoice})…`);
    const controller = new AbortController();
    speechAbortRef.current = controller;
    try {
      const result = await generateReaderTtsAudio(
        'Xin chào, mời bạn cùng lắng nghe câu chuyện bằng giọng đọc miền Bắc.',
        {
          ...draftTtsSettings,
          singleVoice: previewVoice,
          narratorVoice: previewVoice,
          mode: 'single',
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      updateTtsPlayerState('playing', 'Đang phát thử giọng…');
      const voiceInfo = READER_TTS_VOICES.find((voice) => voice.id === previewVoice);
      await playReaderAudio(result.blob, controller.signal, {
        subtitle: `Nghe thử · ${previewVoice} (${voiceInfo?.gender === 'male' ? 'Nam' : 'Nữ'}) · Giọng miền Bắc`,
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
      if (speechAbortRef.current === controller) speechAbortRef.current = null;
    }
  };

  const stopVoicePreview = (message = '') => {
    if (!voicePreviewActiveRef.current) return;
    voicePreviewActiveRef.current = false;
    cancelTtsSession(false, 'idle', message);
  };

  const openTtsSettings = () => {
    if (ttsPlayerStatusRef.current === 'playing' || ttsPlayerStatusRef.current === 'loading') {
      cancelTtsSession(false, 'paused', 'Đã tạm dừng để cấu hình giọng đọc.');
    }
    setDraftTtsSettings({ ...ttsSettings });
    setActiveGenderTab('all');
    setTtsSettingsOpen(true);
  };

  const closeTtsSettings = () => {
    stopVoicePreview('Đã dừng nghe thử.');
    setTtsSettingsOpen(false);
  };

  useEffect(() => {
    if (!ttsSettingsOpen) return;
    return registerBackButtonHandler(() => {
      closeTtsSettings();
      return true;
    });
  }, [ttsSettingsOpen]);

  const updateDraftTtsSettings = (updates: Partial<ReaderTtsSettings>) => {
    stopVoicePreview('Đã dừng nghe thử để áp dụng lựa chọn mới.');
    setDraftTtsSettings((current) => {
      const updated = { ...current, ...updates };
      if (updates.characterVoice) {
        updated.character1Voice = updates.characterVoice;
        updated.character2Voice = updates.characterVoice;
      }
      if (updates.character1Voice && !updates.characterVoice) {
        updated.characterVoice = updates.character1Voice;
      }
      return updated;
    });
  };

  const saveDraftTtsSettings = () => {
    try {
      stopVoicePreview();
      speechAbortRef.current?.abort();
      speechAbortRef.current = null;
      clearTtsAudio();
      prefetchedAudioRef.current = null;
      saveReaderTtsSettings(draftTtsSettings);
      setTtsSettings(draftTtsSettings);
      setTtsSettingsOpen(false);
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

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const latestTtsLocator = ttsPositionRef.current?.locator;
      if (
        latestTtsLocator &&
        (ttsPlayerStatusRef.current === 'playing' ||
          ttsPlayerStatusRef.current === 'loading' ||
          ttsPlayerStatusRef.current === 'paused')
      ) {
        void engineRef.current?.goTo(latestTtsLocator).catch(() => undefined);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    if (!isNativeBackgroundAudio) {
      return () => {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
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
        }
      } else if (action === 'next') {
        void moveTtsChunkRef.current(1);
      } else if (action === 'previous') {
        void moveTtsChunkRef.current(-1);
      } else if (action === 'stop') {
        cancelTtsSessionRef.current(false, 'paused', 'Đã dừng phát đọc sách.');
      }
    }).then((handle) => {
      listenerHandle = handle;
    }).catch(() => undefined);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      void listenerHandle?.remove().catch(() => undefined);
    };
  }, [isNativeBackgroundAudio]);

  useEffect(() => () => {
    speechAbortRef.current?.abort();
    speechAudioRef.current?.pause();
    if (speechAudioUrlRef.current) URL.revokeObjectURL(speechAudioUrlRef.current);
    prefetchedAudioRef.current = null;
    if (isNativeBackgroundAudio) {
      void BackgroundReaderAudio.stopSession().catch(() => undefined);
    }
  }, [isNativeBackgroundAudio]);

  const handleCloseReader = () => {
    cancelTtsSession(false, 'idle', '');
    onClose();
  };

  const progressPercent = Math.min(1000, Math.max(0, Math.round(location.progress * 1000)));
  const progressLabel = format === 'pdf' && location.total
    ? `${location.current || 1} / ${location.total}`
    : `${Math.round(location.progress * 100)}%`;
  const safeTitle = title || filePath.split('/').pop() || 'Ebook';

  return (
    <section
      className={`fixed inset-0 z-[100] flex flex-col overflow-hidden font-sans text-slate-800 ${
        theme === 'dark' ? 'bg-slate-950 text-slate-100' :
          theme === 'sepia' ? 'bg-[#f4ecd8] text-[#433b2c]' : 'bg-slate-100'
      }`}
      aria-label={`Trình đọc sách: ${safeTitle}`}
    >
      {controlsVisible && (
        <header
          className="z-10 flex min-h-14 shrink-0 items-center gap-2 bg-[#0284C7] px-3 pb-2 text-white shadow-md"
          style={{ paddingTop: 'calc(var(--sat) + 0.5rem)' }}
        >
          <button
            type="button"
            onClick={handleCloseReader}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full hover:bg-white/15"
            aria-label="Quay lại"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-sm font-bold">{safeTitle}</h1>
            <p className="text-[11px] text-sky-100">{progressLabel}</p>
          </div>
        </header>
      )}

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          className={`flex min-h-0 flex-1 flex-col ${
            status === 'ready' ? '' : 'invisible pointer-events-none'
          }`}
          aria-hidden={status !== 'ready'}
        >
          {controlsVisible && (
            <div className="relative z-50 isolate flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-3 py-2 shadow-sm">
              {contents.length > 0 && (
                <div className="relative shrink-0">
                  <button
                    type="button"
                    aria-label="Mục lục"
                    aria-expanded={contentsOpen}
                    title="Mục lục"
                    onClick={() => setContentsOpen((open) => !open)}
                    className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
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
                        className="absolute left-0 top-full z-50 mt-2 max-h-[60vh] w-72 max-w-[85vw] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-1.5 shadow-2xl"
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
                                ? 'bg-sky-50 font-semibold text-sky-700'
                                : 'text-slate-700 hover:bg-slate-50'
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
                  onClick={openTtsSettings}
                  aria-label="Cấu hình AI đọc sách"
                  title="Cấu hình AI đọc sách"
                  className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
                >
                  <Volume2 className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => adjustTextSize(-1)}
                  aria-label={format === 'pdf' ? 'Thu nhỏ trang' : 'Giảm cỡ chữ'}
                  title={format === 'pdf' ? 'Thu nhỏ trang' : 'Giảm cỡ chữ'}
                  className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
                >
                  <Minus className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => adjustTextSize(1)}
                  aria-label={format === 'pdf' ? 'Phóng to trang' : 'Tăng cỡ chữ'}
                  title={format === 'pdf' ? 'Phóng to trang' : 'Tăng cỡ chữ'}
                  className="flex h-10 w-10 touch-manipulation items-center justify-center rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
                >
                  <Plus className="h-4 w-4" />
                </button>
              </div>
              <div className="flex shrink-0 rounded-lg bg-slate-100 p-0.5" role="group" aria-label="Giao diện đọc">
                {READER_THEMES.map((option) => {
                  const ThemeIcon = option.value === 'light' ? Sun :
                    option.value === 'sepia' ? BookOpen : Moon;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => setTheme(option.value)}
                      aria-label={option.label}
                      title={option.label}
                      aria-pressed={theme === option.value}
                      className={`flex h-10 w-10 touch-manipulation items-center justify-center rounded-md ${
                        theme === option.value
                          ? 'bg-white text-sky-700 shadow-sm'
                          : 'text-slate-600 hover:bg-white/70'
                      }`}
                    >
                      <ThemeIcon className="h-4 w-4" />
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div
            ref={contentRef}
            className={`reader-content relative min-h-0 flex-1 box-border overscroll-contain touch-pan-y ${
              format === 'pdf' ? 'overflow-auto scroll-auto' : 'overflow-hidden'
            }`}
            onPointerDown={() => {
              userInteractedRef.current = true;
            }}
            onClick={(event) => {
              if (
                event.target instanceof Element &&
                event.target.closest('a, button, input, select, textarea, [contenteditable="true"]')
              ) return;
              const bounds = event.currentTarget.getBoundingClientRect();
              const segment = Math.floor(
                ((event.clientX - bounds.left) / Math.max(bounds.width, 1)) * 3,
              );
              if (segment === 0) {
                void runEngineAction((engine) => engine.previous());
              } else if (segment === 1) {
                setControlsVisible((visible) => !visible);
              } else {
                void runEngineAction((engine) => engine.next());
              }
            }}
          >
            {format === 'pdf' ? (
              <div className="flex min-h-full justify-center p-4">
                <canvas ref={canvasRef} className="h-auto max-w-none shadow-lg" />
              </div>
            ) : (
              <canvas ref={canvasRef} className="hidden" />
            )}
          </div>

          {controlsVisible && (
            <footer
              className="z-10 shrink-0 border-t border-slate-200 bg-white px-3 pt-2 shadow-[0_-4px_12px_rgba(15,23,42,0.06)]"
              style={{ paddingBottom: 'calc(var(--sab) + 0.5rem)' }}
            >
              <div className="mb-2 flex items-center gap-2 rounded-xl bg-slate-50 px-2 py-1.5">
                <button
                  type="button"
                  onClick={() => void moveTtsChunk(-1)}
                  aria-label="Đoạn nghe trước"
                  disabled={status !== 'ready'}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-700 hover:bg-white disabled:opacity-40"
                >
                  <ChevronLeft className="h-5 w-5" />
                </button>
                <button
                  type="button"
                  onClick={() => void toggleTtsPlayback()}
                  aria-label={ttsPlayerStatus === 'playing' || ttsPlayerStatus === 'loading' ? 'Tạm dừng nghe' : 'Nghe sách'}
                  disabled={status !== 'ready'}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-sky-600 text-white shadow-sm hover:bg-sky-700 disabled:opacity-40"
                >
                  {ttsPlayerStatus === 'loading'
                    ? <LoaderCircle className="h-4 w-4 animate-spin" />
                    : ttsPlayerStatus === 'playing'
                      ? <Pause className="h-4 w-4 fill-current" />
                      : <Play className="h-4 w-4 fill-current" />}
                </button>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-bold text-slate-800">
                    {ttsChunkLabel || 'Đọc sách thành tiếng'}
                  </p>
                  <p
                    role="status"
                    className={`truncate text-[11px] ${
                      ttsPlayerStatus === 'error' ? 'text-rose-600' : 'text-slate-500'
                    }`}
                  >
                    {ttsPlayerMessage || 'Bắt đầu từ vị trí sách đang mở'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void moveTtsChunk(1)}
                  aria-label="Đoạn nghe sau"
                  disabled={status !== 'ready'}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-700 hover:bg-white disabled:opacity-40"
                >
                  <ChevronRight className="h-5 w-5" />
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void runEngineAction((engine) => engine.previous())}
                  aria-label="Trang trước"
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-700 hover:bg-slate-100"
                >
                  <ChevronLeft className="h-5 w-5" />
                </button>
                <input
                  type="range"
                  min="0"
                  max="1000"
                  value={progressPercent}
                  aria-label="Tiến độ đọc"
                  onChange={(event) => {
                    const progress = Number(event.target.value) / 1000;
                    void runEngineAction((engine) => engine.goToProgress(progress));
                  }}
                  className="min-w-0 flex-1 accent-[#0284C7]"
                />
                <button
                  type="button"
                  onClick={() => void runEngineAction((engine) => engine.next())}
                  aria-label="Trang sau"
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-700 hover:bg-slate-100"
                >
                  <ChevronRight className="h-5 w-5" />
                </button>
              </div>
              {saveError && <p className="pb-1 text-center text-[11px] text-rose-600">{saveError}</p>}
            </footer>
          )}
        </div>

        {status === 'loading' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
            <LoaderCircle className="h-8 w-8 animate-spin text-sky-600" />
            <p className="text-sm font-semibold">{loadingMessage}</p>
            <p className="max-w-sm text-xs text-slate-500">Tệp được đọc cục bộ trên thiết bị.</p>
          </div>
        )}

        {status === 'error' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-6 text-center">
            <BookOpen className="h-10 w-10 text-rose-500" />
            <p className="max-w-md text-sm text-slate-700">{errorMessage}</p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setRetryIndex((value) => value + 1)}
                className="flex items-center gap-2 rounded-xl bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-sky-700"
              >
                <RotateCcw className="h-4 w-4" />
                Thử lại
              </button>
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-white"
              >
                Quay lại
              </button>
            </div>
          </div>
        )}
      </div>
      {ttsSettingsOpen && (() => {
        const currentRole = draftTtsSettings.mode === 'dialogue'
          ? activeVoiceRole
          : 'singleVoice';
        const selectedVoiceId = currentRole === 'singleVoice'
          ? draftTtsSettings.singleVoice
          : draftTtsSettings[currentRole];
        const filteredVoices = READER_TTS_VOICES.filter(
          (voice) => activeGenderTab === 'all' || voice.gender === activeGenderTab,
        );
        const isPreviewBusy = ttsPlayerStatus === 'loading' || ttsPlayerStatus === 'playing';
        const selectedVoice = READER_TTS_VOICES.find((voice) => voice.id === selectedVoiceId);
        const palette = theme === 'dark'
          ? {
              panel: 'bg-slate-900 text-slate-100',
              surface: 'bg-slate-900',
              raised: 'bg-slate-800',
              border: 'border-slate-700',
              muted: 'text-slate-400',
              text: 'text-slate-100',
              card: 'bg-slate-800 border-slate-700',
              selected: 'bg-sky-950/70 border-sky-400 text-sky-100',
              chip: 'bg-slate-800 border-slate-700 text-slate-200',
              buttonMuted: 'text-slate-300',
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
                selected: 'bg-[#e0eddc] border-[#0284C7] text-[#254a41]',
                chip: 'bg-[#fbf6e9] border-[#d2c2a3] text-[#574832]',
                buttonMuted: 'text-[#64543e]',
              }
            : {
                panel: 'bg-white text-slate-900',
                surface: 'bg-white',
                raised: 'bg-slate-100',
                border: 'border-slate-200',
                muted: 'text-slate-500',
                text: 'text-slate-900',
                card: 'bg-white border-slate-200',
                selected: 'bg-sky-50 border-[#0284C7] text-[#0369a1]',
                chip: 'bg-white border-slate-200 text-slate-700',
                buttonMuted: 'text-slate-600',
              };

        return (
          <div
            className="fixed inset-0 z-[120] flex items-end justify-center bg-slate-950/60 p-0 backdrop-blur-xs animate-in fade-in duration-200 sm:items-center sm:p-4"
            onClick={closeTtsSettings}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="reader-tts-title"
              onClick={(event) => event.stopPropagation()}
              className={`flex max-h-[94dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border shadow-2xl sm:rounded-2xl ${palette.panel} ${palette.border}`}
              style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
            >
              <header className="flex shrink-0 items-center justify-between gap-3 bg-[#0284C7] px-4 py-3 text-white">
                <h2 id="reader-tts-title" className="min-w-0 text-sm font-extrabold">
                  Cấu hình AI đọc sách
                </h2>
                <button
                  type="button"
                  onClick={closeTtsSettings}
                  aria-label="Đóng cấu hình giọng đọc"
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sky-100 hover:bg-sky-600"
                >
                  <X className="h-4 w-4" />
                </button>
              </header>

              <div className={`min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 py-3 ${palette.surface}`}>
                <div>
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
                        className={`min-h-10 rounded-lg px-2 text-xs font-bold transition ${
                          draftTtsSettings.mode === option.value
                            ? 'bg-[#0284C7] text-white shadow-sm'
                            : palette.buttonMuted
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>

                  {draftTtsSettings.mode === 'single' ? (
                    <p className={`mt-2 px-1 text-xs ${palette.muted}`}>
                      Giọng đang dùng: <span className={`font-bold ${palette.text}`}>
                        {selectedVoiceId} · {selectedVoice?.gender === 'male' ? 'Nam' : 'Nữ'}
                      </span>
                      <span className="ml-1 text-[11px] font-semibold text-[#0284C7]">(Chuẩn miền Bắc)</span>
                    </p>
                  ) : (
                    <div className="mt-2 space-y-1">
                      <p className={`px-1 text-[11px] font-bold ${palette.muted}`}>
                        Chọn vai để gán giọng đọc:
                      </p>
                      <div className={`grid grid-cols-2 gap-1 rounded-xl p-1 ${palette.raised}`}>
                        {([
                          { key: 'narratorVoice' as const, label: 'Người dẫn chuyện', voiceId: draftTtsSettings.narratorVoice },
                          { key: 'characterVoice' as const, label: 'Nhân vật', voiceId: draftTtsSettings.characterVoice },
                        ]).map((role) => {
                          const roleVoice = READER_TTS_VOICES.find((v) => v.id === role.voiceId);
                          const isRoleActive = activeVoiceRole === role.key;
                          return (
                            <button
                              key={role.key}
                              type="button"
                              aria-pressed={isRoleActive}
                              onClick={() => {
                                stopVoicePreview('Đã dừng nghe thử.');
                                setActiveVoiceRole(role.key);
                              }}
                              className={`flex min-h-10 flex-col items-center justify-center rounded-lg px-2 py-1 text-center transition ${
                                isRoleActive
                                  ? 'bg-[#0284C7] text-white shadow-xs'
                                  : palette.buttonMuted
                              }`}
                            >
                              <span className="text-xs font-bold">{role.label}</span>
                              <span className={`text-[10px] ${isRoleActive ? 'text-sky-100' : palette.muted}`}>
                                {role.voiceId} · {roleVoice?.gender === 'male' ? 'Nam' : 'Nữ'}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                <div>
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className={`text-xs font-bold ${palette.text}`}>
                        {draftTtsSettings.mode === 'dialogue'
                          ? activeVoiceRole === 'narratorVoice'
                            ? 'Chọn giọng: Người dẫn chuyện'
                            : 'Chọn giọng: Nhân vật'
                          : 'Chọn giọng đọc'}
                      </span>
                      <p className={`text-[10px] ${palette.muted}`}>
                        Tất cả các giọng đều chuẩn miền Bắc
                      </p>
                    </div>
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
                          onClick={() => setActiveGenderTab(filter.id)}
                          className={`min-h-8 rounded-md px-2.5 text-[11px] font-bold transition ${
                            activeGenderTab === filter.id
                              ? 'bg-[#0284C7] text-white shadow-xs'
                              : palette.buttonMuted
                          }`}
                        >
                          {filter.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    {filteredVoices.map((voice) => {
                      const active = voice.id === selectedVoiceId;
                      const isMale = voice.gender === 'male';
                      const voiceColor = isMale
                        ? theme === 'dark' ? 'bg-blue-950 text-blue-200 border-blue-800' : 'bg-blue-50 text-blue-700 border-blue-200'
                        : theme === 'dark' ? 'bg-pink-950 text-pink-200 border-pink-800' : 'bg-pink-50 text-pink-700 border-pink-200';
                      const isNightStory = voice.bestFor.includes('Đọc truyện đêm khuya');
                      return (
                        <button
                          key={voice.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => updateDraftTtsSettings(
                            currentRole === 'singleVoice'
                              ? { singleVoice: voice.id }
                              : currentRole === 'characterVoice'
                                ? { characterVoice: voice.id }
                                : { narratorVoice: voice.id },
                          )}
                          className={`flex min-h-12 w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition ${
                            active ? palette.selected : `${palette.card} hover:border-[#0284C7]`
                          }`}
                        >
                          <span className={`w-2.5 h-2.5 shrink-0 rounded-full transition ${
                            active ? 'bg-[#10B981]' : 'border border-slate-300 dark:border-slate-600 bg-transparent'
                          }`} />
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-extrabold">{voice.name}</span>
                              <span className={`rounded-full border px-1.5 py-0.5 text-[9px] font-bold ${voiceColor}`}>
                                {isMale ? 'Nam' : 'Nữ'}
                              </span>
                              {isNightStory && (
                                <span className="rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-300/40 px-1.5 py-0.5 text-[9px] font-bold">
                                  Đêm khuya
                                </span>
                              )}
                            </span>
                            <span className={`mt-0.5 block text-[10px] leading-snug ${palette.muted}`}>
                              {voice.description}
                            </span>
                          </span>
                          {active && <Check className="h-4 w-4 shrink-0 text-[#0284C7]" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <footer className={`shrink-0 border-t px-3 pt-2 ${palette.border} ${palette.surface}`}>
                {ttsPlayerMessage && (
                  <p
                    role="status"
                    aria-live="polite"
                    className={`mb-2 line-clamp-2 text-[10px] ${
                      ttsPlayerStatus === 'error' ? 'text-rose-600' : palette.muted
                    }`}
                  >
                    {ttsPlayerMessage}
                  </p>
                )}
                <div className="flex gap-2 pb-2">
                  <button
                    type="button"
                    onClick={() => void startVoicePreview(selectedVoiceId)}
                    className={`flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 text-xs font-bold ${
                      isPreviewBusy
                        ? 'border-amber-300 bg-amber-50 text-amber-800'
                        : 'border-sky-200 bg-sky-50 text-[#0284C7]'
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
                    className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#0284C7] px-3 text-xs font-bold text-white hover:bg-sky-700"
                  >
                    <Check className="h-4 w-4" />
                    <span>Lưu / Xong</span>
                  </button>
                </div>
              </footer>
            </section>
          </div>
        );
      })()}
    </section>
  );
};
