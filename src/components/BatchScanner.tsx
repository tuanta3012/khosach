import { log } from '../utils/logger';
import React, { useState, useRef, useEffect } from 'react';
import {
  Camera,
  UploadCloud,
  Sparkles,
  Trash2,
  AlertTriangle,
  CheckCircle2,
  Layers,
  Loader2,
  RefreshCw,
  Square,
  Key,
} from 'lucide-react';
import { BookRecord, DraftBookItem } from '../types';
import { flagDuplicateDrafts } from '../utils/fuzzyMatcher';
import {
  scanImages,
  enrichBook,
  getEffectiveGeminiKeys,
  ensureGeminiAccessAvailable,
  refreshServerGeminiStatus,
  isKeyInCooldown,
} from '../services/geminiService';
import { useToast } from '../context/ToastContext';
import { ImageCropModal } from './ImageCropModal';
import { registerBackButtonHandler } from '../services/backButtonService';
import { useKeepScreenAwake } from '../hooks/useKeepScreenAwake';

interface BatchScannerProps {
  existingBooks: BookRecord[];
  categories: string[];
  onSaveToLibrary: (books: BookRecord[]) => Promise<{ addedCount: number; skippedCount: number }>;
  onSwitchToTable: () => void;
  onOpenSettingsKey?: () => void;
}

/**
 * Tự động nén ảnh trên Client Canvas trước khi gửi AI OCR
 * Giúp giải phóng RAM di động (APK) và tăng tốc độ xử lý
 */
function compressImage(file: File, maxWidth = 1200, maxHeight = 1200, quality = 0.85): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let width = img.width;
        let height = img.height;

        if (width > maxWidth || height > maxHeight) {
          if (width > height) {
            height = Math.round((height * maxWidth) / width);
            width = maxWidth;
          } else {
            width = Math.round((width * maxHeight) / height);
            height = maxHeight;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', quality));
        } else {
          resolve((e.target?.result as string) || '');
        }
      };
      img.onerror = () => resolve((e.target?.result as string) || '');
      img.src = (e.target?.result as string) || '';
    };
    reader.onerror = () => resolve('');
    reader.readAsDataURL(file);
  });
}

const CHUNK_SIZE = 6; // scanImages kiểm soát micro-batch và concurrency bên trong
const MAX_RETRIES_PER_CHUNK = 3; // Thử lại tối đa 3 lần cho mỗi lô bị lỗi

export const BatchScanner: React.FC<BatchScannerProps> = ({
  existingBooks,
  categories,
  onSaveToLibrary,
  onSwitchToTable,
  onOpenSettingsKey,
}) => {
  const { showToast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const stopScanRef = useRef(false);

  const [isScanning, setIsScanning] = useState(false);
  useKeepScreenAwake(isScanning);
  const [scanProgress, setScanProgress] = useState({
    currentChunk: 0,
    totalChunks: 0,
    processedImages: 0,
    totalImages: 0,
    booksFound: 0,
    statusMessage: '',
  });

  // Trạng thái kiểm tra Gemini API Key
  const [keyStatus, setKeyStatus] = useState<{
    hasError: boolean;
    type: 'EMPTY' | 'INVALID' | 'COOLDOWN';
    message: string;
  }>({
    hasError: false,
    type: 'EMPTY',
    message: '',
  });

  // Modal cảnh báo yêu cầu khai báo Key hoặc thay Key mới khi bấm Chụp ảnh / Thư viện
  const [keyAlertModal, setKeyAlertModal] = useState<{
    isOpen: boolean;
    type: 'EMPTY' | 'ERROR';
    title: string;
    message: string;
  }>({
    isOpen: false,
    type: 'EMPTY',
    title: '',
    message: '',
  });

  // Phím Back Android đóng hộp thoại cảnh báo API Key
  useEffect(() => {
    if (!keyAlertModal.isOpen) return;
    return registerBackButtonHandler(() => {
      setKeyAlertModal((prev) => ({ ...prev, isOpen: false }));
      return true;
    });
  }, [keyAlertModal.isOpen]);

  const checkKeyCondition = (showToastIfError = false): boolean => {
    const keys = getEffectiveGeminiKeys();
    if (keys.length === 0) {
      const status = {
        hasError: true,
        type: 'EMPTY' as const,
        message: 'Chưa khai báo Gemini API Key.',
      };
      setKeyStatus(status);
      if (showToastIfError) {
        showToast('Chưa khai báo Gemini API Key.', 'warning');
      }
      return false;
    }

    const allInCooldown = keys.every((k) => isKeyInCooldown(k));
    if (allInCooldown) {
      const status = {
        hasError: true,
        type: 'COOLDOWN' as const,
        message: 'Key lỗi. Chờ hoặc thay key mới.',
      };
      setKeyStatus(status);
      if (showToastIfError) {
        showToast('Key lỗi. Chờ hoặc thay key mới.', 'warning');
      }
      return false;
    }

    setKeyStatus({ hasError: false, type: 'EMPTY', message: '' });
    return true;
  };

  const showMissingKeyPrompt = () => {
    setKeyStatus({
      hasError: true,
      type: 'EMPTY',
      message: 'Chưa có Gemini API Key.',
    });
    setKeyAlertModal({
      isOpen: true,
      type: 'EMPTY',
      title: 'Thiếu Gemini Key',
      message: 'Cần thêm API Key để tiếp tục.',
    });
    showToast('Chưa có Gemini API Key.', 'warning');
  };

  const showCooldownPrompt = () => {
    setKeyStatus({
      hasError: true,
      type: 'COOLDOWN',
      message: 'Key tạm thời bận.',
    });
    setKeyAlertModal({
      isOpen: true,
      type: 'ERROR',
      title: 'Key không khả dụng',
      message: 'Key gặp sự cố hoặc hết hạn ngạch.',
    });
    showToast('Key lỗi hoặc hết hạn.', 'warning');
  };

  const triggerWithKeyCheck = async (onReady: () => void) => {
    let keys = getEffectiveGeminiKeys();
    if (keys.length > 0) {
      if (keys.every((k) => isKeyInCooldown(k))) {
        showCooldownPrompt();
        return;
      }
      onReady();
      return;
    }

    await ensureGeminiAccessAvailable();
    keys = getEffectiveGeminiKeys();
    if (keys.length === 0) {
      showMissingKeyPrompt();
      return;
    }
    if (keys.every((k) => isKeyInCooldown(k))) {
      showCooldownPrompt();
      return;
    }
    onReady();
  };

  const handleTriggerCamera = () => {
    void triggerWithKeyCheck(() => cameraInputRef.current?.click());
  };

  const handleTriggerLibrary = () => {
    void triggerWithKeyCheck(() => fileInputRef.current?.click());
  };

  React.useEffect(() => {
    checkKeyCondition(false);
    void refreshServerGeminiStatus().then(() => checkKeyCondition(false));
    const onKeysUpdated = () => checkKeyCondition(false);
    window.addEventListener('gemini-keys-updated', onKeysUpdated);
    return () => {
      window.removeEventListener('gemini-keys-updated', onKeysUpdated);
    };
  }, []);

  // Hàng đợi lưu lại các ảnh bị lỗi chưa bóc tách xong để Resume / Retry
  const [failedImagesQueue, setFailedImagesQueue] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('batch_scanner_failed_queue');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  // Bảng sách đã trích xuất & kiểm trùng (Tự động nạp từ bộ nhớ tạm và tái đánh giá trùng lặp)
  const [draftItems, setDraftItems] = useState<DraftBookItem[]>(() => {
    try {
      const saved = localStorage.getItem('batch_scanner_drafts');
      const parsed = saved ? JSON.parse(saved) : [];
      return parsed.length > 0 ? flagDuplicateDrafts(parsed, existingBooks) : [];
    } catch {
      return [];
    }
  });

  const [isSaving, setIsSaving] = useState(false);
  const [enrichingId, setEnrichingId] = useState<string | null>(null);

  // States cho tính năng Cắt ảnh (Crop) trước khi OCR
  const [cropModalOpen, setCropModalOpen] = useState(false);
  const [cropImageSrc, setCropImageSrc] = useState<string | null>(null);

  // Đồng bộ hóa trạng thái ra LocalStorage để tránh mất mát dữ liệu khi chuyển Tab
  React.useEffect(() => {
    localStorage.setItem('batch_scanner_drafts', JSON.stringify(draftItems));
  }, [draftItems]);

  React.useEffect(() => {
    localStorage.setItem('batch_scanner_failed_queue', JSON.stringify(failedImagesQueue));
  }, [failedImagesQueue]);

  /**
   * Hàm cốt lõi: Xử lý danh sách ảnh nén theo từng Lô (Chunk),
   * có Tự Động Thử Lại (Retry) khi gặp lỗi mạng/API timeout,
   * và Cập nhật kết quả nối tiếp ngay lập tức vào bảng chờ (Progressive Stream)
   */
  const processImageArrayChunked = async (validImages: string[]) => {
    if (validImages.length === 0) return;

    setIsScanning(true);
    stopScanRef.current = false;

    // Chia danh sách ảnh thành các Lô nhỏ (Mỗi lô 2 ảnh)
    const chunks: string[][] = [];
    for (let i = 0; i < validImages.length; i += CHUNK_SIZE) {
      chunks.push(validImages.slice(i, i + CHUNK_SIZE));
    }

    const totalImages = validImages.length;
    const totalChunks = chunks.length;
    let totalExtractedBooks = 0;
    let processedImagesCount = 0;
    const currentFailedImages: string[] = [];

    setScanProgress({
      currentChunk: 0,
      totalChunks,
      processedImages: 0,
      totalImages,
      booksFound: 0,
      statusMessage: `Bắt đầu xử lý ${totalImages} ảnh (${totalChunks} lô)...`,
    });

    let chunkIdx = 0;
    for (; chunkIdx < chunks.length; chunkIdx += 1) {
      if (stopScanRef.current) break;

      const chunk = chunks[chunkIdx];
      let retryImages = chunk;
      const rawFound: any[] = [];

      setScanProgress((prev) => ({
        ...prev,
        currentChunk: chunkIdx + 1,
        processedImages: processedImagesCount,
        statusMessage: `Đang trích xuất lô ${chunkIdx + 1}/${totalChunks} (Ảnh ${processedImagesCount + 1}-${processedImagesCount + chunk.length}/${totalImages})...`,
      }));

      for (let attempt = 1; attempt <= MAX_RETRIES_PER_CHUNK && retryImages.length > 0; attempt += 1) {
        if (stopScanRef.current) break;
        if (attempt > 1) {
          setScanProgress((prev) => ({
            ...prev,
            statusMessage: `Đang thử lại ${retryImages.length} ảnh thất bại ở lô ${chunkIdx + 1} (${attempt}/${MAX_RETRIES_PER_CHUNK})...`,
          }));
          await new Promise((resolve) => setTimeout(resolve, 1200 * attempt));
        }

        try {
          const result = await scanImages(retryImages, existingBooks, {
            categories,
            stopSignal: stopScanRef,
          });
          rawFound.push(...(Array.isArray(result.books) ? result.books : []));
          if (result.success) retryImages = [];
          else if (result.failedImages?.length) retryImages = result.failedImages;
        } catch (err) {
          log.warn(`Lô ${chunkIdx + 1} lần thử ${attempt} thất bại:`, err);
        }
      }

      if (rawFound.length > 0) {
        const newDrafts: DraftBookItem[] = rawFound.map((item: any, idx: number) => ({
          tempId: `draft_${Date.now()}_${chunkIdx}_${idx}_${Math.random().toString(36).substring(2, 5)}`,
          title: (item.title || 'Sách chưa đặt tên').trim(),
          author: (item.author || 'Khuyết danh').trim(),
          publisher: (item.publisher || '').trim(),
          category: (item.category || 'Chung').trim(),
          enriched: false,
        }));
        totalExtractedBooks += newDrafts.length;
        setDraftItems((prev) => flagDuplicateDrafts([...prev, ...newDrafts], existingBooks));
      }

      if (retryImages.length > 0) currentFailedImages.push(...retryImages);
      processedImagesCount += chunk.length;
      setScanProgress((prev) => ({
        ...prev,
        processedImages: processedImagesCount,
        booksFound: totalExtractedBooks,
      }));
    }

    if (stopScanRef.current) currentFailedImages.push(...chunks.slice(chunkIdx).flat());

    if (currentFailedImages.length > 0) {
      setFailedImagesQueue((prev) => [...prev, ...currentFailedImages]);
      const keys = getEffectiveGeminiKeys();
      if (keys.length === 0) {
        setKeyStatus({
          hasError: true,
          type: 'EMPTY',
          message: 'Chưa khai báo Gemini API Key.',
        });
      } else if (keys.every((k) => isKeyInCooldown(k))) {
        setKeyStatus({
          hasError: true,
          type: 'COOLDOWN',
          message: 'Key lỗi. Chờ hoặc thay key mới.',
        });
      }
    }

    setIsScanning(false);
  };

  // Xử lý khi Chụp Ảnh bằng Camera: Mở Modal cho phép Cắt ảnh (Crop) đúng phần muốn OCR
  const handleCameraCapture = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    const file = files[0];
    e.target.value = ''; // Reset input để có thể chụp tiếp

    try {
      // Nén ảnh sơ bộ kích thước chuẩn (1600x1600) để hiển thị crop mượt mà, sắc nét
      const compressed = await compressImage(file, 1600, 1600, 0.9);
      if (compressed) {
        setCropImageSrc(compressed);
        setCropModalOpen(true);
      }
    } catch (err) {
      log.error('Lỗi khi đọc ảnh camera:', err);
    }
  };

  // Xử lý khi Chọn Ảnh từ Thư Viện
  const handleLibraryUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    const fileList = Array.from(files);
    e.target.value = ''; // Reset input để có thể chọn tiếp

    // Nếu chọn đúng 1 ảnh -> Mở Modal Cắt ảnh (Crop) để tối ưu vùng OCR
    if (fileList.length === 1) {
      try {
        const compressed = await compressImage(fileList[0], 1600, 1600, 0.9);
        if (compressed) {
          setCropImageSrc(compressed);
          setCropModalOpen(true);
          return;
        }
      } catch (err) {
        log.error('Lỗi khi đọc ảnh:', err);
      }
    }

    // Nếu chọn nhiều ảnh cùng lúc (2 ảnh trở lên) -> Chạy trực tiếp bóc tách hàng loạt
    setIsScanning(true);
    setScanProgress((prev) => ({
      ...prev,
      statusMessage: `Đang nén ${fileList.length} ảnh...`,
    }));

    try {
      const compressedImages = await Promise.all(fileList.map((file) => compressImage(file)));
      const validImages = compressedImages.filter((img) => img.length > 0);

      if (validImages.length === 0) {
        setIsScanning(false);
        return;
      }

      await processImageArrayChunked(validImages);
    } catch (err: any) {
      log.error('Lỗi khi nén hoặc nhận diện ảnh:', err);
      setIsScanning(false);
    }
  };

  // Xác nhận cắt ảnh và tiến hành OCR
  const handleConfirmCrop = async (croppedSrc: string) => {
    setCropModalOpen(false);
    setCropImageSrc(null);
    if (!croppedSrc) return;
    await processImageArrayChunked([croppedSrc]);
  };

  // Bỏ qua cắt ảnh, dùng toàn bộ ảnh gốc để OCR
  const handleSkipCrop = async (originalSrc: string) => {
    setCropModalOpen(false);
    setCropImageSrc(null);
    if (!originalSrc) return;
    await processImageArrayChunked([originalSrc]);
  };

  // Hủy crop ảnh
  const handleCancelCrop = () => {
    setCropModalOpen(false);
    setCropImageSrc(null);
  };

  // THỬ LẠI CÁC ẢNH BỊ LỖI (RESUME)
  const handleRetryFailedImages = async () => {
    await triggerWithKeyCheck(async () => {
      if (failedImagesQueue.length === 0) return;
      const imagesToRetry = [...failedImagesQueue];
      setFailedImagesQueue([]); // Clear queue trước khi chạy lại
      await processImageArrayChunked(imagesToRetry);
    });
  };

  // NÚT DỪNG QUÉT CỦA NGƯỜI DÙNG
  const handleStopScan = () => {
    stopScanRef.current = true;
    setScanProgress((prev) => ({
      ...prev,
      statusMessage: 'Đang dừng bóc tách...',
    }));
  };

  // Cập nhật giá trị một dòng trong Bảng chờ
  const handleUpdateDraft = (draftId: string, updates: Partial<DraftBookItem>) => {
    setDraftItems((prev) => {
      const updated = prev.map((item) => {
        if (item.tempId !== draftId) return item;
        return { ...item, ...updates };
      });
      return flagDuplicateDrafts(updated, existingBooks);
    });
  };

  // Làm giàu dữ liệu bằng AI cho 1 cuốn
  const handleEnrichDraft = async (draftId: string) => {
    const draft = draftItems.find((d) => d.tempId === draftId);
    if (!draft || !draft.title) return;

    setEnrichingId(draftId);
    try {
      const data = await enrichBook(draft.title, draft.author, draft.publisher, categories);
      const enriched = data?.enriched;

      if (!data?.success || !enriched) {
        showToast(
          data?.error
            ? `AI chưa làm giàu được: ${data.error}`
            : 'Chưa thể làm giàu thông tin bằng AI lúc này.',
          'warning'
        );
        return;
      }

      handleUpdateDraft(draftId, {
        title: enriched.title || draft.title,
        author: enriched.author || draft.author,
        publisher: enriched.publisher || draft.publisher,
        category: enriched.category || draft.category,
        enriched: true,
      });
    } catch (err: any) {
      log.error('Lỗi tra cứu enrich:', err);
      showToast(
        err?.message
          ? `Lỗi làm giàu AI: ${err.message}`
          : 'Chưa thể làm giàu thông tin bằng AI lúc này.',
        'warning'
      );
    } finally {
      setEnrichingId(null);
    }
  };

  // Xóa 1 dòng khỏi bảng chờ
  const handleRemoveDraft = (draftId: string) => {
    setDraftItems((prev) => prev.filter((d) => d.tempId !== draftId));
  };

  // Chỉ lưu các cuốn sách mới (chưa trùng) vào kho chính
  const handleSaveAllDrafts = async () => {
    const newDrafts = draftItems.filter((d) => !d.isDuplicate);
    if (newDrafts.length === 0) return;
    setIsSaving(true);

    try {
      const now = Date.now();
      const booksToSave: BookRecord[] = newDrafts.map((draft, idx) => {
        return {
          id: `book_${now}_${idx}_${Math.random().toString(36).substring(2, 5)}`,
          title: draft.title,
          author: draft.author || 'Khuyết danh',
          publisher: draft.publisher || '',
          category: draft.category || 'Chung',
          created_at: now,
          updated_at: now,
          is_ai_normalized: false,
        };
      });

      const result = await onSaveToLibrary(booksToSave);
      if (result.addedCount !== booksToSave.length) {
        throw new Error(`Chỉ lưu được ${result.addedCount} trên ${booksToSave.length} sách.`);
      }

      localStorage.setItem('batch_scanner_drafts', '[]');
      setDraftItems([]);
      onSwitchToTable();
    } catch (err: any) {
      log.error('Lỗi khi lưu sách:', err);
      showToast(`Không thể lưu danh sách đã quét: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const progressPercent =
    scanProgress.totalImages > 0
      ? Math.round((scanProgress.processedImages / scanProgress.totalImages) * 100)
      : 0;

  return (
    <div className="space-y-3">
      {/* 1. Nút Chụp Ảnh / Thư Viện */}
      <div className="bg-surface rounded-2xl border border-line p-3.5 sm:p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h2 className="text-sm sm:text-base font-black text-ink flex items-center gap-2.5 min-w-0">
            <span className="p-1.5 bg-accent-soft text-accent rounded-xl relative inline-flex items-center justify-center">
              <Camera className="w-4 h-4" />
              <span className="absolute -top-1.5 -right-1.5 bg-amber-400 text-slate-950 text-[6.5px] font-black px-0.5 rounded leading-tight shadow-xs">
                AI
              </span>
            </span>
            <span className="whitespace-nowrap">Thêm sách bằng ảnh</span>
          </h2>

          <div className="grid grid-cols-2 gap-2 w-full sm:w-auto">
            {/* Input Camera */}
            <input
              type="file"
              ref={cameraInputRef}
              accept="image/*"
              capture="environment"
              onChange={handleCameraCapture}
              className="hidden"
            />
            {/* Input Thư viện */}
            <input
              type="file"
              ref={fileInputRef}
              accept="image/*"
              multiple
              onChange={handleLibraryUpload}
              className="hidden"
            />

            <button
              onClick={handleTriggerCamera}
              disabled={isScanning}
              className="min-h-[42px] flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 whitespace-nowrap bg-[#EA580C] hover:bg-[#c2410c] active:scale-95 text-white text-xs font-bold rounded-xl shadow-xs transition disabled:opacity-50 cursor-pointer"
            >
              <Camera className="w-4 h-4" />
              <span>Chụp Ảnh</span>
            </button>

            <button
              onClick={handleTriggerLibrary}
              disabled={isScanning}
              className="min-h-[42px] flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-2 whitespace-nowrap bg-accent-2 hover:bg-accent-2-hover active:scale-95 text-white text-xs font-bold rounded-xl shadow-xs transition disabled:opacity-50 cursor-pointer"
            >
              <UploadCloud className="w-4 h-4" />
              <span>Thư Viện</span>
            </button>
          </div>
        </div>

        {/* Cảnh báo Gemini API Key rỗng hoặc lỗi */}
        {keyStatus.hasError && (
          <div className="mt-3 p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 rounded-xl flex items-center justify-between gap-2.5 animate-in fade-in duration-150">
            <div className="flex items-center gap-2 text-amber-950 dark:text-amber-200 text-xs font-bold min-w-0 flex-1">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="truncate">{keyStatus.message}</span>
            </div>
            {onOpenSettingsKey && (
              <button
                type="button"
                onClick={onOpenSettingsKey}
                className="min-h-[34px] flex items-center gap-1.5 px-3 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink rounded-lg text-xs font-bold transition active:scale-95 shrink-0 cursor-pointer"
              >
                <Key className="w-3.5 h-3.5" />
                <span>{keyStatus.type === 'EMPTY' ? 'Thêm Key' : 'Đổi Key'}</span>
              </button>
            )}
          </div>
        )}

        {/* Thanh Tiến Trình Bóc Tách Theo Lô */}
        {isScanning && (
          <div className="mt-3 p-3 bg-accent-soft/70 border border-accent/25 rounded-xl space-y-2">
            <div className="flex items-center justify-between text-xs font-bold text-ink">
              <div className="flex items-center gap-1.5 truncate">
                <Loader2 className="w-4 h-4 animate-spin text-accent shrink-0" />
                <span className="truncate">{scanProgress.statusMessage}</span>
              </div>
              <button
                type="button"
                onClick={handleStopScan}
                className="ml-2 px-2.5 py-1 bg-surface hover:bg-rose-100 text-ink hover:text-rose-700 border border-line rounded-lg text-[11px] font-bold shrink-0 transition flex items-center gap-1 active:scale-95 cursor-pointer"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>Dừng</span>
              </button>
            </div>

            {/* Thanh Progress */}
            <div className="w-full bg-surface-muted rounded-full h-2 overflow-hidden">
              <div
                className="bg-accent h-full rounded-full transition-all duration-300"
                style={{ width: `${progressPercent}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-[10.5px] font-semibold text-ink-muted tabular-nums">
              <span>Đã xong: {scanProgress.processedImages}/{scanProgress.totalImages} ({progressPercent}%)</span>
              <span className="font-bold text-ink">Tìm thấy: {scanProgress.booksFound} cuốn</span>
            </div>
          </div>
        )}

        {/* Thẻ Cảnh báo & Nút THỬ LẠI các ảnh bị lỗi */}
        {!isScanning && failedImagesQueue.length > 0 && (
          <div className="mt-3 p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 rounded-xl flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-amber-950 dark:text-amber-200 text-xs font-bold">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>{failedImagesQueue.length} ảnh chưa hoàn tất</span>
            </div>
            <button
              type="button"
              onClick={handleRetryFailedImages}
              className="min-h-[34px] flex items-center gap-1 px-3 py-1.5 bg-[#EA580C] hover:bg-[#c2410c] text-white rounded-lg text-xs font-bold transition active:scale-95 shrink-0 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Thử lại ({failedImagesQueue.length})</span>
            </button>
          </div>
        )}
      </div>

      {/* 2. Danh sách đã quét & Kiểm trùng tự động */}
      <div className="bg-surface rounded-2xl border border-line p-3.5 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5 pb-2.5 border-b border-line">
          <div className="flex items-center gap-2">
            <span className="p-1.5 bg-accent-2-soft text-accent-2 rounded-xl">
              <Layers className="w-4 h-4" />
            </span>
            <h3 className="text-sm font-black text-ink">
              Danh sách đã quét ({draftItems.length})
            </h3>
          </div>

          <div className="flex items-center gap-2">
            {draftItems.length > 0 && (
              <button
                onClick={() => setDraftItems([])}
                className="min-h-[38px] px-2.5 py-1 text-xs font-bold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg transition cursor-pointer"
              >
                Xóa hết
              </button>
            )}

            <button
              onClick={handleSaveAllDrafts}
              disabled={draftItems.filter((d) => !d.isDuplicate).length === 0 || isSaving}
              className="min-h-[38px] flex items-center justify-center gap-1.5 px-3.5 py-2 bg-accent-2 hover:bg-accent-2-hover text-white text-xs font-bold rounded-xl shadow-xs transition disabled:opacity-40 cursor-pointer"
            >
              {isSaving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              <span>Lưu vào kho ({draftItems.filter((d) => !d.isDuplicate).length})</span>
            </button>
          </div>
        </div>

        {/* Bảng sách trích xuất */}
        {draftItems.length > 0 ? (
          <div className="mt-3 overflow-x-auto border border-line rounded-xl">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-surface-muted text-ink-muted font-extrabold border-b border-line uppercase tracking-wider text-[11px]">
                  <th className="py-2 px-2 text-center w-7">#</th>
                  <th className="py-2 px-3">Tên Sách</th>
                  <th className="py-2 px-3">Tác Giả</th>
                  <th className="py-2 px-3">Thể Loại</th>
                  <th className="py-2 px-3">NXB</th>
                  <th className="py-2 px-2">Trạng Thái</th>
                  <th className="py-2 px-2 text-right w-14">Xóa</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {draftItems.map((draft, idx) => (
                  <tr
                    key={draft.tempId}
                    className={`transition ${
                      draft.isDuplicate
                        ? 'bg-surface-muted/50 text-ink-subtle'
                        : 'bg-accent-soft/45 hover:bg-accent-soft/75 text-ink'
                    }`}
                  >
                    <td className="py-1.5 px-2 text-center font-mono text-ink-muted font-bold text-[11px]">
                      {idx + 1}
                    </td>

                    {/* Tên sách */}
                    <td className="py-1.5 px-2 min-w-[170px]">
                      <input
                        type="text"
                        name="nomatch_batch_title"
                        autoComplete="new-password"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        data-lpignore="true"
                        data-1p-ignore="true"
                        data-form-type="other"
                        value={draft.title}
                        onChange={(e) => handleUpdateDraft(draft.tempId, { title: e.target.value })}
                        className="w-full px-2 py-1.5 border border-line rounded-lg font-bold focus:outline-none focus:border-accent transition text-xs bg-surface text-ink"
                      />
                    </td>

                    {/* Tác giả */}
                    <td className="py-1.5 px-2 min-w-[130px]">
                      <input
                        type="text"
                        name="nomatch_batch_author"
                        autoComplete="new-password"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        data-lpignore="true"
                        data-1p-ignore="true"
                        data-form-type="other"
                        value={draft.author}
                        onChange={(e) => handleUpdateDraft(draft.tempId, { author: e.target.value })}
                        className="w-full px-2 py-1.5 border border-line rounded-lg focus:outline-none focus:border-accent transition text-xs bg-surface text-ink"
                      />
                    </td>

                    {/* Thể loại */}
                    <td className="py-1.5 px-2 min-w-[110px]">
                      <input
                        type="text"
                        name="nomatch_batch_category"
                        autoComplete="new-password"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        data-lpignore="true"
                        data-1p-ignore="true"
                        data-form-type="other"
                        list="cat-suggestions"
                        value={draft.category || 'Chung'}
                        onChange={(e) => handleUpdateDraft(draft.tempId, { category: e.target.value })}
                        className="w-full px-2 py-1.5 border border-line rounded-lg focus:outline-none focus:border-accent transition text-xs bg-surface text-ink"
                      />
                      <datalist id="cat-suggestions">
                        {categories.map((c) => (
                          <option key={c} value={c} />
                        ))}
                      </datalist>
                    </td>

                    {/* NXB */}
                    <td className="py-1.5 px-2 min-w-[100px]">
                      <input
                        type="text"
                        name="nomatch_batch_publisher"
                        autoComplete="new-password"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        data-lpignore="true"
                        data-1p-ignore="true"
                        data-form-type="other"
                        value={draft.publisher || ''}
                        onChange={(e) => handleUpdateDraft(draft.tempId, { publisher: e.target.value })}
                        className="w-full px-2 py-1.5 border border-line rounded-lg focus:outline-none focus:border-accent transition text-xs bg-surface text-ink"
                        placeholder="NXB..."
                      />
                    </td>

                    {/* Trạng thái kiểm trùng */}
                    <td className="py-1.5 px-2 whitespace-nowrap">
                      {draft.isDuplicate ? (
                        <div
                          className="inline-flex items-center gap-1 text-ink-muted bg-surface-muted px-2 py-0.5 rounded-md text-[10px] font-bold border border-line"
                          title={`Trùng với: "${draft.duplicateMatchTitle}"`}
                        >
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>Trùng kho</span>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1 text-accent bg-accent-soft px-2 py-0.5 rounded-md text-[10px] font-bold border border-accent/25">
                          <CheckCircle2 className="w-3 h-3 shrink-0" />
                          <span>Sách mới</span>
                        </div>
                      )}
                    </td>

                    {/* Thao tác */}
                    <td className="py-1.5 px-2 text-right">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          onClick={() => handleEnrichDraft(draft.tempId)}
                          disabled={enrichingId === draft.tempId}
                          title="Làm giàu dữ liệu AI"
                          className="p-1.5 text-accent hover:bg-accent-soft rounded-lg transition disabled:opacity-40 cursor-pointer"
                        >
                          {enrichingId === draft.tempId ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Sparkles className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          onClick={() => handleRemoveDraft(draft.tempId)}
                          title="Xóa"
                          className="p-1.5 text-ink-subtle hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg transition cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="mt-3 p-5 text-center bg-surface-muted/40 border border-dashed border-line rounded-xl">
            <p className="text-xs font-bold text-ink-subtle">
              Chụp hoặc chọn ảnh để tự động nhận diện sách.
            </p>
          </div>
        )}
      </div>

      {/* Modal Cắt ảnh (Crop) trước khi OCR */}
      <ImageCropModal
        isOpen={cropModalOpen}
        imageSrc={cropImageSrc || ''}
        onConfirmCrop={handleConfirmCrop}
        onSkipCrop={handleSkipCrop}
        onCancel={handleCancelCrop}
      />

      {/* Modal Yêu cầu Khai báo Key hoặc Thay Key Mới */}
      {keyAlertModal.isOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
          onClick={() => setKeyAlertModal((prev) => ({ ...prev, isOpen: false }))}
        >
          <div
            className="bg-surface rounded-2xl max-w-xs w-full p-4.5 shadow-2xl border border-line text-center space-y-3.5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-11 h-11 mx-auto rounded-2xl bg-accent-soft text-accent flex items-center justify-center">
              {keyAlertModal.type === 'EMPTY' ? (
                <Key className="w-5.5 h-5.5" />
              ) : (
                <AlertTriangle className="w-5.5 h-5.5 text-amber-600 dark:text-amber-400" />
              )}
            </div>

            <div className="space-y-1">
              <h3 className="text-sm font-extrabold text-ink">
                {keyAlertModal.title}
              </h3>
              <p className="text-xs text-ink-muted font-medium">
                {keyAlertModal.message}
              </p>
            </div>

            <div className="flex items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setKeyAlertModal((prev) => ({ ...prev, isOpen: false }))}
                className="min-h-[40px] px-3 py-2 bg-surface-muted hover:opacity-90 text-ink-muted text-xs font-bold rounded-xl transition cursor-pointer flex-1"
              >
                Đóng
              </button>
              {onOpenSettingsKey && (
                <button
                  type="button"
                  onClick={() => {
                    setKeyAlertModal((prev) => ({ ...prev, isOpen: false }));
                    onOpenSettingsKey();
                  }}
                  className="min-h-[40px] px-3 py-2 bg-accent hover:bg-accent-hover text-accent-ink text-xs font-bold rounded-xl shadow-xs transition active:scale-95 cursor-pointer flex-1 flex items-center justify-center gap-1.5"
                >
                  <Key className="w-3.5 h-3.5" />
                  <span>{keyAlertModal.type === 'EMPTY' ? 'Thêm Key' : 'Đổi Key'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
