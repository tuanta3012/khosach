import { memo, useState, useEffect, useRef, useMemo, useCallback, type FC } from 'react';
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
  User,
  Calendar,
  HardDrive,
  ChevronDown,
  X,
} from 'lucide-react';
import type { BookRecord, EbookRecord } from '../types';
import {
  applyZLibraryFormatOption,
  cancelZLibraryDownload,
  createZLibraryLibraryIndex,
  dedupeZLibraryResultsWithIndex,
  downloadZLibraryBookToFolder,
  fetchZLibraryProfile,
  filterZLibraryResultsNotInEbookLibrary,
  formatZLibraryError,
  formatZLibraryLanguageLabel,
  getZLibraryAccounts,
  getZLibraryItemFormatOptions,
  groupZLibraryResultsByWork,
  hasZLibrarySession,
  isLargeZLibraryPdf,
  isVietnameseBookItem,
  isZLibraryConfigured,
  loadZLibraryConfig,
  recordZLibraryBookClick,
  searchZLibraryBooks,
  updateZLibraryAccountQuota,
  ZLIBRARY_CONFIG_CHANGED_EVENT,
  type ZLibraryBookItem,
  type ZLibraryConfig,
} from '../services/zlibraryService';
import { loadLocalEbookSelection, type LocalEbookSelection } from '../utils/localEbookStorage';
import { useToast } from '../context/ToastContext';
import { log } from '../utils/logger';
import { BookCover } from './BookCover';
import { ZLibraryBookDetailModal, type ItemDownloadState } from './ZLibraryBookDetailModal';

interface ZLibrarySearchSectionProps {
  query: string;
  viewMode: 'list' | 'grid' | 'chart';
  autoSearch?: boolean;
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
}

const SEARCH_PAGE_LIMIT = 20;

interface SearchCardActionProps {
  item: ZLibraryBookItem;
  dlState?: ItemDownloadState;
  canOpenInReader: boolean;
  matchedId?: string;
  fullWidth: boolean;
  onDownload: (item: ZLibraryBookItem) => void;
  onCancelDownload: (item: ZLibraryBookItem) => void;
  onOpenMatched: (ebookId?: string) => void;
}

const SearchActionButton = memo<SearchCardActionProps>(({
  item,
  dlState,
  canOpenInReader,
  matchedId,
  fullWidth,
  onDownload,
  onCancelDownload,
  onOpenMatched,
}) => {
  const isDone = dlState?.status === 'done';
  const isDownloading = dlState?.status === 'downloading';
  const isError = dlState?.status === 'error';
  const formatLabel = item.format.toUpperCase();
  const widthClass = fullWidth ? 'w-full' : 'shrink-0';

  if (isDownloading) {
    return (
      <div className={`flex items-center gap-1.5 ${widthClass}`}>
        <button
          type="button"
          disabled
          className={`inline-flex min-h-[40px] sm:min-h-[42px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-accent/30 bg-accent-soft px-3 text-[11px] sm:text-xs font-bold tabular-nums text-accent ${fullWidth ? 'min-w-0 flex-1' : ''}`}
        >
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
          <span>
            {dlState?.saving
              ? 'Đang lưu...'
              : typeof dlState?.percent === 'number'
                ? `${dlState.percent}%`
                : 'Đang tải...'}
          </span>
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onCancelDownload(item);
          }}
          aria-label={`Hủy tải ${item.title}`}
          className="inline-flex min-h-[40px] min-w-[40px] sm:min-h-[42px] sm:min-w-[42px] shrink-0 items-center justify-center rounded-xl border border-rose-200 dark:border-rose-800/70 bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 active:scale-95 cursor-pointer"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  if (isDone) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onOpenMatched(matchedId);
        }}
        disabled={!canOpenInReader}
        className={`inline-flex min-h-[40px] sm:min-h-[42px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-accent-2/30 bg-accent-2-soft px-3 text-[11px] sm:text-xs font-bold text-accent-2 transition hover:opacity-90 disabled:opacity-75 cursor-pointer ${widthClass}`}
      >
        {canOpenInReader ? (
          <BookOpen className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
        )}
        <span>{canOpenInReader ? 'Mở đọc' : `Đã tải ${formatLabel}`}</span>
      </button>
    );
  }

  if (isError) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onDownload(item);
        }}
        className={`inline-flex min-h-[40px] sm:min-h-[42px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-rose-200 dark:border-rose-800/70 bg-rose-50 dark:bg-rose-950/50 px-3 text-[11px] sm:text-xs font-bold text-rose-700 dark:text-rose-300 transition hover:opacity-90 active:scale-95 cursor-pointer ${widthClass}`}
      >
        <RotateCcw className="h-3.5 w-3.5 shrink-0" />
        <span>Tải lại {formatLabel}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onDownload(item);
      }}
      className={`inline-flex min-h-[40px] sm:min-h-[42px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-accent px-3 text-[11px] sm:text-xs font-bold text-white transition hover:bg-accent-hover active:scale-95 cursor-pointer shadow-2xs ${widthClass}`}
    >
      <Download className="h-3.5 w-3.5 shrink-0" />
      <span>Tải {formatLabel}</span>
    </button>
  );
});
SearchActionButton.displayName = 'SearchActionButton';

interface SearchResultCardProps {
  item: ZLibraryBookItem;
  index: number;
  isGrid: boolean;
  downloadStates: Record<string, ItemDownloadState>;
  localEbookById: Map<string, EbookRecord>;
  hasEbookReader: boolean;
  onSelect: (item: ZLibraryBookItem) => void;
  onDownload: (item: ZLibraryBookItem) => void;
  onCancelDownload: (item: ZLibraryBookItem) => void;
  onOpenMatched: (ebookId?: string) => void;
}

const SearchResultCard = memo<SearchResultCardProps>(({
  item,
  index,
  isGrid,
  downloadStates,
  localEbookById,
  hasEbookReader,
  onSelect,
  onDownload,
  onCancelDownload,
  onOpenMatched,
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
  const matchedId = useMemo(() => {
    if (dlState?.savedEbookId) return dlState.savedEbookId;
    if (activeItem.alreadyInLibrary && activeItem.matchedLocalBookId) {
      const localEbook = localEbookById.get(activeItem.matchedLocalBookId);
      if (
        localEbook &&
        (localEbook.externalSourceId === activeItem.externalSourceId ||
          localEbook.format?.toLowerCase() === activeItem.format.toLowerCase())
      ) {
        return activeItem.matchedLocalBookId;
      }
    }
    return undefined;
  }, [activeItem.alreadyInLibrary, activeItem.externalSourceId, activeItem.format, activeItem.matchedLocalBookId, dlState?.savedEbookId, localEbookById]);
  const canOpenInReader =
    dlState?.status === 'done' && Boolean(matchedId && localEbookById.has(matchedId) && hasEbookReader);

  const isError = dlState?.status === 'error';
  const isDone = dlState?.status === 'done';
  const isVi = isVietnameseBookItem(activeItem);
  const languageLabel = formatZLibraryLanguageLabel(activeItem.language);
  const hasPaperMatch = activeItem.matchedLocalKind === 'paper' && !isDone;
  const isLargePdf = isLargeZLibraryPdf(activeItem);
  const formatCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const opt of formatOptions) {
      counts.set(opt.format, (counts.get(opt.format) || 0) + 1);
    }
    return counts;
  }, [formatOptions]);

  const formatSwitcher = formatOptions.length > 1 ? (
    <div
      className="flex flex-wrap items-center gap-1 pt-0.5"
      onClick={(e) => e.stopPropagation()}
    >
      {formatOptions.map((opt, optIdx) => {
        const isSelected = activeOption?.externalSourceId === opt.externalSourceId;
        const optState = downloadStates[opt.externalSourceId];
        const hasDuplicateFmt = (formatCounts.get(opt.format) || 0) > 1;
        const label = hasDuplicateFmt
          ? `${opt.format.toUpperCase()} ${opt.fileSizeLabel || `#${optIdx + 1}`}`
          : opt.format.toUpperCase();
        return (
          <button
            key={opt.externalSourceId}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setSelectedSourceId(opt.externalSourceId);
            }}
            className={`inline-flex min-h-[28px] items-center gap-1 rounded-lg border px-2 py-0.5 text-[10px] font-bold uppercase transition cursor-pointer ${
              isSelected
                ? 'border-accent bg-accent-soft text-accent'
                : 'border-line bg-surface-muted text-ink-muted hover:border-line-strong'
            }`}
          >
            <span>{label}</span>
            {optState?.status === 'done' && (
              <CheckCircle2 className="h-3 w-3 text-accent-2" />
            )}
          </button>
        );
      })}
    </div>
  ) : null;

  if (isGrid) {
    return (
      <article
        onClick={() => onSelect(activeItem)}
        className="group flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border border-line bg-surface p-2 shadow-2xs transition hover:border-accent/50 cursor-pointer"
      >
        <div className="min-w-0">
          <BookCover
            coverUrl={activeItem.coverUrl}
            title={activeItem.title}
            author={activeItem.author}
            hasPaper={hasPaperMatch}
            size="grid"
          />
          <div className="min-w-0 space-y-1 pt-2">
            <h4 className="line-clamp-2 break-words text-xs font-bold leading-tight text-ink">
              {activeItem.title}
            </h4>
            <p className="truncate text-[11px] font-medium text-ink-muted">
              {activeItem.author}
            </p>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] font-medium tabular-nums text-ink-subtle">
              <span>{activeItem.year || 'Chưa rõ năm'}</span>
              <span>·</span>
              <span className={isLargePdf ? 'font-semibold text-amber-700 dark:text-amber-400' : undefined}>
                {activeItem.fileSizeLabel || '—'}
              </span>
              {languageLabel && (
                <span className={isVi ? 'font-semibold text-accent' : 'text-ink-subtle'}>
                  · {languageLabel}
                </span>
              )}
            </div>
            {formatSwitcher}
            {hasPaperMatch && (
              <p className="truncate text-[10.5px] font-semibold text-amber-700 dark:text-amber-400">
                Đã có sách giấy trong kho
              </p>
            )}
            {isLargePdf && !isDone && (
              <p className="truncate text-[10.5px] font-medium text-amber-700 dark:text-amber-400">
                PDF lớn · nên tải Wi-Fi
              </p>
            )}
            {isError && dlState?.error && (
              <p className="line-clamp-2 text-[10.5px] font-medium text-rose-600 dark:text-rose-400">
                {dlState.error}
              </p>
            )}
          </div>
        </div>

        <div className="mt-2 pt-1">
          <SearchActionButton
            item={activeItem}
            dlState={dlState}
            canOpenInReader={canOpenInReader}
            matchedId={matchedId}
            fullWidth
            onDownload={onDownload}
            onCancelDownload={onCancelDownload}
            onOpenMatched={onOpenMatched}
          />
        </div>
      </article>
    );
  }

  return (
    <article
      onClick={() => onSelect(activeItem)}
      className="flex min-w-0 items-center gap-2.5 rounded-xl border border-line bg-surface px-2.5 py-2 shadow-2xs transition hover:border-accent/50 cursor-pointer"
    >
      <BookCover
        coverUrl={activeItem.coverUrl}
        title={activeItem.title}
        author={activeItem.author}
        hasPaper={hasPaperMatch}
        size="sm"
      />

      <div className="min-w-0 flex-1 space-y-1">
        <h4 className="line-clamp-2 break-words text-xs sm:text-[13px] font-bold leading-snug text-ink">
          <span className="mr-1 font-mono font-bold text-ink-subtle">{index + 1}.</span>
          {activeItem.title}
        </h4>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 border-t border-line/70 pt-1 text-[11px] text-ink-muted">
          <span className="flex min-w-0 items-center gap-1 font-medium">
            <User className="h-3 w-3 shrink-0 text-ink-subtle" />
            <span className="max-w-[160px] truncate sm:max-w-[260px]">{activeItem.author}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1 tabular-nums text-ink-subtle">
            <Calendar className="h-3 w-3 shrink-0 text-ink-subtle" />
            <span>{activeItem.year || 'Chưa rõ năm'}</span>
          </span>
          <span className={`flex shrink-0 items-center gap-1 tabular-nums ${isLargePdf ? 'font-semibold text-amber-700 dark:text-amber-400' : 'text-ink-subtle'}`}>
            <HardDrive className="h-3 w-3 shrink-0 text-ink-subtle" />
            <span>{activeItem.fileSizeLabel || '—'}</span>
          </span>
          {languageLabel && (
            <span
              className={`shrink-0 text-[10.5px] ${
                isVi ? 'font-semibold text-accent' : 'text-ink-subtle'
              }`}
            >
              {languageLabel}
            </span>
          )}
        </div>

        {formatSwitcher}

        {hasPaperMatch && (
          <p className="text-[10.5px] font-semibold text-amber-700">
            Đã có sách giấy trong kho
          </p>
        )}
        {isLargePdf && !isDone && (
          <p className="text-[10.5px] font-medium text-amber-700">
            PDF lớn · nên tải qua Wi-Fi
          </p>
        )}
        {isError && dlState?.error && (
          <p className="line-clamp-2 text-[11px] font-medium text-rose-600">
            {dlState.error}
          </p>
        )}
      </div>

      <SearchActionButton
        item={activeItem}
        dlState={dlState}
        canOpenInReader={canOpenInReader}
        matchedId={matchedId}
        fullWidth={false}
        onDownload={onDownload}
        onCancelDownload={onCancelDownload}
        onOpenMatched={onOpenMatched}
      />
    </article>
  );
});
SearchResultCard.displayName = 'SearchResultCard';

export const ZLibrarySearchSection: FC<ZLibrarySearchSectionProps> = ({
  query,
  viewMode,
  autoSearch = false,
  localEbooks,
  localBooks,
  onOpenSettings,
  onOpenEbookReader,
  onEnsureEbookFolder,
  onRegisterDownloadedEbook,
}) => {
  const { showToast } = useToast();
  const [config, setConfig] = useState<ZLibraryConfig>(() => loadZLibraryConfig());
  const [rawResults, setRawResults] = useState<ZLibraryBookItem[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [downloadStates, setDownloadStates] = useState<Record<string, ItemDownloadState>>({});
  const [selectedBookForModal, setSelectedBookForModal] = useState<ZLibraryBookItem | null>(null);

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

  // Reset Z-Library search results when query changes while preserving in-flight download states
  useEffect(() => {
    if (trimmedQuery === lastQueryRef.current) return;
    lastQueryRef.current = trimmedQuery;
    requestIdRef.current += 1;
    setRawResults([]);
    setTotalCount(0);
    setPage(1);
    setHasMore(false);
    setHasSearched(false);
    setIsSearching(false);
    setIsLoadingMore(false);
    setSearchError(null);
  }, [trimmedQuery]);

  // Memoized library lookup index avoids O(N*M) fuzzy re-indexing on every result/state update
  const libraryIndex = useMemo(
    () => createZLibraryLibraryIndex(localEbooks, localBooks),
    [localEbooks, localBooks],
  );

  const dedupedResults = useMemo(
    () => dedupeZLibraryResultsWithIndex(rawResults, libraryIndex),
    [rawResults, libraryIndex],
  );

  // Only show books NOT already in the ebook library (keep paper-book matches visible so users can download an ebook edition).
  // Keep items downloaded/downloading during the current session visible so the user can monitor or open them.
  const { visibleResults, hiddenEbookCount } = useMemo(() => {
    const missingFromEbooks = filterZLibraryResultsNotInEbookLibrary(dedupedResults);
    const missingIds = new Set(missingFromEbooks.map((item) => item.externalSourceId));
    const visible = dedupedResults.filter((item) => {
      if (missingIds.has(item.externalSourceId)) return true;
      return getZLibraryItemFormatOptions(item).some((opt) => {
        const status = downloadStates[opt.externalSourceId]?.status;
        return status === 'done' || status === 'downloading';
      });
    });
    const hidden = dedupedResults.length - visible.length;
    return { visibleResults: visible, hiddenEbookCount: hidden };
  }, [dedupedResults, downloadStates]);

  const localEbookById = useMemo(
    () => new Map(localEbooks.map((ebook) => [ebook.id, ebook])),
    [localEbooks],
  );

  const executeSearch = useCallback(async (targetPage: number) => {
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
    if (targetPage === 1) {
      setIsSearching(true);
      setIsLoadingMore(false);
      setSearchError(null);
      setHasSearched(true);
    } else {
      setIsLoadingMore(true);
      setSearchError(null);
    }

    try {
      log.info('[ZLibrary] Tìm kiếm:', {
        query: cleanQuery,
        page: targetPage,
        preferVietnamese: latestConfig.preferVietnamese !== false,
      });
      const result = await searchZLibraryBooks(latestConfig, cleanQuery, targetPage, SEARCH_PAGE_LIMIT);
      if (requestId !== requestIdRef.current) return;

      if (targetPage === 1) {
        setRawResults(groupZLibraryResultsByWork(result.items));
      } else {
        setRawResults((prev) => groupZLibraryResultsByWork([...prev, ...result.items]));
      }
      setTotalCount(result.totalCount);
      setPage(targetPage);
      const fetchedCount = result.rawCount ?? result.items.length;
      const reachedEnd = fetchedCount < SEARCH_PAGE_LIMIT;
      setHasMore(
        !reachedEnd &&
        (result.totalCount > 0 ? targetPage * SEARCH_PAGE_LIMIT < result.totalCount : fetchedCount >= SEARCH_PAGE_LIMIT),
      );
      log.info('[ZLibrary] Nhận kết quả:', {
        page: targetPage,
        count: result.items.length,
        totalCount: result.totalCount,
      });
    } catch (error) {
      if (requestId !== requestIdRef.current) return;
      const message = formatZLibraryError(error);
      log.warn('[ZLibrary] Tìm kiếm lỗi:', error);
      setSearchError(message);
    } finally {
      if (requestId === requestIdRef.current) {
        setIsSearching(false);
        setIsLoadingMore(false);
      }
    }
  }, [trimmedQuery]);

  const handleSearch = useCallback(() => {
    void executeSearch(1);
  }, [executeSearch]);

  useEffect(() => {
    if (!autoSearch || trimmedQuery.length < 2 || viewMode === 'chart') return;
    const timeoutId = window.setTimeout(() => {
      void executeSearch(1);
    }, 500);
    return () => window.clearTimeout(timeoutId);
  }, [autoSearch, executeSearch, trimmedQuery, viewMode]);

  const handleLoadMore = useCallback(() => {
    if (isLoadingMore || isSearching || !hasMore) return;
    void executeSearch(page + 1);
  }, [executeSearch, hasMore, isLoadingMore, isSearching, page]);

  const handleSelectBook = useCallback((item: ZLibraryBookItem) => {
    recordZLibraryBookClick(item);
    setSelectedBookForModal(item);
  }, []);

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

    let selection = loadLocalEbookSelection();
    if (!selection.folderUri) {
      if (onEnsureEbookFolder) {
        const ensured = await onEnsureEbookFolder();
        if (!ensured?.folderUri) return;
        selection = ensured;
      } else {
        showToast('Hãy chọn thư mục ebook trong Cài đặt trước khi tải sách.', 'warning');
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
      showToast(`Đã tải "${item.title}" (${item.format.toUpperCase()}) thành công.`, 'success');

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
      fetchZLibraryProfile(quotaTargetConfig)
        .then((quota) => {
          setConfig(updateZLibraryAccountQuota(usedAccountId, quota));
        })
        .catch((quotaError) => {
          log.warn('[ZLibrary] Không thể cập nhật hạn mức sau khi tải:', quotaError);
        });
    } catch (error) {
      const message = formatZLibraryError(error);
      if (/đã hủy tải/i.test(message)) {
        setDownloadStates((prev) => {
          const current = prev[item.externalSourceId];
          if (!current || current.requestId !== downloadRequestId) return prev;
          const next = { ...prev };
          delete next[item.externalSourceId];
          return next;
        });
        return;
      }
      log.warn(fileDownloaded ? '[ZLibrary] Đã tải tệp nhưng đăng ký ebook thất bại:' : '[ZLibrary] Tải sách thất bại:', {
        externalSourceId: item.externalSourceId,
        error,
      });
      setDownloadStates((prev) => ({
        ...prev,
        [item.externalSourceId]: {
          status: 'error',
          error: fileDownloaded ? `Đã tải tệp nhưng chưa thêm được vào kho ebook: ${message}` : message,
        },
      }));
      showToast(
        fileDownloaded
          ? `Đã tải "${item.title}" nhưng chưa thêm được vào kho Ebook: ${message}`
          : `Không tải được "${item.title}": ${message}`,
        'error',
      );
    }
  }, [onEnsureEbookFolder, onOpenSettings, onRegisterDownloadedEbook, showToast]);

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
      className="mt-3 w-full min-w-0 space-y-2.5 border-t border-line pt-3 pb-4 first:mt-0 first:border-t-0 first:pt-0.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <Globe className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="text-xs font-bold text-ink">Z-Library</span>
          {config.preferVietnamese !== false && (
            <span className="text-[10.5px] font-semibold text-accent">· Ưu tiên Tiếng Việt</span>
          )}
          {isSearching && visibleResults.length === 0 ? (
            <span className="text-[11px] font-medium text-ink-subtle">
              · Đang tìm “{trimmedQuery}”…
            </span>
          ) : hasSearched && !isSearching && !searchError ? (
            <span className="text-[11px] font-medium tabular-nums text-ink-subtle">
              · {visibleResults.length} sách chưa có ebook
              {hiddenEbookCount > 0 ? ` (đã ẩn ${hiddenEbookCount} đã có)` : ''}
              {totalCount > dedupedResults.length ? ` / ${totalCount}` : ''}
            </span>
          ) : null}
        </div>

        <button
          type="button"
          onClick={handleSearch}
          disabled={isSearching}
          className="inline-flex min-h-[42px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-accent/30 bg-accent-soft px-3 text-xs font-bold text-accent transition hover:opacity-90 active:scale-95 disabled:opacity-60 cursor-pointer"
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
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>Chưa cấu hình Mirror hoặc Cookie Z-Library.</span>
          </div>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex min-h-[36px] shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-amber-300 bg-white px-2.5 text-[11px] font-bold text-amber-800 cursor-pointer"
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
            <span className="break-words">{searchError}</span>
          </div>
          {onOpenSettings && !configured && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex min-h-[36px] shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-rose-200 bg-white px-2.5 text-[11px] font-bold text-rose-700 cursor-pointer"
            >
              <Settings className="h-3.5 w-3.5" />
              <span>Mở Cài đặt</span>
            </button>
          )}
        </div>
      )}

      {isSearching && visibleResults.length === 0 && (
        isGrid ? (
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-2 sm:gap-3">
            {Array.from({ length: 6 }).map((_, idx) => (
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
        ) : (
          <div className="space-y-1.5">
            {Array.from({ length: 5 }).map((_, idx) => (
              <div
                key={idx}
                className="bg-surface border border-line rounded-xl px-3 py-2.5 space-y-1.5 animate-pulse"
              >
                <div className="h-3.5 bg-surface-muted rounded-sm w-3/4" />
                <div className="h-2.5 bg-surface-muted/70 rounded-sm w-1/2" />
              </div>
            ))}
          </div>
        )
      )}

      {hasSearched && !isSearching && !searchError && visibleResults.length === 0 && (
        <div className="rounded-xl border border-line bg-surface px-4 py-5 text-center text-xs text-ink-subtle">
          {hiddenEbookCount > 0
            ? `Tất cả ${hiddenEbookCount} kết quả phù hợp cho "${trimmedQuery}" đều đã có trong kho ebook của bạn.`
            : `Không tìm thấy EPUB/PDF phù hợp trên Z-Library cho "${trimmedQuery}".`}
        </div>
      )}

      {visibleResults.length > 0 && (
        <div
          className={
            isGrid
              ? 'grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 gap-2 sm:gap-3'
              : 'space-y-1.5'
          }
        >
          {visibleResults.map((item, idx) => (
            <SearchResultCard
              key={item.externalSourceId}
              item={item}
              index={idx}
              isGrid={isGrid}
              downloadStates={downloadStates}
              localEbookById={localEbookById}
              hasEbookReader={Boolean(onOpenEbookReader)}
              onSelect={handleSelectBook}
              onDownload={handleDownload}
              onCancelDownload={handleCancelDownload}
              onOpenMatched={handleOpenMatched}
            />
          ))}
        </div>
      )}

      {hasSearched && !isSearching && hasMore && (
        <div className="flex justify-center pt-1.5 pb-1">
          <button
            type="button"
            disabled={isLoadingMore}
            onClick={handleLoadMore}
            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-line bg-surface px-4 text-xs font-bold text-ink hover:border-accent/60 hover:text-accent disabled:opacity-60 cursor-pointer"
          >
            {isLoadingMore ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Đang tải thêm...</span>
              </>
            ) : (
              <>
                <ChevronDown className="h-3.5 w-3.5" />
                <span>Xem thêm kết quả</span>
              </>
            )}
          </button>
        </div>
      )}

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
        downloadState={
          selectedBookForModal ? downloadStates[selectedBookForModal.externalSourceId] : undefined
        }
        downloadStatesBySourceId={downloadStates}
      />
    </section>
  );
};
