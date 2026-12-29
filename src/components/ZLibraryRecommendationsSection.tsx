import { memo, useState, useEffect, useRef, useMemo, useCallback, type FC } from 'react';
import {
  Download,
  BookOpen,
  FileText,
  User,
  Building,
  Loader2,
  AlertCircle,
  Settings,
  Compass,
  ArrowUp,
  ChevronDown,
} from 'lucide-react';
import type { BookRecord, EbookRecord } from '../types';
import {
  applyZLibraryFormatOption,
  buildZLibraryEditionKeys,
  cancelZLibraryDownload,
  createZLibraryLibraryIndex,
  dismissZLibraryBook,
  downloadZLibraryBookToFolder,
  fetchMixedZLibraryRecommendations,
  fetchZLibraryProfile,
  formatZLibraryError,
  getZLibraryAccounts,
  getZLibraryItemFormatOptions,
  isZLibraryConfigured,
  loadZLibraryConfig,
  matchZLibraryItemAgainstIndex,
  mergeZLibraryBookItems,
  recordZLibraryBookClick,
  updateZLibraryAccountQuota,
  ZLIBRARY_CONFIG_CHANGED_EVENT,
  ZLIBRARY_RECOMMENDATION_SESSION_ID,
  type ZLibraryBookItem,
  type ZLibraryConfig,
  type ZLibraryLibraryIndex,
  type ZLibraryMixedRecommendationsResult,
} from '../services/zlibraryService';
import {
  blendAiRecommendationsIntoFeed,
  clearZLibraryAiRecommendationsCache,
  fetchZLibraryAiRecommendations,
  getCachedZLibraryAiRecommendations,
} from '../services/zlibraryAiRecommender';
import { normalizeForComparison } from '../utils/fuzzyMatcher';
import { loadLocalEbookSelection, type LocalEbookSelection } from '../utils/localEbookStorage';
import { useToast } from '../context/ToastContext';
import { log } from '../utils/logger';
import { BookCover } from './BookCover';
import { ZLibraryBookDetailModal, type ItemDownloadState } from './ZLibraryBookDetailModal';

type RecommendationLoadTrigger = 'initial' | 'refresh' | 'manual';

function mergeZLibraryBatch(
  existing: readonly ZLibraryBookItem[],
  incoming: readonly ZLibraryBookItem[],
): { next: ZLibraryBookItem[]; added: number } {
  const next = [...existing];
  const indexByEditionKey = new Map<string, number>();
  const indexById = new Map<string, number>();
  for (let i = 0; i < next.length; i += 1) {
    indexById.set(next[i].externalSourceId.trim().toLowerCase(), i);
    for (const ek of buildZLibraryEditionKeys(next[i])) {
      if (!indexByEditionKey.has(ek)) indexByEditionKey.set(ek, i);
    }
  }
  let added = 0;
  for (const item of incoming) {
    const idKey = item.externalSourceId.trim().toLowerCase();
    const editionKeys = buildZLibraryEditionKeys(item);
    let matchIdx = indexById.get(idKey);
    if (matchIdx === undefined) {
      for (const ek of editionKeys) {
        const found = indexByEditionKey.get(ek);
        if (found !== undefined) {
          matchIdx = found;
          break;
        }
      }
    }
    if (matchIdx !== undefined) {
      const merged = mergeZLibraryBookItems(next[matchIdx], item);
      next[matchIdx] = merged;
      indexById.set(merged.externalSourceId.trim().toLowerCase(), matchIdx);
      for (const ek of [...editionKeys, ...buildZLibraryEditionKeys(merged)]) {
        indexByEditionKey.set(ek, matchIdx);
      }
      continue;
    }
    const nextIdx = next.length;
    next.push(item);
    indexById.set(idKey, nextIdx);
    for (const ek of editionKeys) indexByEditionKey.set(ek, nextIdx);
    added += 1;
  }
  return { next, added };
}

export interface ZLibraryRecommendationsSectionProps {
  localEbooks: EbookRecord[];
  localBooks: BookRecord[];
  onOpenSettings?: () => void;
  onOpenEbookReader?: (ebook: EbookRecord) => void;
  onEnsureEbookFolder?: () => Promise<LocalEbookSelection | null>;
  onRegisterDownloadedEbook?: (payload: {
    fileName: string;
    relativePath: string;
    modifiedAt?: number;
    item: ZLibraryBookItem;
  }) => Promise<EbookRecord | null>;
  searchFilterQuery?: string;
  viewMode?: 'list' | 'grid' | 'chart';
}

interface RecommendationCardProps {
  index?: number;
  item: ZLibraryBookItem;
  downloadStates: Record<string, ItemDownloadState>;
  onSelect: (item: ZLibraryBookItem) => void;
  onDownload: (item: ZLibraryBookItem) => void;
}

const RecommendationListCard = memo<RecommendationCardProps>(({
  index = 1,
  item,
  downloadStates,
  onSelect,
  onDownload,
}) => {
  const formatOptions = useMemo(() => getZLibraryItemFormatOptions(item), [item]);
  const [selectedSourceId, setSelectedSourceId] = useState(item.externalSourceId);

  const activeOption = useMemo(
    () =>
      formatOptions.find((opt) => opt.externalSourceId === selectedSourceId) ||
      formatOptions.find((opt) => opt.externalSourceId === item.externalSourceId) ||
      formatOptions[0],
    [formatOptions, item.externalSourceId, selectedSourceId],
  );

  const activeItem = useMemo(
    () => (activeOption ? applyZLibraryFormatOption(item, activeOption) : item),
    [activeOption, item],
  );

  const dlState = downloadStates[activeItem.externalSourceId];
  const isItemDownloaded = dlState?.status === 'done' || item.alreadyInLibrary;
  const isItemDownloading = dlState?.status === 'downloading';
  const hasPaper = Boolean(activeItem.matchedPaperBookId) || activeItem.matchedLocalKind === 'paper';
  const isPdf = activeItem.format.toLowerCase() === 'pdf';
  const formatBadgeClass = isPdf
    ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800/70'
    : 'bg-accent-soft text-accent border-accent/30';
  const metaLabel = activeItem.publisher
    || [activeItem.fileSizeLabel, activeItem.year].filter(Boolean).join(' · ');

  const formatCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const opt of formatOptions) {
      counts.set(opt.format, (counts.get(opt.format) || 0) + 1);
    }
    return counts;
  }, [formatOptions]);

  return (
    <div
      onClick={() => onSelect(activeItem)}
      className="bg-surface border border-line hover:border-accent-2/60 rounded-xl px-2.5 py-1.5 shadow-2xs transition cursor-pointer flex items-center gap-2"
    >
      <div className="min-w-0 flex-1">
        {/* Top Row: Index + Title + Status Icons + Compact Action */}
        <div className="flex items-start justify-between gap-1.5">
          <h2 className="text-xs sm:text-[13px] font-bold text-ink leading-snug min-w-0 flex-1">
            <span className="text-ink-subtle font-mono font-bold mr-1">{index}.</span>
            {activeItem.title}
            {isItemDownloaded && (
              <FileText
                className="inline-block h-3.5 w-3.5 ml-1 text-accent-2 align-[-2px]"
                aria-label="Có phiên bản ebook"
              />
            )}
            {hasPaper && (
              <BookOpen
                className="inline-block h-3.5 w-3.5 ml-1 text-amber-700 dark:text-amber-400 align-[-2px]"
                aria-label="Có bản sách giấy"
              />
            )}
          </h2>

          <div
            className="flex items-center gap-0.5 shrink-0 pt-0.5"
            onClick={(e) => e.stopPropagation()}
          >
            {isItemDownloading ? (
              <div className="p-1">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-accent-2" />
              </div>
            ) : !isItemDownloaded ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDownload(activeItem);
                }}
                className="p-1.5 rounded-lg text-ink-subtle hover:text-accent-2 hover:bg-accent-2-soft transition cursor-pointer"
                title={`Tải ${activeItem.format.toUpperCase()} về kho Ebook`}
                aria-label={`Tải ${activeItem.format.toUpperCase()} về kho Ebook`}
              >
                <Download className="w-3.5 h-3.5" />
              </button>
            ) : null}
          </div>
        </div>

        {/* Bottom Row: Author/Publisher or File Info + Format Selector */}
        <div className="flex items-center justify-between gap-2 mt-1 pt-0.5 border-t border-line/70 text-[10px] text-ink-muted">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-w-0 flex-1">
            {activeItem.author && (
              <span className="flex items-center gap-1 font-medium">
                <User className="w-3 h-3 text-ink-subtle shrink-0" />
                <span className="truncate max-w-[130px] sm:max-w-[220px]">{activeItem.author}</span>
              </span>
            )}
            {metaLabel && (
              <span className="flex items-center gap-1 text-ink-subtle">
                {activeItem.publisher && <Building className="w-3 h-3 text-ink-subtle shrink-0" />}
                <span className="truncate max-w-[110px] sm:max-w-[180px]">{metaLabel}</span>
              </span>
            )}
          </div>

          <div
            className="shrink-0 ml-auto flex items-center gap-1"
            onClick={(e) => e.stopPropagation()}
          >
            {formatOptions.length > 1 ? (
              formatOptions.map((opt, optIdx) => {
                const isSelected = activeOption?.externalSourceId === opt.externalSourceId;
                const hasDuplicateFmt = (formatCounts.get(opt.format) || 0) > 1;
                const label = hasDuplicateFmt
                  ? `${opt.format} ${opt.fileSizeLabel || `#${optIdx + 1}`}`
                  : opt.format;
                return (
                  <button
                    key={opt.externalSourceId}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedSourceId(opt.externalSourceId);
                    }}
                    className={`px-1.5 py-0.5 rounded text-[9px] font-bold border uppercase cursor-pointer transition ${
                      isSelected
                        ? opt.format === 'pdf'
                          ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border-rose-300 dark:border-rose-700'
                          : 'bg-accent-soft text-accent border-accent/50'
                        : 'bg-surface-muted text-ink-subtle border-line hover:border-line-strong'
                    }`}
                  >
                    {label}
                  </button>
                );
              })
            ) : (
              <span className={`px-1.5 py-0.2 rounded text-[9px] font-bold border uppercase ${formatBadgeClass}`}>
                {activeItem.format}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
RecommendationListCard.displayName = 'RecommendationListCard';

const RecommendationGridCard = memo<RecommendationCardProps>(({
  item,
  downloadStates,
  onSelect,
}) => {
  const formatOptions = useMemo(() => getZLibraryItemFormatOptions(item), [item]);
  const uniqueFormats = useMemo(
    () => Array.from(new Set(formatOptions.map((opt) => opt.format.toUpperCase()))),
    [formatOptions],
  );
  const isItemDownloaded =
    item.alreadyInLibrary ||
    formatOptions.some((opt) => downloadStates[opt.externalSourceId]?.status === 'done');
  const isItemDownloading = formatOptions.some(
    (opt) => downloadStates[opt.externalSourceId]?.status === 'downloading',
  );
  const hasPaper = Boolean(item.matchedPaperBookId) || item.matchedLocalKind === 'paper';
  const hasMultiFormats = uniqueFormats.length > 1;
  const isPdfOnly = !hasMultiFormats && item.format.toLowerCase() === 'pdf';
  const badgeText = hasMultiFormats ? uniqueFormats.join(' · ') : item.format;

  return (
    <div
      onClick={() => onSelect(item)}
      className="group bg-surface border border-line hover:border-accent-2/60 rounded-2xl p-1.5 sm:p-2 shadow-2xs transition flex flex-col min-w-0 overflow-hidden cursor-pointer active:scale-[0.98] relative"
    >
      <div className="relative">
        <BookCover
          coverUrl={item.coverUrl}
          title={item.title}
          author={item.author}
          hasPaper={hasPaper}
          hasEbook={isItemDownloaded}
          size="grid"
        />
        <span
          className={`absolute left-1 top-1 z-20 rounded-md px-1.5 py-0.5 text-[9px] font-bold uppercase leading-none shadow-2xs backdrop-blur-[2px] text-white ${
            hasMultiFormats
              ? 'bg-[#2f6f5e]/90'
              : isPdfOnly
                ? 'bg-rose-800/90'
                : 'bg-stone-900/80'
          }`}
        >
          {badgeText}
        </span>
        {isItemDownloading && (
          <div className="absolute bottom-1.5 right-1.5 w-7 h-7 rounded-full bg-surface/95 border border-line shadow-xs flex items-center justify-center">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-accent-2" />
          </div>
        )}
      </div>
      <div className="pt-1.5 space-y-0.5 min-w-0 flex-1 flex flex-col justify-between">
        <h2
          className="text-[11px] sm:text-xs font-bold text-ink leading-tight line-clamp-2 break-words"
          title={item.title}
        >
          {item.title}
        </h2>
        {item.author && (
          <p
            className="text-[10px] text-ink-subtle font-medium truncate"
            title={item.author}
          >
            {item.author}
          </p>
        )}
      </div>
    </div>
  );
});
RecommendationGridCard.displayName = 'RecommendationGridCard';

export const ZLibraryRecommendationsSection: FC<ZLibraryRecommendationsSectionProps> = ({
  localEbooks,
  localBooks,
  onOpenSettings,
  onOpenEbookReader,
  onEnsureEbookFolder,
  onRegisterDownloadedEbook,
  searchFilterQuery = '',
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
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const [dismissedEditionKeys, setDismissedEditionKeys] = useState<Set<string>>(() => new Set());

  const requestIdRef = useRef(0);
  const activeRequestRef = useRef<{ requestId: number; page: number; trigger: RecommendationLoadTrigger } | null>(null);
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiSessionIdRef = useRef(0);
  const rawItemsRef = useRef<ZLibraryBookItem[]>([]);
  const localEbooksRef = useRef(localEbooks);
  const localBooksRef = useRef(localBooks);
  const sectionRef = useRef<HTMLDivElement | null>(null);
  const dedupeCacheRef = useRef<{
    index: ZLibraryLibraryIndex | null;
    results: Map<string, ZLibraryBookItem>;
  }>({ index: null, results: new Map() });

  localEbooksRef.current = localEbooks;
  localBooksRef.current = localBooks;

  const loadRecommendations = useCallback(async (
    isRefresh = false,
    targetPage = 1,
    trigger: RecommendationLoadTrigger = isRefresh ? 'refresh' : targetPage === 1 ? 'initial' : 'manual',
  ) => {
    const latestConfig = loadZLibraryConfig();
    setConfig(latestConfig);

    if (!isZLibraryConfigured(latestConfig)) {
      requestIdRef.current += 1;
      aiSessionIdRef.current += 1;
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
      activeRequestRef.current = null;
      setIsLoading(false);
      setIsLoadingMore(false);
      setError(null);
      setLoadMoreHint(null);
      rawItemsRef.current = [];
      setRawItems([]);
      setRecommendationMeta(null);
      setHasMore(false);
      return;
    }

    if (!isRefresh && activeRequestRef.current) {
      return;
    }

    const reqId = ++requestIdRef.current;
    activeRequestRef.current = { requestId: reqId, page: targetPage, trigger };
    const startedAt = Date.now();
    if (targetPage === 1) {
      aiSessionIdRef.current += 1;
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
      setLoadMoreHint(null);
      setIsLoading(true);
      setIsLoadingMore(false);
    } else {
      setLoadMoreHint(null);
      setIsLoading(false);
      setIsLoadingMore(true);
    }
    setError(null);

    try {
      const result = await fetchMixedZLibraryRecommendations(latestConfig, {
        page: targetPage,
        limit: 30,
        forceRefresh: isRefresh,
        mode: 'for_you',
        excludeIds: targetPage > 1
          ? rawItemsRef.current.map((item) => item.externalSourceId)
          : [],
        excludeEditionKeys: targetPage > 1
          ? rawItemsRef.current.flatMap((item) => buildZLibraryEditionKeys(item))
          : [],
        localEbooks: localEbooksRef.current,
        localBooks: localBooksRef.current,
      });

      if (reqId !== requestIdRef.current) return;

      let newItemsCount = 0;
      if (targetPage === 1) {
        const cachedAiItems = isRefresh
          ? []
          : getCachedZLibraryAiRecommendations(
              latestConfig,
              localEbooksRef.current,
              localBooksRef.current,
            );
        const initialPageItems = cachedAiItems.length > 0
          ? blendAiRecommendationsIntoFeed(result.items, cachedAiItems, 30)
          : result.items;
        const { next, added } = mergeZLibraryBatch([], initialPageItems);
        rawItemsRef.current = next;
        setRawItems(next);
        newItemsCount = added;

        if (isRefresh || cachedAiItems.length === 0) {
          const aiSessionId = ++aiSessionIdRef.current;
          const controller = new AbortController();
          aiAbortRef.current = controller;
          void fetchZLibraryAiRecommendations(latestConfig, {
            localEbooks: localEbooksRef.current,
            localBooks: localBooksRef.current,
            excludeIds: next.map((item) => item.externalSourceId),
            forceRefresh: isRefresh,
            abortSignal: controller.signal,
          })
            .then((aiResult) => {
              if (
                controller.signal.aborted ||
                aiSessionId !== aiSessionIdRef.current ||
                rawItemsRef.current.length === 0 ||
                aiResult.items.length === 0
              ) {
                return;
              }
              const { next: withAi, added: aiAdded } = mergeZLibraryBatch(
                rawItemsRef.current,
                aiResult.items,
              );
              if (aiAdded > 0) {
                rawItemsRef.current = withAi;
                setRawItems(withAi);
              }
            })
            .catch((aiErr) => {
              if (controller.signal.aborted) return;
              log.debug('[ZLibraryRecommendations] Bỏ qua gợi ý AI nền:', aiErr);
            })
            .finally(() => {
              if (aiAbortRef.current === controller) {
                aiAbortRef.current = null;
              }
            });
        }
      } else {
        const { next, added } = mergeZLibraryBatch(rawItemsRef.current, result.items);
        rawItemsRef.current = next;
        setRawItems(next);
        newItemsCount = added;
      }

      setRecommendationMeta((previous) => targetPage > 1 && previous
        ? {
          ...result,
          fallbackUsed: previous.fallbackUsed || result.fallbackUsed,
          tasteSummary: result.tasteSummary?.length ? result.tasteSummary : previous.tasteSummary,
          historyCount: result.historyCount ?? previous.historyCount,
        }
        : result);
      setHasMore(result.hasMore);
      setPage(targetPage);

      if (newItemsCount === 0 && targetPage > 1 && result.hasMore) {
        setLoadMoreHint('Các trang tiếp theo chưa có thêm sách mới phù hợp.');
      }

      log.info('[ZLibraryRecommendations] event=load_complete', {
        requestId: reqId,
        sessionId: result.sessionId,
        mode: 'for_you',
        page: targetPage,
        trigger,
        appendedCount: newItemsCount,
        totalVisibleCount: rawItemsRef.current.length,
        usedPersonalization: Boolean(result.usedPersonalization),
        historyCount: result.historyCount ?? 0,
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      if (reqId !== requestIdRef.current) return;
      const msg = formatZLibraryError(err);
      setError(msg);
      log.warn('[ZLibraryRecommendations] event=load_failed', {
        requestId: reqId,
        sessionId: ZLIBRARY_RECOMMENDATION_SESSION_ID,
        mode: 'for_you',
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
  }, []);

  useEffect(() => {
    const handleConfigChange = () => {
      setConfig(loadZLibraryConfig());
      clearZLibraryAiRecommendationsCache();
      void loadRecommendations(true, 1, 'refresh');
    };
    window.addEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, handleConfigChange);
    return () => {
      window.removeEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, handleConfigChange);
    };
  }, [loadRecommendations]);

  useEffect(() => {
    return () => {
      aiAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    void loadRecommendations(false, 1, 'initial');
  }, [loadRecommendations]);

  // Build normalized lookup index once per library change (O(1) lookup instead of O(N*M) fuzzy scans)
  const libraryIndex = useMemo(
    () => createZLibraryLibraryIndex(localEbooks, localBooks),
    [localEbooks, localBooks],
  );

  // Incrementally dedupe only newly appended items against the memoized library index
  const visibleItems = useMemo(() => {
    if (dedupeCacheRef.current.index !== libraryIndex) {
      dedupeCacheRef.current = { index: libraryIndex, results: new Map() };
    }
    const cache = dedupeCacheRef.current.results;
    const seen = new Set<string>();
    const seenEditionKeys = new Set<string>();
    const normalizedFilter = normalizeForComparison(searchFilterQuery || '');
    const results: ZLibraryBookItem[] = [];

    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      const extKey = item.externalSourceId.trim().toLowerCase();
      if (seen.has(extKey) || dismissedIds.has(extKey)) continue;
      const editionKeys = buildZLibraryEditionKeys(item);
      if (editionKeys.some((ek) => seenEditionKeys.has(ek) || dismissedEditionKeys.has(ek))) continue;

      let matched = cache.get(extKey);
      if (!matched) {
        matched = matchZLibraryItemAgainstIndex(item, libraryIndex);
        cache.set(extKey, matched);
      }

      // Strictly hide books already in local ebook library; allow books owned only in paper library
      if (matched.alreadyInLibrary) {
        const hasActiveSessionVariant = getZLibraryItemFormatOptions(matched).some((opt) => {
          const dlState = downloadStates[opt.externalSourceId];
          return dlState?.status === 'downloading' || dlState?.status === 'done';
        });
        if (!hasActiveSessionVariant) {
          continue;
        }
      }

      if (normalizedFilter) {
        const hay = normalizeForComparison(`${matched.title} ${matched.author} ${matched.recommendationReason || ''}`);
        if (!hay.includes(normalizedFilter)) continue;
      }

      seen.add(extKey);
      for (const ek of editionKeys) seenEditionKeys.add(ek);
      results.push(matched);
    }

    return results;
  }, [rawItems, libraryIndex, dismissedIds, dismissedEditionKeys, searchFilterQuery, downloadStates]);

  const handleScrollToTop = useCallback(() => {
    const scrollEl = sectionRef.current?.closest('#book-list-scroll-area');
    if (scrollEl) {
      scrollEl.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, []);

  const handleSelectBook = useCallback((item: ZLibraryBookItem) => {
    recordZLibraryBookClick(item);
    setSelectedBookForModal(item);
  }, []);

  const handleDismissBook = useCallback((item: ZLibraryBookItem) => {
    const extKey = item.externalSourceId.trim().toLowerCase();
    const editionKeys = buildZLibraryEditionKeys(item);
    dismissZLibraryBook({
      externalSourceId: item.externalSourceId,
      title: item.title,
      author: item.author,
      language: item.language,
      recommendationTags: item.recommendationTags,
      editionKeys,
    });
    setDismissedIds((prev) => {
      const next = new Set(prev);
      next.add(extKey);
      return next;
    });
    if (editionKeys.length > 0) {
      setDismissedEditionKeys((prev) => {
        const next = new Set(prev);
        for (const ek of editionKeys) next.add(ek);
        return next;
      });
    }
    showToast('Đã ẩn sách khỏi danh sách đề xuất.', 'info');
  }, [showToast]);

  const handleCancelDownload = useCallback((item: ZLibraryBookItem) => {
    const reqId = downloadStates[item.externalSourceId]?.requestId;
    if (reqId) {
      void cancelZLibraryDownload(reqId);
    }
    setDownloadStates((prev) => {
      const next = { ...prev };
      delete next[item.externalSourceId];
      return next;
    });
    showToast(`Đã hủy tải "${item.title}".`, 'info');
  }, [downloadStates, showToast]);

  const handleDownload = useCallback(async (item: ZLibraryBookItem) => {
    const latestConfig = loadZLibraryConfig();
    if (!isZLibraryConfigured(latestConfig)) {
      showToast('Chưa cấu hình tài khoản Z-Library. Vui lòng mở Cài đặt.', 'warning');
      onOpenSettings?.();
      return;
    }

    let selection = loadLocalEbookSelection();
    if (!selection.folderUri) {
      if (onEnsureEbookFolder) {
        const ensured = await onEnsureEbookFolder();
        if (!ensured?.folderUri) return;
        selection = ensured;
      } else {
        showToast('Hãy chọn thư mục Ebook trong Cài đặt trước khi tải sách.', 'warning');
        onOpenSettings?.();
        return;
      }
    }
    const targetFolderUri = selection.folderUri;
    if (!targetFolderUri) return;

    const downloadRequestId = `zlib_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    setDownloadStates((prev) => ({
      ...prev,
      [item.externalSourceId]: { status: 'downloading', requestId: downloadRequestId, percent: 0 },
    }));

    let fileDownloaded = false;
    try {
      const saved = await downloadZLibraryBookToFolder({
        config: latestConfig,
        item,
        folderUri: targetFolderUri,
        requestId: downloadRequestId,
        onAccountSwitch: (account) => {
          showToast(`Hết lượt TK cũ, đã chuyển sang ${account.email || `ID ${account.remixUserId}`}.`, 'info');
        },
        onProgress: (progress) => {
          setDownloadStates((prev) => {
            const current = prev[item.externalSourceId];
            if (!current || current.status !== 'downloading' || current.requestId !== downloadRequestId) {
              return prev;
            }
            const isSaving = Boolean(progress.saving) || progress.percent >= 100;
            const nextPercent = progress.percent >= 0 ? Math.min(99, progress.percent) : current.percent;
            if (current.percent === nextPercent && current.saving === isSaving) return prev;
            return {
              ...prev,
              [item.externalSourceId]: {
                status: 'downloading',
                requestId: downloadRequestId,
                percent: nextPercent,
                saving: isSaving,
              },
            };
          });
        },
      });
      fileDownloaded = true;
      setDownloadStates((prev) => {
        const current = prev[item.externalSourceId];
        if (!current || current.status !== 'downloading' || current.requestId !== downloadRequestId) {
          return prev;
        }
        if (current.saving && current.percent === 99) return prev;
        return {
          ...prev,
          [item.externalSourceId]: {
            status: 'downloading',
            requestId: downloadRequestId,
            percent: 99,
            saving: true,
          },
        };
      });

      const registeredEbook = onRegisterDownloadedEbook
        ? await onRegisterDownloadedEbook({
            fileName: saved.fileName,
            relativePath: saved.relativePath,
            modifiedAt: saved.modifiedAt,
            item,
          })
        : null;
      if (onRegisterDownloadedEbook && !registeredEbook?.id) {
        throw new Error('Tệp đã tải nhưng chưa được đăng ký vào thư viện ebook.');
      }
      setDownloadStates((prev) => ({
        ...prev,
        [item.externalSourceId]: {
          status: 'done',
          percent: 100,
          ...(registeredEbook?.id ? { savedEbookId: registeredEbook.id } : {}),
        },
      }));
      showToast(`Đã tải "${item.title}" thành công.`, 'success');

      // Refresh quota silently for the account that actually completed the download
      const usedAccountId = saved.usedAccountId || latestConfig.remixUserId;
      const latestAfterDownload = loadZLibraryConfig();
      const usedAccount = getZLibraryAccounts(latestAfterDownload).find((acc) => acc.remixUserId === usedAccountId);
      const quotaTargetConfig = usedAccount
        ? {
            ...latestAfterDownload,
            remixUserId: usedAccount.remixUserId,
            remixUserKey: usedAccount.remixUserKey,
            email: usedAccount.email,
          }
        : latestAfterDownload;
      void fetchZLibraryProfile(quotaTargetConfig)
        .then((quota) => {
          setConfig(updateZLibraryAccountQuota(usedAccountId, quota));
        })
        .catch((quotaError) => {
          log.debug('[ZLibraryRecommendations] Không thể cập nhật hạn mức sau khi tải:', quotaError);
        });
    } catch (err) {
      const msg = formatZLibraryError(err);
      if (/đã hủy tải/i.test(msg)) {
        setDownloadStates((prev) => {
          const current = prev[item.externalSourceId];
          if (!current || current.requestId !== downloadRequestId) return prev;
          const next = { ...prev };
          delete next[item.externalSourceId];
          return next;
        });
        return;
      }
      log.warn(fileDownloaded
        ? '[ZLibraryRecommendations] Đã tải tệp nhưng đăng ký ebook thất bại:'
        : '[ZLibraryRecommendations] Tải sách thất bại:', err);
      setDownloadStates((prev) => ({
        ...prev,
        [item.externalSourceId]: {
          status: 'error',
          error: fileDownloaded ? `Đã tải tệp nhưng chưa thêm được vào kho ebook: ${msg}` : msg,
        },
      }));
      showToast(
        fileDownloaded
          ? `Đã tải "${item.title}" nhưng chưa thêm được vào kho Ebook: ${msg}`
          : `Lỗi tải sách: ${msg}`,
        'error',
      );
    }
  }, [onEnsureEbookFolder, onOpenSettings, onRegisterDownloadedEbook, showToast]);

  const isConfigured = isZLibraryConfigured(config);
  const trimmedSearchFilter = searchFilterQuery.trim();
  const isFiltering = trimmedSearchFilter.length > 0;

  if (isConfigured && isFiltering && !isLoading && !error && visibleItems.length === 0) {
    return null;
  }

  return (
    <div
      ref={sectionRef}
      className={
        isFiltering
          ? 'w-full space-y-2 pb-1'
          : 'w-full space-y-2.5 pb-4 min-h-full'
      }
    >
      {/* Compact Header when filtering matches */}
      {isConfigured && isFiltering && visibleItems.length > 0 && (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <Compass className="w-3.5 h-3.5 shrink-0 text-accent-2" />
            <span className="text-xs font-bold text-ink truncate">
              Trong đề xuất
            </span>
            <span className="text-[11px] font-medium tabular-nums text-ink-subtle">
              · {visibleItems.length} sách
            </span>
          </div>
        </div>
      )}

      {/* Fallback Language Notice */}
      {isConfigured && !isFiltering && recommendationMeta?.fallbackUsed && (
        <div className="pt-0.5">
          <div className="px-3 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 text-[11px] text-amber-800 dark:text-amber-200">
            Ít sách tiếng Việt phù hợp trên mirror hiện tại, đã bổ sung thêm đầu sách quốc tế.
          </div>
        </div>
      )}

      {/* Unconfigured Z-Library Banner */}
      {!isConfigured && (
        <div className="p-6 rounded-2xl bg-accent-2-soft border border-accent-2/30 text-center space-y-3 my-4">
          <div className="w-12 h-12 rounded-full bg-surface text-accent-2 flex items-center justify-center mx-auto shadow-2xs">
            <Compass className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-ink">
              Khám phá sách chọn lọc từ Z-Library
            </h3>
            <p className="text-xs text-ink-muted max-w-md mx-auto leading-relaxed">
              Duyệt và tải trực tiếp đầu sách tiếng Việt và quốc tế sau khi liên kết tài khoản Z-Library.
            </p>
          </div>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex min-h-[42px] items-center gap-2 px-4 py-2 bg-accent-2 hover:bg-accent-2-hover text-white rounded-xl text-xs font-bold cursor-pointer"
            >
              <Settings className="w-4 h-4" />
              Mở Cài đặt Z-Library
            </button>
          )}
        </div>
      )}

      {/* Error Notice */}
      {isConfigured && error && (
        <div className="flex items-start gap-3 p-4 rounded-xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800/70 text-rose-700 dark:text-rose-300 text-xs">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-500" />
          <div className="flex-1 space-y-1">
            <p className="font-semibold">{error}</p>
            <button
              type="button"
              onClick={() => void loadRecommendations(true, 1, 'refresh')}
              className="text-accent-2 hover:underline font-bold cursor-pointer"
            >
              Thử tải lại
            </button>
          </div>
        </div>
      )}

      {/* Loading Skeleton */}
      {isConfigured && isLoading && rawItems.length === 0 && (
        viewMode === 'list' ? (
          <div className="space-y-1">
            {Array.from({ length: 10 }).map((_, idx) => (
              <div
                key={idx}
                className="bg-surface border border-line rounded-xl px-2.5 py-2 space-y-1.5 animate-pulse"
              >
                <div className="h-3.5 bg-surface-muted rounded-sm w-3/4" />
                <div className="h-2.5 bg-surface-muted/70 rounded-sm w-1/2" />
              </div>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-2 sm:gap-3 md:gap-3.5">
            {Array.from({ length: 12 }).map((_, idx) => (
              <div
                key={idx}
                className="bg-surface border border-line rounded-2xl p-1.5 sm:p-2 space-y-1.5 animate-pulse"
              >
                <div className="aspect-[3/4] w-full bg-surface-muted rounded-xl" />
                <div className="h-3 bg-surface-muted rounded-sm w-4/5" />
                <div className="h-2.5 bg-surface-muted/70 rounded-sm w-3/5" />
              </div>
            ))}
          </div>
        )
      )}

      {/* Empty State */}
      {isConfigured && !isLoading && !isFiltering && visibleItems.length === 0 && !error && (
        <div className="py-12 text-center space-y-2.5">
          <p className="text-xs text-ink-subtle">
            Chưa tìm thấy sách đề xuất mới ngoài kho Ebook của bạn.
          </p>
        </div>
      )}

      {/* Recommended Books Grid or List (aligned with BookTableView Ebook tab) */}
      {isConfigured && visibleItems.length > 0 && (
        viewMode === 'list' ? (
          <div className="space-y-1">
            {visibleItems.map((item, idx) => (
              <RecommendationListCard
                key={item.externalSourceId}
                index={idx + 1}
                item={item}
                downloadStates={downloadStates}
                onSelect={handleSelectBook}
                onDownload={(target) => void handleDownload(target)}
              />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-2 sm:gap-3 md:gap-3.5">
            {visibleItems.map((item) => (
              <RecommendationGridCard
                key={item.externalSourceId}
                item={item}
                downloadStates={downloadStates}
                onSelect={handleSelectBook}
                onDownload={(target) => void handleDownload(target)}
              />
            ))}
          </div>
        )
      )}

      {/* Smooth Explicit Pagination Controls (replaces laggy scroll-event infinite loading) */}
      {isConfigured && !isLoading && !isFiltering && visibleItems.length > 0 && (
        <div className="pt-4 pb-2 flex flex-col items-center gap-2.5">
          {loadMoreHint && (
            <p className="text-[11px] text-ink-subtle text-center px-4">{loadMoreHint}</p>
          )}
          <div className="flex flex-wrap items-center justify-center gap-2">
            {hasMore ? (
              <button
                type="button"
                disabled={isLoadingMore}
                onClick={() => void loadRecommendations(false, page + 1, 'manual')}
                className="min-h-[44px] px-5 py-2.5 rounded-xl bg-accent hover:bg-accent-hover disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-2 cursor-pointer"
              >
                {isLoadingMore ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Đang tải thêm sách...
                  </>
                ) : (
                  <>
                    <ChevronDown className="w-4 h-4" />
                    Xem thêm sách
                  </>
                )}
              </button>
            ) : (
              <p className="text-[11px] text-ink-subtle px-2">
                Đã hiển thị hết sách phù hợp ở lượt này.
              </p>
            )}

            {visibleItems.length > 24 && (
              <button
                type="button"
                onClick={handleScrollToTop}
                aria-label="Lên đầu trang"
                className="min-h-[44px] px-3 py-2.5 rounded-xl border border-line bg-surface active:bg-surface-muted text-ink-muted text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                <ArrowUp className="w-3.5 h-3.5" />
                Đầu trang
              </button>
            )}
          </div>
        </div>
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
        onCancelDownload={handleCancelDownload}
        onDismiss={handleDismissBook}
        downloadState={
          selectedBookForModal ? downloadStates[selectedBookForModal.externalSourceId] : undefined
        }
        downloadStatesBySourceId={downloadStates}
      />
    </div>
  );
};
