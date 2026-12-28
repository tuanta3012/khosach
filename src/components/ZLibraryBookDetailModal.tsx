import { useState, useEffect, useMemo, type FC } from 'react';
import {
  X,
  Download,
  BookOpen,
  Loader2,
  CheckCircle2,
  Calendar,
  Building,
  Languages,
  HardDrive,
  AlertCircle,
  Sparkles,
  EyeOff,
} from 'lucide-react';
import type { BookRecord, EbookRecord } from '../types';
import {
  applyZLibraryFormatOption,
  fetchZLibraryBookDetail,
  formatZLibraryLanguageLabel,
  getZLibraryItemFormatOptions,
  isLargeZLibraryPdf,
  loadZLibraryConfig,
  mergeZLibraryFormatOptions,
  type ZLibraryBookItem,
  type ZLibraryFormatOption,
} from '../services/zlibraryService';
import { BookCover } from './BookCover';

export interface ItemDownloadState {
  status: 'downloading' | 'error' | 'done';
  requestId?: string;
  percent?: number;
  saving?: boolean;
  error?: string;
  savedEbookId?: string;
}

export interface ZLibraryBookDetailModalProps {
  item: ZLibraryBookItem | null;
  isOpen: boolean;
  onClose: () => void;
  localEbooks: EbookRecord[];
  localBooks: BookRecord[];
  onOpenSettings?: () => void;
  onOpenEbookReader?: (ebook: EbookRecord) => void;
  onDownload: (item: ZLibraryBookItem) => Promise<void>;
  onCancelDownload?: (item: ZLibraryBookItem) => void;
  onDismiss?: (item: ZLibraryBookItem) => void;
  downloadState?: ItemDownloadState;
  downloadStatesBySourceId?: Record<string, ItemDownloadState>;
  onSelectFormatOption?: (option: ZLibraryFormatOption) => void;
}

export const ZLibraryBookDetailModal: FC<ZLibraryBookDetailModalProps> = ({
  item,
  isOpen,
  onClose,
  localEbooks,
  localBooks,
  onOpenSettings,
  onOpenEbookReader,
  onDownload,
  onCancelDownload,
  onDismiss,
  downloadState,
  downloadStatesBySourceId,
  onSelectFormatOption,
}) => {
  const [enrichedDetail, setEnrichedDetail] = useState<{
    description?: string;
    publisher?: string;
    year?: string;
    coverUrl?: string;
    language?: string;
    formats?: ZLibraryFormatOption[];
  } | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [selectedOption, setSelectedOption] = useState<ZLibraryFormatOption | null>(null);

  useEffect(() => {
    if (!isOpen || !item) {
      setSelectedOption(null);
      return;
    }
    const initialOptions = getZLibraryItemFormatOptions(item);
    const matching = initialOptions.find((opt) => opt.externalSourceId === item.externalSourceId) || initialOptions[0] || null;
    setSelectedOption(matching);
  }, [isOpen, item]);

  // Load detailed description, publisher, and available formats when modal opens
  useEffect(() => {
    if (!isOpen || !item) {
      setEnrichedDetail(null);
      setIsLoadingDetail(false);
      return;
    }

    let isSubscribed = true;
    const config = loadZLibraryConfig();
    setIsLoadingDetail(true);

    fetchZLibraryBookDetail(config, item)
      .then((detail) => {
        if (!isSubscribed) return;
        setEnrichedDetail(detail);
      })
      .catch(() => {
        // Silently fallback to existing item properties
      })
      .finally(() => {
        if (isSubscribed) {
          setIsLoadingDetail(false);
        }
      });

    return () => {
      isSubscribed = false;
    };
  }, [isOpen, item]);

  const availableFormats = useMemo(() => {
    if (!item) return [];
    return mergeZLibraryFormatOptions(
      getZLibraryItemFormatOptions(item),
      enrichedDetail?.formats,
    );
  }, [item, enrichedDetail?.formats]);

  const activeOption = useMemo(() => {
    if (!item || availableFormats.length === 0) return null;
    if (selectedOption) {
      const matched = availableFormats.find(
        (opt) => opt.externalSourceId === selectedOption.externalSourceId,
      );
      if (matched) return matched;
    }
    return (
      availableFormats.find((opt) => opt.externalSourceId === item.externalSourceId) ||
      availableFormats[0]
    );
  }, [availableFormats, item, selectedOption]);

  const activeItem = useMemo(() => {
    if (!item) return null;
    const updated = activeOption ? applyZLibraryFormatOption(item, activeOption) : item;
    return availableFormats.length > 0
      ? { ...updated, formatOptions: availableFormats }
      : updated;
  }, [activeOption, availableFormats, item]);

  const activeDownloadState = useMemo(() => {
    if (!activeItem || !item) return undefined;
    return (
      downloadStatesBySourceId?.[activeItem.externalSourceId] ??
      (activeItem.externalSourceId === item.externalSourceId ? downloadState : undefined)
    );
  }, [activeItem, downloadState, downloadStatesBySourceId, item]);

  // Find local ebook record if already exists or just saved for the active variant
  const matchedLocalEbook = useMemo(() => {
    if (!activeItem) return null;
    const savedId = activeDownloadState?.savedEbookId;
    if (savedId) {
      const found = localEbooks.find((e) => e.id === savedId);
      if (found) return found;
    }
    if (activeItem.matchedLocalKind === 'ebook' && activeItem.matchedLocalBookId) {
      const found = localEbooks.find((e) => e.id === activeItem.matchedLocalBookId);
      if (
        found &&
        (found.externalSourceId === activeItem.externalSourceId ||
          found.format?.toLowerCase() === activeItem.format.toLowerCase())
      ) {
        return found;
      }
    }
    return null;
  }, [activeDownloadState?.savedEbookId, activeItem, localEbooks]);

  const matchedPaperBook = useMemo(() => {
    if (!item || item.matchedLocalKind !== 'paper' || !item.matchedLocalBookId) return null;
    return localBooks.find((b) => b.id === item.matchedLocalBookId) || null;
  }, [item, localBooks]);

  if (!isOpen || !item || !activeItem) return null;

  const displayDescription =
    enrichedDetail?.description ||
    activeItem.description ||
    '';
  const displayPublisher = activeOption?.publisher || enrichedDetail?.publisher || activeItem.publisher;
  const displayYear = activeOption?.year || enrichedDetail?.year || activeItem.year;
  const displayLanguage = formatZLibraryLanguageLabel(
    activeOption?.language || enrichedDetail?.language || activeItem.language,
  );
  const displayCover = enrichedDetail?.coverUrl || activeItem.coverUrl;

  const isDownloaded = activeDownloadState?.status === 'done' || Boolean(matchedLocalEbook);
  const isDownloading = activeDownloadState?.status === 'downloading';
  const downloadPercent = activeDownloadState?.percent;
  const isSavingFile = activeDownloadState?.saving;
  const isLargePdf = isLargeZLibraryPdf(activeItem);

  const handleReadNow = () => {
    if (matchedLocalEbook && onOpenEbookReader) {
      onClose();
      onOpenEbookReader(matchedLocalEbook);
    }
  };

  const handleDownloadClick = () => {
    if (isDownloading) return;
    if (isDownloaded && matchedLocalEbook) {
      handleReadNow();
      return;
    }
    void onDownload(activeItem);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/45 backdrop-blur-xs p-0 sm:p-4 overflow-hidden animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-xl max-h-[92vh] sm:max-h-[88vh] bg-surface rounded-t-3xl sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden text-ink transition-all border border-line"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Drag Pill / Mobile Handle */}
        <div className="w-full flex justify-center pt-2 sm:hidden">
          <div className="w-10 h-1 bg-line-strong rounded-full" />
        </div>

        {/* Header Bar */}
        <div className="flex items-center justify-between px-5 pt-3 pb-2 border-b border-line shrink-0">
          <span className="text-xs font-semibold tracking-wide uppercase text-ink-subtle">
            Chi tiết sách
          </span>
          <button
            onClick={onClose}
            className="w-9 h-9 flex items-center justify-center rounded-full hover:bg-surface-muted text-ink-muted hover:text-ink transition cursor-pointer"
            aria-label="Đóng"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Content Body */}
        <div className="flex-1 overflow-y-auto overscroll-contain p-5 space-y-5 bg-surface">
          {/* Main Book Card Hero */}
          <div className="flex gap-4 sm:gap-5 items-start">
            {/* Book Cover */}
            <div className="w-24 sm:w-28 aspect-[3/4] shrink-0 rounded-xl overflow-hidden shadow-md border border-line relative bg-surface-muted">
              <BookCover
                coverUrl={displayCover}
                title={activeItem.title}
                author={activeItem.author}
                className="w-full h-full object-cover"
                size="md"
              />
            </div>

            {/* Book Primary Info */}
            <div className="flex-1 min-w-0 space-y-1.5">
              <h2 className="font-editorial text-base sm:text-lg font-semibold text-ink leading-snug line-clamp-3">
                {activeItem.title}
              </h2>
              <p className="text-xs sm:text-sm font-medium text-ink-muted line-clamp-1">
                {activeItem.author}
              </p>

              {/* Zero-Pill Metadata Line */}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-subtle pt-1">
                <span className="font-semibold uppercase tracking-wider text-accent-2">
                  {activeItem.format.toUpperCase()}
                </span>
                {activeItem.fileSizeLabel && (
                  <>
                    <span aria-hidden="true" className="text-line-strong">·</span>
                    <span>{activeItem.fileSizeLabel}</span>
                  </>
                )}
                {displayYear && (
                  <>
                    <span aria-hidden="true" className="text-line-strong">·</span>
                    <span>{displayYear}</span>
                  </>
                )}
                {displayLanguage && (
                  <>
                    <span aria-hidden="true" className="text-line-strong">·</span>
                    <span>{displayLanguage}</span>
                  </>
                )}
              </div>

              {/* Status Notice */}
              {activeItem.recommendationReason && !isDownloaded && (
                <div className="flex items-center gap-1.5 text-xs font-medium text-accent-2 pt-1">
                  <Sparkles className="w-3.5 h-3.5 shrink-0 text-accent-2" />
                  <span>{activeItem.recommendationReason}</span>
                </div>
              )}
              {isDownloaded && (
                <div className="flex items-center gap-1.5 text-xs font-medium text-accent-2 pt-1">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-accent-2" />
                  <span>Đã có trong kho Ebook của bạn</span>
                </div>
              )}
              {!isDownloaded && matchedPaperBook && (
                <div className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400 pt-1">
                  <BookOpen className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span>Bạn đang có bản sách giấy trong kho</span>
                </div>
              )}
            </div>
          </div>

          {/* Format Selector Section */}
          {availableFormats.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-ink-subtle">
                  Định dạng tải về ({availableFormats.length})
                </h3>
                {isLoadingDetail && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-ink-subtle">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    Đang tìm định dạng khác...
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {availableFormats.map((opt, idx) => {
                  const isSelected = activeOption?.externalSourceId === opt.externalSourceId;
                  const optDlState = downloadStatesBySourceId?.[opt.externalSourceId];
                  const isOptDone = optDlState?.status === 'done';
                  const isOptDownloading = optDlState?.status === 'downloading';
                  const hasDuplicateFormat = availableFormats.filter((other) => other.format === opt.format).length > 1;
                  const secondaryInfo = opt.fileSizeLabel || (hasDuplicateFormat ? opt.year || `#${idx + 1}` : undefined);

                  return (
                    <button
                      key={opt.externalSourceId}
                      type="button"
                      onClick={() => {
                        setSelectedOption(opt);
                        onSelectFormatOption?.(opt);
                      }}
                      className={`min-h-[40px] px-3 py-1.5 rounded-xl border text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer active:scale-[0.98] ${
                        isSelected
                          ? 'border-accent-2 bg-accent-2-soft text-accent-2 shadow-2xs ring-1 ring-accent-2/30'
                          : 'border-line bg-surface text-ink-muted hover:border-line-strong hover:bg-surface-muted'
                      }`}
                    >
                      <span className="uppercase">{opt.format}</span>
                      {secondaryInfo && (
                        <span className={`font-medium tabular-nums ${isSelected ? 'text-accent-2' : 'text-ink-subtle'}`}>
                          · {secondaryInfo}
                        </span>
                      )}
                      {isOptDownloading && <Loader2 className="w-3 h-3 animate-spin text-accent-2" />}
                      {isOptDone && <CheckCircle2 className="w-3.5 h-3.5 text-accent-2" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Quick Details Attributes */}
          {(displayPublisher || displayYear || displayLanguage) && (
            <div className="grid grid-cols-2 gap-2 text-xs bg-surface-muted p-3 rounded-xl border border-line">
              {displayPublisher && (
                <div className="flex items-center gap-2 text-ink-muted truncate">
                  <Building className="w-3.5 h-3.5 text-ink-subtle shrink-0" />
                  <span className="truncate">NXB: <strong className="font-medium text-ink">{displayPublisher}</strong></span>
                </div>
              )}
              {displayYear && (
                <div className="flex items-center gap-2 text-ink-muted">
                  <Calendar className="w-3.5 h-3.5 text-ink-subtle shrink-0" />
                  <span>Năm: <strong className="font-medium text-ink">{displayYear}</strong></span>
                </div>
              )}
              {displayLanguage && (
                <div className="flex items-center gap-2 text-ink-muted">
                  <Languages className="w-3.5 h-3.5 text-ink-subtle shrink-0" />
                  <span>Ngôn ngữ: <strong className="font-medium text-ink">{displayLanguage}</strong></span>
                </div>
              )}
              <div className="flex items-center gap-2 text-ink-muted">
                <HardDrive className="w-3.5 h-3.5 text-ink-subtle shrink-0" />
                <span>Định dạng: <strong className="font-medium text-ink">{activeItem.format.toUpperCase()}</strong></span>
              </div>
            </div>
          )}

          {/* Synopsis Section */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-ink-subtle">
                Giới thiệu tác phẩm
              </h3>
              {isLoadingDetail && (
                <span className="inline-flex items-center gap-1 text-[11px] text-ink-subtle">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  Đang tải tóm tắt...
                </span>
              )}
            </div>

            {displayDescription ? (
              <div className="font-editorial text-[14px] text-ink/90 leading-[1.75] max-h-48 overflow-y-auto pr-1 whitespace-pre-line select-text">
                {displayDescription}
              </div>
            ) : (
              <p className="text-xs text-ink-subtle italic py-2">
                {isLoadingDetail
                  ? 'Đang tải tóm tắt từ Z-Library...'
                  : 'Chưa có bản tóm tắt nội dung cho tác phẩm này trên hệ thống.'}
              </p>
            )}
          </div>

          {/* Download Error Message */}
          {activeDownloadState?.status === 'error' && (
            <div className="flex items-start gap-2 p-3 bg-red-50 text-red-700 rounded-xl text-xs border border-red-200">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
              <div className="flex-1 min-w-0 space-y-1">
                <div>
                  <span className="font-semibold">Lỗi tải sách: </span>
                  <span>{activeDownloadState.error || 'Không thể tải sách từ máy chủ.'}</span>
                </div>
                {onOpenSettings && (
                  <button
                    onClick={() => {
                      onClose();
                      onOpenSettings();
                    }}
                    className="text-xs font-bold text-red-700 underline cursor-pointer"
                  >
                    Kiểm tra Cài đặt Z-Library
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Pinned Action Footer */}
        <div className="p-4 sm:p-5 border-t border-line bg-surface-muted/60 shrink-0 space-y-2">
          {/* Progress Bar when Downloading */}
          {isDownloading && (
            <div className="space-y-1.5 pb-1">
              <div className="flex justify-between text-xs font-medium text-ink-muted">
                <span className="flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-accent-2" />
                  {isSavingFile ? 'Đang lưu vào thư mục Ebook...' : 'Đang tải sách...'}
                </span>
                <span className="tabular-nums font-semibold">
                  {downloadPercent !== undefined ? `${downloadPercent}%` : '...'}
                </span>
              </div>
              <div className="h-2 w-full bg-line rounded-full overflow-hidden">
                <div
                  className="h-full bg-accent-2 transition-all duration-300 rounded-full"
                  style={{ width: `${downloadPercent ?? 10}%` }}
                />
              </div>
            </div>
          )}

          {/* Large PDF Notice */}
          {!isDownloaded && !isDownloading && isLargePdf && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/50 px-3 py-2 text-[11px] font-medium text-amber-800 dark:text-amber-200">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>Tệp PDF lớn ({activeItem.fileSizeLabel}). Nên tải qua Wi-Fi và giữ kết nối ổn định.</span>
            </div>
          )}

          {/* Main Action Button */}
          {isDownloaded && matchedLocalEbook && onOpenEbookReader ? (
            <button
              onClick={handleReadNow}
              className="w-full min-h-[46px] py-3 px-4 rounded-xl bg-accent-2 hover:bg-accent-2-hover text-white font-bold text-sm flex items-center justify-center gap-2 shadow-sm transition active:scale-[0.99] cursor-pointer"
            >
              <BookOpen className="w-4 h-4" />
              Đọc sách ngay ({activeItem.format.toUpperCase()})
            </button>
          ) : isDownloaded ? (
            <div className="flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-accent-2-soft text-accent-2 font-semibold text-xs border border-accent-2/30">
              <CheckCircle2 className="w-4 h-4" />
              Sách đã có trong kho Ebook ({activeItem.format.toUpperCase()})
            </div>
          ) : isDownloading && onCancelDownload ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled
                className="flex-1 min-h-[46px] py-3 px-4 rounded-xl font-bold text-sm flex items-center justify-center gap-2 bg-surface-muted text-ink-muted cursor-not-allowed"
              >
                <Loader2 className="w-4 h-4 animate-spin" />
                {isSavingFile ? 'Đang lưu tệp...' : 'Đang tải xuống...'}
              </button>
              <button
                type="button"
                onClick={() => onCancelDownload(activeItem)}
                className="min-h-[46px] shrink-0 px-4 rounded-xl border border-rose-200 dark:border-rose-800/70 bg-rose-50 dark:bg-rose-950/50 hover:bg-rose-100 text-rose-700 dark:text-rose-300 font-bold text-sm cursor-pointer"
              >
                Hủy
              </button>
            </div>
          ) : (
            <button
              disabled={isDownloading}
              onClick={handleDownloadClick}
              className={`w-full min-h-[46px] py-3 px-4 rounded-xl font-bold text-sm flex items-center justify-center gap-2 shadow-sm transition active:scale-[0.99] cursor-pointer ${
                isDownloading
                  ? 'bg-surface-muted text-ink-subtle cursor-not-allowed'
                  : 'bg-accent-2 hover:bg-accent-2-hover text-white'
              }`}
            >
              {isDownloading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Đang xử lý tải về...
                </>
              ) : (
                <>
                  <Download className="w-4 h-4" />
                  Tải về kho Ebook {activeItem.fileSizeLabel ? `(${activeItem.format.toUpperCase()} · ${activeItem.fileSizeLabel})` : `(${activeItem.format.toUpperCase()})`}
                </>
              )}
            </button>
          )}
          {onDismiss && !isDownloaded && !isDownloading && (
            <button
              type="button"
              onClick={() => {
                onDismiss(activeItem);
                onClose();
              }}
              className="w-full py-2 px-3 rounded-xl text-xs font-medium text-ink-subtle hover:text-ink hover:bg-surface-muted flex items-center justify-center gap-1.5 transition cursor-pointer"
            >
              <EyeOff className="w-3.5 h-3.5" />
              Ít quan tâm · Ẩn khỏi đề xuất
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
