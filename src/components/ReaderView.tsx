import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import {
  ArrowLeft,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  List,
  LoaderCircle,
  Minus,
  Moon,
  Plus,
  RotateCcw,
  Sun,
} from 'lucide-react';
import { EbookFolderPicker } from '@khosach/ebook-folder-picker';
import {
  createBookReaderEngine,
  getReaderFormat,
  type BookReaderEngine,
  type ReaderContentsItem,
  type ReaderFormat,
  type ReaderLocation,
  type ReaderTheme,
} from '../services/bookReaderEngine';
import { loadReaderProgress, saveReaderProgress } from '../utils/readerProgressStorage';

interface ReaderViewProps {
  title: string;
  filePath: string;
  folderUri?: string;
  onClose: () => void;
}

const READER_THEMES: Array<{ value: ReaderTheme; label: string }> = [
  { value: 'light', label: 'Sáng' },
  { value: 'sepia', label: 'Sepia' },
  { value: 'dark', label: 'Tối' },
];

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeoutId = 0;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = window.setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timeoutId));
}

function getReaderErrorMessage(error: unknown, format: ReaderFormat): string {
  const detail = error instanceof Error ? error.message : 'Lỗi không xác định.';
  if (format === 'mobi' || format === 'azw3' || format === 'prc' || format === 'azw') {
    return `Không thể mở tệp Kindle này. Tệp có thể được bảo vệ DRM hoặc không đúng định dạng. (${detail})`;
  }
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
}) => {
  const format = useMemo(() => getReaderFormat(filePath), [filePath]);
  const fileKey = useMemo(() => JSON.stringify([folderUri || '', filePath]), [folderUri, filePath]);
  const contentRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<BookReaderEngine | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const saveTimerRef = useRef<number | null>(null);
  const latestLocationRef = useRef<ReaderLocation | null>(null);
  const userInteractedRef = useRef(false);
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
        console.info(`[Reader][${attemptId}] phase=progress.save event=start`);
        void saveReaderProgress({
          fileKey,
          format,
          locator: nextLocation.locator,
          progress: nextLocation.progress,
          updatedAt: Date.now(),
        }).then(() => {
          console.info(`[Reader][${attemptId}] phase=progress.save event=success durationMs=${Date.now() - startedAt}`);
        }).catch(reportSaveError);
      }, 700);
    };

    const persistLocation = (nextLocation: ReaderLocation) => {
      latestLocationRef.current = nextLocation;
      setLocation(nextLocation);
      setSaveError('');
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
      latestLocationRef.current = null;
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
          (direction) => {
            const currentEngine = engineRef.current;
            if (!currentEngine) return;
            userInteractedRef.current = true;
            const action = direction === 'previous'
              ? currentEngine.previous()
              : currentEngine.next();
            void action.catch((error: unknown) => {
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
        void progressPromise.then(async (savedProgress) => {
          positionRestoreSettled = true;
          if (cancelled || engineRef.current !== activeEngine) return;

          if (savedProgress?.format === format && savedProgress.locator && !userInteractedRef.current) {
            const openingLocation = pendingLocation;
            pendingLocation = null;
            try {
              console.info(`[Reader][${attemptId}] phase=progress.restore event=start`);
              await traceStage(
                'progress.restore',
                () => activeEngine.goTo(savedProgress.locator),
                20000,
                'Quá thời gian khôi phục vị trí đọc.',
              );
            } catch (error) {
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
  }, [fileKey, filePath, folderUri, format, retryIndex]);

  useEffect(() => {
    if (status !== 'ready') return;
    const engine = engineRef.current;
    if (!engine) return;
    engine.setTheme(theme);
    engine.setFontSize(format === 'pdf' ? pdfZoom : fontSize);
  }, [fontSize, format, pdfZoom, status, theme]);

  useEffect(() => {
    const contentElement = contentRef.current;
    if (!contentElement || format !== 'pdf' || status !== 'ready') return;
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => engineRef.current?.resize?.());
    observer.observe(contentElement);
    return () => observer.disconnect();
  }, [format, status]);

  const runEngineAction = async (action: (engine: BookReaderEngine) => Promise<void>) => {
    const engine = engineRef.current;
    if (!engine) return;
    userInteractedRef.current = true;
    try {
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
            onClick={onClose}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full hover:bg-white/15"
            aria-label="Quay lại"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-sm font-bold">{safeTitle}</h1>
            <p className="text-[11px] text-sky-100">{progressLabel}</p>
          </div>
          <button
            type="button"
            onClick={() => setControlsVisible(false)}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full hover:bg-white/15"
            aria-label="Ẩn thanh công cụ"
          >
            <EyeOff className="h-5 w-5" />
          </button>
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
            <div className="relative z-30 flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-3 py-2 shadow-sm">
              {contents.length > 0 && (
                <div className="relative shrink-0">
                  <button
                    type="button"
                    aria-label="Mục lục"
                    aria-expanded={contentsOpen}
                    title="Mục lục"
                    onClick={() => setContentsOpen((open) => !open)}
                    className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
                  >
                    <List className="h-5 w-5" />
                  </button>
                  {contentsOpen && (
                    <div
                      className="absolute left-0 top-full z-50 mt-2 max-h-[60vh] w-72 max-w-[85vw] overflow-y-auto rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl"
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
                          className={`block w-full truncate rounded-lg py-2 pr-3 text-left text-sm ${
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
                  )}
                </div>
              )}
              <div className="ml-auto flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => adjustTextSize(-1)}
                  aria-label={format === 'pdf' ? 'Thu nhỏ trang' : 'Giảm cỡ chữ'}
                  title={format === 'pdf' ? 'Thu nhỏ trang' : 'Giảm cỡ chữ'}
                  className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
                >
                  <Minus className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => adjustTextSize(1)}
                  aria-label={format === 'pdf' ? 'Phóng to trang' : 'Tăng cỡ chữ'}
                  title={format === 'pdf' ? 'Phóng to trang' : 'Tăng cỡ chữ'}
                  className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50"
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
                      className={`flex h-8 w-8 items-center justify-center rounded-md ${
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
            className="reader-content relative min-h-0 flex-1 overflow-auto overscroll-contain scroll-smooth touch-pan-y"
            onPointerDown={() => {
              userInteractedRef.current = true;
            }}
            onClick={(event) => {
              if (controlsVisible) return;
              if (
                event.target instanceof Element &&
                event.target.closest('[data-reader-tap-zone="true"]')
              ) return;
              setControlsVisible(true);
            }}
          >
            {format === 'pdf' ? (
              <div className="flex min-h-full justify-center p-4">
                <canvas ref={canvasRef} className="h-auto max-w-none shadow-lg" />
              </div>
            ) : (
              <canvas ref={canvasRef} className="hidden" />
            )}
            {status === 'ready' && format !== 'epub' && (
              <div className="pointer-events-none absolute inset-0 z-20 flex justify-between">
                <button
                  type="button"
                  data-reader-tap-zone="true"
                  aria-label="Trang trước"
                  title="Trang trước"
                  onClick={() => void runEngineAction((engine) => engine.previous())}
                  className="pointer-events-auto h-full w-1/2 touch-pan-y bg-transparent"
                />
                <button
                  type="button"
                  data-reader-tap-zone="true"
                  aria-label="Trang sau"
                  title="Trang sau"
                  onClick={() => void runEngineAction((engine) => engine.next())}
                  className="pointer-events-auto h-full w-1/2 touch-pan-y bg-transparent"
                />
              </div>
            )}
          </div>

          {controlsVisible && (
            <footer
              className="z-10 shrink-0 border-t border-slate-200 bg-white px-3 pt-2 shadow-[0_-4px_12px_rgba(15,23,42,0.06)]"
              style={{ paddingBottom: 'calc(var(--sab) + 0.5rem)' }}
            >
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

        {status === 'ready' && !controlsVisible && (
          <button
            type="button"
            onClick={() => setControlsVisible(true)}
            aria-label="Hiện thanh điều khiển"
            title="Hiện thanh điều khiển"
            className="absolute right-3 z-30 flex h-10 w-10 items-center justify-center rounded-full bg-slate-900/35 text-white shadow backdrop-blur-sm hover:bg-slate-900/55"
            style={{ top: 'calc(var(--sat) + 0.75rem)' }}
          >
            <Eye className="h-5 w-5" />
          </button>
        )}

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
    </section>
  );
};
