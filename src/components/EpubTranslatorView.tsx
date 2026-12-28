import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Download,
  ExternalLink,
  Languages,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Share2,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  BookOutputFormat,
  EpubGenreId,
  EpubTranslationJob,
  PdfExportRenderMode,
} from '../types';
import {
  getEpubKeyDiagnostics,
  refreshServerGeminiStatus,
} from '../services/geminiService';
import { appendVnSuffix } from '../services/epubService';
import { EPUB_GENRES } from '../services/epubTranslatorService';
import {
  addFilesToQueue,
  cancelFileParsing,
  clearCompletedFromQueue,
  exportBookJobToDevice,
  formatElapsedTime,
  getBookQueueSnapshot,
  getJobElapsedMs,
  initBookQueueManager,
  isJobCompleted,
  pauseBookQueue,
  removeQueuedJob,
  resetQueuedJob,
  startOrResumeBookQueue,
  subscribeBookQueue,
  updateGlobalQueueSettings,
} from '../services/bookTranslationQueueManager';
import {
  openSavedEpubFile,
  shareSavedEpubFile,
} from '../utils/epubFileSaver';
import { useToast } from '../context/ToastContext';

const OUTPUT_FORMAT_OPTIONS: Array<{ id: BookOutputFormat; label: string }> = [
  { id: 'original', label: 'Giữ nguyên' },
  { id: 'epub', label: 'EPUB' },
  { id: 'pdf', label: 'PDF' },
];

const PDF_RENDER_MODE_OPTIONS: Array<{ id: PdfExportRenderMode; label: string }> = [
  { id: 'digital', label: 'Chữ chọn được' },
  { id: 'image', label: 'Ảnh toàn trang' },
];

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getJobStats(job: EpubTranslationJob) {
  const isPdf = job.sourceType === 'pdf' && Boolean(job.parsedPdfData);
  const totalChunks = isPdf
    ? job.pdfUnits?.length || 0
    : job.parsedData?.chunks?.length || 0;
  const completedChunks = job.completedChunkIds?.length || 0;

  return {
    isPdf,
    totalChunks,
    completedChunks,
  };
}

export const EpubTranslatorView: React.FC = () => {
  const { showToast } = useToast();
  const queue = useSyncExternalStore(
    subscribeBookQueue,
    getBookQueueSnapshot,
    getBookQueueSnapshot
  );

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [draftGenre, setDraftGenre] = useState<EpubGenreId>(queue.globalSettings.genre);
  const [draftOutputFormat, setDraftOutputFormat] = useState<BookOutputFormat>(
    queue.globalSettings.outputFormat
  );
  const [draftPdfRenderMode, setDraftPdfRenderMode] = useState<PdfExportRenderMode>(
    queue.globalSettings.pdfRenderMode || 'digital'
  );

  const [tickNow, setTickNow] = useState<number>(() => Date.now());
  const [keyDiag, setKeyDiag] = useState(() => getEpubKeyDiagnostics());
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastSeenNoticeIdRef = useRef<number>(0);

  const refreshKeyDiagnostics = useCallback(() => {
    setKeyDiag(getEpubKeyDiagnostics());
  }, []);

  useEffect(() => {
    void initBookQueueManager();
    void refreshServerGeminiStatus().then(() => {
      refreshKeyDiagnostics();
    });

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        refreshKeyDiagnostics();
      }
    };
    window.addEventListener('focus', refreshKeyDiagnostics);
    window.addEventListener('gemini-keys-updated', refreshKeyDiagnostics);
    window.addEventListener('storage', refreshKeyDiagnostics);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      window.removeEventListener('focus', refreshKeyDiagnostics);
      window.removeEventListener('gemini-keys-updated', refreshKeyDiagnostics);
      window.removeEventListener('storage', refreshKeyDiagnostics);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [refreshKeyDiagnostics]);

  useEffect(() => {
    const notice = queue.lastNotice;
    if (notice && notice.id > lastSeenNoticeIdRef.current) {
      lastSeenNoticeIdRef.current = notice.id;
      showToast(notice.text, notice.type);
      refreshKeyDiagnostics();
    }
  }, [queue.lastNotice, showToast, refreshKeyDiagnostics]);

  useEffect(() => {
    if (!queue.isRunning && !queue.packagingJobId) return;
    setTickNow(Date.now());
    const timer = setInterval(() => {
      setTickNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [queue.isRunning, queue.activeJobId, queue.packagingJobId]);

  const handleSelectFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (picked.length === 0) return;

    await addFilesToQueue(picked);
  };

  const openGlobalSettings = () => {
    setDraftGenre(queue.globalSettings.genre);
    setDraftOutputFormat(queue.globalSettings.outputFormat);
    setDraftPdfRenderMode(queue.globalSettings.pdfRenderMode || 'digital');
    setIsSettingsOpen(true);
  };

  const handleSaveGlobalSettings = async () => {
    await updateGlobalQueueSettings({
      genre: draftGenre,
      outputFormat: draftOutputFormat,
      pdfRenderMode: draftPdfRenderMode,
      customNotes: '',
    });
    setIsSettingsOpen(false);
    showToast('Đã áp dụng cài đặt cho danh sách chờ', 'success');
  };

  const currentGenreLabel = useMemo(
    () =>
      EPUB_GENRES.find((g) => g.id === queue.globalSettings.genre)?.label ||
      'Văn học / Tiểu thuyết',
    [queue.globalSettings.genre]
  );

  const currentOutputLabel = useMemo(
    () =>
      OUTPUT_FORMAT_OPTIONS.find((o) => o.id === queue.globalSettings.outputFormat)?.label ||
      'Giữ nguyên',
    [queue.globalSettings.outputFormat]
  );

  const completedCount = useMemo(
    () => queue.jobs.filter((j) => j.status === 'completed' || isJobCompleted(j)).length,
    [queue.jobs]
  );
  const pendingCount = queue.jobs.length - completedCount;
  const hasPausedOrStartedPending = useMemo(
    () =>
      queue.jobs.some(
        (j) =>
          !(j.status === 'completed' || isJobCompleted(j)) &&
          (j.status === 'paused' || j.completedChunkIds.length > 0)
      ),
    [queue.jobs]
  );

  return (
    <div className="space-y-3 pb-4 w-full max-w-full">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".epub,.pdf,application/epub+zip,application/pdf"
        onChange={handleSelectFiles}
        className="hidden"
      />

      {/* Thanh tiêu đề & biểu tượng cài đặt chung bên lề phải */}
      <div className="bg-surface rounded-2xl border border-line px-3.5 py-3 sm:px-4 flex items-center justify-between gap-2.5">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <div className="w-10 h-10 rounded-xl bg-accent-soft border border-line text-accent flex items-center justify-center shrink-0">
            <Languages className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm sm:text-base font-extrabold text-ink truncate">
              Dịch Sách EPUB / PDF
            </h2>
            <p className="text-xs font-medium tabular-nums text-ink-muted leading-snug break-words">
              <span
                className={
                  keyDiag.totalKeys === 0
                    ? 'text-rose-600 dark:text-rose-400 font-semibold'
                    : keyDiag.readyKeys > 0
                    ? 'text-ink-muted'
                    : 'text-amber-600 dark:text-amber-400 font-semibold'
                }
              >
                {keyDiag.totalKeys === 0
                  ? 'Chưa có API Key'
                  : `${keyDiag.readyKeys}/${keyDiag.totalKeys} Key`}
              </span>
              <span aria-hidden="true"> · </span>
              <span>{currentGenreLabel}</span>
              <span aria-hidden="true"> · </span>
              <span className="text-accent font-semibold">{currentOutputLabel}</span>
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={openGlobalSettings}
          title="Cài đặt chung"
          aria-label="Cài đặt chung"
          className="min-w-[44px] min-h-[44px] rounded-xl border border-line bg-surface-muted hover:opacity-90 text-accent inline-flex items-center justify-center shrink-0 transition active:scale-95 cursor-pointer"
        >
          <SlidersHorizontal className="w-5 h-5" />
        </button>
      </div>

      {/* Tiến trình tách trang PDF */}
      {queue.isParsingFiles && (
        <div className="bg-accent-soft border border-accent/25 rounded-2xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm font-bold text-accent">
          <span className="min-w-0 flex-1 break-words tabular-nums">
            {queue.parseStatusText || 'Đang xử lý tệp...'}
          </span>
          <button
            type="button"
            onClick={cancelFileParsing}
            className="min-h-[40px] px-3.5 py-1.5 bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold rounded-xl shadow-xs transition active:scale-95 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Hủy / Dừng
          </button>
        </div>
      )}

      {/* Trạng thái rỗng / Đang nạp */}
      {queue.isLoading ? (
        <div className="bg-surface rounded-2xl border border-line p-8 text-center text-sm text-ink-muted">
          Đang tải...
        </div>
      ) : queue.jobs.length === 0 ? (
        <div className="flex justify-center py-3">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={queue.isParsingFiles}
            className="w-full sm:w-auto min-h-[48px] px-5 py-3 rounded-2xl bg-accent hover:bg-accent-hover disabled:opacity-60 text-accent-ink text-sm font-bold inline-flex items-center justify-center gap-2 shadow-xs transition active:scale-[0.98] cursor-pointer"
          >
            <Upload className="w-4 h-4 shrink-0" />
            <span>
              {queue.isParsingFiles
                ? queue.parseStatusText || 'Đang xử lý tệp...'
                : 'Chọn file .EPUB hoặc .PDF'}
            </span>
          </button>
        </div>
      ) : (
        <>
          {/* Thanh điều khiển hàng chờ */}
          <div className="bg-surface rounded-2xl border border-line p-3 sm:px-4 sm:py-2.5 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-xs sm:text-sm font-bold text-ink tabular-nums">
              {completedCount}/{queue.jobs.length} hoàn tất
              {queue.packagingJobId
                ? ' · Đang xuất file'
                : queue.isRunning
                ? ' · Đang dịch'
                : ''}
            </span>

            <div className="flex flex-wrap items-center gap-2">
              {pendingCount > 0 && !queue.isRunning && (
                <button
                  type="button"
                  onClick={() => void startOrResumeBookQueue()}
                  className="flex-1 sm:flex-initial min-h-[44px] px-4 py-2 rounded-xl bg-accent-2 hover:bg-accent-2-hover text-white text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 shadow-xs transition active:scale-95 whitespace-nowrap cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current shrink-0" />
                  <span>
                    {hasPausedOrStartedPending
                      ? `Tiếp tục (${pendingCount})`
                      : `Dịch toàn bộ (${pendingCount})`}
                  </span>
                </button>
              )}

              {queue.isRunning && (pendingCount > 0 || !queue.packagingJobId) && (
                <button
                  type="button"
                  disabled={queue.isStopping}
                  onClick={pauseBookQueue}
                  className="flex-1 sm:flex-initial min-h-[44px] px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-slate-950 text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 shadow-xs transition active:scale-95 whitespace-nowrap cursor-pointer"
                >
                  <Pause className="w-3.5 h-3.5 fill-current shrink-0" />
                  <span>{queue.isStopping ? 'Đang dừng...' : 'Tạm dừng'}</span>
                </button>
              )}

              <button
                type="button"
                disabled={queue.isParsingFiles}
                onClick={() => fileInputRef.current?.click()}
                className="min-h-[44px] px-3.5 py-2 rounded-xl bg-accent hover:bg-accent-hover disabled:opacity-50 text-accent-ink text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 shadow-xs transition active:scale-95 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-4 h-4 shrink-0" />
                <span>Thêm sách</span>
              </button>

              {completedCount > 0 && (
                <button
                  type="button"
                  onClick={() => void clearCompletedFromQueue()}
                  className="min-h-[44px] px-3.5 py-2 rounded-xl border border-line bg-surface-muted hover:opacity-90 text-ink-muted text-xs font-bold inline-flex items-center justify-center gap-1.5 transition active:scale-95 whitespace-nowrap cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5 shrink-0" />
                  <span>Xóa xong</span>
                </button>
              )}
            </div>
          </div>

          {/* Danh sách file */}
          <div className="bg-surface rounded-2xl border border-line divide-y divide-line overflow-hidden">
            {queue.jobs.map((job, idx) => {
              const isActive = queue.isRunning && queue.activeJobId === job.jobId;
              const stats = getJobStats(job);
              const done = job.status === 'completed' || isJobCompleted(job);
              const isPackaging = queue.packagingJobId === job.jobId;
              const pkgProg =
                isPackaging && queue.packagingProgress?.jobId === job.jobId
                  ? queue.packagingProgress
                  : null;
              const isTranslatingActive = isActive && !done && !isPackaging;
              const activeProg = isTranslatingActive ? queue.activeProgress : null;

              const doneChunks =
                activeProg && activeProg.totalChunks > 0
                  ? activeProg.completedChunks
                  : stats.completedChunks;
              const allChunks =
                activeProg && activeProg.totalChunks > 0
                  ? activeProg.totalChunks
                  : stats.totalChunks;

              const percent =
                allChunks <= 0
                  ? 0
                  : done || doneChunks >= allChunks
                  ? 100
                  : Math.min(99, Math.round((doneChunks / allChunks) * 100));

              const elapsedMs = getJobElapsedMs(job, tickNow);
              const elapsedLabel = formatElapsedTime(elapsedMs);

              const rawTitle =
                job.parsedPdfData?.bookTitle ||
                job.parsedData?.bookTitle ||
                job.fileName.replace(/\.(epub|pdf)$/i, '');
              const displayTitle = done ? appendVnSuffix(rawTitle) : rawTitle;
              const showProgressBar =
                isTranslatingActive ||
                isPackaging ||
                done ||
                stats.completedChunks > 0 ||
                job.status === 'error';

              return (
                <div
                  key={job.jobId}
                  className={`p-3.5 sm:px-4 sm:py-3 space-y-2.5 transition-colors ${
                    isTranslatingActive || isPackaging
                      ? 'bg-accent-soft/50'
                      : done
                      ? 'bg-accent-2-soft/35'
                      : 'bg-surface'
                  }`}
                >
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                    {/* Thông tin sách */}
                    <div className="min-w-0 flex-1">
                      <h3 className="text-sm font-bold text-ink leading-snug line-clamp-2 break-words">
                        <span className="text-ink-subtle font-semibold mr-1.5 tabular-nums">
                          {idx + 1}.
                        </span>
                        {displayTitle}
                      </h3>
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 mt-1 text-xs text-ink-muted tabular-nums">
                        <span>
                          {stats.isPdf && job.parsedPdfData
                            ? `PDF · ${job.parsedPdfData.totalPages} tr`
                            : `EPUB · ${allChunks} phần`}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{formatFileSize(job.fileSize)}</span>
                        {isPackaging ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-semibold text-accent">
                              Xuất {pkgProg?.percent ?? 0}%
                            </span>
                          </>
                        ) : done ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-semibold text-accent-2">
                              Xong · {elapsedLabel}
                            </span>
                          </>
                        ) : isTranslatingActive ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-semibold text-accent">
                              {percent}% · {elapsedLabel}
                            </span>
                          </>
                        ) : job.status === 'error' ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-semibold text-rose-600 dark:text-rose-400">Lỗi</span>
                          </>
                        ) : stats.completedChunks > 0 || job.status === 'paused' ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-semibold text-amber-700 dark:text-amber-300">
                              {percent}% · {elapsedLabel}
                            </span>
                          </>
                        ) : null}
                      </div>
                    </div>

                    {/* Cụm nút thao tác */}
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      {isTranslatingActive && (
                        <button
                          type="button"
                          disabled={queue.isStopping}
                          onClick={pauseBookQueue}
                          className="min-h-[44px] px-3.5 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-slate-950 text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap active:scale-95 transition cursor-pointer"
                        >
                          <Pause className="w-3.5 h-3.5 fill-current" />
                          <span>Dừng</span>
                        </button>
                      )}

                      {!done && !queue.isRunning && (
                        <button
                          type="button"
                          onClick={() =>
                            void startOrResumeBookQueue(job.jobId, { singleJobOnly: true })
                          }
                          className="min-h-[44px] px-3.5 py-1.5 rounded-xl bg-accent-2 hover:bg-accent-2-hover text-white text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap active:scale-95 transition cursor-pointer"
                        >
                          <Play className="w-3.5 h-3.5 fill-current" />
                          <span>{stats.completedChunks > 0 ? 'Tiếp tục' : 'Dịch'}</span>
                        </button>
                      )}

                      {done && (
                        <>
                          <button
                            type="button"
                            disabled={isPackaging}
                            onClick={() => void exportBookJobToDevice(job.jobId)}
                            className="min-h-[44px] px-3.5 py-1.5 rounded-xl bg-accent hover:bg-accent-hover disabled:opacity-75 text-accent-ink text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap active:scale-95 transition tabular-nums cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5 shrink-0" />
                            <span>
                              {isPackaging
                                ? pkgProg
                                  ? `Xuất ${pkgProg.percent}%`
                                  : 'Đang xuất'
                                : 'Lưu'}
                            </span>
                          </button>

                          {job.lastSavedFileUri && !isPackaging && (
                            <>
                              <button
                                type="button"
                                onClick={() =>
                                  openSavedEpubFile(
                                    job.lastSavedFileUri,
                                    job.lastSavedFileName
                                  )
                                }
                                title="Mở sách"
                                aria-label="Mở sách"
                                className="min-w-[44px] min-h-[44px] rounded-xl border border-line bg-surface hover:bg-surface-muted text-accent flex items-center justify-center active:scale-95 transition cursor-pointer"
                              >
                                <ExternalLink className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  shareSavedEpubFile(
                                    job.lastSavedFileUri,
                                    displayTitle || job.lastSavedFileName
                                  )
                                }
                                title="Chia sẻ"
                                aria-label="Chia sẻ"
                                className="min-w-[44px] min-h-[44px] rounded-xl border border-line bg-surface hover:bg-surface-muted text-accent flex items-center justify-center active:scale-95 transition cursor-pointer"
                              >
                                <Share2 className="w-4 h-4" />
                              </button>
                            </>
                          )}
                        </>
                      )}

                      {!isTranslatingActive && !isPackaging && (
                        <>
                          {(done || stats.completedChunks > 0 || job.status === 'error') &&
                            !queue.isRunning && (
                              <button
                                type="button"
                                onClick={() => void resetQueuedJob(job.jobId)}
                                title="Dịch lại"
                                aria-label="Dịch lại"
                                className="min-w-[44px] min-h-[44px] rounded-xl border border-line sm:border-transparent bg-surface sm:bg-transparent text-ink-muted hover:text-ink hover:bg-surface-muted flex items-center justify-center transition cursor-pointer"
                              >
                                <RotateCcw className="w-4 h-4" />
                              </button>
                            )}
                          <button
                            type="button"
                            onClick={() => void removeQueuedJob(job.jobId)}
                            title="Xóa"
                            aria-label="Xóa"
                            className="min-w-[44px] min-h-[44px] rounded-xl border border-line sm:border-transparent bg-surface sm:bg-transparent text-ink-muted hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 flex items-center justify-center transition cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Thanh tiến độ */}
                  {showProgressBar && (
                    <div className="space-y-1">
                      <div className="w-full h-1.5 bg-surface-muted rounded-full overflow-hidden">
                        <div
                          className={`h-full transition-all duration-300 rounded-full ${
                            isPackaging
                              ? 'bg-accent'
                              : done
                              ? 'bg-accent-2'
                              : job.status === 'error'
                              ? 'bg-rose-500'
                              : isTranslatingActive
                              ? 'bg-accent'
                              : 'bg-amber-500'
                          }`}
                          style={{
                            width: `${isPackaging ? Math.max(3, pkgProg?.percent ?? 0) : percent}%`,
                          }}
                        />
                      </div>

                      {isPackaging && pkgProg && (
                        <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-accent tabular-nums">
                          <span className="break-words min-w-0 flex-1">{pkgProg.stage}</span>
                          <span className="font-bold shrink-0">{pkgProg.percent}%</span>
                        </div>
                      )}

                      {!isPackaging && isTranslatingActive && activeProg?.statusMessage && (
                        <p className="text-[11px] font-medium text-accent break-words tabular-nums">
                          {activeProg.statusMessage}
                        </p>
                      )}
                    </div>
                  )}

                  {job.lastError && !isTranslatingActive && !done && (
                    <p className="text-xs text-rose-600 dark:text-rose-400 font-medium break-words leading-relaxed">
                      {job.lastError}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* Modal cài đặt chung */}
      {isSettingsOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          onClick={() => setIsSettingsOpen(false)}
        >
          <div
            className="w-full max-w-[336px] sm:max-w-sm bg-surface rounded-2xl shadow-xl border border-line max-h-[85dvh] overflow-y-auto p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm sm:text-base font-extrabold text-ink">
                Cài đặt chung
              </h3>
              <button
                type="button"
                onClick={() => setIsSettingsOpen(false)}
                aria-label="Đóng"
                className="min-w-[44px] min-h-[44px] -mr-2 rounded-xl text-ink-muted hover:bg-surface-muted flex items-center justify-center cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5">
              <div className="space-y-1">
                <label className="block text-xs font-bold text-ink-muted">
                  Thể loại văn phong dịch
                </label>
                <select
                  value={draftGenre}
                  onChange={(e) => setDraftGenre(e.target.value as EpubGenreId)}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl border border-line bg-surface-muted/60 text-xs sm:text-sm font-semibold text-ink"
                >
                  {EPUB_GENRES.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-bold text-ink-muted">
                  Định dạng đầu ra
                </label>
                <div className="grid grid-cols-3 gap-1 p-1 bg-surface-muted rounded-xl">
                  {OUTPUT_FORMAT_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setDraftOutputFormat(opt.id)}
                      className={`min-h-[40px] px-2 rounded-lg text-xs font-bold transition cursor-pointer ${
                        draftOutputFormat === opt.id
                          ? 'bg-surface text-accent shadow-xs'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {draftOutputFormat !== 'epub' && (
                <div className="space-y-1">
                  <label className="block text-xs font-bold text-ink-muted">
                    Kiểu xuất PDF
                  </label>
                  <div className="grid grid-cols-2 gap-1 p-1 bg-surface-muted rounded-xl">
                    {PDF_RENDER_MODE_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setDraftPdfRenderMode(opt.id)}
                        className={`min-h-[40px] px-2 rounded-lg text-xs font-bold transition cursor-pointer ${
                          draftPdfRenderMode === opt.id
                            ? 'bg-surface text-accent shadow-xs'
                            : 'text-ink-muted hover:text-ink'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 pt-0.5">
              <button
                type="button"
                onClick={() => setIsSettingsOpen(false)}
                className="flex-1 min-h-[44px] px-3 py-2 rounded-xl border border-line bg-surface hover:bg-surface-muted text-ink-muted text-xs sm:text-sm font-bold transition cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                onClick={() => void handleSaveGlobalSettings()}
                className="flex-1 min-h-[44px] px-3 py-2 rounded-xl bg-accent hover:bg-accent-hover text-accent-ink text-xs sm:text-sm font-bold shadow-xs transition active:scale-95 cursor-pointer"
              >
                Áp dụng
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
