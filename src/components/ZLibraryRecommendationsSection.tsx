import { useState, useEffect, useRef, useMemo, useCallback, type FC } from 'react';
import {
  Compass,
  Download,
  BookOpen,
  Loader2,
  RotateCw,
  CheckCircle2,
  AlertCircle,
  Settings,
  Sparkles,
  Layers,
  TrendingUp,
  Clock,
  Award,
} from 'lucide-react';
import type { BookRecord, EbookRecord } from '../types';
import {
  clearZLibraryRecommendationsCache,
  dedupeZLibraryResults,
  downloadZLibraryBookToFolder,
  fetchZLibraryRecommendations,
  formatZLibraryError,
  hasZLibrarySession,
  loadZLibraryConfig,
  ZLIBRARY_CONFIG_CHANGED_EVENT,
  ZLIBRARY_RECOMMENDATION_CRITERIA_LIST,
  type ZLibraryBookItem,
  type ZLibraryConfig,
  type ZLibraryRecommendationCriteria,
} from '../services/zlibraryService';
import { loadLocalEbookSelection } from '../utils/localEbookStorage';
import { useToast } from '../context/ToastContext';
import { log } from '../utils/logger';
import { BookCover } from './BookCover';
import { ZLibraryBookDetailModal, type ItemDownloadState } from './ZLibraryBookDetailModal';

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

const CRITERIA_ICONS: Record<ZLibraryRecommendationCriteria, typeof Award> = {
  classic_vn: Award,
  popular: Layers,
  newest: Clock,
  trending: TrendingUp,
};

export const ZLibraryRecommendationsSection: FC<ZLibraryRecommendationsSectionProps> = ({
  localEbooks,
  localBooks,
  onOpenSettings,
  onOpenEbookReader,
  onRegisterDownloadedEbook,
  searchFilterQuery = '',
  viewMode = 'grid',
}) => {
  const { showToast } = useToast();
  const [config, setConfig] = useState<ZLibraryConfig>(() => loadZLibraryConfig());
  const [selectedCriteria, setSelectedCriteria] =
    useState<ZLibraryRecommendationCriteria>('classic_vn');
  const [languageMode, setLanguageMode] = useState<'vietnamese' | 'all'>('vietnamese');
  const [internalQuery, setInternalQuery] = useState('');
  const [rawItems, setRawItems] = useState<ZLibraryBookItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedBookForModal, setSelectedBookForModal] = useState<ZLibraryBookItem | null>(null);
  const [downloadStates, setDownloadStates] = useState<Record<string, ItemDownloadState>>({});

  const requestIdRef = useRef(0);

  // Sync config when updated from Settings
  useEffect(() => {
    const handleConfigChange = () => {
      setConfig(loadZLibraryConfig());
    };
    window.addEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, handleConfigChange);
    return () => {
      window.removeEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, handleConfigChange);
    };
  }, []);

  const effectiveKeyword = (searchFilterQuery.trim() || internalQuery.trim()).normalize('NFC');

  // Fetch recommendations for active criteria and options
  const loadRecommendations = useCallback(
    async (forceRefresh = false) => {
      const latestConfig = loadZLibraryConfig();
      setConfig(latestConfig);

      if (!hasZLibrarySession(latestConfig)) {
        setIsLoading(false);
        setError(null);
        setRawItems([]);
        return;
      }

      const reqId = ++requestIdRef.current;
      setIsLoading(true);
      setError(null);

      try {
        log.info('[ZLibraryRecommendations] Tải đề xuất:', {
          criteria: selectedCriteria,
          languageMode,
          keyword: effectiveKeyword,
          forceRefresh,
        });

        const result = await fetchZLibraryRecommendations(latestConfig, selectedCriteria, {
          forceRefresh,
          languageMode,
          keyword: effectiveKeyword,
          limit: 30,
        });

        if (reqId !== requestIdRef.current) return;
        setRawItems(result.items);
      } catch (err) {
        if (reqId !== requestIdRef.current) return;
        const msg = formatZLibraryError(err);
        setError(msg);
        log.warn('[ZLibraryRecommendations] Lỗi tải đề xuất:', err);
      } finally {
        if (reqId === requestIdRef.current) {
          setIsLoading(false);
        }
      }
    },
    [selectedCriteria, languageMode, effectiveKeyword],
  );

  useEffect(() => {
    void loadRecommendations(false);
  }, [loadRecommendations]);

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
    if (!hasZLibrarySession(latestConfig)) {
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

  const currentCriteriaMeta = useMemo(
    () =>
      ZLIBRARY_RECOMMENDATION_CRITERIA_LIST.find((c) => c.id === selectedCriteria) ||
      ZLIBRARY_RECOMMENDATION_CRITERIA_LIST[0],
    [selectedCriteria],
  );

  const isConfigured = hasZLibrarySession(config);

  return (
    <div className="w-full space-y-4 pb-8 animate-in fade-in duration-150">
      {/* Criteria & Controls Toolbar */}
      <div className="space-y-3 pt-1">
        {/* Horizontal Criteria Selector */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 scrollbar-none">
          {ZLIBRARY_RECOMMENDATION_CRITERIA_LIST.map((crit) => {
            const isSelected = selectedCriteria === crit.id;
            const Icon = CRITERIA_ICONS[crit.id] || Sparkles;
            return (
              <button
                key={crit.id}
                onClick={() => setSelectedCriteria(crit.id)}
                className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-semibold shrink-0 transition active:scale-[0.98] cursor-pointer ${
                  isSelected
                    ? 'bg-[#10B981] text-white shadow-xs'
                    : 'bg-slate-100 hover:bg-slate-200 text-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${isSelected ? 'text-white' : 'text-slate-500 dark:text-slate-400'}`} />
                <span>{crit.label}</span>
              </button>
            );
          })}
        </div>

        {/* Secondary Sub-Bar: Criteria description + Lang Toggle + Refresh */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 px-0.5">
          <p className="line-clamp-1 flex-1 min-w-[200px] text-[11px] sm:text-xs">
            {currentCriteriaMeta.description}
          </p>

          <div className="flex items-center gap-2 shrink-0">
            {/* Language Mode Toggle */}
            <div className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-lg text-[11px]">
              <button
                onClick={() => setLanguageMode('vietnamese')}
                className={`px-2 py-0.5 rounded-md font-medium transition cursor-pointer ${
                  languageMode === 'vietnamese'
                    ? 'bg-white dark:bg-slate-700 text-emerald-700 dark:text-emerald-400 shadow-2xs font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Tiếng Việt
              </button>
              <button
                onClick={() => setLanguageMode('all')}
                className={`px-2 py-0.5 rounded-md font-medium transition cursor-pointer ${
                  languageMode === 'all'
                    ? 'bg-white dark:bg-slate-700 text-emerald-700 dark:text-emerald-400 shadow-2xs font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Tất cả
              </button>
            </div>

            {/* Refresh Button */}
            <button
              onClick={() => {
                clearZLibraryRecommendationsCache();
                void loadRecommendations(true);
              }}
              disabled={isLoading}
              className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 transition active:scale-95 cursor-pointer"
              title="Làm mới danh sách đề xuất"
              aria-label="Làm mới"
            >
              <RotateCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin text-emerald-600' : ''}`} />
            </button>
          </div>
        </div>
      </div>

      {/* Unconfigured Z-Library Banner */}
      {!isConfigured && (
        <div className="p-6 rounded-2xl bg-gradient-to-br from-emerald-50 to-teal-50/60 dark:from-emerald-950/20 dark:to-teal-950/10 border border-emerald-200/80 dark:border-emerald-900/40 text-center space-y-3">
          <div className="w-12 h-12 rounded-full bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 flex items-center justify-center mx-auto shadow-xs">
            <Compass className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Khám phá sách chọn lọc từ Z-Library
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-300 max-w-md mx-auto leading-relaxed">
              Bạn có thể duyệt và tải trực tiếp hàng ngàn tựa sách tiếng Việt kinh điển, sách phổ biến và mới nhất sau khi liên kết tài khoản hoặc Mirror Z-Library.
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
        <div className="flex items-start gap-3 p-4 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/40 text-red-700 dark:text-red-300 text-xs">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
          <div className="flex-1 space-y-1">
            <p className="font-semibold">{error}</p>
            <button
              onClick={() => void loadRecommendations(true)}
              className="text-emerald-700 dark:text-emerald-400 hover:underline font-bold"
            >
              Thử tải lại
            </button>
          </div>
        </div>
      )}

      {/* Loading Skeleton */}
      {isConfigured && isLoading && rawItems.length === 0 && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {Array.from({ length: 12 }).map((_, idx) => (
            <div
              key={idx}
              className="rounded-xl overflow-hidden bg-white dark:bg-slate-900 border border-slate-100 dark:border-slate-800 p-2.5 space-y-2 animate-pulse"
            >
              <div className="aspect-[3/4] w-full bg-slate-200 dark:bg-slate-800 rounded-lg" />
              <div className="h-3.5 bg-slate-200 dark:bg-slate-800 rounded-sm w-4/5" />
              <div className="h-2.5 bg-slate-100 dark:bg-slate-800/60 rounded-sm w-3/5" />
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {isConfigured && !isLoading && dedupedItems.length === 0 && !error && (
        <div className="py-12 text-center space-y-2">
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Không tìm thấy sách đề xuất nào phù hợp với bộ lọc hiện tại.
          </p>
          <button
            onClick={() => {
              setInternalQuery('');
              clearZLibraryRecommendationsCache();
              void loadRecommendations(true);
            }}
            className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold hover:underline"
          >
            Làm mới bộ lọc
          </button>
        </div>
      )}

      {/* Recommended Books Grid or List */}
      {isConfigured && dedupedItems.length > 0 && (
        viewMode === 'list' ? (
          <div className="space-y-2">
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
                  className="group relative flex items-center gap-3.5 p-3 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 shadow-2xs hover:shadow-md transition active:scale-[0.99] cursor-pointer"
                >
                  {/* Thumbnail Cover */}
                  <div className="relative w-14 sm:w-16 aspect-[3/4] shrink-0 rounded-lg overflow-hidden bg-slate-100 dark:bg-slate-800 shadow-2xs">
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
                    <h4 className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white leading-snug line-clamp-1 group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition">
                      {item.title}
                    </h4>
                    <p className="text-xs text-slate-500 dark:text-slate-400 truncate font-medium">
                      {item.author}
                    </p>
                    <div className="flex items-center gap-2 text-[11px] text-slate-400 dark:text-slate-500 pt-0.5">
                      {item.fileSizeLabel && <span>{item.fileSizeLabel}</span>}
                      {item.fileSizeLabel && item.year && <span aria-hidden="true">·</span>}
                      {item.year && <span>{item.year}</span>}
                    </div>
                  </div>

                  {/* Action Button */}
                  <div className="shrink-0 flex items-center gap-2 pr-1">
                    {isItemDownloading ? (
                      <div className="w-9 h-9 rounded-full bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
                        <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />
                      </div>
                    ) : isItemDownloaded && matchedLocalEbook && onOpenEbookReader ? (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenEbookReader(matchedLocalEbook);
                        }}
                        className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-xs transition active:scale-95"
                      >
                        <BookOpen className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Đọc sách</span>
                      </button>
                    ) : isItemDownloaded ? (
                      <div className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 text-xs font-semibold">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                        <span className="hidden sm:inline">Đã có</span>
                      </div>
                    ) : (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDownload(item);
                        }}
                        className="px-3 py-2 rounded-xl bg-[#10B981] hover:bg-[#059669] text-white text-xs font-bold flex items-center gap-1.5 shadow-xs transition active:scale-95"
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
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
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
                  className="group relative flex flex-col rounded-xl overflow-hidden bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800/80 shadow-2xs hover:shadow-md transition active:scale-[0.98] cursor-pointer"
                >
                  {/* 3:4 Book Cover Container */}
                  <div className="relative aspect-[3/4] w-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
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
                          className="w-8 h-8 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white flex items-center justify-center shadow-md transition active:scale-90"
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
                          className="w-8 h-8 rounded-full bg-black/60 hover:bg-[#10B981] text-white flex items-center justify-center shadow-md transition active:scale-90"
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
                        className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-white line-clamp-2 leading-snug group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition"
                        title={item.title}
                      >
                        {item.title}
                      </h4>
                      <p
                        className="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5"
                        title={item.author}
                      >
                        {item.author}
                      </p>
                    </div>

                    {/* Clean Unboxed Metadata */}
                    <div className="pt-1 flex items-center gap-1.5 text-[10px] sm:text-[11px] text-slate-400 dark:text-slate-500 truncate">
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
