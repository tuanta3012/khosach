import { log } from '../utils/logger';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  X,
  Sparkles,
  Loader2,
  AlertTriangle,
  RefreshCw,
  Save,
  Pencil,
  FileText,
} from 'lucide-react';
import { BookRecord } from '../types';
import { useToast } from '../context/ToastContext';
import { checkDuplicateBook, stringSimilarity } from '../utils/fuzzyMatcher';
import { enrichBook } from '../services/geminiService';
import {
  getMetadataDisplayValue,
  isMetadataNotFound,
  METADATA_NOT_FOUND,
} from '../utils/metadataSentinel';
import { BookCover } from './BookCover';
import { findBookCoverCandidatesFull } from '../services/bookCoverService';

interface AddEditBookModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (book: BookRecord) => Promise<void>;
  initialBook?: BookRecord | null;
  categories: string[];
  books?: BookRecord[];
  ebookFilePaths?: string[];
  ebookFormats?: Array<'epub' | 'pdf'>;
  hasPaper?: boolean;
  hasEbook?: boolean;
  onOpenEbook?: (filePath: string) => void;
}

function detectEbookFormatFromPath(filePath: string): 'epub' | 'pdf' | null {
  const clean = filePath.split(/[?#]/, 1)[0].trim().toLowerCase();
  if (clean.endsWith('.pdf')) return 'pdf';
  if (clean.endsWith('.epub')) return 'epub';
  return null;
}

function getEbookActionLabel(format: 'epub' | 'pdf' | null): string {
  if (format === 'pdf') return 'Mở PDF';
  if (format === 'epub') return 'Mở EPUB';
  return 'Mở Ebook';
}

interface BookDraftState {
  title: string;
  author: string;
  category: string;
  publisher: string;
  summary: string;
  coverUrl: string;
  isAiNormalized: boolean;
  isEditMode: boolean;
}

function buildInitialBookDraft(book?: BookRecord | null): BookDraftState {
  if (book) {
    return {
      title: book.title || '',
      author: book.author || '',
      category: isMetadataNotFound(book.category) ? '' : book.category || 'Văn học',
      publisher: getMetadataDisplayValue(book.publisher),
      summary: getMetadataDisplayValue(book.summary),
      coverUrl: getMetadataDisplayValue(book.cover_url),
      isAiNormalized: Boolean(book.is_ai_normalized),
      isEditMode: false,
    };
  }
  return {
    title: '',
    author: '',
    category: 'Văn học',
    publisher: '',
    summary: '',
    coverUrl: '',
    isAiNormalized: false,
    isEditMode: true,
  };
}

export const AddEditBookModal: React.FC<AddEditBookModalProps> = ({
  isOpen,
  onClose,
  onSave,
  initialBook,
  categories,
  books = [],
  ebookFilePaths = [],
  ebookFormats = [],
  hasPaper = false,
  hasEbook = false,
  onOpenEbook,
}) => {
  const { showToast } = useToast();
  const initialDraft = buildInitialBookDraft(initialBook);
  const [title, setTitle] = useState(initialDraft.title);
  const [author, setAuthor] = useState(initialDraft.author);
  const [category, setCategory] = useState(initialDraft.category);
  const [publisher, setPublisher] = useState(initialDraft.publisher);
  const [summary, setSummary] = useState(initialDraft.summary);
  const [coverUrl, setCoverUrl] = useState(initialDraft.coverUrl);
  const [isAiNormalized, setIsAiNormalized] = useState(initialDraft.isAiNormalized);
  const [isEditMode, setIsEditMode] = useState(initialDraft.isEditMode);
  const [isSearchingCovers, setIsSearchingCovers] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isEnriching, setIsEnriching] = useState(false);
  const [showEbookPathsDialog, setShowEbookPathsDialog] = useState(false);
  const [syncedBook, setSyncedBook] = useState<BookRecord | null | undefined>(initialBook);
  const [syncedOpen, setSyncedOpen] = useState<boolean>(isOpen);
  const enrichRequestIdRef = useRef(0);

  if (syncedBook !== initialBook || syncedOpen !== isOpen) {
    setSyncedBook(initialBook);
    setSyncedOpen(isOpen);
    const nextDraft = buildInitialBookDraft(initialBook);
    setTitle(nextDraft.title);
    setAuthor(nextDraft.author);
    setCategory(nextDraft.category);
    setPublisher(nextDraft.publisher);
    setSummary(nextDraft.summary);
    setCoverUrl(nextDraft.coverUrl);
    setIsAiNormalized(nextDraft.isAiNormalized);
    setIsEditMode(nextDraft.isEditMode);
    setIsEnriching(false);
    setIsSearchingCovers(false);
    setShowEbookPathsDialog(false);
  }

  const duplicateMatch = useMemo(() => {
    if (!isEditMode || !title.trim() || !books || books.length === 0) return null;
    const existingOther = initialBook
      ? books.filter((b) => b.id !== initialBook.id)
      : books;
    const result = checkDuplicateBook({ title }, existingOther);
    if (!result.isDuplicate || !result.matchedBook) return null;

    if (author.trim() && result.matchedBook.author) {
      const authorSim = stringSimilarity(author, result.matchedBook.author);
      if (authorSim < 0.6) {
        return null;
      }
    }

    return result;
  }, [isEditMode, title, author, books, initialBook]);

  useEffect(() => {
    enrichRequestIdRef.current += 1;
  }, [initialBook, isOpen]);

  useEffect(() => {
    return () => {
      enrichRequestIdRef.current += 1;
    };
  }, []);

  const hasUnsavedChanges = useMemo(() => {
    if (!initialBook) return true;
    return (
      title.trim() !== (initialBook.title || '').trim() ||
      author.trim() !== (initialBook.author || '').trim() ||
      category.trim() !== (isMetadataNotFound(initialBook.category) ? '' : initialBook.category || 'Văn học').trim() ||
      publisher.trim() !== getMetadataDisplayValue(initialBook.publisher) ||
      summary.trim() !== getMetadataDisplayValue(initialBook.summary) ||
      coverUrl.trim() !== getMetadataDisplayValue(initialBook.cover_url) ||
      isAiNormalized !== Boolean(initialBook.is_ai_normalized)
    );
  }, [initialBook, title, author, category, publisher, summary, coverUrl, isAiNormalized]);

  const summaryWordCount = useMemo(() => {
    const clean = summary.trim();
    return clean ? clean.split(/\s+/).length : 0;
  }, [summary]);

  if (!isOpen) return null;

  const handleRefreshCover = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      showToast('Vui lòng nhập tên sách để tìm ảnh bìa!', 'warning');
      return;
    }

    setIsSearchingCovers(true);
    try {
      const candidates = await findBookCoverCandidatesFull(
        cleanTitle,
        author.trim(),
        publisher.trim()
      );
      if (candidates.length > 0) {
        let nextIdx = 0;
        if (coverUrl && coverUrl !== 'NONE') {
          const curIdx = candidates.findIndex((c) => c.coverUrl === coverUrl);
          if (curIdx >= 0 && curIdx + 1 < candidates.length) {
            nextIdx = curIdx + 1;
          }
        }
        setCoverUrl(candidates[nextIdx].coverUrl);
        showToast(`Đã cập nhật ảnh bìa (${nextIdx + 1}/${candidates.length})`, 'success');
      } else {
        setCoverUrl('NONE');
        showToast('Không tìm thấy ảnh bìa trực tuyến cho cuốn này.', 'info');
      }
    } catch {
      showToast('Chưa thể tìm ảnh bìa lúc này.', 'warning');
    } finally {
      setIsSearchingCovers(false);
    }
  };

  const handleEnrichFullBookAI = async () => {
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      showToast('Vui lòng nhập tên sách để hiệu chỉnh AI!', 'warning');
      return;
    }

    const reqId = ++enrichRequestIdRef.current;
    const cleanAuthor = author.trim();
    const cleanPublisher = publisher.trim();
    const snapshotCoverUrl = coverUrl;

    setIsEnriching(true);
    setIsSearchingCovers(true);

    const coverPromise = findBookCoverCandidatesFull(
      cleanTitle,
      cleanAuthor,
      cleanPublisher
    ).catch(() => []);

    let hasEnrichedData = false;
    let fallbackCoverUrl = '';

    try {
      const cleanCategory = category.trim();
      const cleanSummary = summary.trim();
      const data = await enrichBook(cleanTitle, cleanAuthor, cleanPublisher, categories, {
        summary: cleanSummary && cleanSummary.toUpperCase() !== 'NONE' ? cleanSummary : '',
        category: cleanCategory && cleanCategory.toUpperCase() !== 'NONE' ? cleanCategory : '',
      });
      if (reqId !== enrichRequestIdRef.current) return;

      const enriched = data?.enriched;
      hasEnrichedData = Boolean(
        data?.success &&
          enriched &&
          (enriched.title ||
            enriched.author ||
            enriched.category ||
            enriched.publisher ||
            enriched.summary ||
            enriched.cover_url)
      );

      if (hasEnrichedData && enriched) {
        const isValidVal = (v?: string) => Boolean(v && v.trim() && v.trim().toUpperCase() !== 'NONE');
        if (isValidVal(enriched.title)) setTitle(enriched.title!);
        if (isValidVal(enriched.author)) setAuthor(enriched.author!);
        if (
          isValidVal(enriched.category) &&
          (enriched.category!.trim().toLocaleLowerCase() !== 'chung' ||
            !cleanCategory ||
            cleanCategory.toLocaleLowerCase() === 'chung' ||
            cleanCategory.toUpperCase() === 'NONE')
        ) {
          setCategory(enriched.category!);
        }
        if (isValidVal(enriched.publisher)) setPublisher(enriched.publisher!);
        if (isValidVal(enriched.summary)) setSummary(enriched.summary!);
        if (enriched.cover_url) fallbackCoverUrl = enriched.cover_url;
        setIsAiNormalized(true);
        showToast('AI đã hiệu chỉnh thông tin & tóm tắt sách!', 'success');
      } else {
        showToast(
          data?.error
            ? `Chưa thể hiệu chỉnh AI: ${data.error}`
            : 'Chưa thể hiệu chỉnh tự động lúc này. Vui lòng kiểm tra Gemini API Key hoặc kết nối mạng.',
          'warning'
        );
      }
    } catch (err: any) {
      if (reqId !== enrichRequestIdRef.current) return;
      log.warn('Lỗi hiệu chỉnh AI 1 cuốn:', err);
      showToast(
        err?.message
          ? `Chưa thể hiệu chỉnh AI: ${err.message}`
          : 'Chưa thể hiệu chỉnh tự động lúc này.',
        'warning'
      );
    } finally {
      if (reqId === enrichRequestIdRef.current) {
        setIsEnriching(false);
      }
    }

    try {
      const covers = await coverPromise;
      if (reqId !== enrichRequestIdRef.current) return;

      if (covers.length > 0) {
        setCoverUrl((prev) =>
          prev === snapshotCoverUrl || !prev || prev === 'NONE'
            ? covers[0].coverUrl
            : prev
        );
      } else if (fallbackCoverUrl) {
        setCoverUrl((prev) => (!prev || prev === 'NONE' ? fallbackCoverUrl : prev));
      } else if (hasEnrichedData) {
        setCoverUrl((prev) => (!prev ? 'NONE' : prev));
      }
    } finally {
      if (reqId === enrichRequestIdRef.current) {
        setIsSearchingCovers(false);
      }
    }
  };

  const handlePersistBook = async () => {
    if (!title.trim()) {
      showToast('Vui lòng nhập Tên sách!', 'warning');
      return;
    }

    setIsSaving(true);
    try {
      const now = Date.now();
      const cleanCover = coverUrl.trim() || (isMetadataNotFound(initialBook?.cover_url) ? METADATA_NOT_FOUND : '');
      const cleanSummary = summary.trim();
      const bookToSave: BookRecord = {
        id: initialBook?.id || `book_${now}_${Math.random().toString(36).substring(2, 8)}`,
        title: title.trim(),
        author: author.trim() || 'Chưa rõ',
        category: category.trim() ||
          (isMetadataNotFound(initialBook?.category) ? METADATA_NOT_FOUND : 'Chung'),
        publisher: publisher.trim() ||
          (isMetadataNotFound(initialBook?.publisher) ? METADATA_NOT_FOUND : ''),
        ...(cleanSummary
          ? { summary: cleanSummary }
          : isMetadataNotFound(initialBook?.summary)
            ? { summary: METADATA_NOT_FOUND }
            : {}),
        ...(cleanCover ? { cover_url: cleanCover } : {}),
        is_ai_normalized: isAiNormalized || Boolean(initialBook?.is_ai_normalized),
        created_at:
          initialBook?.created_at ||
          (() => {
            const match = initialBook?.id?.match(/^(?:book|imp)_(\d{12,15})(?:_|$)/);
            const num = match ? Number(match[1]) : 0;
            return num > 0 ? num : initialBook?.updated_at || now;
          })(),
        updated_at: now,
      };

      await onSave(bookToSave);
      onClose();
    } catch (err: any) {
      showToast(`Lỗi khi lưu sách: ${err.message}`, 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await handlePersistBook();
  };

  const handleCancelEdit = () => {
    if (initialBook) {
      const resetDraft = buildInitialBookDraft(initialBook);
      setTitle(resetDraft.title);
      setAuthor(resetDraft.author);
      setCategory(resetDraft.category);
      setPublisher(resetDraft.publisher);
      setSummary(resetDraft.summary);
      setCoverUrl(resetDraft.coverUrl);
      setIsAiNormalized(resetDraft.isAiNormalized);
      setIsEditMode(false);
    } else {
      onClose();
    }
  };

  const cleanAuthorDisplay =
    author.trim() && author.trim().toLowerCase() !== 'chưa rõ' ? author.trim() : '';
  const cleanCategoryDisplay = getMetadataDisplayValue(category) || 'Chung';
  const cleanPublisherDisplay = getMetadataDisplayValue(publisher);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        className="bg-surface rounded-3xl max-w-lg w-full shadow-2xl border border-line overflow-hidden flex flex-col max-h-[92vh] text-ink"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 sm:px-5 py-3 bg-header-bg text-header-ink border-b border-header-border flex items-center justify-between gap-2 shrink-0">
          <h3 className="text-sm sm:text-base font-extrabold text-header-ink leading-tight truncate min-w-0">
            {!initialBook
              ? 'Thêm sách mới'
              : isEditMode
              ? 'Chỉnh sửa thông tin'
              : 'Giới thiệu sách'}
          </h3>

          <div className="flex items-center gap-2 shrink-0">
            {initialBook && (
              <button
                type="button"
                onClick={() => setIsEditMode((prev) => !prev)}
                title={isEditMode ? 'Xem trang giới thiệu' : 'Chỉnh sửa thông tin'}
                aria-label={isEditMode ? 'Xem trang giới thiệu' : 'Chỉnh sửa thông tin'}
                className={`w-9 h-9 rounded-xl inline-flex items-center justify-center transition active:scale-95 cursor-pointer ${
                  isEditMode
                    ? 'bg-accent text-white shadow-xs'
                    : 'bg-surface-muted hover:bg-line/70 text-header-ink'
                }`}
              >
                <Pencil className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              onClick={handleEnrichFullBookAI}
              disabled={isEnriching || !title.trim()}
              title="AI hiệu chỉnh toàn bộ thông tin & tóm tắt sách"
              aria-label="AI hiệu chỉnh sách"
              className="inline-flex min-h-[36px] items-center gap-1.5 px-3 py-1.5 rounded-xl bg-accent-2-soft hover:opacity-90 active:scale-95 text-accent-2 border border-accent-2/30 text-[11px] font-extrabold shadow-2xs transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              {isEnriching ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-accent-2" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>AI</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="w-9 h-9 rounded-full inline-flex items-center justify-center text-header-muted hover:text-header-ink hover:bg-surface-muted transition cursor-pointer"
              aria-label="Đóng"
            >
              <X className="w-4.5 h-4.5" />
            </button>
          </div>
        </div>

        {/* Content Body */}
        {isEditMode ? (
          <form onSubmit={handleSubmit} className="p-4 sm:p-5 overflow-y-auto space-y-3.5 flex-1">
            {/* Edit Mode: Form boxes revealed only when editing or creating */}
            <div className="flex items-start gap-3.5">
              <div className="relative group shrink-0">
                <div className="w-24 h-36 sm:w-28 sm:h-40 rounded-xl overflow-hidden shadow-md ring-1 ring-black/10 dark:ring-white/10 bg-surface-muted">
                  <BookCover
                    coverUrl={coverUrl}
                    title={title || 'Sách'}
                    author={author}
                    category={category}
                    hasPaper={hasPaper}
                    hasEbook={hasEbook}
                    size="grid"
                    className="w-full h-full"
                  />
                </div>

                <button
                  type="button"
                  onClick={handleRefreshCover}
                  disabled={isSearchingCovers || !title.trim()}
                  title="Tìm ảnh bìa mới hoặc đổi ảnh bìa trực tuyến"
                  className="absolute bottom-1.5 right-1.5 w-8 h-8 rounded-full bg-slate-900/85 hover:bg-slate-900 text-white flex items-center justify-center shadow-md active:scale-90 transition cursor-pointer disabled:opacity-40"
                >
                  <RefreshCw
                    className={`w-4 h-4 ${isSearchingCovers ? 'animate-spin text-emerald-400' : 'text-white'}`}
                  />
                </button>
              </div>

              <div className="min-w-0 flex-1 space-y-2.5">
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Tên sách *"
                  className="w-full px-3 py-2 text-xs sm:text-sm font-bold text-ink placeholder:text-ink-subtle bg-surface-muted focus:bg-surface border border-line rounded-xl focus:ring-2 focus:ring-accent/25 focus:border-accent focus:outline-none transition"
                />

                <input
                  type="text"
                  value={author}
                  onChange={(e) => setAuthor(e.target.value)}
                  placeholder="Tác giả"
                  className="w-full px-3 py-2 text-xs font-semibold text-ink placeholder:text-ink-subtle bg-surface-muted focus:bg-surface border border-line rounded-xl focus:ring-2 focus:ring-accent/25 focus:border-accent focus:outline-none transition"
                />

                <input
                  type="text"
                  value={getMetadataDisplayValue(category)}
                  onChange={(e) => setCategory(e.target.value)}
                  placeholder="Thể loại"
                  list="category-suggestions"
                  className="w-full px-3 py-2 text-xs font-semibold text-ink placeholder:text-ink-subtle bg-surface-muted focus:bg-surface border border-line rounded-xl focus:ring-2 focus:ring-accent/25 focus:border-accent focus:outline-none transition"
                />
                <datalist id="category-suggestions">
                  {categories.map((cat) => (
                    <option key={cat} value={cat} />
                  ))}
                </datalist>

                <input
                  type="text"
                  value={getMetadataDisplayValue(publisher)}
                  onChange={(e) => setPublisher(e.target.value)}
                  placeholder="Nhà xuất bản"
                  className="w-full px-3 py-2 text-xs font-semibold text-ink placeholder:text-ink-subtle bg-surface-muted focus:bg-surface border border-line rounded-xl focus:ring-2 focus:ring-accent/25 focus:border-accent focus:outline-none transition"
                />
              </div>
            </div>

            <input
              type="text"
              value={getMetadataDisplayValue(coverUrl)}
              onChange={(e) => setCoverUrl(e.target.value)}
              placeholder="URL ảnh bìa sách (https://...)"
              className="w-full px-3 py-2 text-xs font-medium text-ink placeholder:text-ink-subtle bg-surface-muted focus:bg-surface border border-line rounded-xl focus:ring-2 focus:ring-accent/25 focus:border-accent focus:outline-none transition"
            />

            {duplicateMatch && duplicateMatch.matchedBook && (
              <div className="p-2.5 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 rounded-xl flex items-center gap-2 text-xs text-amber-900 dark:text-amber-200 animate-in fade-in">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="truncate">
                  Đã có trong kho: <strong>"{duplicateMatch.matchedBook.title}"</strong> ({duplicateMatch.score}%)
                </span>
              </div>
            )}

            <div className="space-y-1">
              <textarea
                rows={6}
                value={getMetadataDisplayValue(summary)}
                onChange={(e) => setSummary(e.target.value)}
                placeholder="Nhập nội dung giới thiệu cuốn sách cho bạn đọc (tối đa 100 từ hoặc bấm nút AI ở trên)..."
                className="w-full px-3.5 py-2.5 text-xs sm:text-sm font-normal text-ink placeholder:text-ink-subtle bg-surface-muted border border-line rounded-2xl focus:bg-surface focus:ring-2 focus:ring-accent/25 focus:border-accent focus:outline-none transition resize-y leading-relaxed"
              />
              {summaryWordCount > 0 && (
                <div
                  className={`text-[11px] text-right font-medium ${
                    summaryWordCount > 100 ? 'text-rose-600 dark:text-rose-400 font-bold' : 'text-ink-subtle'
                  }`}
                >
                  {summaryWordCount}/100 từ{summaryWordCount > 100 ? ' (vượt quá 100 từ)' : ''}
                </div>
              )}
            </div>

            <div className="pt-2.5 flex items-center justify-end gap-2.5 border-t border-line shrink-0">
              <button
                type="button"
                onClick={handleCancelEdit}
                disabled={isSaving}
                className="min-h-[40px] px-4 py-2 text-xs sm:text-sm font-bold text-ink-muted hover:text-ink hover:bg-surface-muted rounded-xl transition cursor-pointer"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={isSaving}
                className="min-h-[40px] px-5 py-2 text-xs sm:text-sm font-bold text-white bg-accent hover:bg-accent-hover active:scale-95 rounded-xl shadow-xs transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                {isSaving ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Đang lưu...</span>
                  </>
                ) : (
                  <>
                    <Save className="w-3.5 h-3.5" />
                    <span>{initialBook ? 'Lưu thay đổi' : 'Thêm sách'}</span>
                  </>
                )}
              </button>
            </div>
          </form>
        ) : (
          /* View Mode: Editorial Book Introduction Page (cover left, info right, summary below) */
          <div className="flex flex-col flex-1 overflow-hidden">
            <div className="px-4 sm:px-6 py-5 sm:py-6 overflow-y-auto flex-1 space-y-5">
              {/* Hero Book Showcase: Cover Left + Info Right */}
              <div className="flex flex-row items-start gap-4 sm:gap-6">
                <div className="w-[44%] max-w-[176px] sm:w-44 aspect-[3/4] shrink-0 rounded-xl overflow-hidden shadow-[0_16px_34px_-10px_rgba(36,28,22,0.34)] dark:shadow-[0_16px_34px_-10px_rgba(0,0,0,0.65)] ring-1 ring-black/10 dark:ring-white/10 bg-surface-muted">
                  <BookCover
                    coverUrl={coverUrl}
                    title={title || 'Sách'}
                    author={author}
                    category={category}
                    hasPaper={hasPaper}
                    hasEbook={hasEbook}
                    size="grid"
                    className="w-full h-full"
                  />
                </div>

                <div className="min-w-0 flex-1 text-left pt-0.5 space-y-2.5">
                  <h2 className="font-editorial text-lg sm:text-2xl font-semibold text-ink leading-snug tracking-tight break-words">
                    {title}
                  </h2>

                  {cleanAuthorDisplay && (
                    <p className="text-sm sm:text-base font-semibold text-ink-muted leading-snug break-words">
                      {cleanAuthorDisplay}
                    </p>
                  )}

                  <div className="pt-0.5 space-y-1 text-xs sm:text-[13px] font-medium text-ink-subtle leading-relaxed">
                    <div className="break-words">{cleanCategoryDisplay}</div>
                    {cleanPublisherDisplay && (
                      <div className="break-words text-ink-subtle/90">{cleanPublisherDisplay}</div>
                    )}
                  </div>
                </div>
              </div>

              <div className="border-t border-line" />

              {/* Unboxed Editorial Book Summary */}
              <div>
                {summary.trim() ? (
                  <p className="font-editorial text-[15px] sm:text-[15.5px] leading-[1.8] text-ink/90 whitespace-pre-line text-left">
                    {summary.trim()}
                  </p>
                ) : (
                  <p className="py-2 text-sm text-ink-subtle italic text-left">
                    Cuốn sách này chưa có lời giới thiệu nội dung.
                  </p>
                )}
              </div>
            </div>

            {/* Clean Footer */}
            {hasUnsavedChanges ? (
              <div className="px-5 py-3 bg-surface-muted/70 border-t border-line flex items-center justify-end gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isSaving}
                  className="min-h-[40px] px-4 py-2 text-xs sm:text-sm font-bold text-ink-muted hover:text-ink hover:bg-surface-muted rounded-xl transition cursor-pointer"
                >
                  Đóng
                </button>
                <button
                  type="button"
                  onClick={handlePersistBook}
                  disabled={isSaving}
                  className="min-h-[40px] px-5 py-2 text-xs sm:text-sm font-bold text-white bg-accent hover:bg-accent-hover active:scale-95 rounded-xl shadow-xs transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                >
                  {isSaving ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Đang lưu...</span>
                    </>
                  ) : (
                    <>
                      <Save className="w-3.5 h-3.5" />
                      <span>Lưu thay đổi</span>
                    </>
                  )}
                </button>
              </div>
            ) : (
              <div className="px-5 py-3 border-t border-line flex items-center justify-between shrink-0">
                {initialBook && (hasEbook || ebookFilePaths.length > 0) ? (() => {
                  const detectedFormats = new Set<'epub' | 'pdf'>();
                  ebookFilePaths.forEach((fp, idx) => {
                    const fmt = detectEbookFormatFromPath(fp) || ebookFormats[idx] || null;
                    if (fmt) detectedFormats.add(fmt);
                  });
                  if (detectedFormats.size === 0) {
                    ebookFormats.forEach((fmt) => {
                      if (fmt === 'epub' || fmt === 'pdf') detectedFormats.add(fmt);
                    });
                  }
                  const singleFormat = detectedFormats.size === 1 ? Array.from(detectedFormats)[0] : null;
                  const ebookButtonLabel = getEbookActionLabel(singleFormat);
                  return (
                    <button
                      type="button"
                      data-ebook-path={ebookFilePaths[0]}
                      data-ebook-paths={JSON.stringify(ebookFilePaths)}
                      title={ebookFilePaths.join('\n')}
                      aria-label={ebookButtonLabel}
                      onClick={() => {
                        if (ebookFilePaths.length === 1 && onOpenEbook) {
                          onOpenEbook(ebookFilePaths[0]);
                        } else {
                          setShowEbookPathsDialog(true);
                        }
                      }}
                      className="min-h-[42px] px-4 py-2 text-xs sm:text-sm font-bold text-white bg-accent-2 hover:bg-accent-2-hover active:scale-[0.98] rounded-xl transition cursor-pointer flex items-center gap-1.5 shadow-2xs"
                    >
                      <FileText className="w-4 h-4" />
                      {ebookButtonLabel}
                    </button>
                  );
                })() : <span />}
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[42px] px-5 py-2 text-xs sm:text-sm font-bold text-ink-muted hover:text-ink hover:bg-surface-muted rounded-xl transition cursor-pointer"
                >
                  Đóng
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      {showEbookPathsDialog && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-950/60"
          role="presentation"
          onClick={(event) => {
            event.stopPropagation();
            setShowEbookPathsDialog(false);
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="ebook-paths-title"
            className="w-full max-w-md max-h-[75vh] overflow-hidden rounded-2xl bg-surface border border-line text-ink shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
              <div>
                <h3 id="ebook-paths-title" className="text-sm font-bold text-ink">Đường dẫn ebook</h3>
                <p className="mt-0.5 text-xs text-ink-muted">{title}</p>
              </div>
              <button
                type="button"
                onClick={() => setShowEbookPathsDialog(false)}
                aria-label="Đóng đường dẫn ebook"
                className="rounded-lg p-2 text-ink-muted hover:bg-surface-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </header>
            <div className="max-h-[55vh] space-y-2 overflow-y-auto p-4">
              {ebookFilePaths.length > 0 ? ebookFilePaths.map((filePath, idx) => {
                const rowFormat = detectEbookFormatFromPath(filePath) || ebookFormats[idx] || null;
                return (
                  <button
                    key={filePath}
                    type="button"
                    onClick={() => {
                      setShowEbookPathsDialog(false);
                      onOpenEbook?.(filePath);
                    }}
                    className="flex w-full items-center gap-3 rounded-lg bg-surface-muted p-2.5 text-left text-xs text-ink hover:bg-accent-2-soft"
                  >
                    <span className="min-w-0 flex-1 break-all font-mono">{filePath}</span>
                    <span className="shrink-0 font-sans font-bold text-accent-2">
                      {getEbookActionLabel(rowFormat)}
                    </span>
                  </button>
                );
              }) : (
                <p className="text-sm text-ink-muted">
                  Chưa có đường dẫn ebook đã lưu. Hãy đối chiếu lại thư mục trong Cài đặt.
                </p>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
