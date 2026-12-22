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
  fetchZLibraryBookDetail,
  formatZLibraryLanguageLabel,
  isLargeZLibraryPdf,
  loadZLibraryConfig,
  type ZLibraryBookItem,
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
}) => {
  const [enrichedDetail, setEnrichedDetail] = useState<{
    description?: string;
    publisher?: string;
    year?: string;
    coverUrl?: string;
    language?: string;
  } | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);

  // Load detailed description and publisher when modal opens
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

  // Find local ebook record if already exists or just saved
  const matchedLocalEbook = useMemo(() => {
    if (!item) return null;
    const savedId = downloadState?.savedEbookId;
    if (savedId) {
      const found = localEbooks.find((e) => e.id === savedId);
      if (found) return found;
    }
    if (item.matchedLocalKind === 'ebook' && item.matchedLocalBookId) {
      const found = localEbooks.find((e) => e.id === item.matchedLocalBookId);
      if (found) return found;
    }
    return null;
  }, [item, downloadState?.savedEbookId, localEbooks]);

  const matchedPaperBook = useMemo(() => {
    if (!item || item.matchedLocalKind !== 'paper' || !item.matchedLocalBookId) return null;
    return localBooks.find((b) => b.id === item.matchedLocalBookId) || null;
  }, [item, localBooks]);

  if (!isOpen || !item) return null;

  const displayDescription =
    enrichedDetail?.description ||
    item.description ||
    '';
  const displayPublisher = enrichedDetail?.publisher || item.publisher;
  const displayYear = enrichedDetail?.year || item.year;
  const displayLanguage = formatZLibraryLanguageLabel(enrichedDetail?.language || item.language);
  const displayCover = enrichedDetail?.coverUrl || item.coverUrl;

  const isDownloaded = downloadState?.status === 'done' || Boolean(matchedLocalEbook);
  const isDownloading = downloadState?.status === 'downloading';
  const downloadPercent = downloadState?.percent;
  const isSavingFile = downloadState?.saving;
  const isLargePdf = isLargeZLibraryPdf(item);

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
    void onDownload(item);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-xs p-0 sm:p-4 overflow-hidden animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-xl max-h-[92vh] sm:max-h-[88vh] bg-white dark:bg-slate-900 rounded-t-3xl sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden text-slate-800 dark:text-slate-100 transition-all border border-slate-200/80 dark:border-slate-800"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Drag Pill / Mobile Handle */}
        <div className="w-full flex justify-center pt-2 sm:hidden">
          <div className="w-10 h-1 bg-slate-300 dark:bg-slate-700 rounded-full" />
        </div>

        {/* Header Bar */}
        <div className="flex items-center justify-between px-5 pt-3 pb-2 border-b border-slate-100 dark:border-slate-800/80 shrink-0">
          <span className="text-xs font-semibold tracking-wide uppercase text-slate-400 dark:text-slate-500">
            Chi tiết sách đề xuất
          </span>
          <button
            onClick={onClose}
            className="w-9 h-9 flex items-center justify-center rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 transition"
            aria-label="Đóng"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Content Body */}
        <div className="flex-1 overflow-y-auto overscroll-contain p-5 space-y-5">
          {/* Main Book Card Hero */}
          <div className="flex gap-4 sm:gap-5 items-start">
            {/* Book Cover */}
            <div className="w-24 sm:w-28 aspect-[3/4] shrink-0 rounded-xl overflow-hidden shadow-md border border-slate-200/60 dark:border-slate-700/60 relative bg-slate-100 dark:bg-slate-800">
              <BookCover
                coverUrl={displayCover}
                title={item.title}
                author={item.author}
                className="w-full h-full object-cover"
                size="md"
              />
            </div>

            {/* Book Primary Info */}
            <div className="flex-1 min-w-0 space-y-1.5">
              <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white leading-snug line-clamp-3">
                {item.title}
              </h2>
              <p className="text-xs sm:text-sm font-medium text-slate-600 dark:text-slate-300 line-clamp-1">
                {item.author}
              </p>

              {/* Zero-Pill Metadata Line */}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400 pt-1">
                <span className="font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                  {item.format.toUpperCase()}
                </span>
                {item.fileSizeLabel && (
                  <>
                    <span aria-hidden="true" className="text-slate-300 dark:text-slate-600">·</span>
                    <span>{item.fileSizeLabel}</span>
                  </>
                )}
                {displayYear && (
                  <>
                    <span aria-hidden="true" className="text-slate-300 dark:text-slate-600">·</span>
                    <span>{displayYear}</span>
                  </>
                )}
                {displayLanguage && (
                  <>
                    <span aria-hidden="true" className="text-slate-300 dark:text-slate-600">·</span>
                    <span>{displayLanguage}</span>
                  </>
                )}
              </div>

              {/* Status Notice */}
              {item.recommendationReason && !isDownloaded && (
                <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400 pt-1">
                  <Sparkles className="w-3.5 h-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  <span>{item.recommendationReason}</span>
                </div>
              )}
              {isDownloaded && (
                <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400 pt-1">
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-500" />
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

          {/* Quick Details Attributes */}
          {(displayPublisher || displayYear || displayLanguage) && (
            <div className="grid grid-cols-2 gap-2 text-xs bg-slate-50 dark:bg-slate-800/40 p-3 rounded-xl border border-slate-100 dark:border-slate-800/80">
              {displayPublisher && (
                <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300 truncate">
                  <Building className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="truncate">NXB: <strong className="font-medium text-slate-800 dark:text-slate-200">{displayPublisher}</strong></span>
                </div>
              )}
              {displayYear && (
                <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
                  <Calendar className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span>Năm: <strong className="font-medium text-slate-800 dark:text-slate-200">{displayYear}</strong></span>
                </div>
              )}
              {displayLanguage && (
                <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
                  <Languages className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span>Ngôn ngữ: <strong className="font-medium text-slate-800 dark:text-slate-200">{displayLanguage}</strong></span>
                </div>
              )}
              <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
                <HardDrive className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <span>Định dạng: <strong className="font-medium text-slate-800 dark:text-slate-200">{item.format.toUpperCase()}</strong></span>
              </div>
            </div>
          )}

          {/* Synopsis Section */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Giới thiệu tác phẩm
              </h3>
              {isLoadingDetail && (
                <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  Đang tải tóm tắt...
                </span>
              )}
            </div>

            {displayDescription ? (
              <div className="text-xs sm:text-sm text-slate-700 dark:text-slate-300 leading-relaxed max-h-48 overflow-y-auto pr-1 whitespace-pre-line select-text">
                {displayDescription}
              </div>
            ) : (
              <p className="text-xs text-slate-400 dark:text-slate-500 italic py-2">
                {isLoadingDetail
                  ? 'Đang tải tóm tắt từ Z-Library...'
                  : 'Chưa có bản tóm tắt nội dung cho tác phẩm này trên hệ thống.'}
              </p>
            )}
          </div>

          {/* Download Error Message */}
          {downloadState?.status === 'error' && (
            <div className="flex items-start gap-2 p-3 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 rounded-xl text-xs border border-red-200 dark:border-red-900/40">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
              <div className="flex-1 min-w-0 space-y-1">
                <div>
                  <span className="font-semibold">Lỗi tải sách: </span>
                  <span>{downloadState.error || 'Không thể tải sách từ máy chủ.'}</span>
                </div>
                {onOpenSettings && (
                  <button
                    onClick={() => {
                      onClose();
                      onOpenSettings();
                    }}
                    className="text-xs font-bold text-red-700 dark:text-red-300 underline cursor-pointer"
                  >
                    Kiểm tra Cài đặt Z-Library
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Pinned Action Footer */}
        <div className="p-4 sm:p-5 border-t border-slate-100 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/90 shrink-0 space-y-2">
          {/* Progress Bar when Downloading */}
          {isDownloading && (
            <div className="space-y-1.5 pb-1">
              <div className="flex justify-between text-xs font-medium text-slate-600 dark:text-slate-300">
                <span className="flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600 dark:text-emerald-400" />
                  {isSavingFile ? 'Đang lưu vào thư mục Ebook...' : 'Đang tải sách...'}
                </span>
                <span className="tabular-nums font-semibold">
                  {downloadPercent !== undefined ? `${downloadPercent}%` : '...'}
                </span>
              </div>
              <div className="h-2 w-full bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden">
                <div
                  className="h-full bg-[#10B981] transition-all duration-300 rounded-full"
                  style={{ width: `${downloadPercent ?? 10}%` }}
                />
              </div>
            </div>
          )}

          {/* Large PDF Notice */}
          {!isDownloaded && !isDownloading && isLargePdf && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>Tệp PDF lớn ({item.fileSizeLabel}). Nên tải qua Wi-Fi và giữ kết nối ổn định.</span>
            </div>
          )}

          {/* Main Action Button */}
          {isDownloaded && matchedLocalEbook ? (
            <button
              onClick={handleReadNow}
              className="w-full min-h-[46px] py-3 px-4 rounded-xl bg-[#10B981] hover:bg-[#059669] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-sm transition active:scale-[0.99] cursor-pointer"
            >
              <BookOpen className="w-4 h-4" />
              Đọc sách ngay
            </button>
          ) : isDownloaded ? (
            <div className="flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 font-semibold text-xs border border-emerald-200 dark:border-emerald-800">
              <CheckCircle2 className="w-4 h-4" />
              Sách đã có trong kho Ebook
            </div>
          ) : isDownloading && onCancelDownload ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled
                className="flex-1 min-h-[46px] py-3 px-4 rounded-xl font-bold text-sm flex items-center justify-center gap-2 bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-200 cursor-not-allowed"
              >
                <Loader2 className="w-4 h-4 animate-spin" />
                {isSavingFile ? 'Đang lưu tệp...' : 'Đang tải xuống...'}
              </button>
              <button
                type="button"
                onClick={() => onCancelDownload(item)}
                className="min-h-[46px] shrink-0 px-4 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold text-sm cursor-pointer dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300"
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
                  ? 'bg-slate-300 dark:bg-slate-700 text-slate-500 cursor-not-allowed'
                  : 'bg-[#10B981] hover:bg-[#059669] text-white'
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
                  Tải về kho Ebook {item.fileSizeLabel ? `(${item.format.toUpperCase()} · ${item.fileSizeLabel})` : `(${item.format.toUpperCase()})`}
                </>
              )}
            </button>
          )}
          {onDismiss && !isDownloaded && !isDownloading && (
            <button
              type="button"
              onClick={() => {
                onDismiss(item);
                onClose();
              }}
              className="w-full py-2 px-3 rounded-xl text-xs font-medium text-slate-500 hover:text-slate-700 hover:bg-slate-200/60 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-800 flex items-center justify-center gap-1.5 transition cursor-pointer"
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
