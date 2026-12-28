import { log } from '../utils/logger';
import React, { Suspense, useState, useMemo, useRef, useDeferredValue, useCallback, useEffect } from "react";
import {
  Search,
  X,
  Trash2,
  Database,
  LayoutList,
  LayoutGrid,
  PieChart,
  User,
  Building,
  Sparkles,
  Upload,
  Camera,
  ArrowUpDown,
  PlusCircle,
  BookOpen,
  FileText,
  FolderOpen,
  Headphones,
  Check,
  CloudDownload,
  AlertTriangle,
} from "lucide-react";
import type { BookDeleteFailure, BookRecord, EbookRecord, UserRole } from "../types";
import { removeVietnameseTones } from "../utils/fuzzyMatcher";
import {
  compareBooksByRecent,
  createNextRandomBookOrder,
  getDefaultPrimaryLibraryCategory,
  getLatestLibraryTabTimestamp,
  getOrderedPrimaryLibraryTabs,
  isEbookCompleted,
  persistRandomBookOrder,
  readLibraryTabInteraction,
  readPersistedRandomBookOrder,
  reconcilePersistedRandomOrder,
  recordLibraryTabInteraction,
  type PrimaryLibraryTab,
} from "../utils/bookSort";
import { getAudioBookCleanupDaysRemaining } from "../services/audioBookCleanupService";
import { hasAttachedEbookLibrary, loadLocalEbookSelection, type LocalEbookSelection } from "../utils/localEbookStorage";
import {
  buildCanonicalReaderProgressKey,
  loadReaderProgressRecentTimes,
  READER_RECENT_UPDATED_EVENT,
} from "../utils/readerProgressStorage";
import { useToast } from "../context/ToastContext";
import { lazyWithRetry } from "../utils/lazyWithRetry";
import {
  SortSelectDropdown,
  BOOK_SORT_STORAGE_KEY,
  normalizeBookSortOption,
  type BookSortOption,
} from "./SortSelectDropdown";
import { BookCover } from "./BookCover";
import { registerBackButtonHandler } from "../services/backButtonService";
import {
  getCategoryDisplayValue,
  getMetadataDisplayValue,
} from "../utils/metadataSentinel";
import { IS_BUILD_AAB } from "../config/buildConfig";
import type { ZLibraryBookItem } from "../services/zlibraryService";

const CategoryBubbleChart = lazyWithRetry(
  () => import("./CategoryBubbleChart").then((module) => ({ default: module.CategoryBubbleChart })),
  "CategoryBubbleChart"
);
const ZLibrarySearchSection = lazyWithRetry(
  () => import("./ZLibrarySearchSection").then((module) => ({ default: module.ZLibrarySearchSection })),
  "ZLibrarySearchSection"
);
const ZLibraryRecommendationsSection = lazyWithRetry(
  () => import("./ZLibraryRecommendationsSection").then((module) => ({ default: module.ZLibraryRecommendationsSection })),
  "ZLibraryRecommendationsSection"
);

let sessionInitialTabInteractions: { paper: number; ebook: number } | null = null;
let sessionLockedPrimaryTabs: readonly [PrimaryLibraryTab, PrimaryLibraryTab] | null = null;

function getSessionInitialTabInteractions(): { paper: number; ebook: number } {
  if (!sessionInitialTabInteractions) {
    sessionInitialTabInteractions = {
      paper: readLibraryTabInteraction('paper'),
      ebook: readLibraryTabInteraction('ebook'),
    };
  }
  return sessionInitialTabInteractions;
}

interface BookTableViewProps {
  books: BookRecord[];
  categories: string[];
  ebooks: EbookRecord[];
  ebookBookIds: string[];
  hasAttachedEbookFolder?: boolean;
  attachedEbookCount?: number;
  isScanningEbooks?: boolean;
  onSaveBook?: (book: BookRecord) => Promise<void>;
  onDeleteBook: (id: string) => Promise<void>;
  onBatchDeleteBooks: (ids: string[]) => Promise<{
    deletedIds: string[];
    failures: BookDeleteFailure[];
    syncError?: string;
    pending?: boolean;
  }>;
  onBatchUpdateBooks?: (updatedBooksList: BookRecord[], options?: { skipSync?: boolean }) => Promise<void>;
  onSyncDriveNow?: () => Promise<void>;
  onOpenAddModal: (target?: 'paper' | 'ebook') => void;
  onOpenEditModal?: (book: BookRecord) => void;
  onOpenImportModal: () => void;
  onSwitchToScanner?: () => void;
  onOpenSettingsKey?: () => void;
  onOpenSettings?: () => void;
  onOpenEbookReader?: (ebook: EbookRecord) => void;
  onEnsureEbookFolder?: () => Promise<LocalEbookSelection | null>;
  onRegisterDownloadedEbook?: (payload: {
    fileName: string;
    relativePath: string;
    modifiedAt?: number;
    item: ZLibraryBookItem;
  }) => Promise<EbookRecord | null>;
  userRole?: UserRole;
  appMode?: "offline" | "online";
  isSyncingDrive?: boolean;
}

function getCategoryBadgeStyle(categoryName: string): { bg: string; text: string; border: string } {
  const cat = (categoryName || "").toLowerCase();
  if (cat.includes("kinh tế") || cat.includes("đầu tư") || cat.includes("kinh doanh") || cat.includes("quản trị")) {
    return { bg: "bg-emerald-50", text: "text-[#059669]", border: "border-emerald-200" };
  }
  if (cat.includes("lịch sử") || cat.includes("hồi ký") || cat.includes("tự truyện")) {
    return { bg: "bg-amber-50", text: "text-[#EA580C]", border: "border-amber-200" };
  }
  if (cat.includes("tâm lý") || cat.includes("triết học") || cat.includes("kỹ năng")) {
    return { bg: "bg-violet-50", text: "text-violet-700", border: "border-violet-200" };
  }
  if (cat.includes("y học") || cat.includes("sức khỏe") || cat.includes("giáo dục")) {
    return { bg: "bg-teal-50", text: "text-teal-700", border: "border-teal-200" };
  }
  if (cat.includes("trinh thám") || cat.includes("giả tưởng") || cat.includes("khoa học")) {
    return { bg: "bg-indigo-50", text: "text-indigo-700", border: "border-indigo-200" };
  }
  if (cat.includes("nghệ thuật") || cat.includes("lãng mạn") || cat.includes("tản văn")) {
    return { bg: "bg-rose-50", text: "text-rose-700", border: "border-rose-200" };
  }
  return { bg: "bg-sky-50", text: "text-[#0284C7]", border: "border-[#bfdbfe]" };
}

export const BookTableView: React.FC<BookTableViewProps> = React.memo(({
  books,
  categories,
  ebooks,
  ebookBookIds,
  hasAttachedEbookFolder,
  attachedEbookCount,
  isScanningEbooks = false,
  onDeleteBook,
  onBatchUpdateBooks,
  onSyncDriveNow,
  onOpenAddModal,
  onOpenEditModal,
  onOpenImportModal,
  onSwitchToScanner,
  onOpenSettingsKey,
  onOpenSettings,
  onOpenEbookReader,
  onEnsureEbookFolder,
  onRegisterDownloadedEbook,
  onBatchDeleteBooks,
  userRole,
}) => {
  const { showToast } = useToast();
  const [globalFilter, setGlobalFilter] = useState("");
  const deferredFilter = useDeferredValue(globalFilter);
  const [isMultiSelectMode, setIsMultiSelectMode] = useState(false);
  const [selectedBookIds, setSelectedBookIds] = useState<Set<string>>(new Set());
  const [isBatchDeleteConfirmOpen, setIsBatchDeleteConfirmOpen] = useState(false);
  const [isBatchDeleting, setIsBatchDeleting] = useState(false);
  const longPressTimerRef = useRef<number | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef(false);

  const handlePointerDown = (bookId: string, e: React.PointerEvent) => {
    if (e.button !== 0 || isMultiSelectMode) return;
    startPosRef.current = { x: e.clientX, y: e.clientY };
    longPressTriggeredRef.current = false;
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTriggeredRef.current = true;
      setIsMultiSelectMode(true);
      setSelectedBookIds(new Set([bookId]));
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(50);
        } catch {}
      }
    }, 500);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!startPosRef.current || !longPressTimerRef.current) return;
    const dx = Math.abs(e.clientX - startPosRef.current.x);
    const dy = Math.abs(e.clientY - startPosRef.current.y);
    if (dx > 10 || dy > 10) {
      if (longPressTimerRef.current !== null) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      startPosRef.current = null;
    }
  };

  const handlePointerUpOrCancel = () => {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    startPosRef.current = null;
  };

  const handleBookClick = (bookId: string, book: BookRecord) => {
    if (longPressTriggeredRef.current) {
      longPressTriggeredRef.current = false;
      return;
    }
    if (isMultiSelectMode) {
      setSelectedBookIds((prev) => {
        const next = new Set(prev);
        if (next.has(bookId)) {
          next.delete(bookId);
        } else {
          next.add(bookId);
        }
        return next;
      });
    } else {
      const clickedIsEbook = 'format' in book && (book.format === 'epub' || book.format === 'pdf');
      const tab = clickedIsEbook ? 'ebook' : 'paper';
      lockPrimaryTabOrder();
      recordLibraryTabInteraction(tab, Date.now());
      onOpenEditModal?.(book);
    }
  };
  const [viewMode, setViewModeState] = useState<"list" | "grid" | "chart">(() => {
    try {
      const saved = localStorage.getItem("book_library_view_mode");
      if (saved === "list" || saved === "grid" || saved === "chart") {
        return saved;
      }
    } catch {}
    return "grid";
  });
  const setViewMode = useCallback((mode: "list" | "grid" | "chart") => {
    setViewModeState(mode);
    try {
      localStorage.setItem("book_library_view_mode", mode);
    } catch {}
  }, []);
  const fallbackEbookSelection = useMemo(
    () => (hasAttachedEbookFolder === undefined || attachedEbookCount === undefined
      ? loadLocalEbookSelection()
      : null),
    [hasAttachedEbookFolder, attachedEbookCount, ebooks.length]
  );
  const effectiveEbookFolderAttached = hasAttachedEbookFolder ??
    hasAttachedEbookLibrary(fallbackEbookSelection);
  const effectiveAttachedEbookCount = attachedEbookCount ??
    fallbackEbookSelection?.fileNames.length ??
    0;
  const isEbookTabVisible = ebooks.length > 0 || effectiveEbookFolderAttached;

  const initialInteractions = getSessionInitialTabInteractions();
  const orderedPrimaryTabs = useMemo(() => {
    if (sessionLockedPrimaryTabs) return sessionLockedPrimaryTabs;
    const paperLatest = getLatestLibraryTabTimestamp(books, ebooks, 'paper', initialInteractions.paper);
    const ebookLatest = getLatestLibraryTabTimestamp(books, ebooks, 'ebook', initialInteractions.ebook);
    const nextOrder = getOrderedPrimaryLibraryTabs(paperLatest, ebookLatest);
    const shouldWaitForEbookScan = effectiveEbookFolderAttached && ebooks.length === 0 && isScanningEbooks;
    if (!shouldWaitForEbookScan && (books.length > 0 || ebooks.length > 0)) {
      sessionLockedPrimaryTabs = nextOrder;
    }
    return nextOrder;
  }, [books, ebooks, effectiveEbookFolderAttached, initialInteractions.ebook, initialInteractions.paper, isScanningEbooks]);

  const lockPrimaryTabOrder = useCallback(() => {
    if (sessionLockedPrimaryTabs) return;
    const paperLatest = getLatestLibraryTabTimestamp(books, ebooks, 'paper', initialInteractions.paper);
    const ebookLatest = getLatestLibraryTabTimestamp(books, ebooks, 'ebook', initialInteractions.ebook);
    sessionLockedPrimaryTabs = getOrderedPrimaryLibraryTabs(paperLatest, ebookLatest);
  }, [books, ebooks, initialInteractions.ebook, initialInteractions.paper]);

  const defaultPrimaryCategory = getDefaultPrimaryLibraryCategory(
    orderedPrimaryTabs,
    isEbookTabVisible,
  );
  const hasUserSelectedCategoryRef = useRef(false);
  const [isReclassifyingCategories, setIsReclassifyingCategories] = useState(false);
  const [reclassifyProgress, setReclassifyProgress] = useState<{ processed: number; total: number } | null>(null);
  const stopReclassifyRef = useRef(false);
  const [selectedCategory, setSelectedCategory] = useState<string>(defaultPrimaryCategory);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (!hasUserSelectedCategoryRef.current && selectedCategory !== defaultPrimaryCategory) {
      setSelectedCategory(defaultPrimaryCategory);
    }
  }, [defaultPrimaryCategory, selectedCategory]);
  const ebookBookIdSet = useMemo(() => new Set(ebookBookIds), [ebookBookIds]);
  const ebooksByPaperId = useMemo(
    () => new Map(ebooks.filter((ebook) => ebook.pairedBookId).map((ebook) => [ebook.pairedBookId!, ebook])),
    [ebooks],
  );
  const paperById = useMemo(() => new Map(books.map((book) => [book.id, book])), [books]);
  const combinedBooks = useMemo(() => [
    ...books,
    ...ebooks.filter((ebook) => !ebook.pairedBookId || !paperById.has(ebook.pairedBookId)),
  ], [books, ebooks, paperById]);
  const categoryChartBooks = useMemo(() => [
    ...combinedBooks,
    ...ebooks.filter((ebook) => {
      if (!ebook.pairedBookId) return false;
      const paper = paperById.get(ebook.pairedBookId);
      return paper &&
        getCategoryDisplayValue(ebook.category) !== getCategoryDisplayValue(paper.category);
    }),
  ], [combinedBooks, ebooks, paperById]);
  const isEbookView = selectedCategory === 'Ebook';
  const isRecommendedView = selectedCategory === 'RECOMMENDED';
  const viewBooks = isEbookView
    ? ebooks
    : selectedCategory === 'ALL'
      ? books
      : isRecommendedView
        ? []
        : combinedBooks;

  const isEbookRecord = (book: BookRecord): book is EbookRecord =>
    'format' in book && (book.format === 'epub' || book.format === 'pdf');
  const hasEbook = (book: BookRecord) =>
    isEbookRecord(book) || ebookBookIdSet.has(book.id) || ebooksByPaperId.has(book.id);
  const hasPaper = (book: BookRecord) =>
    !isEbookRecord(book) || Boolean(book.pairedBookId && paperById.has(book.pairedBookId));
  const hasAudioBook = (book: BookRecord) =>
    isEbookRecord(book)
      ? book.hasAudioBook === true
      : ebooksByPaperId.get(book.id)?.hasAudioBook === true;
  const getDisplayedBookIndicators = (book: BookRecord) => {
    const linkedEbook = isEbookRecord(book) ? book : ebooksByPaperId.get(book.id);
    const syncIndicators = {
      filePendingSync: Boolean(linkedEbook && linkedEbook.fileAvailable === false),
      audioBookSyncing: Boolean(
        linkedEbook?.hasAudioBook && linkedEbook.audioBookLocalStatus === 'syncing',
      ),
      metadataConflict: Boolean(linkedEbook?.metadataConflict),
    };
    if (selectedCategory === 'ALL') {
      return {
        hasPaper: false,
        hasEbook: !isEbookRecord(book) && hasEbook(book),
        hasAudioBook: hasAudioBook(book),
        ...syncIndicators,
      };
    }
    if (isEbookView) {
      return {
        hasPaper: isEbookRecord(book) && hasPaper(book),
        hasEbook: false,
        hasAudioBook: hasAudioBook(book),
        ...syncIndicators,
      };
    }
    return {
      hasPaper: hasPaper(book),
      hasEbook: hasEbook(book),
      hasAudioBook: hasAudioBook(book),
      ...syncIndicators,
    };
  };

  const allLibraryBookIds = useMemo(() => {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const book of books) {
      if (book.id && !seen.has(book.id)) {
        seen.add(book.id);
        ids.push(book.id);
      }
    }
    for (const ebook of ebooks) {
      if (ebook.id && !seen.has(ebook.id)) {
        seen.add(ebook.id);
        ids.push(ebook.id);
      }
    }
    return ids;
  }, [books, ebooks]);

  // Sắp xếp (khôi phục tiêu chí của phiên mở app cuối cùng)
  const [sortBy, setSortBy] = useState<BookSortOption>(() => {
    try {
      return normalizeBookSortOption(localStorage.getItem(BOOK_SORT_STORAGE_KEY));
    } catch {
      return 'recent';
    }
  });
  const [persistedRandomOrder, setPersistedRandomOrder] = useState<string[]>(() =>
    readPersistedRandomBookOrder(),
  );

  const handleSortChange = (newSort: BookSortOption) => {
    const normalized = normalizeBookSortOption(newSort);
    setSortBy(normalized);
    if (normalized === 'random') {
      const nextOrder = createNextRandomBookOrder(allLibraryBookIds, persistedRandomOrder);
      setPersistedRandomOrder(nextOrder);
      persistRandomBookOrder(nextOrder);
    }
    try {
      localStorage.setItem(BOOK_SORT_STORAGE_KEY, normalized);
    } catch {}
  };

  useEffect(() => {
    if (sortBy !== 'random' || allLibraryBookIds.length === 0) return;
    const { order, changed } = reconcilePersistedRandomOrder(
      persistedRandomOrder,
      allLibraryBookIds,
    );
    if (!changed) return;
    setPersistedRandomOrder(order);
    persistRandomBookOrder(order);
  }, [sortBy, allLibraryBookIds, persistedRandomOrder]);

  const randomOrderById = useMemo(
    () => new Map(persistedRandomOrder.map((id, index) => [id, index])),
    [persistedRandomOrder],
  );

  const [ebookLastOpenedAt, setEbookLastOpenedAt] = useState<Record<string, number>>({});
  useEffect(() => {
    if (sortBy !== 'recent') return;

    let isActive = true;
    const refreshEbookRecents = async () => {
      const selection = loadLocalEbookSelection();
      const readerFileKeys = ebooks.map((ebook) => {
        const canonicalKey = buildCanonicalReaderProgressKey(ebook.filePath, selection.folderName);
        const legacyKey = JSON.stringify([
          selection.folderUri || '',
          `${selection.folderName}/${ebook.filePath}`,
        ]);
        return {
          ebookId: ebook.id,
          canonicalKey,
          legacyKey,
          jsonOpenedAt: ebook.lastOpenedAt,
        };
      });
      try {
        const allKeys = readerFileKeys.flatMap((item) =>
          item.canonicalKey && item.canonicalKey !== item.legacyKey
            ? [item.canonicalKey, item.legacyKey]
            : [item.canonicalKey || item.legacyKey],
        );
        const recentTimes = await loadReaderProgressRecentTimes(allKeys);
        if (!isActive) return;
        setEbookLastOpenedAt(Object.fromEntries(
          readerFileKeys.flatMap(({ ebookId, canonicalKey, legacyKey, jsonOpenedAt }) => {
            const best = Math.max(
              typeof jsonOpenedAt === 'number' && jsonOpenedAt > 0 ? jsonOpenedAt : 0,
              (canonicalKey ? recentTimes.get(canonicalKey) : 0) || 0,
              recentTimes.get(legacyKey) || 0,
            );
            return best > 0 ? [[ebookId, best]] : [];
          }),
        ));
      } catch (error) {
        log.error('[BookSort] Không thể đọc thời gian mở ebook:', error);
      }
    };

    void refreshEbookRecents();
    window.addEventListener(READER_RECENT_UPDATED_EVENT, refreshEbookRecents);
    return () => {
      isActive = false;
      window.removeEventListener(READER_RECENT_UPDATED_EVENT, refreshEbookRecents);
    };
  }, [ebooks, sortBy]);

  const searchContainerRef = useRef<HTMLDivElement>(null);
  const bookScrollViewportRef = useRef<HTMLDivElement>(null);
  const bookScrollTrackRef = useRef<HTMLDivElement>(null);
  const bookScrollThumbRef = useRef<HTMLDivElement>(null);
  const bookScrollDragOffsetRef = useRef<number | null>(null);

  const updateBookScrollHandle = useCallback(() => {
    const viewport = bookScrollViewportRef.current;
    const track = bookScrollTrackRef.current;
    const thumb = bookScrollThumbRef.current;
    if (!viewport || !track || !thumb) return;

    const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const trackHeight = track.clientHeight;
    const isScrollable = maxScrollTop > 1 && trackHeight > 0;
    track.style.pointerEvents = isScrollable ? 'auto' : 'none';
    thumb.tabIndex = isScrollable ? 0 : -1;
    if (!isScrollable) {
      track.style.opacity = '0';
      thumb.style.height = '0px';
      thumb.style.transform = 'translateY(0px)';
      thumb.setAttribute('aria-valuemax', '0');
      thumb.setAttribute('aria-valuenow', '0');
      thumb.setAttribute('aria-valuetext', '0%');
      return;
    }

    track.style.opacity = '';
    const thumbHeight = Math.min(
      trackHeight,
      Math.max(28, trackHeight * viewport.clientHeight / viewport.scrollHeight),
    );
    const maxThumbTop = trackHeight - thumbHeight;
    const scrollRatio = viewport.scrollTop / maxScrollTop;
    thumb.style.height = `${thumbHeight}px`;
    thumb.style.transform = `translateY(${maxThumbTop * scrollRatio}px)`;
    thumb.setAttribute('aria-valuemax', String(maxScrollTop));
    thumb.setAttribute('aria-valuenow', String(Math.round(viewport.scrollTop)));
    thumb.setAttribute('aria-valuetext', `${Math.round(scrollRatio * 100)}%`);
  }, []);

  const handleBookScrollTrackPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.target === bookScrollThumbRef.current) return;
    const viewport = bookScrollViewportRef.current;
    const track = bookScrollTrackRef.current;
    const thumb = bookScrollThumbRef.current;
    if (!viewport || !track || !thumb) return;

    const maxScrollTop = viewport.scrollHeight - viewport.clientHeight;
    const maxThumbTop = track.clientHeight - thumb.offsetHeight;
    if (maxScrollTop <= 0 || maxThumbTop <= 0) return;

    event.preventDefault();
    const trackTop = track.getBoundingClientRect().top;
    const thumbTop = Math.max(
      0,
      Math.min(maxThumbTop, event.clientY - trackTop - thumb.offsetHeight / 2),
    );
    viewport.scrollTop = thumbTop / maxThumbTop * maxScrollTop;
  };

  const handleBookScrollThumbPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    bookScrollDragOffsetRef.current =
      event.clientY - event.currentTarget.getBoundingClientRect().top;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleBookScrollThumbPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const dragOffset = bookScrollDragOffsetRef.current;
    const viewport = bookScrollViewportRef.current;
    const track = bookScrollTrackRef.current;
    const thumb = bookScrollThumbRef.current;
    if (dragOffset === null || !viewport || !track || !thumb) return;

    const maxScrollTop = viewport.scrollHeight - viewport.clientHeight;
    const maxThumbTop = track.clientHeight - thumb.offsetHeight;
    if (maxScrollTop <= 0 || maxThumbTop <= 0) return;

    const thumbTop = Math.max(
      0,
      Math.min(
        maxThumbTop,
        event.clientY - track.getBoundingClientRect().top - dragOffset,
      ),
    );
    viewport.scrollTop = thumbTop / maxThumbTop * maxScrollTop;
  };

  const handleBookScrollThumbPointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    bookScrollDragOffsetRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleBookScrollThumbKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const viewport = bookScrollViewportRef.current;
    if (!viewport) return;

    const pageSize = Math.max(40, viewport.clientHeight);
    const keyDeltas: Record<string, number> = {
      ArrowDown: 48,
      ArrowUp: -48,
      PageDown: pageSize,
      PageUp: -pageSize,
      Home: -viewport.scrollTop,
      End: viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop,
    };
    if (!(event.key in keyDeltas)) return;
    event.preventDefault();
    viewport.scrollTop += keyDeltas[event.key];
  };

  // Tối ưu hóa đếm số lượng sách theo danh mục trong O(N) duy nhất
  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (let i = 0; i < combinedBooks.length; i++) {
      const cat = getCategoryDisplayValue(combinedBooks[i].category);
      counts[cat] = (counts[cat] || 0) + 1;
    }
    for (const ebook of ebooks) {
      const category = getCategoryDisplayValue(ebook.category);
      if (ebook.pairedBookId && paperById.has(ebook.pairedBookId)) {
        const paper = paperById.get(ebook.pairedBookId);
        const paperCategory = getCategoryDisplayValue(paper?.category);
        if (category !== paperCategory) counts[category] = (counts[category] || 0) + 1;
      } else if (!combinedBooks.some((book) => book.id === ebook.id)) {
        counts[category] = (counts[category] || 0) + 1;
      }
    }
    return counts;
  }, [combinedBooks, ebooks, paperById]);

  // Kết hợp danh sách thể loại của kho với bất kỳ thể loại nào đang có sách thực tế
  const filterCategories = useMemo(() => {
    const merged = new Set<string>(categories);
    Object.keys(categoryCounts).forEach((cat) => merged.add(cat));
    return Array.from(merged).filter((cat) => cat !== 'Ebook' && cat !== 'RECOMMENDED');
  }, [categories, categoryCounts]);

  const ebookCount = useMemo(
    () => (ebooks.length > 0 ? ebooks.length : (effectiveEbookFolderAttached ? effectiveAttachedEbookCount : 0)),
    [ebooks.length, effectiveEbookFolderAttached, effectiveAttachedEbookCount]
  );

  // Bộ lọc thông minh + Fuzzy Match + Tự sắp xếp (chạy non-blocking với deferredFilter)
  const filteredData = useMemo(() => {
    let result = [...viewBooks];

    if (selectedCategory !== "ALL") {
      result = selectedCategory === 'Ebook'
        ? result
        : selectedCategory === 'RECOMMENDED'
          ? []
          : result.filter((book) => {
              const pairedEbook = ebooksByPaperId.get(book.id);
              return getCategoryDisplayValue(book.category) === selectedCategory ||
                Boolean(pairedEbook && getCategoryDisplayValue(pairedEbook.category) === selectedCategory);
            });
    }

    const getBookTime = (b: BookRecord) => {
      if (typeof b.created_at === "number" && b.created_at > 0) return b.created_at;
      if (b.id && (b.id.startsWith("book_") || b.id.startsWith("imp_"))) {
        const parts = b.id.split("_");
        const num = Number(parts[1]);
        if (!isNaN(num) && num > 0) return num;
      }
      if (typeof b.updated_at === "number" && b.updated_at > 0) return b.updated_at;
      return 0;
    };

    const sortFn = (a: BookRecord, b: BookRecord) => {
      if (sortBy === 'random') {
        const leftRank = randomOrderById.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const rightRank = randomOrderById.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        if (leftRank !== rightRank) return leftRank - rightRank;
        return (a.title || '').localeCompare(b.title || '', 'vi', { sensitivity: 'base' });
      }
      if (sortBy === "newest") {
        const timeDiff = getBookTime(b) - getBookTime(a);
        if (timeDiff !== 0) return timeDiff;
        return (a.title || "").localeCompare(b.title || "", "vi", { sensitivity: "base" });
      }
      if (sortBy === "recent") {
        return compareBooksByRecent(a, b, ebookLastOpenedAt, {
          pushCompletedToBottom: isEbookView,
        });
      }
      if (sortBy === "oldest") {
        const timeDiff = getBookTime(a) - getBookTime(b);
        if (timeDiff !== 0) return timeDiff;
        return (a.title || "").localeCompare(b.title || "", "vi", { sensitivity: "base" });
      }
      if (sortBy === "title_asc") {
        const comp = (a.title || '').localeCompare(b.title || '', 'vi', { sensitivity: 'base' });
        if (comp !== 0) return comp;
        return getBookTime(b) - getBookTime(a);
      }
      if (sortBy === 'title_desc') {
        const comp = (b.title || '').localeCompare(a.title || '', 'vi', { sensitivity: 'base' });
        if (comp !== 0) return comp;
        return getBookTime(b) - getBookTime(a);
      }
      return 0;
    };

    const query = deferredFilter.trim();
    if (!query) {
      result.sort(sortFn);
      return result;
    }

    const normQuery = removeVietnameseTones(query);
    const queryWords = normQuery.split(/\s+/).filter(Boolean);

    const scored: { book: BookRecord; score: number }[] = [];
    const escapeRegExp = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    for (const book of result) {
      const normTitle = removeVietnameseTones(book.title || '');
      const normAuthor = removeVietnameseTones(book.author || '');
      const normPublisher = removeVietnameseTones(getMetadataDisplayValue(book.publisher));
      const normCat = removeVietnameseTones(getMetadataDisplayValue(book.category));

      const titleWords = normTitle.split(/\s+/).filter(Boolean);
      const authorWords = normAuthor.split(/\s+/).filter(Boolean);

      let score = 0;
      let matchedWordsCount = 0;

      for (const qw of queryWords) {
        const inTitle = titleWords.includes(qw) || normTitle.includes(qw);
        const inAuthor = authorWords.includes(qw) || normAuthor.includes(qw);
        const inPublisher = normPublisher.includes(qw);
        const inCat = normCat.includes(qw);
        if (inTitle || inAuthor || inPublisher || inCat) {
          matchedWordsCount++;
        }
      }

      if (normAuthor === normQuery) {
        score += 5000;
      } else if (normTitle === normQuery) {
        score += 4000;
      } else if (normAuthor.startsWith(normQuery)) {
        score += 2000;
      } else if (normTitle.startsWith(normQuery)) {
        score += 1800;
      } else if (new RegExp(`\\b${escapeRegExp(normQuery)}\\b`).test(normAuthor)) {
        score += 1500;
      } else if (new RegExp(`\\b${escapeRegExp(normQuery)}\\b`).test(normTitle)) {
        score += 1300;
      } else if (normAuthor.includes(normQuery)) {
        score += 1000;
      } else if (normTitle.includes(normQuery)) {
        score += 900;
      }

      for (const qw of queryWords) {
        const isWordMatchTitle = titleWords.includes(qw);
        const isPrefixMatchTitle = qw.length >= 3 && titleWords.some((tw) => tw.startsWith(qw));

        if (isWordMatchTitle) {
          score += 100;
        } else if (isPrefixMatchTitle) {
          score += 50;
        }

        const isWordMatchAuthor = authorWords.includes(qw);
        const isPrefixMatchAuthor = qw.length >= 3 && authorWords.some((aw) => aw.startsWith(qw));
        if (isWordMatchAuthor) {
          score += 120;
        } else if (isPrefixMatchAuthor) {
          score += 60;
        }

        if (normPublisher.includes(qw)) score += 20;
        if (normCat.includes(qw)) score += 10;
      }

      if (queryWords.length > 1) {
        const containsExactPhrase =
          normTitle.includes(normQuery) ||
          normAuthor.includes(normQuery) ||
          normPublisher.includes(normQuery) ||
          normCat.includes(normQuery);

        const matchesAllWords = matchedWordsCount === queryWords.length;

        if (containsExactPhrase) {
          score += 3000;
        } else if (matchesAllWords) {
          score += 600;
        } else {
          score = 0;
        }
      }

      if (score > 0) {
        scored.push({ book, score });
      }
    }

    scored.sort((a, b) => {
      if (sortBy === 'random') return sortFn(a.book, b.book);
      if (b.score !== a.score) return b.score - a.score;
      return sortFn(a.book, b.book);
    });
    return scored.map((s) => s.book);
  }, [
    viewBooks,
    deferredFilter,
    selectedCategory,
    sortBy,
    ebooksByPaperId,
    ebookLastOpenedAt,
    randomOrderById,
  ]);

  useEffect(() => {
    const viewport = bookScrollViewportRef.current;
    if (!viewport) return;

    let resizeRafId = 0;
    const update = () => updateBookScrollHandle();
    const scheduleResizeUpdate = () => {
      if (resizeRafId) return;
      resizeRafId = window.requestAnimationFrame(() => {
        resizeRafId = 0;
        update();
      });
    };
    viewport.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', scheduleResizeUpdate);
    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(scheduleResizeUpdate);
    resizeObserver?.observe(viewport);
    if (viewport.firstElementChild) resizeObserver?.observe(viewport.firstElementChild);
    update();

    return () => {
      if (resizeRafId) window.cancelAnimationFrame(resizeRafId);
      viewport.removeEventListener('scroll', update);
      window.removeEventListener('resize', scheduleResizeUpdate);
      resizeObserver?.disconnect();
    };
  }, [filteredData.length, isMultiSelectMode, selectedCategory, updateBookScrollHandle, viewMode]);

  const handleFilterChange = (val: string) => {
    setGlobalFilter(val);
  };

  const handleCategorySelect = (cat: string) => {
    hasUserSelectedCategoryRef.current = true;
    if (cat === 'ALL' || cat === 'Ebook') {
      const tab = cat === 'Ebook' ? 'ebook' : 'paper';
      lockPrimaryTabOrder();
      recordLibraryTabInteraction(tab, Date.now());
    }
    if (cat === 'RECOMMENDED' && viewMode === 'chart') {
      setViewMode('grid');
    }
    setSelectedCategory(cat);
  };

  const handleSelectCategoryFromChart = useCallback((catName: string) => {
    hasUserSelectedCategoryRef.current = true;
    setSelectedCategory(catName);
    setViewMode('list');
    showToast(`Đã lọc: ${catName}`, 'info');
  }, [setViewMode, showToast]);

  const handleStartReclassifyCategories = useCallback(async () => {
    if (userRole === 'VIEWER') {
      showToast('⚠️ Bạn đang ở chế độ CHỈ XEM (Viewer). Không có quyền hiệu chỉnh thể loại!', 'warning');
      return;
    }
    if (!onBatchUpdateBooks || books.length === 0) return;
    const { ensureGeminiAccessAvailable, reclassifyBookCategories } = await import("../services/geminiService");
    if (!(await ensureGeminiAccessAvailable())) {
      showToast('Vui lòng thêm Gemini API Key trong Cài đặt để phân loại bằng AI!', 'warning');
      onOpenSettingsKey?.();
      return;
    }

    stopReclassifyRef.current = false;
    setIsReclassifyingCategories(true);
    setReclassifyProgress({ processed: 0, total: books.length });

    try {
      const res = await reclassifyBookCategories(books, {
        categories,
        stopSignal: stopReclassifyRef,
        onChunkComplete: (_chunkUpdates, processed, total) => {
          setReclassifyProgress({ processed, total });
        },
      });

      const updateMap = new Map(res.updates.map((u) => [u.id, u.category]));
      const now = Date.now();
      const changedBooks: BookRecord[] = [];

      books.forEach((book) => {
        const nextCat = updateMap.get(book.id);
        if (nextCat && nextCat !== (book.category || 'Chung').trim()) {
          changedBooks.push({
            ...book,
            category: nextCat,
            updated_at: now,
          });
        }
      });

      if (changedBooks.length > 0) {
        await onBatchUpdateBooks(changedBooks, { skipSync: true });
        await onSyncDriveNow?.();
      }

      if (res.stopped) {
        showToast(
          changedBooks.length > 0
            ? `Đã dừng và cập nhật thể loại cho ${changedBooks.length} cuốn sách.`
            : 'Đã dừng phân loại thể loại.',
          'info'
        );
      } else if (res.failedChunks.length > 0) {
        const failedCount = res.failedChunks.reduce((acc, c) => acc + c.bookIds.length, 0);
        showToast(
          `Đã cập nhật thể loại cho ${changedBooks.length} cuốn; còn ${failedCount} cuốn chưa xử lý được.`,
          'warning'
        );
      } else if (changedBooks.length > 0) {
        showToast(`✨ Đã phân loại lại thể loại cho ${changedBooks.length} cuốn sách!`, 'success');
      } else {
        showToast('Thể loại của toàn bộ kho sách đã chuẩn xác rồi!', 'success');
      }
    } catch (err: any) {
      showToast(`Lỗi phân loại thể loại AI: ${err?.message || String(err)}`, 'error');
    } finally {
      setIsReclassifyingCategories(false);
      setReclassifyProgress(null);
      stopReclassifyRef.current = false;
    }
  }, [userRole, onBatchUpdateBooks, onSyncDriveNow, books, categories, onOpenSettingsKey, showToast]);

  const handleStopReclassifyCategories = useCallback(() => {
    stopReclassifyRef.current = true;
  }, []);

  // Xử lý phím Back Android cho các trạng thái của Bảng sách
  // 1. Nếu đang có hộp thoại xác nhận xóa sách -> Back để hủy xác nhận xóa
  useEffect(() => {
    if (!confirmDeleteId) return;
    return registerBackButtonHandler(() => {
      setConfirmDeleteId(null);
      return true;
    });
  }, [confirmDeleteId]);

  // 3. Nếu đang ở chế độ chọn nhiều hoặc mở xác nhận xóa hàng loạt -> Back để thoát
  useEffect(() => {
    if (isBatchDeleteConfirmOpen) {
      return registerBackButtonHandler(() => {
        setIsBatchDeleteConfirmOpen(false);
        return true;
      });
    }
    if (isMultiSelectMode) {
      return registerBackButtonHandler(() => {
        setIsMultiSelectMode(false);
        setSelectedBookIds(new Set());
        return true;
      });
    }
  }, [isBatchDeleteConfirmOpen, isMultiSelectMode]);

  // 4. Nếu đang mở biểu đồ thống kê -> Back để quay lại chế độ danh sách
  useEffect(() => {
    if (viewMode !== 'chart') return;
    return registerBackButtonHandler(() => {
      setViewMode('list');
      return true;
    });
  }, [viewMode]);

  // 4. Nếu đang lọc theo danh mục cụ thể -> Back để quay về tab đầu tiên mặc định của phiên
  useEffect(() => {
    if (selectedCategory === defaultPrimaryCategory) return;
    return registerBackButtonHandler(() => {
      setSelectedCategory(defaultPrimaryCategory);
      return true;
    });
  }, [selectedCategory, defaultPrimaryCategory]);

  useEffect(() => {
    if (selectedCategory === 'Ebook' && !isEbookTabVisible) {
      setSelectedCategory('ALL');
    }
  }, [selectedCategory, isEbookTabVisible]);

  // 5. Nếu đang nhập ô tìm kiếm -> Back để xóa ô tìm kiếm
  useEffect(() => {
    if (!globalFilter) return;
    return registerBackButtonHandler(() => {
      handleFilterChange('');
      return true;
    });
  }, [globalFilter]);

  const isSearching = Boolean(globalFilter.trim()) && selectedCategory !== 'RECOMMENDED';

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {/* Search & Filter Bar - Warm Sienna Accents */}
      <div
        ref={searchContainerRef}
        className="shrink-0 space-y-2"
      >
        <div className="flex items-center gap-1.5 sm:gap-2">
          {/* Main Search Input */}
          <form
            role="search"
            onSubmit={(e) => e.preventDefault()}
            autoComplete="off"
            className="relative flex-1 min-w-0"
          >
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="text"
              name="nomatch_search"
              id="book-catalog-search-input"
              autoComplete="new-password"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              inputMode="search"
              data-lpignore="true"
              data-1p-ignore="true"
              data-form-type="other"
              value={globalFilter}
              onChange={(e) => handleFilterChange(e.target.value)}
              placeholder="Tìm tên sách, tác giả..."
              className="w-full min-h-[40px] pl-9 pr-9 py-2 text-sm bg-slate-50 focus:bg-white border border-slate-200 focus:border-[#0284C7] rounded-xl focus:ring-2 focus:ring-[#0284C7]/20 focus:outline-none transition font-medium [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:hidden"
            />
            {globalFilter && (
              <button
                type="button"
                onClick={() => handleFilterChange('')}
                aria-label="Xóa từ khóa tìm kiếm"
                className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-slate-500 hover:text-slate-800 bg-slate-200/80 hover:bg-slate-300 rounded-full transition active:scale-95 shadow-2xs cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </form>

          {/* View Switcher: Kệ bìa (đầu tiên) / Danh sách / Thể loại (sau cùng) */}
          <div className="flex items-center bg-slate-100 p-1 rounded-xl border border-slate-200 shrink-0">
            <button
              onClick={() => setViewMode('grid')}
              className={`p-1.5 rounded-lg text-xs transition cursor-pointer ${
                viewMode === 'grid'
                  ? 'bg-[#10B981] text-white shadow-xs font-bold'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
              title="Kệ Bìa Sách"
              aria-label="Xem dạng kệ bìa sách"
            >
              <LayoutGrid className="w-4 h-4" />
            </button>
            <button
              onClick={() => setViewMode('list')}
              className={`p-1.5 rounded-lg text-xs transition cursor-pointer ${
                viewMode === 'list'
                  ? 'bg-[#10B981] text-white shadow-xs font-bold'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
              title="Danh Sách"
              aria-label="Xem dạng danh sách"
            >
              <LayoutList className="w-4 h-4" />
            </button>
            <button
              onClick={() => setViewMode('chart')}
              className={`p-1.5 rounded-lg text-xs transition cursor-pointer ${
                viewMode === 'chart'
                  ? 'bg-[#10B981] text-white shadow-xs font-bold'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
              title="Thống Kê Thể Loại"
              aria-label="Xem thống kê thể loại"
            >
              <PieChart className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Live Search Header or Category Horizontal Scroll */}
        {isSearching ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs bg-sky-50 px-3 py-1.5 rounded-xl border border-sky-200/80">
            <span className="font-bold text-[#0284C7] flex min-w-0 items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 shrink-0 text-[#0284C7]" />
              <span className="truncate">
                Tìm thấy <strong className="text-[#0369a1] font-black">{filteredData.length}</strong> cuốn
              </span>
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <SortSelectDropdown value={sortBy} onChange={handleSortChange} className="shrink-0" />
              <button
                type="button"
                onClick={() => handleFilterChange('')}
                className="shrink-0 whitespace-nowrap text-[11px] font-bold text-slate-500 hover:text-slate-800 underline cursor-pointer"
              >
                Thoát
              </button>
            </div>
          </div>
        ) : (
          viewMode !== 'chart' && (
            <div className="flex items-center gap-1.5 text-xs">
              {/* Nút Sắp Xếp: Cố định bên trái, nằm ngoài thanh cuộn ngang để menu dropdown xổ xuống tự do */}
              <SortSelectDropdown value={sortBy} onChange={handleSortChange} className="shrink-0" />

              {/* Thanh cuộn ngang các thẻ phân loại */}
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-none flex-1 min-w-0">
                {orderedPrimaryTabs.map((tab) => {
                  if (tab === 'paper') {
                    const isSel = selectedCategory === 'ALL';
                    return (
                      <button
                        key="tab-paper"
                        onClick={() => handleCategorySelect('ALL')}
                        className={`inline-flex items-center px-3 py-1 rounded-full text-xs shrink-0 transition cursor-pointer ${
                          isSel
                            ? 'bg-[#10B981] text-white font-bold shadow-xs'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200 font-normal'
                        }`}
                      >
                        Kho sách ({books.length})
                      </button>
                    );
                  }
                  if (!isEbookTabVisible) return null;
                  const isSelEbook = selectedCategory === 'Ebook';
                  return (
                    <button
                      key="tab-ebook"
                      onClick={() => handleCategorySelect('Ebook')}
                      className={`inline-flex items-center px-3 py-1 rounded-full text-xs shrink-0 transition cursor-pointer ${
                        isSelEbook
                          ? 'bg-[#10B981] text-white font-bold shadow-xs'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200 font-normal'
                      }`}
                    >
                      Ebook ({ebookCount})
                    </button>
                  );
                })}
                {!IS_BUILD_AAB && (() => {
                  const isSelRec = selectedCategory === 'RECOMMENDED';
                  return (
                    <button
                      key="tab-recommended"
                      onClick={() => handleCategorySelect('RECOMMENDED')}
                      className={`inline-flex items-center px-3 py-1 rounded-full text-xs shrink-0 transition cursor-pointer ${
                        isSelRec
                          ? 'bg-[#10B981] text-white font-bold shadow-xs'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200 font-normal'
                      }`}
                    >
                      <span>Đề xuất</span>
                    </button>
                  );
                })()}
                {filterCategories.map((cat) => {
                  const count = categoryCounts[cat] || 0;
                  if (count === 0) return null;
                  const isSel = selectedCategory === cat;
                  return (
                    <button
                      key={cat}
                      onClick={() => handleCategorySelect(cat)}
                      className={`px-3 py-1 rounded-full text-xs shrink-0 transition cursor-pointer ${
                        isSel
                          ? 'bg-[#10B981] text-white font-bold shadow-xs'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200 font-normal'
                      }`}
                    >
                      {cat} ({count})
                    </button>
                  );
                })}
              </div>
            </div>
          )
        )}
      </div>

      {/* Pinned Batch Delete Action Bar: Luôn ghim cố định phía trên danh sách sách khi ở chế độ chọn nhiều */}
      {isMultiSelectMode && viewMode !== 'chart' && (
        <div className="shrink-0 flex items-center justify-between bg-emerald-50 border border-emerald-300 px-3 py-2 rounded-xl text-xs shadow-xs animate-in fade-in duration-150">
          <div className="flex items-center gap-2 font-bold text-emerald-800 min-w-0">
            <span className="bg-emerald-600 text-white px-2 py-0.5 rounded-md text-[11px] shrink-0">
              Đã chọn {selectedBookIds.size} / {filteredData.length}
            </span>
            <button
              type="button"
              onClick={() => {
                if (selectedBookIds.size === filteredData.length) {
                  setSelectedBookIds(new Set());
                } else {
                  setSelectedBookIds(new Set(filteredData.map((b) => b.id)));
                }
              }}
              className="text-[11px] font-bold text-emerald-700 hover:underline cursor-pointer truncate"
            >
              {selectedBookIds.size === filteredData.length ? 'Bỏ chọn tất cả' : 'Chọn tất cả'}
            </button>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={selectedBookIds.size === 0}
              onClick={() => setIsBatchDeleteConfirmOpen(true)}
              className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-lg font-bold flex items-center gap-1 transition cursor-pointer shadow-xs active:scale-95"
              title="Xóa các sách đã chọn"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Xóa ({selectedBookIds.size})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsMultiSelectMode(false);
                setSelectedBookIds(new Set());
              }}
              className="px-2.5 py-1 bg-slate-200 hover:bg-slate-300 text-slate-700 rounded-lg font-bold transition cursor-pointer active:scale-95"
            >
              Thoát
            </button>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="relative min-h-0 flex-1">
        <div
          ref={bookScrollViewportRef}
          id="book-list-scroll-area"
          className="book-library-scroll-area absolute inset-0 overflow-y-auto overflow-x-hidden overscroll-y-contain touch-pan-y pr-3 pb-2"
        >
          {viewMode !== 'chart' ? (
            selectedCategory === 'RECOMMENDED' ? (
              <Suspense fallback={null}>
                <ZLibraryRecommendationsSection
                  localEbooks={ebooks}
                  localBooks={books}
                  onOpenSettings={onOpenSettings}
                  onOpenEbookReader={onOpenEbookReader}
                  onEnsureEbookFolder={onEnsureEbookFolder}
                  onRegisterDownloadedEbook={onRegisterDownloadedEbook}
                  searchFilterQuery={globalFilter}
                  viewMode={viewMode}
                />
                {!IS_BUILD_AAB && (
                  <ZLibrarySearchSection
                    query={globalFilter}
                    viewMode={viewMode}
                    autoSearch
                    localEbooks={ebooks}
                    localBooks={books}
                    onOpenSettings={onOpenSettings}
                    onOpenEbookReader={onOpenEbookReader}
                    onEnsureEbookFolder={onEnsureEbookFolder}
                    onRegisterDownloadedEbook={onRegisterDownloadedEbook}
                  />
                )}
              </Suspense>
            ) : (
              <div className="space-y-2.5 pb-2">
          {/* Books List or Grid Shelf */}
          <div
            className={
              viewMode === 'grid' && filteredData.length > 0
                ? 'grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-2 sm:gap-3 md:gap-3.5'
                : 'space-y-1'
            }
          >
            {filteredData.length > 0 ? (
              filteredData.map((book, idx) => {
                const displayIndex = idx + 1;
                const categoryDisplay = getCategoryDisplayValue(book.category);
                const publisherDisplay = getMetadataDisplayValue(book.publisher);
                const badgeStyle = getCategoryBadgeStyle(categoryDisplay);
                const indicators = getDisplayedBookIndicators(book);

                if (viewMode === 'grid') {
                  return (
                    <div
                      key={book.id}
                      onPointerDown={(e) => handlePointerDown(book.id, e)}
                      onPointerUp={handlePointerUpOrCancel}
                      onPointerCancel={handlePointerUpOrCancel}
                      onPointerMove={handlePointerMove}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setIsMultiSelectMode(true);
                        setSelectedBookIds(new Set([book.id]));
                      }}
                      onClick={() => handleBookClick(book.id, book)}
                      className={`book-grid-card group bg-white border rounded-2xl p-1.5 sm:p-2 shadow-2xs transition flex flex-col min-w-0 overflow-hidden cursor-pointer active:scale-[0.98] relative ${
                        isMultiSelectMode && selectedBookIds.has(book.id)
                          ? 'border-emerald-500 ring-2 ring-emerald-400 bg-emerald-50/40'
                          : 'border-slate-200/90 hover:border-emerald-300'
                      }`}
                    >
                      {isMultiSelectMode && (
                        <div className="absolute top-2 right-2 z-30 w-5 h-5 rounded-full flex items-center justify-center bg-white shadow-sm border border-slate-300">
                          <input
                            type="checkbox"
                            checked={selectedBookIds.has(book.id)}
                            onChange={() => {}}
                            className="w-3.5 h-3.5 text-emerald-600 rounded cursor-pointer accent-emerald-600 pointer-events-none"
                          />
                        </div>
                      )}
                      <div className="relative">
                        <BookCover
                          coverUrl={book.cover_url}
                          title={book.title}
                          author={book.author}
                          category={book.category}
                          hasPaper={indicators.hasPaper}
                          hasEbook={indicators.hasEbook}
                          hasAudioBook={indicators.hasAudioBook}
                          filePendingSync={indicators.filePendingSync}
                          audioBookSyncing={indicators.audioBookSyncing}
                          metadataConflict={indicators.metadataConflict}
                          isCompleted={isEbookView && isEbookCompleted(book)}
                          size="grid"
                        />
                        {isEbookRecord(book) && !(isEbookView && isEbookCompleted(book)) && (
                          <span
                            className={`absolute left-1 top-1 z-20 rounded-md border px-1.5 py-0.5 text-[9px] font-bold uppercase leading-none shadow-2xs ${
                              book.format === 'pdf'
                                ? 'bg-rose-50/95 text-rose-700 border-rose-200/90'
                                : 'bg-sky-50/95 text-[#0284C7] border-sky-200/90'
                            }`}
                          >
                            {book.format}
                          </span>
                        )}
                      </div>
                      <div className="pt-1.5 space-y-0.5 min-w-0 flex-1 flex flex-col justify-between">
                        <h2 className="text-[11px] sm:text-xs font-extrabold text-slate-900 leading-tight line-clamp-2 break-words">
                          {book.title}
                        </h2>
                        {book.author && (
                          <p className="text-[10px] text-slate-500 font-medium truncate">
                            {book.author}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                }

                return (
                  <div
                    key={book.id}
                    onPointerDown={(e) => handlePointerDown(book.id, e)}
                    onPointerUp={handlePointerUpOrCancel}
                    onPointerCancel={handlePointerUpOrCancel}
                    onPointerMove={handlePointerMove}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setIsMultiSelectMode(true);
                      setSelectedBookIds(new Set([book.id]));
                    }}
                    onClick={() => handleBookClick(book.id, book)}
                    className={`book-list-row bg-white border rounded-xl px-2.5 py-1.5 shadow-2xs transition cursor-pointer flex items-center gap-2 ${
                      isMultiSelectMode && selectedBookIds.has(book.id)
                        ? 'border-emerald-500 ring-2 ring-emerald-400 bg-emerald-50/40'
                        : 'border-slate-200/90 hover:border-emerald-300'
                    }`}
                  >
                    {isMultiSelectMode && (
                      <div className="shrink-0 pr-1">
                        <input
                          type="checkbox"
                          checked={selectedBookIds.has(book.id)}
                          onChange={() => {}}
                          className="w-4 h-4 text-emerald-600 rounded cursor-pointer accent-emerald-600 pointer-events-none"
                        />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                    {/* Top Row: Index + Title + Delete Action */}
                    <div className="flex items-start justify-between gap-1.5">
                      <h2 className="text-xs sm:text-[13px] font-extrabold text-slate-900 leading-snug min-w-0 flex-1">
                        <span className="text-slate-400 font-mono font-bold mr-1">{displayIndex}.</span>
                        {book.title}
                        {indicators.hasEbook && (
                          <FileText
                            className="inline-block h-3.5 w-3.5 ml-1 text-violet-700 align-[-2px]"
                            aria-label="Có phiên bản ebook"
                          />
                        )}
                        {indicators.hasPaper && (
                          <BookOpen
                            className="inline-block h-3.5 w-3.5 ml-1 text-amber-700 align-[-2px]"
                            aria-label="Có bản sách giấy"
                          />
                        )}
                        {indicators.hasAudioBook && (
                          <span
                            title={
                              indicators.audioBookSyncing
                                ? 'AudioBook đã tạo trên máy khác, đang chờ FolderSync tải từ NAS'
                                : 'Có audiobook hoàn chỉnh'
                            }
                            className="inline-flex items-center ml-1 align-[-2px]"
                          >
                            <Headphones
                              className={`h-3.5 w-3.5 ${
                                indicators.audioBookSyncing ? 'text-amber-600' : 'text-emerald-700'
                              }`}
                              aria-label={
                                indicators.audioBookSyncing
                                  ? 'AudioBook đã tạo trên máy khác, đang chờ FolderSync tải từ NAS'
                                  : 'Có audiobook hoàn chỉnh'
                              }
                            />
                          </span>
                        )}
                        {indicators.filePendingSync && (
                          <span
                            title="Đang chờ FolderSync tải tệp sách từ NAS"
                            className="inline-flex items-center ml-1 align-[-2px]"
                          >
                            <CloudDownload
                              className="h-3.5 w-3.5 text-amber-600"
                              aria-label="Đang chờ FolderSync tải tệp sách từ NAS"
                            />
                          </span>
                        )}
                        {indicators.metadataConflict && (
                          <span
                            title="Có xung đột metadata AI giữa các thiết bị"
                            className="inline-flex items-center ml-1 align-[-2px]"
                          >
                            <AlertTriangle
                              className="h-3.5 w-3.5 text-orange-600"
                              aria-label="Có xung đột metadata AI giữa các thiết bị"
                            />
                          </span>
                        )}
                        {isEbookView && isEbookCompleted(book) && (() => {
                          const cleanupDaysLeft = isEbookRecord(book)
                            ? getAudioBookCleanupDaysRemaining(book)
                            : null;
                          return (
                            <>
                              <span
                                title="Đã hoàn thành"
                                aria-label="Đã hoàn thành"
                                className="inline-flex h-4 w-4 items-center justify-center ml-1.5 rounded-full bg-emerald-600 text-white align-middle"
                              >
                                <Check className="h-2.5 w-2.5 stroke-[3]" />
                              </span>
                              {cleanupDaysLeft !== null && (
                                <span
                                  className="inline-flex items-center ml-1 rounded bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 align-middle"
                                  title="Tự động xóa AudioBook (giữ file EPUB) sau 7 ngày kể từ khi hoàn thành"
                                >
                                  {cleanupDaysLeft > 0 ? `Dọn audio sau ${cleanupDaysLeft} ngày` : 'Chờ dọn audio'}
                                </span>
                              )}
                            </>
                          );
                        })()}
                      </h2>

                      <div
                        className="flex items-center gap-0.5 shrink-0 pt-0.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {confirmDeleteId === book.id && !isMultiSelectMode ? (
                          <div className="flex items-center gap-1 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded-lg animate-in fade-in duration-150">
                            <span className="text-[9.5px] font-bold text-rose-700 shrink-0">Xóa?</span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeleteBook(book.id);
                                setConfirmDeleteId(null);
                              }}
                              className="px-1.5 py-0.5 bg-rose-600 text-white rounded text-[9.5px] font-bold hover:bg-rose-700 transition cursor-pointer"
                            >
                              Có
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmDeleteId(null);
                              }}
                              className="px-1.5 py-0.5 bg-slate-200 text-slate-700 rounded text-[9.5px] font-bold hover:bg-slate-300 transition cursor-pointer"
                            >
                              Không
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isMultiSelectMode) {
                                if (selectedBookIds.size > 0) {
                                  setIsBatchDeleteConfirmOpen(true);
                                } else {
                                  setSelectedBookIds(new Set([book.id]));
                                  setIsBatchDeleteConfirmOpen(true);
                                }
                              } else {
                                setConfirmDeleteId(book.id);
                              }
                            }}
                            className={`p-1 rounded-md transition cursor-pointer ${
                              isMultiSelectMode && selectedBookIds.size > 0
                                ? 'text-rose-600 bg-rose-100 hover:bg-rose-200 ring-1 ring-rose-300'
                                : 'text-slate-400 hover:text-rose-600 hover:bg-rose-50'
                            }`}
                            title={
                              isMultiSelectMode && selectedBookIds.size > 0
                                ? `Bấm để xóa ${selectedBookIds.size} sách đã chọn`
                                : "Xóa"
                            }
                            aria-label={
                              isMultiSelectMode && selectedBookIds.size > 0
                                ? `Xóa ${selectedBookIds.size} sách đã chọn`
                                : "Xóa sách"
                            }
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Bottom Row: Author/Publisher + Category Badge */}
                    <div className="flex items-center justify-between gap-2 mt-1 pt-0.5 border-t border-slate-100/80 text-[10px] text-slate-600">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-w-0 flex-1">
                        {book.author && (
                          <span className="flex items-center gap-1 font-medium">
                            <User className="w-3 h-3 text-slate-400 shrink-0" />
                            <span className="truncate max-w-[130px] sm:max-w-[220px]">{book.author}</span>
                          </span>
                        )}
                        {publisherDisplay && (
                          <span className="flex items-center gap-1 text-slate-500">
                            <Building className="w-3 h-3 text-slate-400 shrink-0" />
                            <span className="truncate max-w-[110px] sm:max-w-[180px]">{publisherDisplay}</span>
                          </span>
                        )}
                      </div>

                      <div className="shrink-0 ml-auto">
                        <span
                          className={`px-1.5 py-0.2 rounded text-[9px] font-bold border ${badgeStyle.bg} ${badgeStyle.text} ${badgeStyle.border}`}
                        >
                          {categoryDisplay}
                        </span>
                      </div>
                    </div>
                    </div>
                  </div>
                );
              })
            ) : viewBooks.length === 0 ? (
              /* Kho Sách Đang Trống (0 cuốn) - Hiển thị Khối Đồng Bộ & Nhập Sách Nổi Bật */
              <div className="bg-white rounded-3xl p-6 sm:p-8 text-center border border-slate-200/90 shadow-2xs space-y-4 my-2">
                <div className="w-16 h-16 rounded-2xl bg-sky-50 border border-sky-200 text-[#0284C7] flex items-center justify-center mx-auto shadow-2xs">
                  {isEbookView ? <FileText className="w-8 h-8" /> : <Upload className="w-8 h-8" />}
                </div>

                <div className="space-y-1">
                  <h3 className="text-base sm:text-lg font-black text-slate-900">
                    {isEbookView
                      ? (isScanningEbooks
                        ? 'Đang tải danh sách ebook...'
                        : effectiveEbookFolderAttached
                          ? 'Chưa có ebook nào được nạp'
                          : 'Kho ebook đang trống')
                      : 'Kho sách của bạn đang trống!'}
                  </h3>
                  <p className="text-xs sm:text-sm text-slate-500 max-w-md mx-auto leading-relaxed">
                    {isEbookView
                      ? (isScanningEbooks
                        ? 'Đang đọc thư mục ebook đã liên kết. Danh sách sách sẽ tự động hiển thị ngay sau khi quét xong.'
                        : effectiveEbookFolderAttached
                          ? 'Thư mục ebook đã gắn hiện chưa có tệp EPUB hoặc chưa nạp được dữ liệu. Bạn có thể bấm quét lại ngay.'
                          : 'Chọn folder ebook trong Cài đặt để quét tệp và tạo metadata cục bộ.')
                      : 'Hãy bắt đầu thêm sách vào kho của bạn bằng nhiều cách đa dạng và chính xác.'}
                  </p>
                </div>

                <div className={`grid grid-cols-1 ${isEbookView ? '' : 'sm:grid-cols-3'} gap-2.5 max-w-xl mx-auto pt-2`}>
                  {isEbookView ? (
                    <button
                      type="button"
                      onClick={() => onOpenAddModal('ebook')}
                      className="px-4 py-3 bg-[#0284C7] hover:bg-[#0369a1] text-white rounded-2xl font-bold text-xs shadow-md transition flex items-center justify-center gap-2"
                    >
                      <FolderOpen className="h-4 w-4" />
                      {effectiveEbookFolderAttached ? 'Quét lại thư mục ebook' : 'Chọn hoặc quét folder ebook'}
                    </button>
                  ) : (
                    <>
                  {/* Nút 1: Nhập file / Đồng bộ (Xanh Dương Hiện Đại) */}
                  <button
                    type="button"
                    onClick={onOpenImportModal}
                    className="px-4 py-3 bg-[#0284C7] hover:bg-[#0369a1] active:scale-95 text-white rounded-2xl font-bold text-xs shadow-md transition flex items-center justify-center gap-2 cursor-pointer border border-sky-400/30"
                  >
                    <ArrowUpDown className="w-4 h-4 shrink-0" />
                    <span>Nhập file / Đồng bộ</span>
                  </button>

                  {/* Nút 2: Thêm sách bằng ảnh (Xanh Ngọc Lục Bảo) */}
                  {onSwitchToScanner && (
                    <button
                      type="button"
                      onClick={onSwitchToScanner}
                      className="px-4 py-3 bg-[#10B981] hover:bg-[#059669] active:scale-95 text-white rounded-2xl font-bold text-xs shadow-md transition flex items-center justify-center gap-2 cursor-pointer border border-emerald-400/30"
                    >
                      <div className="relative inline-flex items-center shrink-0">
                        <Camera className="w-4 h-4" />
                        <span className="absolute -top-1.5 -right-2 bg-[#F59E0B] text-slate-950 text-[7px] font-black px-0.5 rounded-xs leading-none shadow-xs">
                          AI
                        </span>
                      </div>
                      <span>Thêm sách bằng ảnh</span>
                    </button>
                  )}

                  {/* Nút 3: Thêm sách mới (Cam San Hồ / Terracotta) */}
                  <button
                    type="button"
                    onClick={() => onOpenAddModal(isEbookView ? 'ebook' : 'paper')}
                    className="px-4 py-3 bg-[#EA580C] hover:bg-[#c2410c] active:scale-95 text-white rounded-2xl font-bold text-xs shadow-md transition flex items-center justify-center gap-2 cursor-pointer border border-orange-400/30"
                  >
                    <PlusCircle className="w-4 h-4 shrink-0" />
                    <span>Thêm sách mới</span>
                  </button>
                    </>
                  )}
                </div>
              </div>
            ) : (
              /* Trường hợp đang Tìm Kiếm hoặc Lọc Thể Loại nhưng Không Có Kết Quả */
              <div className="bg-white rounded-2xl p-8 text-center text-slate-400 border border-slate-200 shadow-2xs space-y-2">
                <Database className="w-10 h-10 mx-auto text-slate-300 opacity-60" />
                <p className="text-xs font-bold text-slate-700">Không tìm thấy sách phù hợp</p>
                <p className="text-[11px] text-slate-400">Thử chọn thể loại khác hoặc gõ từ khóa không dấu</p>
                {(globalFilter || selectedCategory !== defaultPrimaryCategory) && (
                  <button
                    type="button"
                    onClick={() => {
                      setGlobalFilter('');
                      setSelectedCategory(defaultPrimaryCategory);
                    }}
                    className="mt-2 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition cursor-pointer"
                  >
                    Xóa tìm kiếm & Bộ lọc
                  </button>
                )}
              </div>
            )}
          </div>
          {!IS_BUILD_AAB && (
            <Suspense fallback={null}>
              <ZLibrarySearchSection
                query={globalFilter}
                viewMode={viewMode}
                localEbooks={ebooks}
                localBooks={books}
                onOpenSettings={onOpenSettings}
                onOpenEbookReader={onOpenEbookReader}
                onEnsureEbookFolder={onEnsureEbookFolder}
                onRegisterDownloadedEbook={onRegisterDownloadedEbook}
              />
            </Suspense>
          )}
            </div>
            )
          ) : (
            <Suspense fallback={<div className="h-64 flex items-center justify-center text-xs text-slate-400">Đang tải biểu đồ...</div>}>
              <CategoryBubbleChart
                books={combinedBooks}
                categoryDisplayBooks={categoryChartBooks}
                onSelectCategory={handleSelectCategoryFromChart}
                onReclassifyCategories={onBatchUpdateBooks ? handleStartReclassifyCategories : undefined}
                onStopReclassify={handleStopReclassifyCategories}
                isReclassifying={isReclassifyingCategories}
                reclassifyProgress={reclassifyProgress}
              />
            </Suspense>
          )}
        </div>
        <div
          ref={bookScrollTrackRef}
          onPointerDown={handleBookScrollTrackPointerDown}
          className="group absolute right-0 top-1 bottom-1 z-20 w-3 cursor-pointer rounded-full opacity-35 transition-opacity hover:opacity-90 focus-within:opacity-100"
        >
          <div className="absolute right-1 top-0 bottom-0 w-0.5 rounded-full bg-slate-400/25" />
          <div
            ref={bookScrollThumbRef}
            role="scrollbar"
            tabIndex={0}
            aria-label="Thanh kéo danh sách sách"
            aria-controls="book-list-scroll-area"
            aria-orientation="vertical"
            aria-valuemin={0}
            aria-valuemax={0}
            aria-valuenow={0}
            onPointerDown={handleBookScrollThumbPointerDown}
            onPointerMove={handleBookScrollThumbPointerMove}
            onPointerUp={handleBookScrollThumbPointerEnd}
            onPointerCancel={handleBookScrollThumbPointerEnd}
            onKeyDown={handleBookScrollThumbKeyDown}
            className="absolute right-0 top-0 h-9 w-1.5 rounded-full bg-slate-500/45 shadow-sm outline-none transition-colors hover:bg-slate-600/70 focus:bg-sky-600/75 active:cursor-grabbing cursor-grab touch-none"
          />
        </div>
      </div>

      {isBatchDeleteConfirmOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-200">
          <div className="bg-white rounded-2xl p-6 max-w-sm w-full shadow-xl border border-slate-200 space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-extrabold text-slate-900">Xóa các sách đã chọn?</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Thao tác này sẽ xóa vĩnh viễn <strong className="text-slate-800">{selectedBookIds.size}</strong> cuốn sách đã chọn khỏi kho. Không thể hoàn tác.
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={isBatchDeleting}
                onClick={() => setIsBatchDeleteConfirmOpen(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold text-xs transition cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={isBatchDeleting}
                onClick={() => {
                  const ids = Array.from(selectedBookIds);
                  setIsBatchDeleting(true);
                  void onBatchDeleteBooks(ids)
                    .then((result) => {
                      const hasFailures = result.failures.length > 0 || Boolean(result.syncError);
                      const failureReason = result.failures[0]?.reason || result.syncError;
                      showToast(
                        result.pending
                          ? `Đã gửi lệnh xóa ${result.deletedIds.length} cuốn; đang đồng bộ nền${hasFailures && failureReason ? `: ${failureReason}` : '.'}`
                          : hasFailures
                          ? `Đã xóa ${result.deletedIds.length} cuốn; một số thao tác chưa hoàn tất${failureReason ? `: ${failureReason}` : '.'}`
                          : `Đã xóa thành công ${result.deletedIds.length} cuốn sách.`,
                        hasFailures ? 'warning' : result.pending ? 'info' : 'success',
                        hasFailures ? 10000 : 5000,
                      );
                      setSelectedBookIds(new Set());
                      setIsMultiSelectMode(false);
                    })
                    .catch((error) =>
                      showToast(error instanceof Error ? error.message : 'Lỗi xóa sách.', 'error'),
                    )
                    .finally(() => {
                      setIsBatchDeleting(false);
                      setIsBatchDeleteConfirmOpen(false);
                    });
                }}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-xl font-bold text-xs transition cursor-pointer flex items-center gap-1.5 shadow-sm"
              >
                {isBatchDeleting ? 'Đang xóa...' : 'Xóa vĩnh viễn'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
