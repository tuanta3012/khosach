import { useState, useEffect, useRef, useMemo, useCallback, type FC } from 'react';
import {
  Download,
  BookOpen,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Settings,
  Compass,
} from 'lucide-react';
import type { BookRecord, EbookRecord } from '../types';
import {
  clearZLibraryRecommendationsCache,
  dedupeZLibraryResults,
  downloadZLibraryBookToFolder,
  fetchMixedZLibraryRecommendations,
  formatZLibraryError,
  isZLibraryConfigured,
  loadZLibraryConfig,
  ZLIBRARY_CONFIG_CHANGED_EVENT,
  type ZLibraryBookItem,
  type ZLibraryConfig,
  type ZLibraryMixedRecommendationsResult,
  ZLIBRARY_RECOMMENDATION_SESSION_ID,
} from '../services/zlibraryService';
import { loadLocalEbookSelection } from '../utils/localEbookStorage';
import { useToast } from '../context/ToastContext';
import { log } from '../utils/logger';
import { BookCover } from './BookCover';
import { ZLibraryBookDetailModal, type ItemDownloadState } from './ZLibraryBookDetailModal';

type RecommendationLoadTrigger = 'initial' | 'refresh' | 'scroll' | 'manual' | 'auto-empty';

export interface ZLibraryRecommendationsSectionProps {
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
  searchFilterQuery?: string;
  viewMode?: 'list' | 'grid' | 'chart';
}

export const ZLibraryRecommendationsSection: FC<ZLibraryRecommendationsSectionProps> = ({
  localEbooks,
  localBooks,
  onOpenSettings,
  onOpenEbookReader,
  onRegisterDownloadedEbook,
  viewMode = 'grid',
}) => {
  const { showToast } = useToast();
  const [config, setConfig] = useState<ZLibraryConfig>(() => loadZLibraryConfig());
  const [rawItems, setRawItems] = useState<ZLibraryBookItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadMoreHint, setLoadMoreHint] = useState<string | null>(null);
  const [recommendationMeta, setRecommendationMeta] = useState<ZLibraryMixedRecommendationsResult | null>(null);
  const [selectedBookForModal, setSelectedBookForModal] = useState<ZLibraryBookItem | null>(null);
  const [downloadStates, setDownloadStates] = useState<Record<string, ItemDownloadState>>({});

  const requestIdRef = useRef(0);
  const activeRequestRef = useRef<{ requestId: number; page: number; trigger: RecommendationLoadTrigger } | null>(null);
  const emptyPagesRef = useRef(0);
  const rawItemsRef = useRef<ZLibraryBookItem[]>([]);
  const localEbooksRef = useRef(localEbooks);
  const localBooksRef = useRef(localBooks);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  localEbooksRef.current = localEbooks;
  localBooksRef.current = localBooks;

  // Session-scoped service cache keeps the feed stable when this tab remounts.
  const loadRecommendations = useCallback(async (
    isRefresh = false,
    targetPage = 1,
    trigger: RecommendationLoadTrigger = isRefresh ? 'refresh' : targetPage === 1 ? 'initial' : 'scroll',
  ) => {
    const latestConfig = loadZLibraryConfig();
    setConfig(latestConfig);

    if (!isZLibraryConfigured(latestConfig)) {
      requestIdRef.current += 1;
      activeRequestRef.current = null;
      setIsLoading(false);
      setIsLoadingMore(false);
      setError(null);
      setLoadMoreHint(null);
      emptyPagesRef.current = 0;
      rawItemsRef.current = [];
      setRawItems([]);
      setRecommendationMeta(null);
      setHasMore(false);
      return;
    }

    if (!isRefresh && activeRequestRef.current) {
      log.debug('[ZLibraryRecommendations] event=load_suppressed', {
        requestId: activeRequestRef.current.requestId,
        activePage: activeRequestRef.current.page,
        requestedPage: targetPage,
        trigger,
      });
      return;
    }

    const reqId = ++requestIdRef.current;
    activeRequestRef.current = { requestId: reqId, page: targetPage, trigger };
    const startedAt = Date.now();
    let autoAdvanceToPage: number | null = null;
    let newItemsCount = 0;
    if (targetPage === 1) {
      emptyPagesRef.current = 0;
      setLoadMoreHint(null);
    } else if (trigger === 'manual') {
      setLoadMoreHint(null);
    }
    if (targetPage === 1) {
      setIsLoading(true);
      setIsLoadingMore(false);
    } else {
      setIsLoading(false);
      setIsLoadingMore(true);
    }
    setError(null);

    try {
      if (isRefresh) {
        clearZLibraryRecommendationsCache();
      }

      log.info('[ZLibraryRecommendations] event=load_start', {
        requestId: reqId,
        sessionId: ZLIBRARY_RECOMMENDATION_SESSION_ID,
        page: targetPage,
        trigger,
      });
      const result = await fetchMixedZLibraryRecommendations(latestConfig, {
        page: targetPage,
        limit: 30,
        forceRefresh: isRefresh,
        excludeIds: targetPage > 1
          ? rawItemsRef.current.map((item) => item.externalSourceId)
          : [],
        localEbooks: localEbooksRef.current,
        localBooks: localBooksRef.current,
      });

      if (reqId !== requestIdRef.current) return;

      if (targetPage === 1) {
        rawItemsRef.current = result.items;
        setRawItems(result.items);
        newItemsCount = result.items.length;
      } else {
        const previousLength = rawItemsRef.current.length;
        const seen = new Set(rawItemsRef.current.map((item) => item.externalSourceId.trim().toLowerCase()));
        const appended = [...rawItemsRef.current];
        for (const item of result.items) {
          const key = item.externalSourceId.trim().toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            appended.push(item);
          }
        }
        rawItemsRef.current = appended;
        setRawItems(appended);
        newItemsCount = appended.length - previousLength;
      }

      if (newItemsCount > 0 || !result.hasMore) {
        emptyPagesRef.current = 0;
      } else {
        emptyPagesRef.current += 1;
      }
      setRecommendationMeta((previous) => targetPage > 1 && previous
        ? { ...result, fallbackUsed: previous.fallbackUsed || result.fallbackUsed }
        : result);
      setHasMore(result.hasMore);
      setPage(targetPage);
      if (newItemsCount === 0 && result.hasMore) {
        setLoadMoreHint('Không có sách mới phù hợp ở các trang vừa kiểm tra.');
        if (trigger !== 'manual' && emptyPagesRef.current <= 1) {
          autoAdvanceToPage = targetPage + 1;
        }
      } else {
        setLoadMoreHint(null);
      }
      log.info('[ZLibraryRecommendations] event=load_complete', {
        requestId: reqId,
        sessionId: result.sessionId,
        page: targetPage,
        trigger,
        fetchedCount: result.items.length,
        appendedCount: newItemsCount,
        totalVisibleCount: rawItemsRef.current.length,
        viCount: result.viCount,
        otherCount: result.otherCount,
        viRatio: result.viRatio,
        hasMore: result.hasMore,
        retryCount: result.retryCount,
        emptyPagesInARow: emptyPagesRef.current,
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      if (reqId !== requestIdRef.current) return;
      const msg = formatZLibraryError(err);
      setError(msg);
      log.warn('[ZLibraryRecommendations] event=load_failed', {
        requestId: reqId,
        sessionId: ZLIBRARY_RECOMMENDATION_SESSION_ID,
        page: targetPage,
        trigger,
        durationMs: Date.now() - startedAt,
        error: err,
      });
    } finally {
      if (reqId === requestIdRef.current) {
        activeRequestRef.current = null;
        setIsLoading(false);
        setIsLoadingMore(false);
      }
    }
    if (autoAdvanceToPage && reqId === requestIdRef.current) {
      log.info('[ZLibraryRecommendations] event=empty_page_auto_advance', {
        requestId: reqId,
        fromPage: targetPage,
        toPage: autoAdvanceToPage,
      });
      void loadRecommendations(false, autoAdvanceToPage, 'auto-empty');
    }
  }, []);

  useEffect(() => {
    const handleConfigChange = () => {
      setConfig(loadZLibraryConfig());
      void loadRecommendations(true, 1);
    };
    window.addEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, handleConfigChange);
    return () => {
      window.removeEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, handleConfigChange);
    };
  }, [loadRecommendations]);

  useEffect(() => {
    void loadRecommendations(false, 1);
  }, [loadRecommendations]);

  // The parent library viewport owns scrolling; listen there for touch and wheel scrolling.
  const handleScroll = useCallback(
    (event: Event) => {
      const target = event.currentTarget as HTMLElement;
      const threshold = 120;
      if (
        target.scrollHeight - target.scrollTop - target.clientHeight <= threshold &&
        !isLoading &&
        !isLoadingMore &&
        !activeRequestRef.current &&
        hasMore &&
        !loadMoreHint
      ) {
        void loadRecommendations(false, page + 1, 'scroll');
      }
    },
    [isLoading, isLoadingMore, hasMore, loadMoreHint, page, loadRecommendations],
  );

  useEffect(() => {
    const scrollElement = scrollContainerRef.current?.closest('#book-list-scroll-area');
    if (!scrollElement) return;
    scrollElement.addEventListener('scroll', handleScroll, { passive: true });
    return () => scrollElement.removeEventListener('scroll', handleScroll);
  }, [handleScroll]);

  useEffect(() => {
    if (rawItems.length === 0 || !recommendationMeta) return;
    const viCount = rawItems.filter((item) => item.recommendationPool === 'vi').length;
    const otherCount = rawItems.length - viCount;
    log.info('[ZLibraryRecommendations] Render metrics', {
      event: 'recommendation_render',
      viCount,
      otherCount,
      viRatio: rawItems.length > 0 ? viCount / rawItems.length : 0,
      sessionId: recommendationMeta.sessionId,
      page,
      retryCount: recommendationMeta.retryCount,
      fallbackUsed: recommendationMeta.fallbackUsed,
      hasMore,
    });
  }, [rawItems, page, recommendationMeta, hasMore]);

  // Deduplicate against local ebooks and books
  const dedupedItems = useMemo(
    () => dedupeZLibraryResults(rawItems, localEbooks, localBooks),
    [rawItems, localEbooks, localBooks],
  );

  const localEbookById = useMemo(
    () => new Map(localEbooks.map((e) => [e.id, e])),
    [localEbooks],
  );

  // Handle book download
  const handleDownload = async (item: ZLibraryBookItem) => {
    const latestConfig = loadZLibraryConfig();
    if (!isZLibraryConfigured(latestConfig)) {
      showToast('Chưa cấu hình tài khoản Z-Library. Vui lòng mở Cài đặt.', 'warning');
      onOpenSettings?.();
      return;
    }

    const selection = loadLocalEbookSelection();
    if (!selection.folderUri) {
      showToast('Hãy chọn thư mục Ebook trong Cài đặt trước khi tải sách.', 'warning');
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
            const isSaving = progress.percent >= 100;
            const nextPercent = progress.percent >= 0 ? Math.min(99, progress.percent) : undefined;
            return {
              ...prev,
              [item.externalSourceId]: {
                status: 'downloading',
                percent: nextPercent,
                saving: isSaving,
              },
            };
          });
        },
      });

      setDownloadStates((prev) => ({
        ...prev,
        [item.externalSourceId]: {
          status: 'done',
          percent: 100,
        },
      }));
      showToast(`Đã tải "${item.title}" thành công.`, 'success');

      if (onRegisterDownloadedEbook) {
        void onRegisterDownloadedEbook({
          fileName: saved.fileName,
          relativePath: saved.relativePath,
          modifiedAt: saved.modifiedAt,
          item,
        }).then((registeredEbook) => {
          if (!registeredEbook?.id) return;
          setDownloadStates((prev) => {
            const current = prev[item.externalSourceId];
            if (!current || current.status !== 'done') return prev;
            return {
              ...prev,
              [item.externalSourceId]: {
                ...current,
                savedEbookId: registeredEbook.id,
              },
            };
          });
        }).catch((registerError) => {
          log.warn('[ZLibraryRecommendations] Không thể cập nhật kho ebook sau khi tải:', registerError);
          showToast('Đã tải sách nhưng chưa cập nhật kho ebook. Hãy quét lại thư mục.', 'warning');
        });
      }
    } catch (err) {
      const msg = formatZLibraryError(err);
      setDownloadStates((prev) => ({
        ...prev,
        [item.externalSourceId]: {
          status: 'error',
          error: msg,
        },
      }));
      showToast(`Lỗi tải sách: ${msg}`, 'error');
    }
  };

  const isConfigured = isZLibraryConfigured(config);

  return (
    <div
      ref={scrollContainerRef}
      className="w-full space-y-3 pb-8 bg-white text-slate-900 rounded-2xl min-h-full"
    >
      {isConfigured && recommendationMeta?.fallbackUsed && (
        <div className="sticky top-0 z-10 px-3 py-1.5 rounded-lg bg-amber-50/95 border border-amber-200 text-[11px] text-amber-800">
          Ít sách tiếng Việt trên mirror hiện tại
        </div>
      )}

      {/* Unconfigured Z-Library Banner */}
      {!isConfigured && (
        <div className="p-6 rounded-2xl bg-emerald-50 border border-emerald-200 text-center space-y-3 my-4">
          <div className="w-12 h-12 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center mx-auto shadow-xs">
            <Compass className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-slate-900">
              Khám phá sách chọn lọc từ Z-Library
            </h3>
            <p className="text-xs text-slate-600 max-w-md mx-auto leading-relaxed">
              Bạn có thể duyệt và tải trực tiếp hàng ngàn tựa sách tiếng Việt và quốc tế chọn lọc sau khi liên kết tài khoản hoặc Mirror Z-Library.
            </p>
          </div>
          {onOpenSettings && (
            <button
              onClick={onOpenSettings}
              className="inline-flex items-center gap-2 px-4 py-2 bg-[#10B981] hover:bg-[#059669] text-white rounded-xl text-xs font-bold transition shadow-sm cursor-pointer"
            >
              <Settings className="w-4 h-4" />
              Mở Cài đặt Z-Library
            </button>
          )}
        </div>
      )}

      {/* Error Notice */}
      {isConfigured && error && (
        <div className="flex items-start gap-3 p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
          <div className="flex-1 space-y-1">
            <p className="font-semibold">{error}</p>
            <button
              onClick={() => void loadRecommendations(true, 1)}
              className="text-emerald-700 hover:underline font-bold cursor-pointer"
            >
              Thử tải lại
            </button>
          </div>
        </div>
      )}

      {/* Loading Skeleton */}
      {isConfigured && isLoading && rawItems.length === 0 && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 pt-1">
          {Array.from({ length: 12 }).map((_, idx) => (
            <div
              key={idx}
              className="rounded-xl overflow-hidden bg-white border border-slate-100 p-2.5 space-y-2 animate-pulse shadow-2xs"
            >
              <div className="aspect-[3/4] w-full bg-slate-200 rounded-lg" />
              <div className="h-3.5 bg-slate-200 rounded-sm w-4/5" />
              <div className="h-2.5 bg-slate-100 rounded-sm w-3/5" />
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {isConfigured && !isLoading && dedupedItems.length === 0 && !error && (
        <div className="py-12 text-center space-y-2">
          <p className="text-xs text-slate-500">
            Không tìm thấy sách đề xuất nào.
          </p>
          <button
            onClick={() => void loadRecommendations(true, 1)}
            className="text-xs text-emerald-600 font-semibold hover:underline cursor-pointer"
          >
            Làm mới danh sách
          </button>
        </div>
      )}

      {/* Recommended Books Grid or List */}
      {isConfigured && dedupedItems.length > 0 && (
        viewMode === 'list' ? (
          <div className="space-y-2 pt-1">
            {dedupedItems.map((item) => {
              const dlState = downloadStates[item.externalSourceId];
              const isItemDownloaded = dlState?.status === 'done' || item.alreadyInLibrary;
              const isItemDownloading = dlState?.status === 'downloading';
              const matchedLocalEbook =
                (dlState?.savedEbookId && localEbookById.get(dlState.savedEbookId)) ||
                (item.matchedLocalKind === 'ebook' && item.matchedLocalBookId
                  ? localEbookById.get(item.matchedLocalBookId)
                  : undefined);

              return (
                <div
                  key={item.externalSourceId}
                  onClick={() => setSelectedBookForModal(item)}
                  className="group relative flex items-center gap-3.5 p-3 rounded-2xl bg-white border border-slate-200/80 shadow-2xs hover:shadow-md transition active:scale-[0.99] cursor-pointer"
                >
                  {/* Thumbnail Cover */}
                  <div className="relative w-14 sm:w-16 aspect-[3/4] shrink-0 rounded-lg overflow-hidden bg-slate-100 shadow-2xs">
                    <BookCover
                      coverUrl={item.coverUrl}
                      title={item.title}
                      author={item.author}
                      className="w-full h-full object-cover"
                      size="sm"
                    />
                    <span className="absolute top-1 left-1 px-1 py-0.5 rounded bg-black/60 text-[9px] font-bold text-white uppercase tracking-wider">
                      {item.format}
                    </span>
                  </div>

                  {/* Details */}
                  <div className="flex-1 min-w-0 space-y-1">
                    <h4 className="text-xs sm:text-sm font-bold text-slate-900 leading-snug line-clamp-1 group-hover:text-emerald-600 transition">
                      {item.title}
                    </h4>
                    <p className="text-xs text-slate-500 truncate font-medium">
                      {item.author}
                    </p>
                    <div className="flex items-center gap-2 text-[11px] text-slate-400 pt-0.5">
                      {item.fileSizeLabel && <span>{item.fileSizeLabel}</span>}
                      {item.fileSizeLabel && item.year && <span aria-hidden="true">·</span>}
                      {item.year && <span>{item.year}</span>}
                    </div>
                  </div>

                  {/* Action Button */}
                  <div className="shrink-0 flex items-center gap-2 pr-1">
                    {isItemDownloading ? (
                      <div className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center">
                        <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />
                      </div>
                    ) : isItemDownloaded && matchedLocalEbook && onOpenEbookReader ? (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenEbookReader(matchedLocalEbook);
                        }}
                        className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-xs transition active:scale-95 cursor-pointer"
                      >
                        <BookOpen className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Đọc sách</span>
                      </button>
                    ) : isItemDownloaded ? (
                      <div className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-emerald-50 text-emerald-700 text-xs font-semibold">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                        <span className="hidden sm:inline">Đã có</span>
                      </div>
                    ) : (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDownload(item);
                        }}
                        className="px-3 py-2 rounded-xl bg-[#10B981] hover:bg-[#059669] text-white text-xs font-bold flex items-center gap-1.5 shadow-xs transition active:scale-95 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Tải về</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 pt-1">
            {dedupedItems.map((item) => {
              const dlState = downloadStates[item.externalSourceId];
              const isItemDownloaded = dlState?.status === 'done' || item.alreadyInLibrary;
              const isItemDownloading = dlState?.status === 'downloading';
              const matchedLocalEbook =
                (dlState?.savedEbookId && localEbookById.get(dlState.savedEbookId)) ||
                (item.matchedLocalKind === 'ebook' && item.matchedLocalBookId
                  ? localEbookById.get(item.matchedLocalBookId)
                  : undefined);

              return (
                <div
                  key={item.externalSourceId}
                  onClick={() => setSelectedBookForModal(item)}
                  className="group relative flex flex-col rounded-xl overflow-hidden bg-white border border-slate-200/80 shadow-2xs hover:shadow-md transition active:scale-[0.98] cursor-pointer"
                >
                  {/* 3:4 Book Cover Container */}
                  <div className="relative aspect-[3/4] w-full bg-slate-100 overflow-hidden">
                    <BookCover
                      coverUrl={item.coverUrl}
                      title={item.title}
                      author={item.author}
                      className="w-full h-full object-cover group-hover:scale-102 transition duration-300"
                      size="grid"
                    />

                    {/* Format Badge (Top Left) */}
                    <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-md bg-black/60 backdrop-blur-xs text-[10px] font-bold text-white uppercase tracking-wider">
                      {item.format}
                    </span>

                    {/* Status Overlay Badge (Top Right) */}
                    {isItemDownloaded && (
                      <span
                        className="absolute top-1.5 right-1.5 p-1 rounded-full bg-emerald-600 text-white shadow-xs"
                        title="Đã có trong kho Ebook"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                      </span>
                    )}

                    {/* Quick Download / Action Button on Cover Bottom Right */}
                    <div className="absolute bottom-1.5 right-1.5">
                      {isItemDownloading ? (
                        <div className="w-8 h-8 rounded-full bg-black/70 backdrop-blur-xs text-white flex items-center justify-center">
                          <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
                        </div>
                      ) : isItemDownloaded && matchedLocalEbook && onOpenEbookReader ? (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenEbookReader(matchedLocalEbook);
                          }}
                          className="w-8 h-8 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white flex items-center justify-center shadow-md transition active:scale-90 cursor-pointer"
                          title="Đọc sách ngay"
                          aria-label="Đọc sách ngay"
                        >
                          <BookOpen className="w-4 h-4" />
                        </button>
                      ) : !isItemDownloaded ? (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDownload(item);
                          }}
                          className="w-8 h-8 rounded-full bg-black/60 hover:bg-[#10B981] text-white flex items-center justify-center shadow-md transition active:scale-90 cursor-pointer"
                          title="Tải về kho Ebook"
                          aria-label="Tải về kho Ebook"
                        >
                          <Download className="w-4 h-4" />
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {/* Book Card Content */}
                  <div className="p-2.5 flex-1 flex flex-col justify-between space-y-1">
                    <div>
                      <h4
                        className="text-xs sm:text-sm font-semibold text-slate-900 line-clamp-2 leading-snug group-hover:text-emerald-600 transition"
                        title={item.title}
                      >
                        {item.title}
                      </h4>
                      <p
                        className="text-[11px] sm:text-xs text-slate-500 truncate mt-0.5"
                        title={item.author}
                      >
                        {item.author}
                      </p>
                    </div>

                    {/* Clean Unboxed Metadata */}
                    <div className="pt-1 flex items-center gap-1.5 text-[10px] sm:text-[11px] text-slate-400 truncate">
                      {item.fileSizeLabel && <span>{item.fileSizeLabel}</span>}
                      {item.fileSizeLabel && item.year && (
                        <span aria-hidden="true">·</span>
                      )}
                      {item.year && <span>{item.year}</span>}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}

      {/* Loading More Indicator */}
      {isLoadingMore && (
        <div className="py-6 text-center">
          <Loader2 className="w-6 h-6 animate-spin mx-auto text-emerald-600" />
          <p className="mt-2 text-[11px] text-slate-500">Đang tải thêm sách...</p>
        </div>
      )}
      {isConfigured && !isLoading && !isLoadingMore && hasMore && loadMoreHint && (
        <div className="py-4 text-center space-y-2">
          <p className="text-[11px] text-slate-500">{loadMoreHint}</p>
          <button
            type="button"
            onClick={() => void loadRecommendations(false, page + 1, 'manual')}
            className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-700 hover:bg-emerald-100"
          >
            Tải trang tiếp theo
          </button>
        </div>
      )}
      {isConfigured && !isLoading && !isLoadingMore && rawItems.length > 0 && !hasMore && (
        <p className="py-4 text-center text-[11px] text-slate-400">
          Đã tải hết sách đề xuất trên mirror này.
        </p>
      )}

      {/* Book Detail Modal */}
      <ZLibraryBookDetailModal
        item={selectedBookForModal}
        isOpen={Boolean(selectedBookForModal)}
        onClose={() => setSelectedBookForModal(null)}
        localEbooks={localEbooks}
        localBooks={localBooks}
        onOpenSettings={onOpenSettings}
        onOpenEbookReader={onOpenEbookReader}
        onDownload={handleDownload}
        downloadState={
          selectedBookForModal ? downloadStates[selectedBookForModal.externalSourceId] : undefined
        }
      />
    </div>
  );
};
