import { log } from '../utils/logger';
import React, { useState, useRef, useEffect } from 'react';
import { 
  X, Upload, FileSpreadsheet, Download, 
  Loader2, RefreshCw, AlertTriangle,
  Trash2, Edit3, Check, CheckSquare, Square,
  Cloud, Plus, ExternalLink, CheckCircle2
} from 'lucide-react';
import { BookRecord } from '../types';
import { useToast } from '../context/ToastContext';
import type {
  ImportScanResult, 
  ImportedBookItem,
  StagingBadgeType
} from '../utils/smartImporter';
import { getAccessToken, googleSignIn } from '../services/googleAuthService';
import { 
  fetchUserSpreadsheetsFromDrive,
  deleteDriveSpreadsheet, 
  SpreadsheetInfo,
  checkSpreadsheetStatusOnDrive,
  removeKnownSpreadsheet,
  getKnownSpreadsheets
} from '../services/driveSyncService';
import {
  getCategoryDisplayValue,
  getMetadataDisplayValue,
  isMetadataNotFound,
  METADATA_NOT_FOUND,
} from '../utils/metadataSentinel';
import { useKeepScreenAwake } from '../hooks/useKeepScreenAwake';

interface DataSyncModalProps {
  isOpen: boolean;
  onClose: () => void;
  books: BookRecord[];
  onImportBooks: (
    importedBooks: BookRecord[],
    replace: boolean
  ) => Promise<{ addedCount: number; skippedCount: number }>;
  userEmail?: string;
  appMode?: 'offline' | 'online';
  onSyncDriveNow?: () => Promise<void>;
  isSyncingDrive?: boolean;
  spreadsheetInfo?: SpreadsheetInfo | null;
  onSelectSpreadsheet?: (sheet: SpreadsheetInfo | null) => Promise<void>;
  onUnlinkWorkspace?: () => Promise<void>;
  canUnlinkWorkspace?: boolean;
  canManageDriveFiles?: boolean;
  onCreateSpreadsheet?: (customTitle: string) => Promise<SpreadsheetInfo>;
  onSignInGoogle?: () => Promise<void> | void;
}

export const DataSyncModal: React.FC<DataSyncModalProps> = ({
  isOpen,
  onClose,
  books,
  onImportBooks,
  userEmail,
  appMode = 'offline',
  onSyncDriveNow,
  isSyncingDrive = false,
  spreadsheetInfo,
  onSelectSpreadsheet,
  onUnlinkWorkspace,
  canUnlinkWorkspace = false,
  canManageDriveFiles = false,
  onCreateSpreadsheet,
  onSignInGoogle,
}) => {
  const { showToast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [isProcessing, setIsProcessing] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  useKeepScreenAwake(isOpen && (isProcessing || isSyncingDrive));
  const [isLoggingInGoogle, setIsLoggingInGoogle] = useState(false);
  const [showSheetSelector, setShowSheetSelector] = useState(false);
  const [showCreateInput, setShowCreateInput] = useState(false);
  const [showUnlinkConfirm, setShowUnlinkConfirm] = useState(false);
  const [lastSyncTime, setLastSyncTime] = useState<string>(() => {
    return localStorage.getItem('last_drive_sync_time') || '';
  });

  const handleDirectGoogleLogin = async () => {
    setIsLoggingInGoogle(true);
    try {
      if (onSignInGoogle) {
        await onSignInGoogle();
      } else {
        await googleSignIn();
      }
      showToast('Đăng nhập Google thành công! Đang đồng bộ...', 'success');
    } catch (err: any) {
      if (err?.code !== 'auth/popup-closed-by-user') {
        showToast('Đăng nhập Google không thành công. Vui lòng thử lại.', 'error');
      }
    } finally {
      setIsLoggingInGoogle(false);
    }
  };

  // States danh sách Google Sheet từ Drive (Nạp tức thì từ cache bộ nhớ máy)
  const [driveSheets, setDriveSheets] = useState<SpreadsheetInfo[]>(() => getKnownSpreadsheets());
  const [isLoadingSheets, setIsLoadingLoadingSheets] = useState(false);
  const [hasLoadedSheets, setHasLoadedSheets] = useState(false);
  const [newSheetTitle, setNewSheetTitle] = useState('Kho sach');
  const [isCreatingSheet, setIsCreatingSheet] = useState(false);
  const [deletingSheetId, setDeletingSheetId] = useState<string | null>(null);
  const [isUnlinkingWorkspace, setIsUnlinkingWorkspace] = useState(false);

  const [sheetPendingDelete, setSheetPendingDelete] = useState<SpreadsheetInfo | null>(null);

  // Trạng thái Bảng Nháp (Staging Area)
  const [scanResult, setScanResult] = useState<ImportScanResult | null>(null);
  const [stagingItems, setStagingItems] = useState<ImportedBookItem[]>([]);
  const [stagingFilter, setStagingFilter] = useState<'all' | 'new' | 'duplicate' | 'alert'>('all');
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<{ title: string; author: string; category: string; publisher: string }>({
    title: '',
    author: '',
    category: '',
    publisher: '',
  });

  // Tự động tải danh sách file Google Sheet khi mở modal
  useEffect(() => {
    if (isOpen && appMode === 'online' && !hasLoadedSheets) {
      handleLoadDriveSheets();
    }
  }, [isOpen, appMode]);

  // Khi mở modal, tự động kiểm tra tệp đang liên kết xem có còn tồn tại trên Drive không
  useEffect(() => {
    if (!isOpen || !spreadsheetInfo?.id || appMode !== 'online') return;

    let isCancelled = false;
    (async () => {
      try {
        const token = await getAccessToken();
        if (!token) return;
        const status = await checkSpreadsheetStatusOnDrive(token, spreadsheetInfo.id);
        if (isCancelled) return;
        if (status.trashed || status.error === 'FILE_NOT_FOUND') {
          showToast(`⚠️ File "${spreadsheetInfo.name}" đã bị xóa trên Google Drive. Đã hủy liên kết!`, 'warning');
          setLastSyncTime('');
          localStorage.removeItem('last_drive_sync_time');
          localStorage.removeItem('library_spreadsheet_info_v2');
          removeKnownSpreadsheet(spreadsheetInfo.id);
          if (onSelectSpreadsheet) {
            await onSelectSpreadsheet(null);
          }
        } else if (status.name && status.name !== spreadsheetInfo.name && onSelectSpreadsheet) {
          await onSelectSpreadsheet({ ...spreadsheetInfo, name: status.name });
        }
      } catch (err) {
        log.warn('[DataSyncModal] verify current sheet error:', err);
      }
    })();

    return () => {
      isCancelled = true;
    };
  }, [isOpen, spreadsheetInfo?.id, appMode]);

  // Đóng bảng nháp khi đóng modal (tự động xóa sạch danh sách nháp nếu thoát ra mà chưa lưu)
  const handleCloseModal = () => {
    setScanResult(null);
    setStagingItems([]);
    setShowSheetSelector(false);
    setSheetPendingDelete(null);
    onClose();
  };

  useEffect(() => {
    if (!isOpen) {
      setScanResult(null);
      setStagingItems([]);
      setShowSheetSelector(false);
      setSheetPendingDelete(null);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  // 1. Quét danh sách file Google Sheet từ Drive
  const handleLoadDriveSheets = async () => {
    setIsLoadingLoadingSheets(true);
    try {
      let token = await getAccessToken();
      if (!token) {
        const res = await googleSignIn().catch(() => null);
        token = res?.accessToken || null;
      }
      const sheets = await fetchUserSpreadsheetsFromDrive(token || '');
      setDriveSheets(sheets);
      setHasLoadedSheets(true);
    } catch (err: any) {
      showToast(`Lỗi quét file Drive: ${err.message || String(err)}`, 'error');
    } finally {
      setIsLoadingLoadingSheets(false);
    }
  };

  // 1b. Mở xác nhận xóa file trên Google Drive
  const handleDeleteDriveSheet = (sheet: SpreadsheetInfo) => {
    setSheetPendingDelete(sheet);
  };

  // 1c. Thực hiện xóa file sau khi người dùng xác nhận trong UI
  const executeDeleteSheet = async (sheet: SpreadsheetInfo) => {
    const isLinked = spreadsheetInfo?.id === sheet.id;
    setDeletingSheetId(sheet.id);
    try {
      const token = await getAccessToken();
      if (!token) {
        showToast('Vui lòng đăng nhập tài khoản Google để xóa file.', 'warning');
        return;
      }
      await deleteDriveSpreadsheet(token, sheet.id);
      setDriveSheets((prev) => prev.filter((s) => s.id !== sheet.id));
      if (isLinked && onSelectSpreadsheet) {
        await onSelectSpreadsheet(null);
        setLastSyncTime('');
        localStorage.removeItem('last_drive_sync_time');
      }
      showToast(`Đã xóa file "${sheet.name}" khỏi Google Drive thành công!`, 'success');
      setSheetPendingDelete(null);
    } catch (err: any) {
      showToast(`Lỗi xóa file: ${err.message || String(err)}`, 'error');
    } finally {
      setDeletingSheetId(null);
    }
  };



  // 2. Xử lý tải file Excel / CSV / PDF từ thiết bị
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsProcessing(true);
    setScanResult(null);
    try {
      const buffer = await file.arrayBuffer();
      const isPdf = file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf';
      const importer = await import('../utils/smartImporter');
      const result = isPdf
        ? await importer.importFromPdfBuffer(buffer, books)
        : await importer.importFromExcelBuffer(buffer, books, file.name);
      setScanResult(result);
      setStagingItems(result.items);
      if (result.isAiAssisted) {
        showToast('✨ Gemini AI đã đọc hiểu cấu trúc cột và cập nhật danh sách!', 'success');
      }
    } catch (err: any) {
      showToast(`Lỗi đọc file: ${err.message || String(err)}`, 'error');
    } finally {
      setIsProcessing(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleExportExcel = async () => {
    if (books.length === 0) {
      showToast('Không có dữ liệu sách để xuất file Excel!', 'warning');
      return;
    }
    setIsExporting(true);
    try {
      const { exportBooksToExcel } = await import('../utils/backupService');
      exportBooksToExcel(books);
    } catch (err) {
      showToast(`Lỗi xuất file Excel: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setIsExporting(false);
    }
  };

  // 3. Đồng bộ hai chiều với Google Drive
  const handleSyncNow = async () => {
    if (!onSyncDriveNow) return;
    if (!spreadsheetInfo || !spreadsheetInfo.id) {
      showToast('Chưa có file Google Sheet nào được liên kết. Vui lòng chọn hoặc tạo file trước!', 'warning');
      return;
    }
    setIsProcessing(true);
    try {
      // 1. Kiểm tra xác thực trạng thái thực tế của tệp trên Drive trước khi đồng bộ
      const token = await getAccessToken();
      if (token) {
        const status = await checkSpreadsheetStatusOnDrive(token, spreadsheetInfo.id);
        if (status.trashed || status.error === 'FILE_NOT_FOUND') {
          setLastSyncTime('');
          localStorage.removeItem('last_drive_sync_time');
          localStorage.removeItem('library_spreadsheet_info_v2');
          removeKnownSpreadsheet(spreadsheetInfo.id);
          if (onSelectSpreadsheet) {
            await onSelectSpreadsheet(null);
          }
          showToast(`⚠️ File "${spreadsheetInfo.name}" đã bị xóa trên Google Drive. Đã hủy liên kết!`, 'error');
          return;
        } else if (status.name && status.name !== spreadsheetInfo.name && onSelectSpreadsheet) {
          await onSelectSpreadsheet({ ...spreadsheetInfo, name: status.name });
        }
      }

      await onSyncDriveNow();
      const timeStr = new Date().toLocaleTimeString('vi-VN') + ' ' + new Date().toLocaleDateString('vi-VN');
      setLastSyncTime(timeStr);
      localStorage.setItem('last_drive_sync_time', timeStr);
    } catch (err: any) {
      showToast(`Đồng bộ thất bại: ${err.message || String(err)}`, 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  // 4. Tạo file Google Sheet mới và tự động liên kết
  const handleCreateNewSheetForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = newSheetTitle.trim() || 'Kho Sách Cá Nhân';
    if (!onCreateSpreadsheet) return;
    setIsCreatingSheet(true);
    try {
      const newSheet = await onCreateSpreadsheet(cleanTitle);
      setNewSheetTitle('Kho Sách Cá Nhân');
      setShowCreateInput(false);
      setShowSheetSelector(false); // Quay lại trang đồng bộ chính ngay để người dùng thấy trạng thái liên kết
      setDriveSheets((prev) => [newSheet, ...prev.filter((s) => s.id !== newSheet.id)]);
      showToast(`Đã tạo và liên kết thành công kho sách: ${newSheet.name}`, 'success');
    } catch (err: any) {
      showToast(`Lỗi tạo file mới: ${err.message || String(err)}`, 'error');
    } finally {
      setIsCreatingSheet(false);
    }
  };

  // Xóa / Chọn item trong Bảng Nháp
  const handleToggleSelectItem = (tempId: string) => {
    setStagingItems(prev =>
      prev.map(item => (item.tempId === tempId ? { ...item, selected: !item.selected } : item))
    );
  };

  const handleToggleSelectAll = () => {
    const allSelected = filteredItems.every(i => i.selected);
    const targetTempIds = new Set(filteredItems.map(i => i.tempId));
    setStagingItems(prev =>
      prev.map(item => (targetTempIds.has(item.tempId) ? { ...item, selected: !allSelected } : item))
    );
  };

  const handleDeleteStagingItem = (tempId: string) => {
    setStagingItems(prev => prev.filter(item => item.tempId !== tempId));
  };

  const handleStartEdit = (item: ImportedBookItem) => {
    setEditingItemId(item.tempId);
    setEditForm({
      title: item.title,
      author: item.author,
      category: getMetadataDisplayValue(item.category),
      publisher: getMetadataDisplayValue(item.publisher),
    });
  };

  const handleSaveEdit = (tempId: string) => {
    setStagingItems(prev =>
      prev.map(item =>
        item.tempId === tempId
          ? {
              ...item,
              title: editForm.title.trim() || item.title,
              author: editForm.author.trim() || item.author,
              category: editForm.category.trim() ||
                (isMetadataNotFound(item.category) ? METADATA_NOT_FOUND : item.category),
              publisher: editForm.publisher.trim() ||
                (isMetadataNotFound(item.publisher) ? METADATA_NOT_FOUND : ''),
            }
          : item
      )
    );
    setEditingItemId(null);
  };

  const handleConfirmImport = async () => {
    const selectedItems = stagingItems.filter(i => i.selected);
    if (selectedItems.length === 0) {
      showToast('Vui lòng chọn ít nhất 1 cuốn sách để lưu!', 'warning');
      return;
    }

    setIsProcessing(true);
    try {
      const recordsToSave: BookRecord[] = selectedItems.map((item, idx) => ({
        id: item.bookId && !books.some(b => b.id === item.bookId) ? item.bookId : `imp_${Date.now()}_${idx}`,
        title: item.title,
        author: item.author,
        category: item.category,
        publisher: item.publisher,
        is_ai_normalized: item.is_ai_normalized || false,
        created_at: Date.now(),
        updated_at: Date.now(),
      }));

      const res = await onImportBooks(recordsToSave, false);
      showToast(`Thành công! Đã lưu ${res.addedCount} cuốn sách vào kho chính.`, 'success');
      setScanResult(null);
      setStagingItems([]);
      onClose();
    } catch (err: any) {
      showToast(`Lỗi lưu vào kho chính: ${err.message || String(err)}`, 'error');
    } finally {
      setIsProcessing(false);
    }
  };

  const filteredItems = stagingItems.filter(item => {
    if (stagingFilter === 'new') return item.badgeType === 'NEW';
    if (stagingFilter === 'duplicate') return item.badgeType === 'DUP';
    if (stagingFilter === 'alert') return item.badgeType === '!X' || item.badgeType === 'SUSPICIOUS';
    return true;
  });

  const selectedCount = stagingItems.filter(i => i.selected).length;
  const newCount = stagingItems.filter(i => i.badgeType === 'NEW').length;
  const duplicateCount = stagingItems.filter(i => i.badgeType === 'DUP').length;
  const alertCount = stagingItems.filter(i => i.badgeType === '!X' || i.badgeType === 'SUSPICIOUS').length;

  const renderBadge = (badgeType: StagingBadgeType, item: ImportedBookItem) => {
    switch (badgeType) {
      case '!X':
        return (
          <span 
            title={item.alertReason || 'Cảnh báo dữ liệu cần duyệt'}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black bg-rose-100 text-rose-800 border border-rose-300 shrink-0"
          >
            !X Cần duyệt
          </span>
        );
      case 'DUP':
        return (
          <span 
            title={item.alertReason || 'Trùng lặp với sách trong kho'}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300 shrink-0"
          >
            Trùng ({item.confidence || 80}%)
          </span>
        );
      case 'SUSPICIOUS':
        return (
          <span 
            title={item.alertReason || 'Nghi vấn tương đồng'}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-100 text-purple-800 border border-purple-300 shrink-0"
          >
            Gần giống
          </span>
        );
      case 'NEW':
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-teal-100 text-teal-800 border border-teal-300 shrink-0">
            Mới
          </span>
        );
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4">
      {/* Backdrop */}
      <div 
        className="absolute inset-0 bg-slate-900/60 backdrop-blur-xs transition-opacity"
        onClick={handleCloseModal}
      />

      <div className="relative w-full max-w-lg bg-surface rounded-3xl shadow-2xl border border-line overflow-hidden flex flex-col max-h-[85vh]">
        
        {/* --- HEADER --- */}
        <div className="px-4 py-2.5 bg-header-bg text-header-ink flex items-center justify-between shrink-0 border-b border-header-border">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-accent-2 text-white flex items-center justify-center shrink-0 shadow-sm">
              <Cloud className="w-4.5 h-4.5" />
            </div>
            <div>
              <div className="flex items-center gap-1.5">
                <h2 className="text-xs sm:text-sm font-extrabold text-header-ink leading-tight">
                  {showSheetSelector ? 'Chọn File' : 'Đồng bộ Drive'}
                </h2>
                <span className={`px-1.5 py-0.2 rounded text-[9px] font-black uppercase shrink-0 ${appMode === 'online' ? 'bg-accent-2-soft text-accent-2 border border-accent-2/30' : 'bg-amber-500/20 text-amber-600 dark:text-amber-300 border border-amber-500/30'}`}>
                  {appMode === 'online' ? 'Online' : 'Offline'}
                </span>
              </div>
              <p className="text-[10px] text-header-muted leading-tight truncate">
                {appMode === 'online' ? (userEmail || 'Online') : 'Bộ nhớ máy'}
              </p>
            </div>
          </div>
          <button
            onClick={handleCloseModal}
            className="p-2 min-h-[38px] min-w-[38px] flex items-center justify-center rounded-full text-header-muted hover:text-header-ink hover:bg-surface-muted/60 active:scale-95 transition cursor-pointer"
            aria-label="Đóng"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Content */}
        <div className="p-3 space-y-2.5 overflow-y-auto flex-1 bg-canvas">
          
          {scanResult ? (
            /* --- BẢNG NHÁP (STAGING AREA) VIEW --- */
            <div className="space-y-2.5 animate-in fade-in duration-200">
              {/* Thanh lọc loại sách trong bảng nháp */}
              <div className="bg-surface border border-line rounded-2xl p-2.5">
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 text-xs scrollbar-none">
                  <button
                    onClick={() => setStagingFilter('all')}
                    className={`min-h-[34px] px-2.5 py-1 rounded-lg font-bold transition shrink-0 cursor-pointer ${
                      stagingFilter === 'all'
                        ? 'bg-accent text-accent-ink'
                        : 'bg-surface-muted text-ink-muted hover:text-ink'
                    }`}
                  >
                    Tất cả ({stagingItems.length})
                  </button>
                  <button
                    onClick={() => setStagingFilter('new')}
                    className={`min-h-[34px] px-2.5 py-1 rounded-lg font-bold transition shrink-0 cursor-pointer ${
                      stagingFilter === 'new'
                        ? 'bg-accent-2 text-white'
                        : 'bg-surface-muted text-ink-muted hover:text-ink'
                    }`}
                  >
                    Sách mới ({newCount})
                  </button>
                  <button
                    onClick={() => setStagingFilter('duplicate')}
                    className={`min-h-[34px] px-2.5 py-1 rounded-lg font-bold transition shrink-0 cursor-pointer ${
                      stagingFilter === 'duplicate'
                        ? 'bg-amber-600 text-white'
                        : 'bg-surface-muted text-ink-muted hover:text-ink'
                    }`}
                  >
                    Sách trùng ({duplicateCount})
                  </button>
                  {alertCount > 0 && (
                    <button
                      onClick={() => setStagingFilter('alert')}
                      className={`min-h-[34px] px-2.5 py-1 rounded-lg font-bold transition shrink-0 cursor-pointer ${
                        stagingFilter === 'alert'
                          ? 'bg-rose-600 text-white'
                          : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300'
                      }`}
                    >
                      ! Cần duyệt ({alertCount})
                    </button>
                  )}
                </div>
              </div>

              {/* Items List */}
              <div className="space-y-1.5 max-h-[58vh] overflow-y-auto pr-0.5">
                <div className="flex items-center justify-between px-1.5 text-[10px] text-ink-subtle font-bold">
                  <button
                    onClick={handleToggleSelectAll}
                    className="flex items-center gap-1.5 hover:text-ink transition cursor-pointer"
                  >
                    {filteredItems.every(i => i.selected) ? (
                      <CheckSquare className="w-3.5 h-3.5 text-accent" />
                    ) : (
                      <Square className="w-3.5 h-3.5 text-ink-subtle" />
                    )}
                    <span>Chọn tất cả ({selectedCount})</span>
                  </button>
                  <span>Chạm để sửa</span>
                </div>

                {filteredItems.map(item => {
                  const isEditing = editingItemId === item.tempId;

                  if (isEditing) {
                    return (
                      <div key={item.tempId} className="bg-amber-50/50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-500/30 rounded-2xl p-2.5 space-y-2">
                        <input
                          type="text"
                          name="nomatch_sync_title"
                          autoComplete="new-password"
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          data-lpignore="true"
                          data-1p-ignore="true"
                          data-form-type="other"
                          value={editForm.title}
                          onChange={e => setEditForm({ ...editForm, title: e.target.value })}
                          placeholder="Tên sách"
                          className="w-full px-2 py-1.5 text-xs font-bold text-ink bg-surface border border-amber-300 dark:border-amber-500/40 rounded-xl focus:outline-none focus:ring-1 focus:ring-amber-500"
                        />
                        <div className="grid grid-cols-2 gap-2">
                          <input
                            type="text"
                            name="nomatch_sync_author"
                            autoComplete="new-password"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            data-lpignore="true"
                            data-1p-ignore="true"
                            data-form-type="other"
                            value={editForm.author}
                            onChange={e => setEditForm({ ...editForm, author: e.target.value })}
                            placeholder="Tác giả"
                            className="px-2 py-1.5 text-xs text-ink bg-surface border border-amber-300 dark:border-amber-500/40 rounded-xl focus:outline-none"
                          />
                          <input
                            type="text"
                            name="nomatch_sync_category"
                            autoComplete="new-password"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            data-lpignore="true"
                            data-1p-ignore="true"
                            data-form-type="other"
                            value={editForm.category}
                            onChange={e => setEditForm({ ...editForm, category: e.target.value })}
                            placeholder="Thể loại"
                            className="px-2 py-1.5 text-xs text-ink bg-surface border border-amber-300 dark:border-amber-500/40 rounded-xl focus:outline-none"
                          />
                        </div>
                        <div className="flex justify-end gap-1.5 pt-0.5">
                          <button
                            onClick={() => setEditingItemId(null)}
                            className="px-2.5 py-1 text-[10.5px] font-bold bg-surface-muted text-ink-muted rounded-lg hover:opacity-90 cursor-pointer"
                          >
                            Hủy
                          </button>
                          <button
                            onClick={() => handleSaveEdit(item.tempId)}
                            className="px-2.5 py-1 text-[10.5px] font-bold bg-[#EA580C] text-white rounded-lg hover:bg-[#c2410c] cursor-pointer"
                          >
                            Lưu
                          </button>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={item.tempId}
                      className={`p-2.5 rounded-xl border transition flex items-center justify-between gap-2 ${
                        item.selected
                          ? 'bg-surface border-line'
                          : 'bg-surface-muted/50 border-line opacity-60 hover:opacity-100'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <button
                          onClick={() => handleToggleSelectItem(item.tempId)}
                          className="shrink-0 cursor-pointer"
                        >
                          {item.selected ? (
                            <CheckSquare className="w-4 h-4 text-accent" />
                          ) : (
                            <Square className="w-4 h-4 text-ink-subtle" />
                          )}
                        </button>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-bold text-xs text-ink truncate">{item.title}</span>
                            {item.sheetName && (scanResult.sheetSummaries?.length || 0) > 1 && (
                              <span className="text-[9px] bg-accent-soft text-accent px-1.5 py-0.2 rounded font-semibold shrink-0">
                                {item.sheetName}
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-ink-subtle truncate">
                            {item.author || 'Chưa rõ'} • {getCategoryDisplayValue(item.category)}
                            {getMetadataDisplayValue(item.publisher)
                              ? ` • ${getMetadataDisplayValue(item.publisher)}`
                              : ''}
                            {item.bookId ? ` • #${item.bookId}` : ''}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {renderBadge(item.badgeType, item)}
                        <button
                          onClick={() => handleStartEdit(item)}
                          className="p-1.5 text-ink-subtle hover:text-amber-600 transition cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={() => handleDeleteStagingItem(item.tempId)}
                          className="p-1.5 text-ink-subtle hover:text-rose-600 transition cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : showSheetSelector ? (
            /* ===================================================================
               MÀN HÌNH SUB-POPUP: CHỌN FILE GOOGLE DRIVE
               =================================================================== */
            <div className="space-y-3 animate-in fade-in duration-200">
              
              {/* Nút Tạo kho sách mới trên Drive */}
              <div className="p-3 bg-surface border border-line rounded-2xl space-y-2.5">
                {showCreateInput ? (
                  <form onSubmit={handleCreateNewSheetForm} className="flex gap-2">
                    <input
                      type="text"
                      name="nomatch_new_sheet"
                      autoComplete="new-password"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      data-lpignore="true"
                      data-1p-ignore="true"
                      data-form-type="other"
                      value={newSheetTitle}
                      onChange={e => setNewSheetTitle(e.target.value)}
                      placeholder="Nhập tên kho sách..."
                      className="flex-1 min-h-[38px] px-3 py-1.5 text-xs bg-surface-muted/60 border border-line rounded-xl text-ink focus:outline-none focus:border-accent"
                    />
                    <button
                      type="submit"
                      disabled={isCreatingSheet || !newSheetTitle.trim()}
                      className="min-h-[38px] px-3.5 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink font-bold text-xs rounded-xl shadow-xs transition flex items-center gap-1 disabled:opacity-50 shrink-0 cursor-pointer"
                    >
                      {isCreatingSheet ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plus className="w-3 h-3" />}
                      <span>Tạo</span>
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowCreateInput(true)}
                    className="w-full min-h-[40px] py-2 bg-accent hover:bg-accent-hover text-accent-ink font-bold text-xs rounded-xl shadow-xs transition flex items-center justify-center gap-2 active:scale-95 cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    <span>Tạo kho sách mới trên Drive</span>
                  </button>
                )}
              </div>

              {/* Danh sách File Google Sheet khả dụng */}
              <div className="bg-surface border border-line rounded-2xl p-3 space-y-2.5">
                <div className="flex items-center justify-between border-b border-line pb-2">
                  <span className="text-xs font-black text-ink">
                    File khả dụng ({driveSheets.length}):
                  </span>
                  <button
                    type="button"
                    onClick={handleLoadDriveSheets}
                    disabled={isLoadingSheets}
                    className="text-[10.5px] font-bold text-accent-2 hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className={`w-2.5 h-2.5 ${isLoadingSheets ? 'animate-spin' : ''}`} />
                    <span>Làm mới</span>
                  </button>
                </div>

                {isLoadingSheets ? (
                  <div className="p-6 text-center text-xs text-ink-muted flex items-center justify-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin text-accent" />
                    <span>Đang duyệt tìm tệp...</span>
                  </div>
                ) : driveSheets.length > 0 ? (
                  <div className="space-y-1.5 max-h-48 overflow-y-auto pr-0.5">
                    {driveSheets.map(sheet => {
                      const isLinked = spreadsheetInfo?.id === sheet.id;
                      return (
                        <div
                          key={sheet.id}
                          className={`p-2.5 rounded-xl border flex items-center justify-between gap-3 text-xs transition ${
                            isLinked
                              ? 'bg-accent-2-soft/70 border-accent-2/35'
                              : 'bg-surface-muted/50 border-line hover:bg-surface-muted'
                          }`}
                        >
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <span className="p-1.5 bg-accent-soft text-accent rounded-lg">
                              <FileSpreadsheet className="w-3.5 h-3.5" />
                            </span>
                            <div className="min-w-0 flex-1">
                              <span className="font-bold text-ink block truncate text-xs">{sheet.name}</span>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {isLinked ? (
                              <span className="px-2 py-1 bg-accent-2 text-white text-[10px] font-bold rounded-lg shrink-0 flex items-center gap-1">
                                <Check className="w-3 h-3 stroke-[3]" />
                                <span>Liên kết</span>
                              </span>
                            ) : (
                              onSelectSpreadsheet && (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await onSelectSpreadsheet(sheet);
                                    setShowSheetSelector(false);
                                  }}
                                  className="px-2.5 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink font-bold text-[10.5px] rounded-lg transition shrink-0 cursor-pointer active:scale-95"
                                >
                                  Liên kết
                                </button>
                              )
                            )}

                            {canManageDriveFiles && (
                              <button
                                type="button"
                                onClick={() => handleDeleteDriveSheet(sheet)}
                                disabled={deletingSheetId === sheet.id}
                                title={`Xóa file "${sheet.name}" khỏi Google Drive`}
                                className="p-1.5 text-ink-subtle hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg transition active:scale-95 cursor-pointer disabled:opacity-50"
                              >
                                {deletingSheetId === sheet.id ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-600" />
                                ) : (
                                  <Trash2 className="w-3.5 h-3.5" />
                                )}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="p-4 text-center text-xs text-ink-subtle bg-surface-muted/50 rounded-xl border border-dashed border-line">
                    Chưa có tệp Google Sheet phù hợp. Hãy tạo mới một kho sách!
                  </div>
                )}
              </div>

              {/* Nút Quay lại */}
              <button
                type="button"
                onClick={() => {
                  setSheetPendingDelete(null);
                  setShowSheetSelector(false);
                }}
                className="w-full min-h-[40px] py-2 bg-surface-muted hover:opacity-90 text-ink-muted text-xs font-bold rounded-xl transition cursor-pointer"
              >
                Quay lại
              </button>
            </div>
          ) : (
            /* ===================================================================
               MÀN HÌNH CHÍNH
               =================================================================== */
            <div className="space-y-2.5 animate-in fade-in duration-200">
              
              {/* PHÂN KHU 1: ĐỒNG BỘ GOOGLE SHEET (Chỉ hiển thị khi Online) */}
              {appMode === 'online' ? (
                <div className="bg-surface border border-line rounded-2xl p-3 space-y-2.5">
                  
                  {/* Top Row: Icon + Sheet Name + Đồng bộ button */}
                  <div className="flex items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      <div className={`p-2 rounded-xl shrink-0 ${spreadsheetInfo ? 'bg-accent-2-soft border border-accent-2/30 text-accent-2' : 'bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 text-amber-700 dark:text-amber-300'}`}>
                        <FileSpreadsheet className="w-5 h-5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <span className="text-xs sm:text-sm font-black text-ink block leading-tight">
                          {spreadsheetInfo ? spreadsheetInfo.name : 'Chưa liên kết dữ liệu'}
                        </span>
                        {!spreadsheetInfo && (
                          <span className="text-[10px] sm:text-[11px] text-ink-muted block pt-0.5 font-medium leading-tight">
                            Kết nối Google Sheet để sao lưu &amp; đồng bộ
                          </span>
                        )}
                      </div>
                    </div>

                    {spreadsheetInfo && onSyncDriveNow && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={handleSyncNow}
                          disabled={isSyncingDrive || isProcessing}
                          className="min-h-[36px] px-3 py-1.5 bg-surface-muted hover:opacity-90 border border-line text-ink font-bold text-xs rounded-xl transition flex items-center gap-1 active:scale-95 cursor-pointer"
                        >
                          {isSyncingDrive || isProcessing ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="w-3.5 h-3.5 text-ink-muted" />
                          )}
                          <span>Đồng bộ</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Middle Row: Sync status & Last update timestamp */}
                  {spreadsheetInfo && (
                    <div className="flex items-center justify-between text-[11px] pt-0.5">
                      <div className="flex items-center gap-1 text-accent-2 font-bold">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        <span>Đồng bộ 2 chiều</span>
                      </div>

                      <span className="text-[10px] text-ink-subtle font-mono">
                        {lastSyncTime ? `Cập nhật: ${lastSyncTime}` : 'Đã kết nối'}
                      </span>
                    </div>
                  )}

                  {/* Bottom Row: Đổi file / Hủy liên kết buttons */}
                  <div className="pt-2 border-t border-line space-y-2">
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          handleLoadDriveSheets();
                          setShowSheetSelector(true);
                        }}
                        className="flex-1 min-h-[38px] py-1.5 bg-surface hover:bg-surface-muted border border-line text-ink-muted text-xs font-bold rounded-xl transition flex items-center justify-center gap-1.5 cursor-pointer active:scale-95"
                      >
                        <ExternalLink className="w-3.5 h-3.5 rotate-45" />
                        <span className="truncate">Tạo, đổi file liên kết</span>
                      </button>
                      {spreadsheetInfo && onSelectSpreadsheet && canUnlinkWorkspace && onUnlinkWorkspace && (
                        <button
                          type="button"
                          onClick={() => setShowUnlinkConfirm(true)}
                          className="flex-1 min-h-[38px] py-1.5 bg-surface hover:bg-rose-50 dark:hover:bg-rose-950/30 border border-rose-200 dark:border-rose-500/30 text-rose-600 dark:text-rose-400 text-xs font-bold rounded-xl transition flex items-center justify-center gap-1.5 cursor-pointer active:scale-95"
                        >
                          <RefreshCw className="w-3.5 h-3.5 rotate-45" />
                          <span>Hủy liên kết</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                /* THẺ ĐĂNG NHẬP GOOGLE TỐI GIẢN MOBILE FIRST */
                <div className="bg-surface border border-line rounded-2xl p-3 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <div className="w-8 h-8 rounded-xl bg-accent-soft border border-line flex items-center justify-center shrink-0">
                      <svg className="w-4 h-4" viewBox="0 0 24 24">
                        <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
                        <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
                        <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/>
                        <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/>
                      </svg>
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-xs font-bold text-ink leading-tight">
                        Đồng bộ Google Sheets
                      </h3>
                      <p className="text-[11px] text-ink-muted truncate">
                        Sao lưu và cập nhật trực tuyến
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={handleDirectGoogleLogin}
                    disabled={isLoggingInGoogle}
                    className="min-h-[38px] px-3.5 py-1.5 bg-accent hover:bg-accent-hover text-accent-ink font-bold text-xs rounded-xl transition active:scale-95 cursor-pointer disabled:opacity-60 shrink-0"
                  >
                    {isLoggingInGoogle ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      'Đăng nhập'
                    )}
                  </button>
                </div>
              )}

              {/* PHÂN KHU 2: NHẬP / XUẤT FILE TỪ THIẾT BỊ */}
              <div className="bg-surface border border-line rounded-2xl p-2 space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  {/* Nhập sách từ file */}
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".xlsx, .xls, .csv, .pdf"
                    onChange={handleFileUpload}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isProcessing}
                    className="h-10 px-2.5 bg-accent-2 hover:bg-accent-2-hover text-white text-xs font-bold rounded-xl transition flex items-center justify-center gap-1.5 active:scale-95 cursor-pointer disabled:opacity-80"
                  >
                    {isProcessing ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                        <span className="truncate">Đang xử lý...</span>
                      </>
                    ) : (
                      <>
                        <Upload className="w-3.5 h-3.5 shrink-0" />
                        <span className="truncate">Nhập từ file</span>
                      </>
                    )}
                  </button>

                  {/* Xuất file Excel */}
                  <button
                    type="button"
                    onClick={handleExportExcel}
                    disabled={isProcessing || isExporting}
                    className="h-10 px-2.5 bg-surface-muted hover:opacity-90 border border-line text-ink text-xs font-bold rounded-xl transition flex items-center justify-center gap-1.5 active:scale-95 cursor-pointer disabled:opacity-50"
                  >
                    {isExporting ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-ink-muted shrink-0" />
                        <span className="truncate">Đang xuất...</span>
                      </>
                    ) : (
                      <>
                        <Download className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                        <span className="truncate">Xuất Excel</span>
                      </>
                    )}
                  </button>
                </div>

              </div>

              {/* PHÂN KHU 3: STATUS BANNER GỌN GÀNG */}
              {appMode === 'online' && spreadsheetInfo && lastSyncTime && (
                <div className="py-2 px-3 bg-accent-2-soft border border-accent-2/30 rounded-xl flex items-center justify-between gap-1.5 text-xs text-ink font-bold animate-in fade-in duration-150">
                  <div className="flex items-center gap-1.5 min-w-0 flex-1 truncate">
                    <CheckCircle2 className="w-3.5 h-3.5 text-accent-2 shrink-0" />
                    <span className="truncate text-[11px]">Đã đồng bộ</span>
                  </div>
                  <span className="text-[10px] text-accent-2 font-mono font-medium shrink-0">
                    {lastSyncTime}
                  </span>
                </div>
              )}

            </div>
          )}

        </div>

        {/* Footer Actions */}
        <div className="p-3 bg-surface border-t border-line flex items-center justify-between gap-2.5 shrink-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {scanResult ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setScanResult(null);
                  setStagingItems([]);
                }}
                disabled={isProcessing}
                className="min-h-[40px] px-3.5 py-2.5 bg-surface-muted hover:opacity-90 text-ink-muted text-xs font-bold rounded-xl transition active:scale-95 cursor-pointer disabled:opacity-50 shrink-0"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={handleConfirmImport}
                disabled={isProcessing || selectedCount === 0}
                className="flex-1 min-h-[40px] py-2.5 px-4 bg-accent-2 hover:bg-accent-2-hover active:scale-95 text-white font-extrabold text-xs rounded-xl shadow-md transition flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                {isProcessing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Đang lưu...</span>
                  </>
                ) : (
                  <>
                    <Check className="w-4 h-4 stroke-[3]" />
                    <span>Lưu {selectedCount} cuốn</span>
                  </>
                )}
              </button>
            </>
          ) : (
            <div className="flex w-full justify-end">
              <button
                type="button"
                onClick={handleCloseModal}
                className="min-h-[38px] px-4 py-2 bg-surface-muted hover:opacity-90 text-ink-muted text-xs font-bold rounded-xl transition active:scale-95 cursor-pointer"
              >
                Đóng
              </button>
            </div>
          )}
        </div>
      </div>

      {/* POPUP XÁC NHẬN HỦY LIÊN KẾT GOOGLE SHEET */}
      {showUnlinkConfirm && (
        <div
          className="fixed inset-0 z-60 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
          onClick={() => setShowUnlinkConfirm(false)}
        >
          <div
            className="w-full max-w-xs bg-surface rounded-3xl shadow-2xl border border-line p-5 space-y-4 text-center transform animate-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-12 h-12 rounded-2xl bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-300 border border-amber-100 dark:border-amber-500/30 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>

            <div className="space-y-1">
              <h3 className="text-sm font-black text-ink">
                Hủy liên kết với file Sheet?
              </h3>
              <p className="text-xs text-ink-muted leading-normal">
                Tệp tin trên Google Drive vẫn được giữ an toàn tuyệt đối.
              </p>
            </div>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowUnlinkConfirm(false)}
                className="flex-1 min-h-[40px] py-2.5 bg-surface-muted hover:opacity-90 text-ink-muted text-xs font-bold rounded-xl transition active:scale-95 cursor-pointer"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={async () => {
                  setIsUnlinkingWorkspace(true);
                  try {
                    await onUnlinkWorkspace?.();
                    setShowUnlinkConfirm(false);
                    setLastSyncTime('');
                    localStorage.removeItem('last_drive_sync_time');
                  } catch (err: any) {
                    showToast(`Không thể hủy liên kết Workspace: ${err.message || String(err)}`, 'error');
                  } finally {
                    setIsUnlinkingWorkspace(false);
                  }
                }}
                disabled={isUnlinkingWorkspace}
                className="flex-1 min-h-[40px] py-2.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white text-xs font-bold rounded-xl transition active:scale-95 cursor-pointer shadow-xs"
              >
                {isUnlinkingWorkspace ? 'Đang hủy...' : 'Xác nhận hủy'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* POPUP XÁC NHẬN XÓA FILE TRÊN GOOGLE DRIVE */}
      {sheetPendingDelete && (
        <div
          className="fixed inset-0 z-60 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
          onClick={() => !deletingSheetId && setSheetPendingDelete(null)}
        >
          <div
            className="w-full max-w-xs bg-surface rounded-3xl shadow-2xl border border-line p-5 space-y-4 text-center transform animate-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-12 h-12 rounded-2xl bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 border border-rose-100 dark:border-rose-500/30 flex items-center justify-center mx-auto">
              <Trash2 className="w-6 h-6" />
            </div>

            <div className="space-y-1">
              <h3 className="text-sm font-black text-ink">
                Xóa file "{sheetPendingDelete.name}"?
              </h3>
              <p className="text-xs text-ink-muted leading-normal">
                {spreadsheetInfo?.id === sheetPendingDelete.id
                  ? 'Đây là file đang liên kết! Xóa file sẽ đồng thời hủy liên kết khỏi ứng dụng.'
                  : 'Tệp tin này sẽ bị xóa vĩnh viễn khỏi tài khoản Google Drive của bạn.'}
              </p>
            </div>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setSheetPendingDelete(null)}
                disabled={!!deletingSheetId}
                className="flex-1 min-h-[40px] py-2.5 bg-surface-muted hover:opacity-90 text-ink-muted text-xs font-bold rounded-xl transition active:scale-95 cursor-pointer disabled:opacity-50"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={() => executeDeleteSheet(sheetPendingDelete)}
                disabled={deletingSheetId === sheetPendingDelete.id}
                className="flex-1 min-h-[40px] py-2.5 bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold rounded-xl transition active:scale-95 cursor-pointer shadow-xs flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                {deletingSheetId === sheetPendingDelete.id ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Đang xóa...</span>
                  </>
                ) : (
                  <span>Xác nhận xóa</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
