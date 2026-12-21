import { useState, useEffect, useRef, useMemo, useCallback, type FC } from 'react';
import {
  Globe,
  Search,
  Download,
  Loader2,
  BookOpen,
  RotateCcw,
  AlertCircle,
  Settings,
  CheckCircle2,
  FileText,
} from 'lucide-react';
import type { BookRecord, EbookRecord } from '../types';
import {
  dedupeZLibraryResults,
  downloadZLibraryBookToFolder,
  fetchZLibraryProfile,
  formatZLibraryError,
  hasZLibrarySession,
  isZLibraryConfigured,
  loadZLibraryConfig,
  saveZLibraryConfig,
  searchZLibraryBooks,
  ZLIBRARY_CONFIG_CHANGED_EVENT,
  type ZLibraryBookItem,
  type ZLibraryConfig,
} from '../services/zlibraryService';
import { loadLocalEbookSelection } from '../utils/localEbookStorage';
import { useToast } from '../context/ToastContext';
import { log } from '../utils/logger';

interface ZLibrarySearchSectionProps {
  query: string;
  viewMode: 'list' | 'grid' | 'chart';
  localEbooks: EbookRecord[];
  localBooks: BookRecord[];
  onOpenSettings?: () => void;
  onOpenEbookReader?: (ebook: EbookRecord) => void;
  onRegisterDownloadedEbook?: (payload: {
    fileName: string;
    relativePath: string;
    modifiedAt?: number;
    item: ZLibraryBookItem;
  }) => Promise<EbookRecord | null>;
}

interface ItemDownloadState {
  status: 'downloading' | 'error' | 'done';
  percent?: number;
  error?: string;
  savedEbookId?: string;
}

export const ZLibrarySearchSection: FC<ZLibrarySearchSectionProps> = ({
  query,
  viewMode,
  localEbooks,
  localBooks,
  onOpenSettings,
  onOpenEbookReader,
  onRegisterDownloadedEbook,
}) => {
  const { showToast } = useToast();
  const [config, setConfig] = useState<ZLibraryConfig>(() => loadZLibraryConfig());
  const [rawResults, setRawResults] = useState<ZLibraryBookItem[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [hasSearched, setHasSearched] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [downloadStates, setDownloadStates] = useState<Record<string, ItemDownloadState>>({});
  const [brokenCoverIds, setBrokenCoverIds] = useState<Record<string, boolean>>({});

  const requestIdRef = useRef(0);
  const lastQueryRef = useRef('');

  useEffect(() => {
    const syncConfig = () => {
      setConfig(loadZLibraryConfig());
    };
    window.addEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, syncConfig);
    return () => {
      window.removeEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, syncConfig);
    };
  }, []);

  const trimmedQuery = query.trim();

  // Reset Z-Library state and invalidate in-flight requests when search query changes or clears
  useEffect(() => {
    if (trimmedQuery === lastQueryRef.current) return;
    lastQueryRef.current = trimmedQuery;
    requestIdRef.current += 1;
    setRawResults([]);
    setTotalCount(0);
    setHasSearched(false);
    setIsSearching(false);
    setSearchError(null);
  }, [trimmedQuery]);

  const dedupedResults = useMemo(
    () => dedupeZLibraryResults(rawResults, localEbooks, localBooks),
    [rawResults, localEbooks, localBooks],
  );

  const localEbookById = useMemo(
    () => new Map(localEbooks.map((ebook) => [ebook.id, ebook])),
    [localEbooks],
  );

  const handleSearch = useCallback(async () => {
    const cleanQuery = trimmedQuery;
    if (cleanQuery.length < 2) return;

    const latestConfig = loadZLibraryConfig();
    setConfig(latestConfig);
    if (!hasZLibrarySession(latestConfig)) {
      setHasSearched(true);
      setSearchError('Chưa đăng nhập hoặc chưa nhập cookie Z-Library trong Cài đặt.');
      return;
    }

    const requestId = ++requestIdRef.current;
    setIsSearching(true);
    setSearchError(null);
    setHasSearched(true);

    try {
      log.info('[ZLibrary] Tìm kiếm thủ công:', { query: cleanQuery });
      const result = await searchZLibraryBooks(latestConfig, cleanQuery, 1, 20);
      if (requestId !== requestIdRef.current) return;
      setRawResults(result.items);
      setTotalCount(result.totalCount);
      log.info('[ZLibrary] Nhận kết quả:', { count: result.items.length, totalCount: result.totalCount });
    } catch (error) {
      if (requestId !== requestIdRef.current) return;
      const message = formatZLibraryError(error);
      log.warn('[ZLibrary] Tìm kiếm lỗi:', error);
      setSearchError(message);
    } finally {
      if (requestId === requestIdRef.current) {
        setIsSearching(false);
      }
    }
  }, [trimmedQuery]);

  const handleDownload = useCallback(async (item: ZLibraryBookItem) => {
    const latestConfig = loadZLibraryConfig();
    setConfig(latestConfig);
    if (!isZLibraryConfigured(latestConfig)) {
      setDownloadStates((prev) => ({
        ...prev,
        [item.externalSourceId]: {
          status: 'error',
          error: 'Hãy bật và cấu hình Mirror/Cookie Z-Library trong Cài đặt.',
        },
      }));
      return;
    }

    const selection = loadLocalEbookSelection();
    if (!selection.folderUri) {
      showToast('Hãy chọn thư mục ebook trong Cài đặt trước khi tải sách.', 'warning');
      onOpenSettings?.();
      return;
    }

    setDownloadStates((prev) => ({
      ...prev,
      [item.externalSourceId]: { status: 'downloading', percent: 0 },
    }));

    try {
      const saved = await downloadZLibraryBookToFolder({
        config: latestConfig,
        item,
        folderUri: selection.folderUri,
        onProgress: (progress) => {
          setDownloadStates((prev) => {
            const current = prev[item.externalSourceId];
            if (!current || current.status !== 'downloading') return prev;
            return {
              ...prev,
              [item.externalSourceId]: {
                status: 'downloading',
                percent: progress.percent >= 0 ? progress.percent : undefined,
              },
            };
          });
        },
      });

      let registeredEbook: EbookRecord | null = null;
      if (onRegisterDownloadedEbook) {
        registeredEbook = await onRegisterDownloadedEbook({
          fileName: saved.fileName,
          relativePath: saved.relativePath,
          modifiedAt: saved.modifiedAt,
          item,
        });
      }

      setDownloadStates((prev) => ({
        ...prev,
        [item.externalSourceId]: {
          status: 'done',
          percent: 100,
          savedEbookId: registeredEbook?.id,
        },
      }));
      showToast(`Đã tải "${item.title}" (${item.format.toUpperCase()}) vào kho ebook.`, 'success');

      // Refresh quota silently without blocking or causing unhandled rejections
      fetchZLibraryProfile(latestConfig)
        .then((quota) => {
          const refreshed = saveZLibraryConfig({
            ...latestConfig,
            quotaUsed: quota.used,
            quotaLimit: quota.limit,
            quotaRemaining: quota.remaining,
            quotaCheckedAt: quota.checkedAt,
          });
          setConfig(refreshed);
        })
        .catch((quotaError) => {
          log.warn('[ZLibrary] Không thể cập nhật hạn mức sau khi tải:', quotaError);
        });
    } catch (error) {
      const message = formatZLibraryError(error);
      log.warn('[ZLibrary] Tải sách thất bại:', {
        externalSourceId: item.externalSourceId,
        error,
      });
      setDownloadStates((prev) => ({
        ...prev,
        [item.externalSourceId]: {
          status: 'error',
          error: message,
        },
      }));
      showToast(`Không tải được "${item.title}": ${message}`, 'error');
    }
  }, [onOpenSettings, onRegisterDownloadedEbook, showToast]);

  const handleOpenMatched = useCallback((ebookId?: string) => {
    if (!ebookId) return;
    const ebook = localEbookById.get(ebookId);
    if (ebook && onOpenEbookReader) {
      onOpenEbookReader(ebook);
    }
  }, [localEbookById, onOpenEbookReader]);

  if (!config.enabled || trimmedQuery.length < 2 || viewMode === 'chart') {
    return null;
  }

  const configured = isZLibraryConfigured(config);
  const isGrid = viewMode === 'grid';

  return (
    <section
      aria-label="Kết quả tìm kiếm Z-Library"
      className="mt-3 space-y-2.5 border-t border-slate-200 pt-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Globe className="h-3.5 w-3.5 shrink-0 text-[#0284C7]" />
          <span className="truncate text-xs font-bold text-slate-700">Z-Library</span>
          {hasSearched && !isSearching && !searchError && (
            <span className="shrink-0 text-[11px] font-medium tabular-nums text-slate-500">
              · {dedupedResults.length}
              {totalCount > dedupedResults.length ? `/${totalCount}` : ''} kết quả
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={handleSearch}
          disabled={isSearching}
          className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-sky-200 bg-sky-50 px-3 text-xs font-bold text-[#0284C7] transition hover:bg-sky-100 active:scale-95 disabled:opacity-60"
        >
          {isSearching ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Đang tìm...</span>
            </>
          ) : (
            <>
              <Search className="h-3.5 w-3.5" />
              <span>{hasSearched ? 'Tìm lại trên Z-Library' : 'Tìm thêm trên Z-Library'}</span>
            </>
          )}
        </button>
      </div>

      {!configured && !hasSearched && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span className="truncate">Chưa cấu hình Mirror hoặc Cookie Z-Library.</span>
          </div>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex min-h-[36px] shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-amber-300 bg-white px-2.5 text-[11px] font-bold text-amber-800"
            >
              <Settings className="h-3.5 w-3.5" />
              <span>Cài đặt</span>
            </button>
          )}
        </div>
      )}

      {searchError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{searchError}</span>
          </div>
          {onOpenSettings && !configured && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex min-h-[36px] shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-rose-200 bg-white px-2.5 text-[11px] font-bold text-rose-700"
            >
              <Settings className="h-3.5 w-3.5" />
              <span>Mở Cài đặt</span>
            </button>
          )}
        </div>
      )}

      {hasSearched && !isSearching && !searchError && dedupedResults.length === 0 && (
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-5 text-center text-xs text-slate-500">
          Không tìm thấy EPUB/PDF phù hợp trên Z-Library cho &ldquo;{trimmedQuery}&rdquo;.
        </div>
      )}

      {dedupedResults.length > 0 && (
        <div
          className={
            isGrid
              ? 'grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3'
              : 'space-y-2'
          }
        >
          {dedupedResults.map((item) => {
            const dlState = downloadStates[item.externalSourceId];
            const matchedId = dlState?.savedEbookId || (item.alreadyInLibrary ? item.matchedLocalBookId : undefined);
            const isInLibrary = Boolean(dlState?.status === 'done' || item.alreadyInLibrary);
            const isDownloading = dlState?.status === 'downloading';
            const isError = dlState?.status === 'error';
            const canOpenInReader = isInLibrary && Boolean(matchedId && localEbookById.has(matchedId) && onOpenEbookReader);
            const showCover = Boolean(item.coverUrl && !brokenCoverIds[item.externalSourceId]);

            const metaParts = [
              'Z-Library',
              item.format.toUpperCase(),
              item.fileSizeLabel,
              item.year,
              item.language,
            ].filter(Boolean);

            return (
              <article
                key={item.externalSourceId}
                className={`flex gap-3 rounded-2xl border border-slate-200 bg-white p-3 shadow-2xs transition ${
                  isGrid ? 'flex-col justify-between' : 'items-center'
                }`}
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <div className="relative h-20 w-14 shrink-0 overflow-hidden rounded-lg border border-slate-200 bg-slate-100">
                    {showCover ? (
                      <img
                        src={item.coverUrl}
                        alt={item.title}
                        loading="lazy"
                        onError={() => {
                          setBrokenCoverIds((prev) => ({ ...prev, [item.externalSourceId]: true }));
                        }}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-slate-400">
                        <FileText className="h-5 w-5" />
                        <span className="text-[9px] font-bold uppercase tracking-wide">{item.format}</span>
                      </div>
                    )}
                  </div>

                  <div className="min-w-0 flex-1 space-y-1">
                    <h4 className="line-clamp-2 text-xs font-bold leading-snug text-slate-800">
                      {item.title}
                    </h4>
                    <p className="truncate text-[11px] font-medium text-slate-600">
                      {item.author}
                    </p>
                    <p className="truncate text-[11px] tabular-nums text-slate-500">
                      {metaParts.join(' · ')}
                    </p>
                    {item.matchedLocalKind === 'paper' && !isInLibrary && (
                      <p className="text-[11px] font-medium text-[#0284C7]">
                        Đã có bản sách giấy trong kho
                      </p>
                    )}
                    {isError && dlState?.error && (
                      <p className="line-clamp-2 text-[11px] font-medium text-rose-600">
                        {dlState.error}
                      </p>
                    )}
                  </div>
                </div>

                <div className={`flex shrink-0 items-center ${isGrid ? 'justify-end pt-1' : ''}`}>
                  {isDownloading ? (
                    <button
                      type="button"
                      disabled
                      className="inline-flex min-h-[44px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-sky-200 bg-sky-50 px-3.5 text-xs font-bold tabular-nums text-[#0284C7]"
                    >
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>
                        {typeof dlState?.percent === 'number'
                          ? `Đang tải ${dlState.percent}%`
                          : 'Đang tải...'}
                      </span>
                    </button>
                  ) : isInLibrary ? (
                    <button
                      type="button"
                      onClick={() => handleOpenMatched(matchedId)}
                      disabled={!canOpenInReader}
                      className="inline-flex min-h-[44px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 text-xs font-bold text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-75"
                    >
                      {canOpenInReader ? (
                        <BookOpen className="h-3.5 w-3.5" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      )}
                      <span>Đã có trong kho</span>
                    </button>
                  ) : isError ? (
                    <button
                      type="button"
                      onClick={() => {
                        void handleDownload(item);
                      }}
                      className="inline-flex min-h-[44px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-rose-200 bg-rose-50 px-3.5 text-xs font-bold text-rose-700 transition hover:bg-rose-100 active:scale-95"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>Tải lại</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        void handleDownload(item);
                      }}
                      className="inline-flex min-h-[44px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-[#0284C7] px-3.5 text-xs font-bold text-white transition hover:bg-sky-700 active:scale-95"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Tải</span>
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};
