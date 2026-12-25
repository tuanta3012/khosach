import { log } from '../utils/logger';
import { useState, useRef, useEffect, useCallback, useMemo, type FC } from 'react';
import { Capacitor } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import { EbookFolderPicker } from '@khosach/ebook-folder-picker';
import type { EbookFolderContents } from '@khosach/ebook-folder-picker';
import {
  X,
  Settings as SettingsIcon,
  Check,
  RefreshCw,
  Sparkles,
  Pause,
  Loader2,
  CheckSquare,
  Square,
  ArrowRight,
  CheckCheck,
  ExternalLink,
  Trash2,
  Pencil,
  FolderOpen,
} from 'lucide-react';
import {
  LibrarySettings,
  BookRecord,
  EbookRecord,
  BookDeleteFailure,
  AuthUser,
  EbookRefreshProgress,
  NormalizeFieldKey,
  NORMALIZE_FIELD_OPTIONS,
} from '../types';
import { useToast } from '../context/ToastContext';
import { CURRENT_APP_VERSION } from '../version';
import { batchNormalize } from '../services/geminiService';
import {
  resolveMetadataCategory,
  resolveMetadataText,
} from '../utils/metadataSentinel';
import {
  getStoredGeminiApiKeys,
  getStoredSharedGeminiApiKeys,
  getEffectiveGeminiKeys,
  saveStoredGeminiApiKeys,
  saveStoredSharedGeminiApiKeys,
  testAllGeminiApiKeys,
  ensureGeminiAccessAvailable,
} from '../services/geminiService';
import { batchFindBookCovers, PrecomputedCoverHint } from '../services/bookCoverService';
import {
  groupDuplicateBooksAsync,
  DuplicateGroup,
  getBookPairSignatures,
  isAiNormalizedPair,
  isMeaningfulChange,
} from '../utils/fuzzyMatcher';
import {
  getLocalIgnoredDuplicatePairs,
  saveLocalIgnoredDuplicatePairs,
  syncIgnoredDuplicatePairsWithDrive,
  SpreadsheetInfo,
  saveUserApiKeyToSheetConfig,
  saveZLibraryConfigToSheetConfig,
  fetchUserApiKeysFromSheetConfig,
  fetchAllSharedApiKeys,
} from '../services/driveSyncService';
import { getAccessToken } from '../services/googleAuthService';
import { saveAllLocalBooks, resolveNormalizeFields } from '../utils/localBooksStorage';
import {
  createBookRuleNormalizer,
  createDistinctPairChecker,
  getActiveLearnedRules,
  guardAiProposalWithRules,
  recordApprovedProposalsWithCount,
  recordKeptDuplicateGroupsAndHotReload,
  recordMergedDuplicateGroupsAndHotReload,
  syncLearnedRulesToSheetConfig,
  syncStartupCloudRulesOnce,
  flushSessionContributionsToCloud,
} from '../services/curationLearningService';
import { CommunityRulesPanel } from './CommunityRulesPanel';
import { downloadLogs } from '../utils/logger';
import { useKeepScreenAwake } from '../hooks/useKeepScreenAwake';
import {
  loadLocalEbookSelection,
  saveLocalEbookSelection,
  saveLocalEbookLastScanAt,
  LocalEbookSelection,
} from '../utils/localEbookStorage';
import {
  isSupportedEbookFileName,
} from '../utils/ebookMatcher';
import {
  enqueueEbookLibraryOperation,
  loadCurrentDeviceEbookLibrary,
  loadEbookLibrary,
  pruneTombstonedEbooks,
  saveEbookLibrary,
} from '../services/ebookLibraryService';
import {
  clearPendingTitleAuthorProposals,
  loadPendingTitleAuthorProposalsForCollection,
  mergePendingReviewDrafts,
  PENDING_REVIEWS_CHANGED_EVENT,
  removePendingTitleAuthorProposalsForCollection,
  resolveApprovedProposalTitle,
  TitleAuthorProposal,
  updatePendingProposalCovers,
  upsertPendingTitleAuthorProposals,
} from '../utils/pendingReviewStorage';
import {
  countAiProcessedBooks,
  getMissingAiFields,
  groupBooksByMissingAiFields,
  isAiNormalizationCompleteForPair,
  markAiFieldsComplete,
} from '../utils/normalizationProgress';
import { GeminiApiKeySection } from './GeminiApiKeySection';
import { ZLibrarySettingsSection } from './ZLibrarySettingsSection';
import { IS_BUILD_AAB } from '../config/buildConfig';

export type { TitleAuthorProposal };

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: LibrarySettings;
  onSaveSettings: (newSettings: LibrarySettings) => Promise<void>;
  onCheckUpdates?: () => void;
  books?: BookRecord[];
  ebookBooks: EbookRecord[];
  onDisconnectEbookLibrary: () => void;
  isLibraryScanning?: boolean;
  onRefreshEbookLibrary: (
    forceScan?: boolean,
    selection?: LocalEbookSelection,
    scannedContents?: EbookFolderContents,
    onProgress?: (progress: EbookRefreshProgress) => void,
  ) => Promise<EbookRecord[]>;
  onBatchUpdateBooks?: (
    updatedBooksList: BookRecord[],
    options?: {
      skipSync?: boolean;
      approvedProposalIds?: string[];
      skipEpubWriteback?: boolean;
      deferEbookUiUpdate?: boolean;
    },
  ) => Promise<void>;
  onFinalizeEbookWriteback?: (
    bookIds: string[],
    onProgress?: (completed: number, total: number) => void,
    preserveCoverIds?: string[],
  ) => Promise<void>;
  onSyncDriveNow?: () => Promise<void>;
  onBatchStateChange?: (active: boolean) => void;
  onBatchDeleteBooks?: (
    idsToDelete: string[],
    onProgress?: (progress: {
      phase: 'deleting' | 'saving' | 'syncing';
      completed: number;
      total: number;
    }) => void,
    options?: {
      ignoredDuplicatePairsToAdd?: string[];
      deletePairedRecords?: boolean;
    },
  ) => Promise<{ deletedIds: string[]; failures: BookDeleteFailure[]; syncError?: string }>;
  isAutoNormalizing?: boolean;
  appMode?: 'offline' | 'online';
  onSwitchMode?: () => void;
  onOpenFamilyShare?: () => void;
  currentUser?: AuthUser | null;
  onGoogleSignIn?: () => Promise<void>;
  onGoogleLogout?: () => Promise<void>;
  initialExpandKeySection?: boolean;
  onClearLocalBooksOnly?: () => Promise<void>;
  spreadsheetInfo?: SpreadsheetInfo | null;
}

export const SettingsModal: FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  settings,
  onSaveSettings,
  onCheckUpdates,
  books: paperBooks = [],
  ebookBooks = [],
  onDisconnectEbookLibrary,
  isLibraryScanning = false,
  onRefreshEbookLibrary,
  onBatchUpdateBooks,
  onFinalizeEbookWriteback,
  onSyncDriveNow,
  onBatchStateChange,
  onBatchDeleteBooks,
  onClearLocalBooksOnly,
  isAutoNormalizing = false,
  currentUser,
  initialExpandKeySection = false,
  spreadsheetInfo,
}) => {
  const { showToast } = useToast();
  const [isSaving, setIsSaving] = useState(false);
  const [isResettingAiStatus, setIsResettingAiStatus] = useState(false);
  const isResettingAiStatusRef = useRef(false);
  const [batchDeleteProgress, setBatchDeleteProgress] = useState<{
    phase: 'deleting' | 'saving' | 'syncing';
    completed: number;
    total: number;
  } | null>(null);
  const [batchDeleteFailures, setBatchDeleteFailures] = useState<BookDeleteFailure[]>([]);
  const [duplicateCleanupError, setDuplicateCleanupError] = useState('');
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [isDeduplicating, setIsDeduplicating] = useState(false);
  const [dedupProgress, setDedupProgress] = useState<{ percent: number; current: number; total: number } | null>(null);
  const [dedupScannedCount, setDedupScannedCount] = useState<number>(0);
  const [ebookSelection, setEbookSelection] = useState<LocalEbookSelection>(() => loadLocalEbookSelection());
  const hasAttachedEbookFolder = Boolean(ebookSelection.folderUri || ebookSelection.fileNames.length > 0);
  const [isSelectingEbookFolder, setIsSelectingEbookFolder] = useState(false);
  const [ebookFolderScanProgress, setEbookFolderScanProgress] = useState<{
    scannedItems: number;
    ebookCount: number;
  } | null>(null);
  const [ebookMetadataProgress, setEbookMetadataProgress] = useState<{ processed: number; total: number } | null>(null);
  const [isScanningEbooks, setIsScanningEbooks] = useState(false);
  const [ebookScanProgress, setEbookScanProgress] = useState<EbookRefreshProgress>({
    stage: 'scanning',
    scannedItems: 0,
    ebookCount: 0,
  });
  const [maintenanceTarget, setMaintenanceTarget] = useState<'paper' | 'ebook'>('paper');
  const books: BookRecord[] = maintenanceTarget === 'ebook' ? ebookBooks : paperBooks;
  const loadTargetPendingReviews = useCallback(
    () => loadPendingTitleAuthorProposalsForCollection(
      maintenanceTarget,
      new Set(books.map((book) => book.id)),
    ),
    [maintenanceTarget, books],
  );
  const ebookFolderInputRef = useRef<HTMLInputElement>(null);

  const paperById = useMemo(
    () => new Map(paperBooks.map((book) => [book.id, book])),
    [paperBooks],
  );
  const ebookByPairedId = useMemo(() => {
    const map = new Map<string, EbookRecord>();
    for (const ebook of ebookBooks) {
      if (ebook.pairedBookId && !map.has(ebook.pairedBookId)) {
        map.set(ebook.pairedBookId, ebook);
      }
    }
    return map;
  }, [ebookBooks]);

  // States cho xử lý trùng lặp chọn lọc thủ công
  const [duplicateGroups, setDuplicateGroups] = useState<DuplicateGroup[] | null>(null);
  const [selectedKeepIds, setSelectedKeepIds] = useState<Record<string, string[]>>({});
  const [visibleDuplicateLimit, setVisibleDuplicateLimit] = useState(40);

  const isAiNormalizedPairedRecord = useCallback((book: BookRecord): boolean => {
    const pairedBookId = 'pairedBookId' in book && typeof book.pairedBookId === 'string'
      ? book.pairedBookId
      : '';
    const pairedBook = maintenanceTarget === 'ebook'
      ? (pairedBookId ? paperById.get(pairedBookId) : undefined)
      : ebookByPairedId.get(book.id);
    return isAiNormalizedPair(book, pairedBook);
  }, [maintenanceTarget, paperById, ebookByPairedId]);

  const compareDuplicateKeepPreference = useCallback(
    (left: BookRecord, right: BookRecord): number => {
      const leftIsPairedAi = isAiNormalizedPairedRecord(left);
      const rightIsPairedAi = isAiNormalizedPairedRecord(right);
      if (leftIsPairedAi !== rightIsPairedAi) {
        return leftIsPairedAi ? -1 : 1;
      }
      return 0;
    },
    [isAiNormalizedPairedRecord],
  );

  // States cho duyệt đề xuất thay đổi Tên sách & Tác giả sau khi chạy xong hoặc bấm tạm dừng
  const [reviewProposals, setReviewProposals] = useState<TitleAuthorProposal[] | null>(null);
  const [visibleProposalLimit, setVisibleProposalLimit] = useState(50);
  const [pendingReviewCount, setPendingReviewCount] = useState<number>(() => loadTargetPendingReviews().length);
  const pendingReviewAccumulatorRef = useRef<TitleAuthorProposal[]>(loadTargetPendingReviews());
  const sourceLookupWarningsRef = useRef(new Set<string>());

  useEffect(() => {
    if (!reviewProposals) setVisibleProposalLimit(50);
  }, [reviewProposals]);

  useEffect(() => {
    if (!duplicateGroups) setVisibleDuplicateLimit(40);
  }, [duplicateGroups]);

  // States cho chuẩn hóa bằng AI
  const [isNormalizing, setIsNormalizing] = useState(false);
  useKeepScreenAwake(
    isOpen &&
      (isSelectingEbookFolder ||
        isScanningEbooks ||
        isNormalizing ||
        isResettingAiStatus ||
        isDeduplicating ||
        isSaving),
  );
  const [currentBatchText, setCurrentBatchText] = useState('');
  const [normalizationProgressBookOverrides, setNormalizationProgressBookOverrides] =
    useState<Map<string, BookRecord>>(() => new Map());
  const [isStopRequested, setIsStopRequested] = useState(false);
  const stopNormalizingRef = useRef(false);
  const normalizeAbortControllerRef = useRef<AbortController | null>(null);

  // Mặc định tính năng AI tự động luôn là OFF khi cài app mới
  const isAutoNormalizeEnabled = maintenanceTarget === 'ebook'
    ? !!settings.autoNormalizeEbookEnabled
    : !!settings.autoNormalizePaperEnabled;
  const [autoNormalize, setAutoNormalize] = useState<boolean>(() => isAutoNormalizeEnabled);

  // Danh sách các trường dữ liệu được chọn để hiệu chỉnh AI
  const [selectedNormalizeFields, setSelectedNormalizeFields] = useState<NormalizeFieldKey[]>(() => {
    return resolveNormalizeFields(settings.normalizeFields);
  });

  useEffect(() => {
    const savedFields = maintenanceTarget === 'ebook'
      ? settings.normalizeEbookFields
      : settings.normalizeFields;
    setSelectedNormalizeFields(resolveNormalizeFields(savedFields));
  }, [settings.normalizeFields, settings.normalizeEbookFields, maintenanceTarget, isOpen]);

  const requiredNormalizeFields = useMemo(
    () =>
      selectedNormalizeFields.length > 0
        ? selectedNormalizeFields
        : resolveNormalizeFields(
            maintenanceTarget === 'ebook' ? settings.normalizeEbookFields : settings.normalizeFields,
          ),
    [selectedNormalizeFields, maintenanceTarget, settings.normalizeEbookFields, settings.normalizeFields],
  );

  // Chỉ tính hoàn tất khi đủ trường và không còn đề xuất tên/tác giả chờ duyệt.
  const isBookComplete = useCallback((b: BookRecord) => {
    const pairedBookId = 'pairedBookId' in b && typeof b.pairedBookId === 'string'
      ? b.pairedBookId
      : '';
    const pairedBook = maintenanceTarget === 'ebook'
      ? (pairedBookId ? paperById.get(pairedBookId) : undefined)
      : ebookByPairedId.get(b.id);
    return isAiNormalizationCompleteForPair(b, pairedBook, requiredNormalizeFields);
  }, [
    maintenanceTarget,
    requiredNormalizeFields,
    paperById,
    ebookByPairedId,
  ]);

  const totalBooks = books.length;
  const pendingReviewIds = useMemo(
    () => new Set(pendingReviewAccumulatorRef.current.map((proposal) => proposal.bookId)),
    [pendingReviewCount, maintenanceTarget, isOpen],
  );
  const booksWithCurrentRunProgress = useMemo(
    () =>
      normalizationProgressBookOverrides.size === 0
        ? books
        : books.map((book) => normalizationProgressBookOverrides.get(book.id) || book),
    [books, normalizationProgressBookOverrides],
  );
  const normalizedCount = useMemo(
    () =>
      countAiProcessedBooks(
        booksWithCurrentRunProgress,
        requiredNormalizeFields,
        pendingReviewIds,
      ),
    [booksWithCurrentRunProgress, requiredNormalizeFields, pendingReviewIds],
  );
  const hasNormalizationInProgress = useMemo(
    () => books.some((book) => book.is_ai_normalized),
    [books],
  );
  const pendingBooks = useMemo(
    () => books.filter((book) => !isBookComplete(book) && !pendingReviewIds.has(book.id)),
    [books, isBookComplete, pendingReviewIds],
  );
  const activeReviewCount = reviewProposals?.length ?? pendingReviewCount;
  const selectedProposalCount = useMemo(
    () => (reviewProposals ? reviewProposals.reduce((acc, p) => acc + (p.selected ? 1 : 0), 0) : 0),
    [reviewProposals],
  );
  const allProposalsSelected = Boolean(
    reviewProposals && reviewProposals.length > 0 && selectedProposalCount === reviewProposals.length,
  );

  useEffect(() => {
    setNormalizationProgressBookOverrides(new Map());
  }, [maintenanceTarget, isOpen]);

  useEffect(() => {
    const syncPendingReviews = () => {
      const latest = loadTargetPendingReviews();
      pendingReviewAccumulatorRef.current = latest;
      setPendingReviewCount(latest.length);
      setReviewProposals((current) => current
        ? mergePendingReviewDrafts(latest, current)
        : current);
    };
    if (isOpen) {
      syncPendingReviews();
    }
    window.addEventListener(PENDING_REVIEWS_CHANGED_EVENT, syncPendingReviews);
    return () => window.removeEventListener(PENDING_REVIEWS_CHANGED_EVENT, syncPendingReviews);
  }, [isOpen, loadTargetPendingReviews]);

  useEffect(() => {
    setAutoNormalize(isAutoNormalizeEnabled);
  }, [isAutoNormalizeEnabled, isOpen]);

  useEffect(() => {
    if (!isOpen && normalizeAbortControllerRef.current) {
      normalizeAbortControllerRef.current.abort();
      stopNormalizingRef.current = true;
      setIsStopRequested(true);
    }
  }, [isOpen]);

  const handleToggleAutoNormalize = async (val: boolean) => {
    setAutoNormalize(val);
    await onSaveSettings(maintenanceTarget === 'ebook'
      ? { ...settings, autoNormalizeEbookEnabled: val }
      : { ...settings, autoNormalizeEnabled: val, autoNormalizePaperEnabled: val });
  };

  const handleToggleNormalizeField = async (fieldKey: NormalizeFieldKey) => {
    const exists = selectedNormalizeFields.includes(fieldKey);
    let updated: NormalizeFieldKey[];
    if (exists) {
      if (selectedNormalizeFields.length === 1) {
        showToast('Vui lòng chọn ít nhất 1 trường để hiệu chỉnh!', 'warning');
        return;
      }
      updated = selectedNormalizeFields.filter((f) => f !== fieldKey);
    } else {
      updated = [...selectedNormalizeFields, fieldKey];
    }
    setSelectedNormalizeFields(updated);
    await onSaveSettings(maintenanceTarget === 'ebook'
      ? { ...settings, normalizeEbookFields: updated }
      : { ...settings, normalizeFields: updated });
  };

  const [shareKeys, setShareKeys] = useState<boolean>(() => !!settings.shareGeminiKeys);

  useEffect(() => {
    setShareKeys(!!settings.shareGeminiKeys);
  }, [settings.shareGeminiKeys, isOpen]);

  const handleToggleShareKeys = async (val: boolean) => {
    setShareKeys(val);
    await onSaveSettings({ ...settings, shareGeminiKeys: val });
    if (
      currentUser &&
      (currentUser.userRole === 'ADMIN' || currentUser.userRole === 'EDITOR') &&
      currentUser.email &&
      spreadsheetInfo?.id
    ) {
      const keysToSync = apiKeys.length > 0 ? apiKeys : getStoredGeminiApiKeys();
      getAccessToken().then(async (token) => {
        if (token && spreadsheetInfo?.id) {
          await saveUserApiKeyToSheetConfig(
            token,
            spreadsheetInfo.id,
            currentUser.email,
            keysToSync,
            val,
            currentUser.userRole
          );
          showToast(val ? 'Đã bật chia sẻ key vào kho chung!' : 'Đã tắt chia sẻ key.', 'info');
        }
      }).catch(() => {});
    }
  };

  const getCleanKeys = () => {
    const raw = settings.geminiApiKeys && settings.geminiApiKeys.length > 0
      ? settings.geminiApiKeys
      : getStoredGeminiApiKeys();
    return (raw || []).map((k: string) => String(k || '').trim()).filter(Boolean);
  };

  // Keep the complete personal key group in one editable field.
  const [newKeyInput, setNewKeyInput] = useState<string>(() => getCleanKeys().join('\n'));
  const [keyTestSummary, setKeyTestSummary] = useState('');

  const [isKeySectionExpanded, setIsKeySectionExpanded] = useState<boolean>(() => {
    return initialExpandKeySection || getCleanKeys().length === 0;
  });

  useEffect(() => {
    if (isOpen && initialExpandKeySection) {
      setIsKeySectionExpanded(true);
    }
  }, [isOpen, initialExpandKeySection]);
  
  const [apiKeys, setApiKeys] = useState<string[]>(() => {
    return getCleanKeys();
  });
  const [sharedGroupKeysCount, setSharedGroupKeysCount] = useState<number>(() => getStoredSharedGeminiApiKeys().length);

  useEffect(() => {
    const syncSharedCount = () => {
      setSharedGroupKeysCount(getStoredSharedGeminiApiKeys().length);
    };
    window.addEventListener('gemini-keys-updated', syncSharedCount);
    return () => window.removeEventListener('gemini-keys-updated', syncSharedCount);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setSharedGroupKeysCount(getStoredSharedGeminiApiKeys().length);
    const latest = getCleanKeys();
    if (latest.length > 0 && apiKeys.length === 0) {
      setApiKeys(latest);
      setNewKeyInput(latest.join('\n'));
    }
  }, [isOpen, settings.geminiApiKeys]);

  const [isTestingKeyGroup, setIsTestingKeyGroup] = useState(false);
  const draftKeyCount = new Set(
    newKeyInput.split(/[,\r\n]+/).map((key) => key.trim()).filter(Boolean),
  ).size;

  const handleAddKey = async () => {
    const parsedCandidates = newKeyInput
      .split(/[,\r\n]+/)
      .map((item) => item.trim())
      .filter((item) => Boolean(item));

    if (parsedCandidates.length === 0) return;

    const updatedKeys = Array.from(new Set(parsedCandidates));
    saveStoredGeminiApiKeys(updatedKeys);
    setApiKeys(updatedKeys);
    setNewKeyInput(updatedKeys.join('\n'));
    setKeyTestSummary('');
    await onSaveSettings({ ...settings, geminiApiKeys: updatedKeys });

    // Tự động đồng bộ lên Google Sheet Config nếu người dùng là Admin hoặc Editor
    if (
      currentUser &&
      (currentUser.userRole === 'ADMIN' || currentUser.userRole === 'EDITOR') &&
      currentUser.email &&
      spreadsheetInfo?.id
    ) {
      getAccessToken().then(async (token) => {
        if (token && spreadsheetInfo?.id) {
          const synced = await saveUserApiKeyToSheetConfig(
            token,
            spreadsheetInfo.id,
            currentUser.email,
            updatedKeys,
            shareKeys,
            currentUser.userRole
          );
          if (synced) {
            showToast('Đã lưu & đồng bộ API Key lên Google Sheet!', 'success');
          }
        }
      }).catch(() => {});
    }

    setIsTestingKeyGroup(true);
    try {
      const results = await testAllGeminiApiKeys(updatedKeys);
      const successfulKeys = updatedKeys.filter((key) => results[key]?.success);
      const failedResults = updatedKeys
        .map((key) => results[key])
        .filter((result) => result && !result.success);
      const summary =
        `${successfulKeys.length}/${updatedKeys.length} key hoạt động` +
        (failedResults.length
          ? `; ${failedResults.length} key lỗi: ${failedResults[0].message}`
          : '.');
      setKeyTestSummary(summary);
      showToast(summary, successfulKeys.length > 0 ? 'success' : 'error');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Không thể kiểm tra nhóm API Key.';
      setKeyTestSummary(`Không thể kiểm tra nhóm key: ${message}`);
      showToast(`Không thể kiểm tra nhóm API Key: ${message}`, 'error');
    } finally {
      setIsTestingKeyGroup(false);
    }
  };

  const handleClearKeyGroup = async () => {
    const updatedKeys: string[] = [];
    saveStoredGeminiApiKeys(updatedKeys);
    setApiKeys(updatedKeys);
    setNewKeyInput('');
    setKeyTestSummary('');
    await onSaveSettings({ ...settings, geminiApiKeys: updatedKeys });

    if (
      currentUser &&
      (currentUser.userRole === 'ADMIN' || currentUser.userRole === 'EDITOR') &&
      currentUser.email &&
      spreadsheetInfo?.id
    ) {
      getAccessToken().then(async (token) => {
        if (token && spreadsheetInfo?.id) {
          const synced = await saveUserApiKeyToSheetConfig(
            token,
            spreadsheetInfo.id,
            currentUser.email,
            updatedKeys,
            shareKeys,
            currentUser.userRole
          );
          if (!synced) throw new Error('Không đồng bộ được nhóm API Key lên Google Sheet.');
        }
      }).catch((error: unknown) => {
        log.error('[Settings] Không thể đồng bộ nhóm Gemini API Key sau khi xóa:', error);
      });
    }
    showToast('Đã xóa toàn bộ Gemini API Key cá nhân.', 'info');
  };

  // Tự động đồng bộ nạp API Key cá nhân & kho key chia sẻ của nhóm từ Google Sheet Config
  useEffect(() => {
    if (!isOpen || !currentUser?.email || !spreadsheetInfo?.id) return;

    const userEmail = currentUser.email;
    const sheetId = spreadsheetInfo.id;
    const canRestorePersonal =
      apiKeys.length === 0 &&
      (currentUser.userRole === 'ADMIN' || currentUser.userRole === 'EDITOR');

    getAccessToken().then(async (token) => {
      if (!token) return;

      let effectivePersonal = getStoredGeminiApiKeys();
      if (canRestorePersonal) {
        const remoteKeys = await fetchUserApiKeysFromSheetConfig(token, sheetId, userEmail);
        if (remoteKeys && remoteKeys.length > 0) {
          effectivePersonal = remoteKeys;
          setApiKeys(remoteKeys);
          setNewKeyInput(remoteKeys.join('\n'));
          saveStoredGeminiApiKeys(remoteKeys);
          await onSaveSettings({ ...settings, geminiApiKeys: remoteKeys });
          showToast('✨ Đã tự động nhận Gemini API Key của bạn từ Google Sheet!', 'info');
        }
      }

      const sharedRes = await fetchAllSharedApiKeys(token, sheetId, userEmail, true);
      const personalSet = new Set(effectivePersonal);
      const otherSharedKeys = sharedRes.keys.filter((k) => !personalSet.has(k));
      saveStoredSharedGeminiApiKeys(otherSharedKeys);
      setSharedGroupKeysCount(otherSharedKeys.length);
    }).catch(() => {});
  }, [isOpen, currentUser?.email, currentUser?.userRole, spreadsheetInfo?.id]);

  if (!isOpen) return null;

  const handleStartNormalize = async () => {
    log.info(
      `[Normalize] Bấm "Hiệu chỉnh thủ công": total=${books.length}, pending=${pendingBooks.length}, ` +
        `localKeys=${apiKeys.length}, role=${currentUser?.userRole || 'none'}, isNormalizing=${isNormalizing}`
    );

    if (isNormalizing || isAutoNormalizing || isResettingAiStatus) return;

    if (currentUser?.userRole === 'VIEWER') {
      showToast('Tài khoản Xem (Viewer) không có quyền hiệu chỉnh kho sách.', 'warning');
      return;
    }

    if (!onBatchUpdateBooks) {
      showToast('Chức năng cập nhật kho sách chưa sẵn sàng. Vui lòng thử lại.', 'error');
      return;
    }

    if (books.length === 0) {
      showToast('Kho sách đang trống, chưa có sách nào để hiệu chỉnh.', 'info');
      return;
    }

    if (pendingBooks.length === 0) {
      setCurrentBatchText('Đã hiệu chỉnh hết — bấm "Làm lại" nếu muốn chạy lại.');
      showToast(
        `Tất cả ${books.length} cuốn sách đã hiệu chỉnh xong. Bấm "Làm lại" để hiệu chỉnh lại từ đầu!`,
        'info',
        4500
      );
      return;
    }

    const activeFields = selectedNormalizeFields.length > 0
      ? selectedNormalizeFields
      : resolveNormalizeFields(
          maintenanceTarget === 'ebook' ? settings.normalizeEbookFields : settings.normalizeFields,
        );
    const applyCover = activeFields.includes('cover_url');
    const coverOnlyBooks = applyCover
      ? pendingBooks.filter((book) => {
          const missingFields = getMissingAiFields(book, activeFields);
          return missingFields.length === 1 && missingFields[0] === 'cover_url';
        })
      : [];
    const coverOnlyBooksAlreadyCovered = coverOnlyBooks.filter((book) => {
      const cover = (book.cover_url || '').trim();
      return Boolean(cover && cover.toUpperCase() !== 'NONE');
    });
    const coverOnlyBooksAlreadyCoveredIds = new Set(
      coverOnlyBooksAlreadyCovered.map((book) => book.id),
    );
    const coverOnlyBooksNeedingSearch = coverOnlyBooks.filter(
      (book) => !coverOnlyBooksAlreadyCoveredIds.has(book.id),
    );
    const coverOnlyIds = new Set(coverOnlyBooks.map((book) => book.id));
    const normalizationPending = pendingBooks.filter((book) => !coverOnlyIds.has(book.id));
    let finalKeys = getEffectiveGeminiKeys();

    if (normalizationPending.length > 0) {
      // Đảm bảo đồng bộ API Keys vào storage trước khi gọi Gemini.
      let storedKeys = getStoredGeminiApiKeys();
      const fallbackCleanKeys = getCleanKeys();
      if (storedKeys.length === 0 && fallbackCleanKeys.length > 0) {
        saveStoredGeminiApiKeys(fallbackCleanKeys);
        storedKeys = getStoredGeminiApiKeys();
        if (apiKeys.length === 0) {
          setApiKeys(fallbackCleanKeys);
        }
      }

      const effectiveKeys = getEffectiveGeminiKeys();
      const hasAccess = effectiveKeys.length > 0 || (await ensureGeminiAccessAvailable());
      finalKeys = getEffectiveGeminiKeys();
      if (!hasAccess || finalKeys.length === 0) {
        setIsKeySectionExpanded(true);
        setCurrentBatchText('Chưa có Gemini API Key — vui lòng thêm Key ở mục trên.');
        showToast('Vui lòng thêm và lưu ít nhất 1 Gemini API Key trước khi hiệu chỉnh kho!', 'warning', 4500);
        return;
      }
    }

    const abortController = new AbortController();
    normalizeAbortControllerRef.current = abortController;
    setIsStopRequested(false);
    setIsNormalizing(true);
    onBatchStateChange?.(true);
    stopNormalizingRef.current = false;
    setNormalizationProgressBookOverrides(new Map());
    pendingReviewAccumulatorRef.current = loadTargetPendingReviews();
    setPendingReviewCount(pendingReviewAccumulatorRef.current.length);
    sourceLookupWarningsRef.current.clear();
    const localPending = [...normalizationPending];
    const localPendingById = new Map(pendingBooks.map((b) => [b.id, b]));
    const normalizeStartedAt = Date.now();
    let currentProcessed = 0;
    const completedInRun = new Set<string>();
    let hasLocalUpdates = false;
    const updatedEbookIds = new Set<string>();
    const updatedCoverEbookIds = new Set<string>();
    const deferEpubWriteback = maintenanceTarget === 'ebook' && Boolean(onFinalizeEbookWriteback);
    let fieldsForCurrentBatch = activeFields;
    const recordProgressBooks = (updatedBooks: BookRecord[]) => {
      setNormalizationProgressBookOverrides((current) => {
        const next = new Map(current);
        updatedBooks.forEach((book) => next.set(book.id, book));
        return next;
      });
    };

    log.info(
      `[Normalize] Khởi chạy hiệu chỉnh thủ công: AI=${localPending.length}, chỉ tìm bìa=${coverOnlyBooks.length} cuốn • ` +
        `${Math.max(1, finalKeys.length)} Key • ` +
        `trường=[${activeFields.join(', ')}] • model=gemini-3.5-flash-lite`
    );
    setCurrentBatchText(
      localPending.length > 0
        ? `Đang kết nối Gemini 3.5 Flash Lite (${Math.max(1, finalKeys.length)} Key) hiệu chỉnh song song...`
        : `Đang tiếp tục tìm ảnh bìa cho ${coverOnlyBooks.length} cuốn...`,
    );

    const coverHintsMap = new Map<string, PrecomputedCoverHint>();
    const booksNeedingCoverMap = new Map<string, BookRecord>();
    coverOnlyBooksNeedingSearch.forEach((book) => {
      booksNeedingCoverMap.set(book.id, book);
      coverHintsMap.set(book.id, { alreadyAnalyzedByAi: true });
    });

    const allRulesForManual = getActiveLearnedRules({ includeDisabled: true });
    const bufferedBookUpdates = new Map<string, BookRecord>();
    const bufferedProposals = new Map<string, TitleAuthorProposal>();
    let lastFlushAt = Date.now();
    let flushChain: Promise<void> = Promise.resolve();

    const flushBufferedPhase1 = async (force = false) => {
      const doFlush = async () => {
        const now = Date.now();
        const hasPendingData = bufferedBookUpdates.size > 0 || bufferedProposals.size > 0;
        if (!hasPendingData) return;
        const thresholdReached =
          bufferedBookUpdates.size >= 36 ||
          bufferedProposals.size >= 36 ||
          now - lastFlushAt >= 8000;
        if (!force && !thresholdReached) return;

        lastFlushAt = now;
        const proposalsToFlush = Array.from(bufferedProposals.values());
        bufferedProposals.clear();
        const booksToFlush = Array.from(bufferedBookUpdates.values());
        bufferedBookUpdates.clear();

        if (proposalsToFlush.length > 0) {
          upsertPendingTitleAuthorProposals(proposalsToFlush);
          pendingReviewAccumulatorRef.current = loadTargetPendingReviews();
          setPendingReviewCount(pendingReviewAccumulatorRef.current.length);
        }
        if (booksToFlush.length > 0) {
          await onBatchUpdateBooks(booksToFlush, {
            skipSync: true,
            skipEpubWriteback: deferEpubWriteback,
            deferEbookUiUpdate: deferEpubWriteback,
          });
        }
      };

      const next = flushChain.then(doFlush, doFlush);
      flushChain = next.catch(() => {});
      return next;
    };

    const onChunkComplete = async (normalizedChunk: any[], remaining: number) => {
      if (!normalizedChunk || normalizedChunk.length === 0) return;

      const safeUpdatedList: BookRecord[] = [];
      for (const normItem of normalizedChunk) {
        if (normItem.sourceWarning) sourceLookupWarningsRef.current.add(normItem.sourceWarning);
        const orig = localPendingById.get(normItem.id);
        if (!orig) continue;

        const origTitleTrim = (orig.title || '').trim();
        const origAuthorTrim = (orig.author || '').trim();
        const guardedAi = guardAiProposalWithRules(
          { title: origTitleTrim, author: origAuthorTrim },
          {
            title: String(normItem.title || orig.title).trim(),
            author: String(normItem.author || '').trim(),
          },
          allRulesForManual,
        );
        const normTitleTrim = guardedAi.title;
        const normAuthorTrim = guardedAi.author;

        const titleMeaningfullyChanged = fieldsForCurrentBatch.includes('title') &&
          isMeaningfulChange(origTitleTrim, normTitleTrim, false);
        const authorMeaningfullyChanged = fieldsForCurrentBatch.includes('author') &&
          isMeaningfulChange(origAuthorTrim, normAuthorTrim, true);

        const enrichedCategory = fieldsForCurrentBatch.includes('category')
          ? resolveMetadataCategory(normItem.category, orig.category)
          : (orig.category || 'Chung');
        const enrichedPublisher = fieldsForCurrentBatch.includes('publisher')
          ? resolveMetadataText(normItem.publisher, orig.publisher)
          : (orig.publisher || '');

        const resolvedTitle = !fieldsForCurrentBatch.includes('title')
          ? orig.title
          : (titleMeaningfullyChanged ? orig.title : (normTitleTrim || orig.title));
        const resolvedAuthor = !fieldsForCurrentBatch.includes('author')
          ? orig.author
          : (authorMeaningfullyChanged ? orig.author : (normAuthorTrim || orig.author?.trim() || 'NONE'));
        const enrichedSummary = fieldsForCurrentBatch.includes('summary')
          ? resolveMetadataText(normItem.summary, orig.summary)
          : (orig.summary || '');

        coverHintsMap.set(orig.id, {
          alreadyAnalyzedByAi: true,
          ...(normItem.originalTitle ? { originalTitle: String(normItem.originalTitle).trim() } : {}),
          ...(normItem.isbn ? { isbn: String(normItem.isbn).trim() } : {}),
        });

        const existingCover = (orig.cover_url || '').trim();
        const hasValidExistingCover = Boolean(existingCover && existingCover.toUpperCase() !== 'NONE');

        const completedFields = fieldsForCurrentBatch.filter((field) =>
          !(field === 'title' && titleMeaningfullyChanged) &&
          !(field === 'author' && authorMeaningfullyChanged) &&
          !(field === 'cover_url' && !hasValidExistingCover),
        );
        const updatedBook: BookRecord = markAiFieldsComplete({
          ...orig,
          title: resolvedTitle,
          author: resolvedAuthor,
          publisher: enrichedPublisher,
          category: enrichedCategory,
          ...(enrichedSummary ? { summary: enrichedSummary } : {}),
          ...(hasValidExistingCover ? { cover_url: existingCover } : {}),
          is_ai_normalized: true,
          updated_at: Date.now(),
        }, completedFields);

        if (fieldsForCurrentBatch.includes('cover_url') && !hasValidExistingCover) {
          booksNeedingCoverMap.set(orig.id, {
            ...updatedBook,
            title: normTitleTrim || resolvedTitle,
            author: normAuthorTrim || resolvedAuthor,
          });
        }

        safeUpdatedList.push(updatedBook);
        bufferedBookUpdates.set(updatedBook.id, updatedBook);
        if (deferEpubWriteback) {
          updatedEbookIds.add(updatedBook.id);
        }

        if (titleMeaningfullyChanged || authorMeaningfullyChanged) {
          bufferedProposals.set(orig.id, {
            bookId: orig.id,
            collection: maintenanceTarget,
            originalTitle: orig.title,
            proposedTitle: normTitleTrim,
            initialAiTitle: normTitleTrim,
            titleChanged: titleMeaningfullyChanged,
            originalAuthor: orig.author,
            proposedAuthor: normAuthorTrim,
            initialAiAuthor: normAuthorTrim,
            authorChanged: authorMeaningfullyChanged,
            category: enrichedCategory,
            publisher: enrichedPublisher,
            summary: enrichedSummary,
            cover_url: hasValidExistingCover ? existingCover : '',
            sources: normItem.sources || [],
            selected: true,
          });
        }
      }

      if (safeUpdatedList.length > 0) {
        recordProgressBooks(safeUpdatedList);
        hasLocalUpdates = true;
        currentProcessed += safeUpdatedList.length;
        safeUpdatedList.forEach((book) => completedInRun.add(book.id));
      }

      await flushBufferedPhase1(false);

      if (bufferedProposals.size > 0) {
        const mergedPreviewCount = new Set([
          ...pendingReviewAccumulatorRef.current.map((p) => p.bookId),
          ...bufferedProposals.keys(),
        ]).size;
        setPendingReviewCount(mergedPreviewCount);
      }
      if (!stopNormalizingRef.current && !abortController.signal.aborted) {
        setCurrentBatchText(
          remaining > 0
            ? `Đang hiệu chỉnh: còn ${remaining} cuốn...`
            : applyCover && booksNeedingCoverMap.size > 0
            ? `Chuẩn bị tìm ảnh bìa song song (${booksNeedingCoverMap.size} cuốn)...`
            : `Đang hoàn tất...`
        );
      }
    };

    try {
      if (coverOnlyBooksAlreadyCovered.length > 0) {
        const updates = coverOnlyBooksAlreadyCovered.map((book) =>
          markAiFieldsComplete(book, ['cover_url']),
        );
        await onBatchUpdateBooks(updates, {
          skipSync: true,
          skipEpubWriteback: true,
        });
        recordProgressBooks(updates);
        hasLocalUpdates = true;
        currentProcessed += updates.length;
        updates.forEach((book) => completedInRun.add(book.id));
      }

      const res: Awaited<ReturnType<typeof batchNormalize>> = {
        success: true,
        normalized: [],
        failedChunks: [],
        stopped: false,
      };
      for (const group of groupBooksByMissingAiFields(localPending, activeFields)) {
        fieldsForCurrentBatch = group.fields;
        const groupResult = await batchNormalize(group.books, {
            onChunkComplete,
            onProgress: (status) => {
              if (!stopNormalizingRef.current && !abortController.signal.aborted) {
                setCurrentBatchText(status);
              }
            },
            normalizeFields: group.fields,
            stopSignal: stopNormalizingRef,
            abortSignal: abortController.signal,
            categories: settings.categoriesList,
            withSources: false,
          });
        res.success = res.success && groupResult.success;
        res.normalized.push(...groupResult.normalized);
        res.failedChunks.push(...groupResult.failedChunks);
        res.stopped = res.stopped || groupResult.stopped;
        if (res.stopped || stopNormalizingRef.current || abortController.signal.aborted) break;
      }

      await flushBufferedPhase1(true);

      const phase1Sec = ((Date.now() - normalizeStartedAt) / 1000).toFixed(1);
      log.info(
        `[Normalize] Xong pha 1 sau ${phase1Sec}s: ${currentProcessed} cuốn, ` +
          `${pendingReviewAccumulatorRef.current.length} đề xuất chờ duyệt, thiếu bìa=${booksNeedingCoverMap.size}`
      );

      // Pha 2: Tìm ảnh bìa song song qua thư mục mở cho các cuốn chưa có bìa (chỉ chạy khi có chọn trường cover_url)
      const missingCoverTargets = applyCover ? Array.from(booksNeedingCoverMap.values()) : [];
      if (applyCover && !stopNormalizingRef.current && !abortController.signal.aborted && missingCoverTargets.length > 0) {
        const phase2StartedAt = Date.now();
        setCurrentBatchText(`Đang tìm ảnh bìa song song (${missingCoverTargets.length} cuốn)...`);
        const coverRes = await batchFindBookCovers(missingCoverTargets, {
          overwriteExisting: false,
          enrichSummary: false,
          useAiFallback: false,
          skipGrounding: true,
          precomputedHints: coverHintsMap,
          catalogWorkers: 12,
          saveChunkSize: 30,
          ...(maintenanceTarget === 'ebook'
            ? { perBookSearchTimeoutMs: 4000, parallelProbes: true }
            : {}),
          stopSignal: stopNormalizingRef,
          onProgress: (prog) => {
            if (!stopNormalizingRef.current && !abortController.signal.aborted && prog.statusMessage) {
              setCurrentBatchText(prog.statusMessage);
            }
          },
          onChunkSave: async (coverUpdates) => {
            if (!coverUpdates || coverUpdates.length === 0) return;
            const coverMap = new Map<string, string>();
            const proposalById = new Map(pendingReviewAccumulatorRef.current.map((p) => [p.bookId, p]));
            const syncedUpdates = coverUpdates.map((cu) => {
              const existingOrig = localPendingById.get(cu.id);
              const matchingProposal = proposalById.get(cu.id);
              if (cu.cover_url?.trim()) {
                coverMap.set(cu.id, cu.cover_url);
                if (matchingProposal) matchingProposal.cover_url = cu.cover_url;
              }
              return {
                ...markAiFieldsComplete(cu, ['cover_url']),
                title: matchingProposal?.titleChanged
                  ? (existingOrig?.title || cu.title)
                  : cu.title,
                author: matchingProposal?.authorChanged
                  ? (existingOrig?.author || cu.author)
                  : cu.author,
                is_ai_normalized: true,
              };
            });
            if (deferEpubWriteback) {
              syncedUpdates.forEach((book) => updatedCoverEbookIds.add(book.id));
            }
            if (coverMap.size > 0) {
              updatePendingProposalCovers(coverMap);
              pendingReviewAccumulatorRef.current = loadTargetPendingReviews();
            }
            await onBatchUpdateBooks(syncedUpdates, {
              skipSync: true,
              skipEpubWriteback: deferEpubWriteback,
              deferEbookUiUpdate: deferEpubWriteback,
            });
            recordProgressBooks(syncedUpdates);
            hasLocalUpdates = true;
            syncedUpdates.forEach((book) => completedInRun.add(book.id));
          },
        });
        log.info(
          `[Normalize] Xong pha 2 (bìa) sau ${((Date.now() - phase2StartedAt) / 1000).toFixed(1)}s: cập nhật ${coverRes.updatedCount} bìa`
        );
      }

      if (stopNormalizingRef.current || abortController.signal.aborted) {
        // Người dùng đã chủ động bấm Dừng
        if (currentProcessed > 0 || completedInRun.size > 0) {
          showToast(
            `Đã dừng: AI đã xử lý ${currentProcessed} cuốn. Các cuốn còn thiếu trường hoặc chờ duyệt chưa được tính hoàn tất.`,
            'info',
          );
        }
      } else if (res.normalized.length > 0 && res.failedChunks.length > 0) {
        const failedBookCount = res.failedChunks.reduce((count, chunk) => count + chunk.bookIds.length, 0);
        showToast(`AI đã xử lý ${currentProcessed} cuốn; ${failedBookCount} cuốn chưa xử lý và có thể chạy lại thủ công.`, 'warning');
      } else if (completedInRun.size > 0 && res.success) {
        showToast(
          `AI đã xử lý ${completedInRun.size} cuốn. Tiến độ hoàn tất chỉ tính sách đủ trường và đã xử lý xong duyệt tên/tác giả.`,
          'success',
        );
      } else if (!stopNormalizingRef.current) {
        const failure = res.failedChunks[0]?.message;
        showToast(failure
          ? `Không thể hiệu chỉnh ${res.failedChunks.reduce((count, chunk) => count + chunk.bookIds.length, 0)} cuốn: ${failure}.`
          : 'Không có sách nào được chuẩn hóa. Vui lòng kiểm tra lại API Key hoặc hạn ngạch!', 'warning');
      }
    } catch (err: any) {
      if (stopNormalizingRef.current || abortController.signal.aborted || err?.message === 'CLIENT_ABORTED') {
        log.info('[Normalize] Đã dừng hiệu chỉnh theo yêu cầu của người dùng.');
      } else {
        log.error('[Normalize] Lỗi khi chuẩn hóa lô:', err);
        showToast(`Lỗi chuẩn hóa: ${err?.message || String(err)}`, 'error');
      }
    } finally {
      await flushBufferedPhase1(true).catch((flushErr) => {
        log.warn('[Normalize] Lỗi ghi bộ đệm cuối phiên hiệu chỉnh:', flushErr);
      });
      if (deferEpubWriteback && updatedEbookIds.size > 0) {
        setCurrentBatchText(`Đã xếp ${updatedEbookIds.size} EPUB vào hàng đợi đồng bộ nền.`);
        void onFinalizeEbookWriteback?.(
          Array.from(updatedEbookIds),
          (completed, total) => setCurrentBatchText(`Đồng bộ EPUB nền: ${completed}/${total}...`),
          Array.from(updatedCoverEbookIds),
        ).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          log.error('[Normalize] Không thể ghi metadata EPUB sau hiệu chỉnh:', error);
          showToast(`Metadata đã lưu trong JSON nhưng ghi vào EPUB chưa hoàn tất: ${message}`, 'warning');
        });
      }
      setNormalizationProgressBookOverrides(new Map());
      onBatchStateChange?.(false);
      setIsNormalizing(false);
      setIsStopRequested(false);
      normalizeAbortControllerRef.current = null;
      // Đồng bộ Drive ngầm không làm đơ giao diện người dùng
      if (hasLocalUpdates && onSyncDriveNow) {
        onSyncDriveNow().catch((syncErr) => {
          log.warn('[Normalize] Lỗi đồng bộ Drive sau hiệu chỉnh:', syncErr);
        });
      }
      log.info(
        `[Normalize] Tổng thời gian hiệu chỉnh thủ công: ${((Date.now() - normalizeStartedAt) / 1000).toFixed(1)}s`
      );
      setCurrentBatchText(stopNormalizingRef.current ? 'Đã dừng hiệu chỉnh.' : '');
    }

    if (stopNormalizingRef.current) {
      const proposals = pendingReviewAccumulatorRef.current;
      if (proposals.length > 0) {
        setReviewProposals((current) => mergePendingReviewDrafts(proposals, current || []));
      }
      return;
    }

    const proposals = pendingReviewAccumulatorRef.current;
    if (proposals.length > 0) {
      setReviewProposals((current) => mergePendingReviewDrafts(proposals, current || []));
    } else if (maintenanceTarget === 'paper') {
      flushSessionContributionsToCloud().catch(() => {});
    }
  };

  const handleStopNormalize = () => {
    if (!isNormalizing || isStopRequested) return;
    stopNormalizingRef.current = true;
    setIsStopRequested(true);
    normalizeAbortControllerRef.current?.abort();
    setCurrentBatchText('Đang dừng tác vụ an toàn...');

    showToast('Đang dừng tác vụ an toàn; có thể tiếp tục sau khi tác vụ kết thúc.', 'info');
  };

  const toggleProposalSelect = (index: number) => {
    setReviewProposals((prev) => {
      if (!prev) return null;
      const copy = [...prev];
      copy[index] = { ...copy[index], selected: !copy[index].selected };
      return copy;
    });
  };

  const handleUpdateProposalTitle = (index: number, newTitle: string) => {
    setReviewProposals((prev) => {
      if (!prev) return null;
      const copy = [...prev];
      copy[index] = {
        ...copy[index],
        proposedTitle: newTitle,
        titleManuallyEdited: true,
        titleChanged: true,
      };
      return copy;
    });
  };

  const handleUpdateProposalAuthor = (index: number, newAuthor: string) => {
    setReviewProposals((prev) => {
      if (!prev) return null;
      const copy = [...prev];
      copy[index] = {
        ...copy[index],
        proposedAuthor: newAuthor,
        authorManuallyEdited: true,
        authorChanged: true,
      };
      return copy;
    });
  };

  const toggleProposalEditing = (index: number) => {
    setReviewProposals((prev) => {
      if (!prev) return null;
      const copy = [...prev];
      copy[index] = { ...copy[index], isEditing: !copy[index].isEditing };
      return copy;
    });
  };

  const toggleSelectAllProposals = () => {
    setReviewProposals((prev) => {
      if (!prev) return null;
      const allSelected = prev.every((p) => p.selected);
      return prev.map((p) => ({ ...p, selected: !allSelected }));
    });
  };

  const handleApplyApprovedProposals = async () => {
    if (!reviewProposals || !onBatchUpdateBooks) return;
    if (currentUser?.userRole === 'VIEWER') {
      showToast('Tài khoản Xem (Viewer) không có quyền áp dụng đề xuất.', 'warning');
      return;
    }
    setIsSaving(true);
    try {
      const booksById = new Map(books.map((book) => [book.id, book]));
      const selectedOnes = reviewProposals.filter((p) => p.selected && booksById.has(p.bookId));
      const staleSelectedIds = reviewProposals
        .filter((p) => p.selected && !booksById.has(p.bookId))
        .map((p) => p.bookId);
      if (selectedOnes.length === 0) {
        if (staleSelectedIds.length > 0) {
          removePendingTitleAuthorProposalsForCollection(staleSelectedIds, maintenanceTarget);
          const remaining = loadTargetPendingReviews();
          pendingReviewAccumulatorRef.current = remaining;
          setPendingReviewCount(remaining.length);
          setReviewProposals(remaining.length > 0 ? remaining : null);
          showToast('Một số đề xuất không còn sách tương ứng trong kho và đã được loại khỏi hàng chờ.', 'warning');
          return;
        }
        showToast('Chưa chọn cuốn nào để áp dụng.', 'info');
        setIsSaving(false);
        return;
      }

      const updatedList: BookRecord[] = selectedOnes.map((p) => {
        const orig = booksById.get(p.bookId);
        const finalSummary = p.summary || orig?.summary || '';
        const finalCover = p.cover_url || orig?.cover_url || '';
        const finalTitle = resolveApprovedProposalTitle(p);
        const finalAuthor = p.proposedAuthor.trim() || p.originalAuthor.trim() || orig?.author || 'Chưa rõ';
        const completedFields: NormalizeFieldKey[] = [];
        if (p.titleChanged) completedFields.push('title');
        if (p.authorChanged) completedFields.push('author');
        return markAiFieldsComplete({
          ...orig,
          id: p.bookId,
          title: p.titleChanged
            ? finalTitle
            : (orig?.title || p.originalTitle),
          author: p.authorChanged ? finalAuthor : (orig?.author || p.originalAuthor),
          category: p.category || orig?.category || 'Chung',
          publisher: p.publisher || orig?.publisher || '',
          ...(finalSummary ? { summary: finalSummary } : {}),
          ...(finalCover ? { cover_url: finalCover } : {}),
          is_ai_normalized: true,
          updated_at: Date.now(),
        } as BookRecord, completedFields);
      });

      await onBatchUpdateBooks(updatedList, {
        approvedProposalIds: selectedOnes.map((proposal) => proposal.bookId),
      });

      // Ghi nhận đầy đủ 3 tín hiệu (duyệt AI, bỏ qua, tự sửa) tức thì tại máy, đẩy Drive/Cloud ngầm không chặn UI
      const reviewBatchForLearning = reviewProposals.filter((p) => booksById.has(p.bookId));
      const { learnedCount } = recordApprovedProposalsWithCount(reviewBatchForLearning);
      flushSessionContributionsToCloud().catch(() => {});
      if (maintenanceTarget === 'paper' && learnedCount > 0 && spreadsheetInfo?.id) {
        const targetSheetId = spreadsheetInfo.id;
        const latestAllRules = getActiveLearnedRules({ includeDisabled: true });
        void getAccessToken()
          .then((token) => {
            if (token) {
              return syncLearnedRulesToSheetConfig(token, targetSheetId, latestAllRules);
            }
            return false;
          })
          .catch(() => {});
      }

      showToast(
        learnedCount > 0
          ? `Đã áp dụng ${selectedOnes.length} cuốn & cập nhật ${learnedCount} quy tắc cộng đồng!`
          : `Đã áp dụng tên & tác giả cho ${selectedOnes.length} cuốn!`,
        'success',
      );

      removePendingTitleAuthorProposalsForCollection(
        [...selectedOnes.map((proposal) => proposal.bookId), ...staleSelectedIds],
        maintenanceTarget,
      );
      const remainingProposals = loadTargetPendingReviews();
      pendingReviewAccumulatorRef.current = remainingProposals;
      setPendingReviewCount(remainingProposals.length);
      setReviewProposals(remainingProposals.length > 0
        ? mergePendingReviewDrafts(remainingProposals, reviewProposals)
        : null);
      if (staleSelectedIds.length > 0) {
        showToast(`Đã áp dụng ${selectedOnes.length}; loại ${staleSelectedIds.length} đề xuất của sách không còn trong kho.`, 'warning');
      }
    } catch (err: any) {
      showToast(`Lỗi: ${err.message}`, 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDismissAllProposals = async () => {
    if (!onBatchUpdateBooks) return;
    if (currentUser?.userRole === 'VIEWER') {
      showToast('Tài khoản Xem (Viewer) không có quyền xác nhận đề xuất.', 'warning');
      return;
    }
    const proposals = loadTargetPendingReviews();
    const proposalById = new Map(proposals.map((proposal) => [proposal.bookId, proposal]));
    const updates = books.flatMap((book) => {
      const proposal = proposalById.get(book.id);
      if (!proposal) return [];
      const completedFields: NormalizeFieldKey[] = [];
      if (proposal.titleChanged) completedFields.push('title');
      if (proposal.authorChanged) completedFields.push('author');
      return [markAiFieldsComplete(book, completedFields)];
    });
    setIsSaving(true);
    try {
      if (updates.length > 0) {
        await onBatchUpdateBooks(updates, { skipEpubWriteback: true });
      }
      setReviewProposals(null);
      clearPendingTitleAuthorProposals(
        maintenanceTarget,
        new Set(books.map((book) => book.id)),
      );
      pendingReviewAccumulatorRef.current = loadTargetPendingReviews();
      setPendingReviewCount(pendingReviewAccumulatorRef.current.length);
      showToast('Đã giữ nguyên tên sách & tác giả gốc.', 'info');
      if (proposals.length > 0) {
        const rejectedBatch = proposals.map((p) => ({ ...p, selected: false }));
        const { learnedCount } = recordApprovedProposalsWithCount(rejectedBatch);
        if (learnedCount > 0) {
          showToast(`Đã ghi nhớ ${learnedCount} quy tắc bảo toàn từ việc bỏ qua đề xuất.`, 'info');
        }
        flushSessionContributionsToCloud().catch(() => {});
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('[Normalize] Không thể lưu việc giữ nguyên metadata gốc:', error);
      showToast(`Không thể xác nhận đề xuất: ${message}`, 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const handleResetAiStatus = async () => {
    if (
      isNormalizing ||
      isAutoNormalizing ||
      isResettingAiStatusRef.current ||
      !onBatchUpdateBooks ||
      books.length === 0
    ) return;
    isResettingAiStatusRef.current = true;
    setIsResettingAiStatus(true);
    onBatchStateChange?.(true);
    setCurrentBatchText(`Đang đặt lại trạng thái cho ${books.length} cuốn...`);
    try {
      const now = Date.now();
      const resetList: BookRecord[] = books.map((book) => ({
        ...book,
        is_ai_normalized: false,
        ai_normalized_fields: [],
        updated_at: now,
      }));
      await onBatchUpdateBooks(resetList, { skipEpubWriteback: true });
      pendingReviewAccumulatorRef.current = [];
      setPendingReviewCount(0);
      setCurrentBatchText('');
      clearPendingTitleAuthorProposals(
        maintenanceTarget,
        new Set(books.map((book) => book.id)),
      );
      setReviewProposals(null);
      pendingReviewAccumulatorRef.current = loadTargetPendingReviews();
      setPendingReviewCount(pendingReviewAccumulatorRef.current.length);
      log.info(`[Normalize] Đã đặt lại cờ AI (is_ai_normalized=false) cho ${books.length} cuốn sách.`);
      showToast(`Đã đặt lại trạng thái AI cho ${books.length} cuốn.`, 'success', 4000);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('[Normalize] Không thể đặt lại trạng thái AI:', error);
      setCurrentBatchText('Không thể đặt lại trạng thái AI.');
      showToast(`Không thể đặt lại trạng thái AI: ${message}`, 'error');
    } finally {
      onBatchStateChange?.(false);
      isResettingAiStatusRef.current = false;
      setIsResettingAiStatus(false);
    }
  };

  const handleManualDeduplicate = async () => {
    if (!books || books.length === 0) return;
    setIsDeduplicating(true);
    setDedupProgress({ percent: 0, current: 0, total: books.length });
    setDedupScannedCount(0);
    setBatchDeleteFailures([]);
    setDuplicateCleanupError('');
    try {
      let ignoredPairs = getLocalIgnoredDuplicatePairs(maintenanceTarget);
      if (maintenanceTarget === 'ebook') {
        const selection = loadLocalEbookSelection();
        const folderUri = selection.folderUri || '';
        const [, mergedLibrary] = await Promise.all([
          syncStartupCloudRulesOnce(true).catch(() => undefined),
          loadEbookLibrary(folderUri),
        ]);
        ignoredPairs = Array.from(new Set([
          ...ignoredPairs,
          ...mergedLibrary.ignoredDuplicatePairs,
        ]));
      } else {
        await syncStartupCloudRulesOnce(true).catch(() => undefined);
      }

      const activeRules = getActiveLearnedRules();
      const normalizeBook = createBookRuleNormalizer(activeRules);
      const shouldMarkDistinct = createDistinctPairChecker(activeRules);

      const groups = await groupDuplicateBooksAsync(
        books,
        (percent, current, total) => {
          setDedupProgress({ percent, current, total });
          setDedupScannedCount(current);
        },
        ignoredPairs,
        compareDuplicateKeepPreference,
        maintenanceTarget === 'paper'
          ? ebookBooks
            .map((ebook) => ebook.pairedBookId)
            .filter((bookId): bookId is string => Boolean(bookId))
          : [],
        {
          normalizeBook,
          shouldMarkDistinct,
        },
      );
      setDedupScannedCount(books.length);
      if (groups.length === 0) {
        showToast('Kho sách sạch sẽ, không có sách trùng!', 'success');
        return;
      }

      // Tự động dọn trùng lặp trực tiếp không cần duyệt theo quy tắc chung của cộng đồng
      const idsToDelete: string[] = [];
      const keepMap: Record<string, string[]> = {};
      const merges: Array<{ keptBook: BookRecord; removedBooks: BookRecord[] }> = [];
      for (const group of groups) {
        const kept = group.books[0];
        const removed = group.books.slice(1);
        keepMap[group.id] = [kept.id];
        if (removed.length > 0) {
          removed.forEach((book) => idsToDelete.push(book.id));
          merges.push({ keptBook: kept, removedBooks: removed });
        }
      }
      if (merges.length > 0) {
        recordMergedDuplicateGroupsAndHotReload(merges);
      }
      flushSessionContributionsToCloud().catch(() => {});

      if (maintenanceTarget === 'ebook' && !onBatchDeleteBooks) {
        throw new Error('Không thể xóa EPUB vì thao tác xóa file và bản ghi chưa được kết nối.');
      }

      let deletionResult: {
        deletedIds: string[];
        failures: BookDeleteFailure[];
        syncError?: string;
        pending?: boolean;
      } = {
        deletedIds: idsToDelete,
        failures: [],
      };
      if (onBatchDeleteBooks) {
        setBatchDeleteProgress({
          phase: 'deleting',
          completed: 0,
          total: idsToDelete.length,
        });
        deletionResult = await onBatchDeleteBooks(
          idsToDelete,
          setBatchDeleteProgress,
          { deletePairedRecords: false },
        );
      } else {
        const deleteSet = new Set(idsToDelete);
        const remainingBooks = books.filter((b) => !deleteSet.has(b.id));
        saveAllLocalBooks(remainingBooks);
        if (onBatchUpdateBooks) {
          await onBatchUpdateBooks(remainingBooks);
        }
      }

      if (deletionResult.failures.length > 0 || deletionResult.syncError) {
        setBatchDeleteFailures(deletionResult.failures);
        const failedIds = new Set(deletionResult.failures.map((f) => f.id));
        const retryGroups = groups
          .map((group) => ({
            ...group,
            books: group.books.filter((b) => failedIds.has(b.id) || keepMap[group.id]?.includes(b.id)),
          }))
          .filter((group) => group.books.length > 1 && group.books.some((b) => failedIds.has(b.id)));
        if (retryGroups.length > 0) {
          setDuplicateGroups(retryGroups);
          setSelectedKeepIds(keepMap);
        }
        showToast(
          `Đã tự dọn ${deletionResult.deletedIds.length} cuốn trùng; ${deletionResult.failures.length} cuốn chưa xóa được.`,
          'warning',
          8000,
        );
      } else {
        setDuplicateGroups(null);
        showToast(
          deletionResult.pending
            ? `Đã tự động gửi lệnh gộp ${deletionResult.deletedIds.length} cuốn trùng (${groups.length} nhóm).`
            : `Đã tự động dọn ${deletionResult.deletedIds.length} cuốn trùng (${groups.length} nhóm) theo quy tắc cộng đồng!`,
          deletionResult.pending ? 'info' : 'success',
        );
      }
    } catch (err: any) {
      showToast(`Lỗi: ${err.message}`, 'error');
    } finally {
      setBatchDeleteProgress(null);
      setIsDeduplicating(false);
      setDedupProgress(null);
    }
  };

  const handleSelectEbookFolder = (files: File[]) => {
    const fileNames = files
      .map((file) => file.webkitRelativePath || file.name)
      .filter(isSupportedEbookFileName);
    const folderNames = Array.from(new Set(
      files
        .map((file) => file.webkitRelativePath.split('/')[0])
        .filter(Boolean)
    ));
    const folderName = folderNames.length === 1
      ? folderNames[0]
      : files.length === 1
      ? files[0].name
      : `${fileNames.length} tệp`;
    const selection = { folderName, fileNames };

    setEbookSelection(selection);
    try {
      saveLocalEbookSelection(selection);
      saveLocalEbookLastScanAt(0);
      setIsScanningEbooks(true);
      setEbookScanProgress({ stage: 'scanning', scannedItems: 0, ebookCount: 0 });
      void onRefreshEbookLibrary(true, selection, undefined, setEbookScanProgress).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        showToast(`Không thể quét kho ebook: ${message}`, 'error');
      }).finally(() => {
        setIsScanningEbooks(false);
      });
    } catch {
      showToast('Không thể lưu lựa chọn thư mục ebook trên thiết bị.', 'error');
    }
  };

  const handlePickEbookFolder = async () => {
    if (Capacitor.getPlatform() !== 'android') {
      ebookFolderInputRef.current?.click();
      return;
    }
    if (isSelectingEbookFolder) return;

    setIsSelectingEbookFolder(true);
    setEbookFolderScanProgress({ scannedItems: 0, ebookCount: 0 });
    let progressListener: PluginListenerHandle | null = null;
    let metadataProgressListener: PluginListenerHandle | null = null;
    try {
      const pickedFolder = await EbookFolderPicker.pickFolder();
      if (pickedFolder.cancelled) return;
      if (!pickedFolder.uri) throw new Error('Bộ chọn không trả về thư mục.');

      progressListener = await EbookFolderPicker.addListener('scanProgress', (progress) => {
        setEbookFolderScanProgress(progress);
      });
      const contents = await EbookFolderPicker.listEbooks({ uri: pickedFolder.uri });
      if (!Array.isArray(contents.files)) {
        throw new Error('Không nhận được danh sách tệp từ bộ chọn thư mục. Hãy thử lại.');
      }
      const selection: LocalEbookSelection = {
        folderName: contents.folderName || pickedFolder.folderName || 'Ebooks',
        fileNames: contents.files,
        folderUri: pickedFolder.uri,
      };
      setEbookSelection(selection);
      try {
        saveLocalEbookSelection(selection);
        saveLocalEbookLastScanAt(0);
      } catch {
        showToast('Không thể lưu lựa chọn thư mục ebook trên thiết bị.', 'error');
      }
      setEbookMetadataProgress(null);
      try {
        metadataProgressListener = await EbookFolderPicker.addListener('metadataReadProgress', (progress) => {
          setEbookMetadataProgress(progress);
        });
      } catch (error) {
        log.warn('[Ebook] Không thể theo dõi tiến trình đọc metadata EPUB:', error);
      }
      setIsScanningEbooks(true);
      setEbookScanProgress({ stage: 'scanning', scannedItems: 0, ebookCount: contents.files.length });
      await onRefreshEbookLibrary(true, selection, contents, setEbookScanProgress);
      showToast(`Đã nhận ${contents.files.length} tệp ebook.`, 'success');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('[Ebook] Không thể chọn thư mục ebook:', error);
      showToast(`Không thể chọn thư mục ebook: ${message}`, 'error');
    } finally {
      if (progressListener) {
        try {
          await progressListener.remove();
        } catch (error) {
          log.warn('[Ebook] Không thể đóng listener tiến trình quét:', error);
        }
      }
      if (metadataProgressListener) {
        try {
          await metadataProgressListener.remove();
        } catch (error) {
          log.warn('[Ebook] Không thể đóng listener đọc metadata EPUB:', error);
        }
      }
      setEbookFolderScanProgress(null);
      setEbookMetadataProgress(null);
      setIsScanningEbooks(false);
      setIsSelectingEbookFolder(false);
    }
  };

  const handleDisconnectEbookLibrary = () => {
    if (
      isSelectingEbookFolder ||
      isScanningEbooks ||
      isLibraryScanning ||
      isAutoNormalizing ||
      isNormalizing
    ) return;
    try {
      onDisconnectEbookLibrary();
      setEbookSelection({ folderName: '', fileNames: [] });
      setEbookMetadataProgress(null);
      setEbookScanProgress({ stage: 'scanning', scannedItems: 0, ebookCount: 0 });
      showToast('Đã gỡ kho ebook khỏi ứng dụng. File EPUB và JSON trong thư mục được giữ nguyên.', 'info');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showToast(`Không thể gỡ kho ebook: ${message}`, 'error');
    }
  };

  const handleConfirmKeepDuplicates = async () => {
    if (!duplicateGroups) return;

    const emptyGroup = duplicateGroups.find((g) => (selectedKeepIds[g.id] || []).length === 0);
    if (emptyGroup) {
      showToast('Mỗi nhóm cần giữ lại ít nhất 1 cuốn!', 'warning');
      return;
    }

    setBatchDeleteFailures([]);
    setDuplicateCleanupError('');
    try {
      const idsToDelete = new Set<string>();
      const newIgnoredSignatures: string[] = [];
      let ignoredEbookPairsToAdd: string[] = [];
      const keptBooksForLearning: BookRecord[][] = [];
      const mergedGroupsForLearning: Array<{ keptBook: BookRecord; removedBooks: BookRecord[] }> = [];
      let paperIgnoredSignaturesToSync: string[] = [];

      duplicateGroups.forEach((group) => {
        const keepIds = new Set(selectedKeepIds[group.id] || []);
        const keptBooks = group.books.filter((b) => keepIds.has(b.id));

        // Nếu người dùng chọn giữ từ 2 cuốn trở lên trong nhóm này:
        // Đánh dấu các cặp trong nhóm này là KHÔNG TRÙNG LẶP để không bao giờ bị lọc lại
        if (keptBooks.length > 1) {
          keptBooksForLearning.push(keptBooks);

          for (let i = 0; i < keptBooks.length; i++) {
            for (let j = i + 1; j < keptBooks.length; j++) {
              const sigs = getBookPairSignatures(keptBooks[i], keptBooks[j]);
              newIgnoredSignatures.push(...sigs);
            }
          }
        } else if (keptBooks.length === 1) {
          const removedBooks = group.books.filter((b) => !keepIds.has(b.id));
          if (removedBooks.length > 0) {
            mergedGroupsForLearning.push({ keptBook: keptBooks[0], removedBooks });
          }
        }

        group.books.forEach((book) => {
          if (!keepIds.has(book.id)) {
            idsToDelete.add(book.id);
          }
        });
      });

      if (mergedGroupsForLearning.length > 0) {
        recordMergedDuplicateGroupsAndHotReload(mergedGroupsForLearning);
      }
      if (keptBooksForLearning.length > 0) {
        recordKeptDuplicateGroupsAndHotReload(keptBooksForLearning);
      }

      // Ebook duplicate signatures stay local; paper signatures may be shared with the family library.
      if (newIgnoredSignatures.length > 0) {
        const scopedNewSignatures = newIgnoredSignatures.map((signature) => `${maintenanceTarget}::${signature}`);
        const existingLocal = getLocalIgnoredDuplicatePairs();
        const merged = Array.from(new Set([...existingLocal, ...scopedNewSignatures]));
        saveLocalIgnoredDuplicatePairs(merged);

        if (maintenanceTarget === 'ebook') {
          ignoredEbookPairsToAdd = newIgnoredSignatures;
        } else {
          paperIgnoredSignaturesToSync = scopedNewSignatures;
        }
      }

      const syncPaperDedupMetadata = async () => {
        if (maintenanceTarget === 'paper' && (keptBooksForLearning.length > 0 || paperIgnoredSignaturesToSync.length > 0)) {
          try {
            const token = await getAccessToken();
            if (token) {
              if (keptBooksForLearning.length > 0 && spreadsheetInfo?.id) {
                await syncLearnedRulesToSheetConfig(
                  token,
                  spreadsheetInfo.id,
                  getActiveLearnedRules({ includeDisabled: true }),
                );
              }
              if (paperIgnoredSignaturesToSync.length > 0) {
                const savedSheetRaw = localStorage.getItem('library_spreadsheet_info_v2');
                if (savedSheetRaw) {
                  const sheetInfo = JSON.parse(savedSheetRaw);
                  if (sheetInfo?.id) {
                    await syncIgnoredDuplicatePairsWithDrive(token, sheetInfo.id, paperIgnoredSignaturesToSync);
                  }
                }
              }
            }
          } catch (syncError) {
            log.error('[SettingsModal] Không thể đồng bộ dấu sách không trùng lặp:', syncError);
            showToast(
              `Đã lưu lựa chọn cục bộ nhưng chưa đồng bộ dấu không trùng lặp lên Drive: ${syncError instanceof Error ? syncError.message : String(syncError)}`,
              'warning',
            );
          }
        }
        await flushSessionContributionsToCloud().catch(() => {});
      };

      if (idsToDelete.size === 0) {
        if (maintenanceTarget === 'ebook' && ignoredEbookPairsToAdd.length > 0) {
          const selection = loadLocalEbookSelection();
          const folderUri = selection.folderUri || '';
          void enqueueEbookLibraryOperation(folderUri, async () => {
            const deviceLibrary = await loadCurrentDeviceEbookLibrary(folderUri);
            const prunedBooks = pruneTombstonedEbooks(
              deviceLibrary.books,
              deviceLibrary.deletedBooks,
            ).books;
            await saveEbookLibrary(
              folderUri,
              prunedBooks,
              deviceLibrary.blockedFiles,
              Array.from(new Set([...deviceLibrary.ignoredDuplicatePairs, ...ignoredEbookPairsToAdd])),
              deviceLibrary.knownFilePaths,
              deviceLibrary.deletedBooks,
            );
          }).catch((error) => {
            log.error('[DuplicateCleanup] Không thể lưu dấu ebook không trùng lặp:', error);
            showToast(
              `Đã ghi nhớ lựa chọn cục bộ nhưng chưa cập nhật được JSON ebook: ${error instanceof Error ? error.message : String(error)}`,
              'warning',
            );
          });
        }
        void syncPaperDedupMetadata();
        showToast('Đã giữ lại tất cả sách và đánh dấu không phải trùng lặp!', 'success');
        setDuplicateGroups(null);
        return;
      }

      const deleteIdsList = Array.from(idsToDelete);
      setIsSaving(true);
      let deletionResult: {
        deletedIds: string[];
        failures: BookDeleteFailure[];
        syncError?: string;
        pending?: boolean;
      } = {
        deletedIds: deleteIdsList,
        failures: [] as BookDeleteFailure[],
      };
      if (maintenanceTarget === 'ebook' && !onBatchDeleteBooks) {
        throw new Error('Không thể xóa EPUB vì thao tác xóa file và bản ghi chưa được kết nối.');
      }
      if (onBatchDeleteBooks) {
        setBatchDeleteProgress({
          phase: 'deleting',
          completed: 0,
          total: deleteIdsList.length,
        });
        deletionResult = await onBatchDeleteBooks(
          deleteIdsList,
          setBatchDeleteProgress,
          {
            ignoredDuplicatePairsToAdd: ignoredEbookPairsToAdd,
            deletePairedRecords: false,
          },
        );
      } else {
        setIsSaving(true);
        const remainingBooks = books.filter((b) => !idsToDelete.has(b.id));
        saveAllLocalBooks(remainingBooks);
        if (onBatchUpdateBooks) {
          await onBatchUpdateBooks(remainingBooks);
        }
      }
      await syncPaperDedupMetadata();

      if (deletionResult.failures.length > 0 || deletionResult.syncError) {
        setBatchDeleteFailures(deletionResult.failures);
        log.error('[DuplicateCleanup] Có lỗi khi xóa hoặc đồng bộ sách:', {
          failures: deletionResult.failures,
          syncError: deletionResult.syncError,
        });
        showToast(
          [
            deletionResult.pending
              ? `Đã gửi lệnh xóa ${deletionResult.deletedIds.length} cuốn`
              : `Đã xóa ${deletionResult.deletedIds.length} cuốn`,
            deletionResult.failures.length > 0
              ? `${deletionResult.failures.length} cuốn chưa xóa được: ${deletionResult.failures[0].reason}`
              : '',
            deletionResult.syncError
              ? `Đồng bộ Drive thất bại; sách giấy đã bị xóa cục bộ: ${deletionResult.syncError}`
              : '',
          ].filter(Boolean).join('. '),
          'warning',
          10000,
        );
        const failedIds = new Set(deletionResult.failures.map((failure) => failure.id));
        const retryGroups = duplicateGroups
          .map((group) => ({
            ...group,
            books: group.books.filter((book) =>
              failedIds.has(book.id) || (selectedKeepIds[group.id] || []).includes(book.id),
            ),
          }))
          .filter((group) =>
            group.books.length > 1 && group.books.some((book) => failedIds.has(book.id)),
          );
        setDuplicateGroups(retryGroups.length > 0 ? retryGroups : null);
        setSelectedKeepIds((previous) => {
          const next: Record<string, string[]> = {};
          retryGroups.forEach((group) => {
            next[group.id] = group.books
              .filter((book) => (previous[group.id] || []).includes(book.id))
              .map((book) => book.id);
          });
          return next;
        });
      } else {
        setBatchDeleteFailures([]);
        showToast(
          deletionResult.pending
            ? `Đã gửi lệnh xóa ${deletionResult.deletedIds.length} cuốn; đang đồng bộ nền.`
            : newIgnoredSignatures.length > 0
            ? `Đã xóa ${deletionResult.deletedIds.length} cuốn trùng & ghi nhớ các cuốn giữ lại!`
            : `Đã xóa ${deletionResult.deletedIds.length} cuốn trùng!`,
          deletionResult.pending ? 'info' : 'success',
        );
        setDuplicateGroups(null);
      }
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      setDuplicateCleanupError(message);
      log.error('[DuplicateCleanup] Không thể hoàn tất dọn sách trùng:', err);
      showToast(`Lỗi dọn sách trùng: ${message}`, 'error', 10000);
    } finally {
      setIsSaving(false);
      setBatchDeleteProgress(null);
    }
  };

  const isDuplicateView = Boolean(duplicateGroups && duplicateGroups.length > 0);
  const isReviewView = Boolean(reviewProposals && reviewProposals.length > 0);
  const isExpandedView = isDuplicateView || isReviewView;

  return (
    <div
      className={`fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center ${
        isExpandedView ? 'p-0 sm:p-4' : 'p-3 sm:p-4'
      }`}
      onClick={() => {
        if (duplicateGroups) setDuplicateGroups(null);
        else if (reviewProposals) setReviewProposals(null);
        else onClose();
      }}
    >
      <div
        className={`bg-white shadow-2xl border border-slate-100 overflow-hidden flex flex-col ${
          isExpandedView
            ? 'w-full h-full sm:h-auto sm:max-h-[92vh] sm:max-w-2xl sm:rounded-3xl rounded-none'
            : 'min-h-0 max-w-md w-full rounded-2xl sm:rounded-3xl max-h-[calc(100dvh-1.5rem)] sm:max-h-[88vh]'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header - Ocean Blue Brand Style */}
        <div className="px-4 py-3 bg-[#0284C7] text-white flex items-center justify-between shrink-0 border-b border-sky-700">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-[#10B981] text-white flex items-center justify-center shrink-0 shadow-xs">
              <SettingsIcon className="w-4.5 h-4.5" />
            </div>
            <div>
              <h3 className="text-sm font-extrabold text-white leading-tight">
                {isReviewView
                  ? 'Duyệt Đề Xuất Đổi Tên & Tác Giả'
                  : isDuplicateView
                  ? 'Dọn Dẹp Sách Trùng Lặp'
                  : 'Cấu Hình Kho Sách'}
              </h3>
            </div>
          </div>
          <button
            onClick={() => {
              if (duplicateGroups) setDuplicateGroups(null);
              else if (reviewProposals) setReviewProposals(null);
              else onClose();
            }}
            className="p-1.5 text-white/80 hover:text-white hover:bg-white/10 rounded-xl transition cursor-pointer"
            aria-label="Đóng"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        {reviewProposals ? (
          <div className="flex flex-col flex-1 overflow-hidden">
            <div className="px-4 py-2 bg-purple-50 border-b border-purple-100 flex items-center justify-between text-xs shrink-0">
              <span className="text-purple-950 font-bold text-[11px]">
                Duyệt đổi tên: <strong className="text-[#653f96] font-black">{selectedProposalCount}</strong>/{reviewProposals.length}
              </span>
              <button
                type="button"
                onClick={toggleSelectAllProposals}
                className="text-[11px] font-bold text-[#653f96] hover:text-purple-900 transition flex items-center gap-1 active:scale-95"
              >
                <CheckCheck className="w-3.5 h-3.5" />
                <span>
                  {allProposalsSelected ? 'Bỏ chọn tất cả' : 'Chọn tất cả'}
                </span>
              </button>
            </div>

            <div className="p-3.5 space-y-2.5 overflow-y-auto flex-1 bg-slate-50">
              {reviewProposals.slice(0, visibleProposalLimit).map((proposal, idx) => (
                <div
                  key={proposal.bookId}
                  className={`p-3 rounded-2xl border transition-all select-none space-y-2.5 ${
                    proposal.selected
                      ? 'bg-purple-50/70 border-purple-300 shadow-2xs'
                      : 'bg-white border-slate-200 opacity-80 hover:opacity-100'
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <div
                      onClick={() => toggleProposalSelect(idx)}
                      className="pt-0.5 shrink-0 cursor-pointer"
                    >
                      {proposal.selected ? (
                        <CheckSquare className="w-4.5 h-4.5 text-[#653f96]" />
                      ) : (
                        <Square className="w-4.5 h-4.5 text-slate-400" />
                      )}
                    </div>

                    <div className="flex-1 min-w-0 space-y-2 text-xs">
                      {/* Header: Nút Bật/Tắt Sửa */}
                      <div className="flex items-center justify-end pb-1.5 border-b border-purple-100/60">
                        <button
                          type="button"
                          onClick={() => toggleProposalEditing(idx)}
                          className={`px-2 py-1 rounded-xl text-[10.5px] font-bold transition flex items-center gap-1 shrink-0 cursor-pointer ${
                            proposal.isEditing
                              ? 'bg-[#653f96] text-white shadow-xs'
                              : 'bg-slate-100 hover:bg-purple-100 text-slate-600 hover:text-[#653f96]'
                          }`}
                        >
                          <Pencil className="w-3 h-3" />
                          <span>{proposal.isEditing ? 'Xong' : 'Sửa'}</span>
                        </button>
                      </div>

                      {/* Tên sách */}
                      <div>
                        <div className="text-[10px] font-bold text-slate-400 uppercase">Tên sách:</div>
                        {proposal.isEditing ? (
                          <div className="mt-1">
                            <input
                              type="text"
                              value={proposal.proposedTitle}
                              onChange={(e) => handleUpdateProposalTitle(idx, e.target.value)}
                              onClick={(e) => e.stopPropagation()}
                              className="w-full px-2.5 py-1 text-xs font-bold text-[#653f96] bg-white border border-purple-300 focus:border-[#653f96] rounded-xl focus:outline-none transition"
                              placeholder="Nhập tên sách hiệu chỉnh..."
                            />
                          </div>
                        ) : proposal.titleChanged &&
                          proposal.proposedTitle.trim() !== proposal.originalTitle.trim() ? (
                          <div className="space-y-1">
                            <div className="text-slate-500 line-through text-[11px] whitespace-normal break-words">{proposal.originalTitle}</div>
                            <div className="text-[#653f96] font-bold flex items-start gap-1">
                              <ArrowRight className="w-3 h-3 text-[#653f96] shrink-0 mt-0.5" />
                              <span className="whitespace-normal break-words">{proposal.proposedTitle}</span>
                            </div>
                          </div>
                        ) : proposal.titleChanged ? (
                          <div className="text-[#653f96] font-semibold whitespace-normal break-words">
                            Giữ nguyên tên gốc: {proposal.originalTitle}
                          </div>
                        ) : (
                          <div className="text-slate-800 font-semibold whitespace-normal break-words">{proposal.originalTitle}</div>
                        )}
                      </div>

                      {/* Tác giả */}
                      {(proposal.authorChanged || proposal.originalAuthor || proposal.isEditing) && (
                        <div className="pt-1.5 border-t border-purple-100/60">
                          <div className="text-[10px] font-bold text-slate-400 uppercase">Tác giả:</div>
                          {proposal.isEditing ? (
                            <div className="mt-1">
                              <input
                                type="text"
                                value={proposal.proposedAuthor}
                                onChange={(e) => handleUpdateProposalAuthor(idx, e.target.value)}
                                onClick={(e) => e.stopPropagation()}
                                className="w-full px-2.5 py-1 text-xs font-bold text-[#653f96] bg-white border border-purple-300 focus:border-[#653f96] rounded-xl focus:outline-none transition"
                                placeholder="Nhập tên tác giả hiệu chỉnh..."
                              />
                            </div>
                          ) : proposal.authorChanged &&
                            proposal.proposedAuthor.trim() !== proposal.originalAuthor.trim() ? (
                            <div className="space-y-1">
                              <div className="text-slate-500 line-through text-[11px] whitespace-normal break-words">{proposal.originalAuthor || 'Chưa rõ'}</div>
                              <div className="text-[#653f96] font-bold flex items-start gap-1">
                                <ArrowRight className="w-3 h-3 text-[#653f96] shrink-0 mt-0.5" />
                                <span className="whitespace-normal break-words">{proposal.proposedAuthor}</span>
                              </div>
                            </div>
                          ) : proposal.authorChanged ? (
                            <div className="text-[#653f96] font-semibold whitespace-normal break-words">
                              Giữ nguyên tác giả gốc: {proposal.originalAuthor || 'Chưa rõ'}
                            </div>
                          ) : (
                            <div className="text-slate-800 font-semibold whitespace-normal break-words">{proposal.originalAuthor || 'Chưa rõ'}</div>
                          )}
                        </div>
                      )}

                      {/* Nguồn tra cứu */}
                      {proposal.sources.length > 0 && !proposal.isEditing && (
                        <div className="pt-1.5 border-t border-purple-100/60">
                          <div className="text-[10px] font-bold text-slate-400 uppercase">Nguồn tra cứu đối chiếu:</div>
                          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
                            {proposal.sources.slice(0, 3).map((source) => (
                              <a
                                key={`${source.provider}-${source.url}`}
                                href={source.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(event) => event.stopPropagation()}
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-sky-700 underline"
                              >
                                <ExternalLink className="w-3 h-3" />
                                {source.provider}: {source.title}
                              </a>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
              {reviewProposals.length > visibleProposalLimit && (
                <button
                  type="button"
                  onClick={() => setVisibleProposalLimit((prev) => prev + 50)}
                  className="w-full py-2.5 rounded-2xl border border-purple-200 bg-white text-xs font-bold text-[#653f96] hover:bg-purple-50 transition cursor-pointer"
                >
                  Hiển thị thêm ({reviewProposals.length - visibleProposalLimit} đề xuất còn lại)
                </button>
              )}
            </div>

            <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-100 flex items-center justify-between gap-2 shrink-0">
              <button
                type="button"
                onClick={handleDismissAllProposals}
                className="px-3 py-2 text-xs font-bold text-slate-600 hover:bg-slate-200/60 rounded-xl transition"
              >
                Bỏ qua
              </button>
              <button
                type="button"
                onClick={handleApplyApprovedProposals}
                disabled={isSaving || selectedProposalCount === 0}
                className="flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-[#653f96] hover:bg-[#52327c] rounded-xl shadow-xs transition disabled:opacity-50"
              >
                <Check className="w-4 h-4" />
                <span>
                  {isSaving
                    ? 'Đang áp dụng...'
                    : `Áp dụng (${selectedProposalCount})`}
                </span>
              </button>
            </div>
          </div>
        ) : duplicateGroups ? (
          <div className="min-h-0 flex flex-col flex-1 overflow-hidden">
            <div className="shrink-0 flex items-center justify-between gap-2 border-b border-rose-100 bg-rose-50 px-4 py-2">
              <span className="text-xs font-bold text-rose-900">
                {duplicateGroups.length} nhóm trùng cần duyệt
              </span>
              <span className="text-[10px] text-rose-700">Vuốt lên/xuống để xem toàn bộ</span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain touch-pan-y p-3 space-y-2.5 bg-slate-50/70">
              {duplicateCleanupError && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900"
                >
                  <div className="font-bold">Không thể hoàn tất dọn sách trùng</div>
                  <p className="mt-1 whitespace-pre-wrap break-words">{duplicateCleanupError}</p>
                </div>
              )}
              {batchDeleteFailures.length > 0 && (
                <div
                  role="alert"
                  className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950"
                >
                  <div className="font-bold">
                    Không xóa được {batchDeleteFailures.length} mục; bản ghi vẫn được giữ lại:
                  </div>
                  <ul className="mt-2 space-y-2">
                    {batchDeleteFailures.map((failure) => (
                      <li key={failure.id} className="border-t border-amber-200 pt-2 first:border-0 first:pt-0">
                        <div className="font-semibold">{failure.title}</div>
                        {failure.filePath && (
                          <div className="mt-0.5 break-all text-[10px]">{failure.filePath}</div>
                        )}
                        <div className="mt-0.5 whitespace-pre-wrap break-words">
                          Nguyên nhân: {failure.reason}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {duplicateGroups.slice(0, visibleDuplicateLimit).map((group, groupIdx) => {
                const groupKeepIds = selectedKeepIds[group.id] || [];
                return (
                  <div
                    key={group.id}
                    className="bg-white border border-slate-200/80 rounded-2xl p-3 shadow-3xs space-y-2"
                  >
                    {/* Header nhóm: chỉ giữ lại thứ tự nhóm + số cuốn trùng */}
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-black text-rose-900 bg-rose-50 border border-rose-100 px-2.5 py-0.5 rounded-lg">
                        Nhóm #{groupIdx + 1} ({group.books.length} cuốn trùng)
                      </span>
                    </div>

                    {/* Danh sách sách trong nhóm để chọn giữ lại */}
                    <div className="space-y-1.5">
                      {group.books.map((book) => {
                        const isSelected = groupKeepIds.includes(book.id);
                        return (
                          <div
                            key={book.id}
                            onClick={() => {
                              setSelectedKeepIds((prev) => {
                                const currentList = prev[group.id] || [];
                                const exists = currentList.includes(book.id);
                                const updated = exists
                                  ? currentList.filter((id) => id !== book.id)
                                  : [...currentList, book.id];
                                return { ...prev, [group.id]: updated };
                              });
                            }}
                            className={`flex items-center gap-2.5 p-2 rounded-xl border transition cursor-pointer select-none ${
                              isSelected
                                ? 'border-[#88284c] bg-rose-50/60 shadow-3xs'
                                : 'border-slate-100 hover:border-slate-200 bg-slate-50/70 opacity-60'
                            }`}
                          >
                            <div className="shrink-0">
                              <div
                                className={`w-4 h-4 rounded-md border flex items-center justify-center transition ${
                                  isSelected
                                    ? 'border-[#88284c] bg-[#88284c] text-white'
                                    : 'border-slate-300 bg-white'
                                }`}
                              >
                                {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
                              </div>
                            </div>
                            <div className="min-w-0 flex-1">
                              <span className="block font-bold text-slate-800 text-xs sm:text-[13px] whitespace-normal break-words leading-relaxed">
                                {book.title}
                              </span>
                              {maintenanceTarget === 'ebook' &&
                                'filePath' in book &&
                                typeof book.filePath === 'string' && (
                                <span className="mt-0.5 block text-[10px] leading-relaxed text-slate-500 break-all">
                                  {book.author || 'Chưa rõ'} · {book.filePath}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              {duplicateGroups.length > visibleDuplicateLimit && (
                <button
                  type="button"
                  onClick={() => setVisibleDuplicateLimit((prev) => prev + 40)}
                  className="w-full py-2.5 rounded-2xl border border-rose-200 bg-white text-xs font-bold text-[#88284c] hover:bg-rose-50 transition cursor-pointer"
                >
                  Hiển thị thêm ({duplicateGroups.length - visibleDuplicateLimit} nhóm còn lại)
                </button>
              )}
            </div>

            {/* Footer Buttons */}
            <div className="px-4 py-3 bg-white border-t border-slate-100 shrink-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
              {maintenanceTarget === 'ebook' && (
                <p className="mb-2 text-[10px] leading-relaxed text-amber-700">
                  Xác nhận sẽ xóa bản ghi JSON và file EPUB của các cuốn bỏ; nếu không xóa được file, bản ghi sẽ được giữ lại.
                </p>
              )}
              <div className="flex gap-2.5">
                <button
                  type="button"
                  onClick={() => setDuplicateGroups(null)}
                  className="flex-1 py-2.5 text-xs font-bold text-slate-600 hover:bg-slate-100 rounded-xl transition active:scale-95 cursor-pointer text-center"
                >
                  Hủy bỏ
                </button>
                <button
                  type="button"
                  onClick={handleConfirmKeepDuplicates}
                  disabled={isSaving}
                  className="flex-[2] py-2.5 text-xs font-bold text-white bg-[#88284c] hover:bg-[#6e1e3b] rounded-xl shadow-xs transition active:scale-95 disabled:opacity-50 flex items-center justify-center gap-1.5 cursor-pointer text-center"
                >
                  {isSaving ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>
                        {batchDeleteProgress?.phase === 'saving'
                          ? 'Đang lưu danh sách...'
                          : batchDeleteProgress?.phase === 'syncing'
                            ? 'Đang đồng bộ trạng thái...'
                          : batchDeleteProgress
                            ? `Đang xóa ${batchDeleteProgress.completed}/${batchDeleteProgress.total}...`
                            : 'Đang xử lý...'}
                      </span>
                    </>
                  ) : (
                    <>
                      <Check className="w-4 h-4" />
                      <span>{maintenanceTarget === 'ebook' ? 'Xác nhận & xóa EPUB' : 'Xác nhận'}</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50/50 p-3 sm:p-4 space-y-2.5">

            <GeminiApiKeySection
              apiKeys={apiKeys}
              sharedGroupKeysCount={sharedGroupKeysCount}
              isExpanded={isKeySectionExpanded}
              onToggleExpanded={() => setIsKeySectionExpanded(!isKeySectionExpanded)}
              shareKeys={shareKeys}
              onToggleShareKeys={() => handleToggleShareKeys(!shareKeys)}
              newKeyInput={newKeyInput}
              onNewKeyInputChange={(value) => {
                setNewKeyInput(value);
                setKeyTestSummary('');
              }}
              draftKeyCount={draftKeyCount}
              keyTestSummary={keyTestSummary}
              isTestingKeyGroup={isTestingKeyGroup}
              onAddKey={handleAddKey}
              onClearKeyGroup={handleClearKeyGroup}
            />

            {!IS_BUILD_AAB && (
              <ZLibrarySettingsSection
                isOpen={isOpen}
                isDriveConnected={Boolean(spreadsheetInfo?.id)}
                canSyncToDrive={Boolean(
                  spreadsheetInfo?.id &&
                  currentUser &&
                  (currentUser.userRole === 'ADMIN' || currentUser.userRole === 'EDITOR'),
                )}
                onSyncConfig={async (nextConfig) => {
                  if (
                    !currentUser ||
                    (currentUser.userRole !== 'ADMIN' && currentUser.userRole !== 'EDITOR') ||
                    !spreadsheetInfo?.id
                  ) {
                    return false;
                  }
                  const token = await getAccessToken();
                  if (!token || !spreadsheetInfo?.id) return false;
                  const ok = await saveZLibraryConfigToSheetConfig(
                    token,
                    spreadsheetInfo.id,
                    nextConfig,
                    currentUser.userRole,
                  );
                  if (ok) {
                    showToast('Đã đồng bộ cấu hình Z-Library lên Drive!', 'success');
                  }
                  return ok;
                }}
              />
            )}

            <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1">
              {([
                { id: 'paper' as const, label: 'Kho sách', count: paperBooks.length },
                { id: 'ebook' as const, label: 'Ebook', count: ebookBooks.length },
              ]).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  disabled={isDeduplicating || isNormalizing || Boolean(duplicateGroups)}
                  onClick={() => {
                    setReviewProposals(null);
                    setMaintenanceTarget(tab.id);
                  }}
                  aria-pressed={maintenanceTarget === tab.id}
                  className={`min-h-10 rounded-lg px-3 text-xs font-bold transition disabled:opacity-50 ${
                    maintenanceTarget === tab.id
                      ? 'bg-white text-[#0284C7] shadow-sm'
                      : 'text-slate-500'
                  }`}
                >
                  {tab.label} ({tab.count})
                </button>
              ))}
            </div>

            <section
              aria-label={`Thiết lập ${maintenanceTarget === 'ebook' ? 'kho ebook' : 'kho sách giấy'}`}
              className={`space-y-3 rounded-2xl border-2 p-3 ${
                maintenanceTarget === 'ebook'
                  ? 'border-emerald-200 bg-emerald-50/20'
                  : 'border-sky-200 bg-sky-50/20'
              }`}
            >
              <div className="flex items-center justify-between gap-2 px-1">
                <div className="min-w-0">
                  <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-500">
                    Thiết lập riêng cho
                  </span>
                  <span className="block truncate text-sm font-black text-slate-800">
                    {maintenanceTarget === 'ebook' ? 'Kho ebook' : 'Kho sách giấy'}
                  </span>
                </div>
                <span className="shrink-0 rounded-lg bg-white/80 px-2.5 py-1 text-[11px] font-bold text-slate-600">
                  {books.length.toLocaleString('vi-VN')} cuốn
                </span>
              </div>

            {/* 2. DỌN SÁCH TRÙNG LẶP */}
            <div className="bg-emerald-50/40 rounded-2xl border border-emerald-100/60 p-3.5 shadow-3xs flex items-center justify-between gap-3">
              <div className="space-y-0.5 min-w-0 flex-1">
                <span className="text-xs font-black text-slate-800 block leading-tight">
                  Dọn sách trùng lặp
                </span>
                <span className="text-xs font-bold text-slate-500 block leading-tight">
                  {isDeduplicating && dedupProgress
                    ? `${dedupProgress.current}/${dedupProgress.total} cuốn`
                    : `${dedupScannedCount}/${totalBooks} cuốn`}
                </span>
              </div>

              <button
                type="button"
                onClick={handleManualDeduplicate}
                disabled={isDeduplicating || books.length === 0}
                className="px-3.5 py-2 bg-[#EA580C] hover:bg-[#c2410c] text-white text-xs font-bold rounded-xl transition flex items-center gap-1.5 shrink-0 disabled:opacity-50 active:scale-95 cursor-pointer shadow-xs"
              >
                {isDeduplicating ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>{dedupProgress ? `${dedupProgress.percent}%` : 'Đang quét...'}</span>
                  </>
                ) : (
                  <>
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Dọn ngay</span>
                  </>
                )}
              </button>
            </div>

            {/* 3. ĐỐI CHIẾU EBOOK */}
            {maintenanceTarget === 'ebook' && (
            <div className="bg-white rounded-2xl border border-slate-100 p-3.5 space-y-2 shadow-3xs">
              <span className="text-xs font-black text-slate-800 block leading-tight">
                Kho sách ebook
              </span>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  readOnly
                  value={ebookSelection.folderName}
                  placeholder="Chưa chọn thư mục"
                  aria-label="Thư mục ebook đã chọn"
                  className="min-w-0 flex-1 px-2.5 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl text-slate-600"
                />
                <button
                  type="button"
                  onClick={hasAttachedEbookFolder ? handleDisconnectEbookLibrary : handlePickEbookFolder}
                  disabled={
                    isSelectingEbookFolder ||
                    (hasAttachedEbookFolder && (
                      isScanningEbooks ||
                      isLibraryScanning ||
                      isAutoNormalizing ||
                      isNormalizing
                    ))
                  }
                  className={`px-2.5 py-2 text-xs font-bold rounded-xl flex items-center gap-1 shrink-0 disabled:opacity-40 ${
                    hasAttachedEbookFolder
                      ? 'bg-rose-50 hover:bg-rose-100 text-rose-700'
                      : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
                  }`}
                  title={hasAttachedEbookFolder
                    ? 'Gỡ kho ebook khỏi ứng dụng; giữ nguyên file và JSON trong thư mục'
                    : 'Chọn thư mục ebook'}
                >
                  {isSelectingEbookFolder || isScanningEbooks ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : hasAttachedEbookFolder ? (
                    <X className="w-3.5 h-3.5" />
                  ) : (
                    <FolderOpen className="w-3.5 h-3.5" />
                  )}
                  {isSelectingEbookFolder
                    ? 'Đang đọc...'
                    : isScanningEbooks && hasAttachedEbookFolder
                      ? 'Đang quét...'
                      : hasAttachedEbookFolder
                        ? 'Gỡ kho'
                        : 'Chọn'}
                </button>
                <input
                  ref={(input) => {
                    ebookFolderInputRef.current = input;
                    input?.setAttribute('webkitdirectory', '');
                    input?.setAttribute('directory', '');
                  }}
                  type="file"
                  multiple
                  accept=".epub"
                  className="hidden"
                  aria-label="Chọn thư mục ebook"
                  onChange={(event) => {
                    const files = Array.from(event.currentTarget.files || []);
                    if (files.length > 0) handleSelectEbookFolder(files);
                    event.currentTarget.value = '';
                  }}
                />
              </div>
              <span className="text-[10px] text-slate-500">
                {isSelectingEbookFolder && ebookMetadataProgress
                  ? `Đang đọc metadata EPUB ${ebookMetadataProgress.processed.toLocaleString('vi-VN')}/${ebookMetadataProgress.total.toLocaleString('vi-VN')}`
                  : (isSelectingEbookFolder || isScanningEbooks || isLibraryScanning) && ebookFolderScanProgress
                    ? `Đang quét ${ebookFolderScanProgress.scannedItems.toLocaleString('vi-VN')} mục · ${ebookFolderScanProgress.ebookCount.toLocaleString('vi-VN')} EPUB`
                    : isScanningEbooks || isLibraryScanning
                      ? ebookScanProgress.stage === 'reading-metadata'
                        ? `Đang đọc metadata ${ebookScanProgress.completed?.toLocaleString('vi-VN') || 0}/${ebookScanProgress.total?.toLocaleString('vi-VN') || 0} EPUB`
                        : ebookScanProgress.stage === 'matching'
                          ? `Đang ghép ${ebookScanProgress.ebookCount?.toLocaleString('vi-VN') || 0} EPUB với sách giấy…`
                            : ''
                      : ''}
              </span>
            </div>
            )}

            {/* 4. HIỆU CHỈNH KHO SÁCH */}
            <div className="bg-white rounded-2xl border border-slate-100 p-3.5 space-y-3 shadow-3xs">
              <div className="flex items-center justify-between gap-2">
                <div className="space-y-0.5 min-w-0 flex-1">
                  <span className="text-xs font-black text-slate-800 block leading-tight">
                    Hiệu chỉnh kho sách
                  </span>
                </div>

                <div
                  title="Chỉ tính sách đủ các trường đang chọn (giá trị không tìm thấy là NONE) và đã xử lý xong đề xuất tên/tác giả."
                  className="px-3 py-1 bg-purple-50 text-[#653f96] text-xs font-extrabold rounded-xl shrink-0 text-center leading-tight"
                >
                  {normalizedCount}/{totalBooks}
                </div>
              </div>

              {/* Hàng: AI tự động với nút gạt Switch */}
              <div className="p-2 px-3 bg-white border border-purple-100/90 rounded-xl flex items-center justify-between shadow-3xs">
                <span className="text-xs font-bold text-slate-800">
                  AI tự động
                </span>
                <button
                  type="button"
                  onClick={() => handleToggleAutoNormalize(!autoNormalize)}
                  className={`w-10 h-5.5 flex items-center rounded-full p-0.5 transition-colors cursor-pointer ${
                    autoNormalize ? 'bg-[#8233ff]' : 'bg-slate-300'
                  }`}
                >
                  <div
                    className={`bg-white w-4.5 h-4.5 rounded-full shadow-md transform transition-transform ${
                      autoNormalize ? 'translate-x-4.5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              {/* Chọn các trường thông tin được hiệu chỉnh */}
              <div className="p-2.5 bg-slate-50 border border-purple-100/70 rounded-xl space-y-1.5 shadow-3xs">
                <div className="flex items-center justify-between text-[11px] font-bold text-slate-700">
                  <span>Trường hiệu chỉnh ({selectedNormalizeFields.length}/6):</span>
                  <button
                    type="button"
                    onClick={async () => {
                      const allKeys = NORMALIZE_FIELD_OPTIONS.map((f) => f.key);
                      const updated = selectedNormalizeFields.length === allKeys.length
                        ? (['category', 'summary'] as NormalizeFieldKey[])
                        : allKeys;
                      setSelectedNormalizeFields(updated);
                      await onSaveSettings(maintenanceTarget === 'ebook'
                        ? { ...settings, normalizeEbookFields: updated }
                        : { ...settings, normalizeFields: updated });
                    }}
                    className="text-[10px] text-[#653f96] hover:underline cursor-pointer font-bold"
                  >
                    {selectedNormalizeFields.length === NORMALIZE_FIELD_OPTIONS.length ? 'Rút gọn' : 'Chọn tất cả'}
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {NORMALIZE_FIELD_OPTIONS.map((field) => {
                    const isChecked = selectedNormalizeFields.includes(field.key);
                    return (
                      <button
                        key={field.key}
                        type="button"
                        onClick={() => handleToggleNormalizeField(field.key)}
                        className={`flex items-center gap-1.5 py-1.5 px-2 rounded-lg border text-[11px] transition active:scale-95 cursor-pointer select-none ${
                          isChecked
                            ? 'bg-purple-50 text-[#653f96] border-purple-300 shadow-3xs font-bold'
                            : 'bg-white text-slate-500 border-slate-200 hover:border-slate-300 font-medium'
                        }`}
                      >
                        <div
                          className={`w-3.5 h-3.5 rounded flex items-center justify-center text-[10px] shrink-0 transition ${
                            isChecked ? 'bg-[#653f96] text-white' : 'border border-slate-300 bg-white'
                          }`}
                        >
                          {isChecked && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                        </div>
                        <span className="truncate">{field.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Progress: AI processed percentage and pending reviews */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 text-xs text-slate-700">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-semibold">Hiệu chỉnh thành công: </span>
                    <span className="font-bold text-[#653f96]">
                      {Math.round((normalizedCount / (totalBooks || 1)) * 100)}%
                    </span>
                    {activeReviewCount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          const currentProposals = pendingReviewAccumulatorRef.current.length > 0
                            ? pendingReviewAccumulatorRef.current
                            : loadTargetPendingReviews();
                          if (currentProposals.length > 0) {
                            setReviewProposals([...currentProposals]);
                          }
                        }}
                        title={`${activeReviewCount} cuốn sách cần duyệt đổi tên/tác giả (Bấm để xem)`}
                        className="px-2 py-0.5 rounded-lg bg-rose-50 border border-rose-200 text-[11px] font-black text-rose-600 hover:bg-rose-100 transition cursor-pointer"
                      >
                        !{activeReviewCount} Chờ duyệt
                      </button>
                    )}
                  </div>
                  {currentBatchText && (
                    <span className="text-[11px] font-medium text-[#653f96] truncate">
                      {currentBatchText}
                    </span>
                  )}
                </div>
                <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-[#8233ff] transition-all duration-300 rounded-full"
                    style={{ width: `${Math.round((normalizedCount / (totalBooks || 1)) * 100)}%` }}
                  />
                </div>
              </div>

              {/* Bottom: Hàng nút thao tác cân đối */}
              <div className="space-y-2 pt-1.5 border-t border-slate-100">
                <div className="flex items-center gap-1.5">
                  {isNormalizing ? (
                    <button
                      type="button"
                      onClick={handleStopNormalize}
                      disabled={isStopRequested}
                      className="flex-1 h-9 bg-amber-500 hover:bg-amber-600 disabled:opacity-70 text-white text-xs font-bold rounded-xl transition flex items-center justify-center gap-1.5 active:scale-95 cursor-pointer disabled:cursor-not-allowed shadow-3xs whitespace-nowrap min-w-0"
                    >
                      {isStopRequested
                        ? <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
                        : <Pause className="w-3.5 h-3.5 shrink-0" />}
                      <span>{isStopRequested ? 'Đang dừng...' : 'Dừng'}</span>
                    </button>
                  ) : !autoNormalize ? (
                    <button
                      type="button"
                      onClick={handleStartNormalize}
                      disabled={isAutoNormalizing || isResettingAiStatus}
                      className={`flex-1 h-9 px-3 bg-[#8233ff] hover:bg-[#6f24e6] disabled:opacity-50 text-white text-xs font-bold rounded-xl transition flex items-center justify-center gap-1.5 active:scale-95 cursor-pointer shadow-3xs whitespace-nowrap min-w-0 ${
                        pendingBooks.length === 0 ? 'opacity-65' : ''
                      }`}
                    >
                      <Sparkles className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        {isAutoNormalizing
                          ? 'Đang chạy AI tự động...'
                          : isResettingAiStatus
                          ? 'Đang đặt lại...'
                          : pendingBooks.length === 0
                          ? 'Đã hiệu chỉnh hết'
                          : hasNormalizationInProgress
                          ? `Tiếp tục hiệu chỉnh (${pendingBooks.length})`
                          : pendingBooks.length > 0 && pendingBooks.length < totalBooks
                          ? `Hiệu chỉnh thủ công (${pendingBooks.length})`
                          : 'Hiệu chỉnh thủ công'}
                      </span>
                    </button>
                  ) : null}

                  <button
                    type="button"
                    onClick={handleResetAiStatus}
                    disabled={isNormalizing || isAutoNormalizing || isResettingAiStatus || books.length === 0}
                    className={`${
                      !autoNormalize || isNormalizing ? 'px-2.5 shrink-0' : 'w-full'
                    } h-9 bg-purple-50 hover:bg-purple-100 disabled:opacity-40 text-[#653f96] border border-purple-200/60 text-xs font-bold rounded-xl transition active:scale-95 cursor-pointer flex items-center justify-center gap-1 whitespace-nowrap`}
                    title="Đặt lại trạng thái để hiệu chỉnh lại từ đầu"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${isResettingAiStatus ? 'animate-spin' : ''}`} />
                    <span>{isResettingAiStatus ? 'Đang đặt lại...' : 'Làm lại'}</span>
                  </button>
                </div>
              </div>
            </div>

            {/* BẢNG XEM NHANH & THÊM QUY TẮC CỘNG ĐỒNG */}
            <CommunityRulesPanel
              showToast={showToast}
              categories={settings.categoriesList}
              spreadsheetId={spreadsheetInfo?.id}
            />

            {/* XÓA DỮ LIỆU SÁCH GIẤY TRÊN MÁY */}
            {maintenanceTarget === 'paper' && (
            <div className="bg-rose-50/50 rounded-2xl border border-rose-100/80 p-3.5 shadow-3xs flex items-center justify-between gap-3">
              <div className="space-y-0.5 min-w-0 flex-1">
                <span className="text-xs font-black text-rose-900 block leading-tight">
                  Xóa dữ liệu trên máy
                </span>
              </div>

              <button
                type="button"
                onClick={() => setShowClearConfirm(true)}
                disabled={books.length === 0}
                className="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold rounded-xl transition flex items-center gap-1.5 shrink-0 disabled:opacity-50 active:scale-95 cursor-pointer shadow-xs"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Xóa tất cả</span>
              </button>
            </div>
            )}
            </section>

            {/* Phiên bản và công cụ hỗ trợ dùng chung */}
            <div className="flex items-center justify-between gap-2 px-1 py-1">
              <span className="min-w-0 text-[11px] font-semibold text-slate-500">
                Phiên bản v{CURRENT_APP_VERSION}
              </span>

              <div className="flex shrink-0 gap-1.5">
                <button
                  type="button"
                  onClick={async () => {
                    const res = await downloadLogs(CURRENT_APP_VERSION);
                    showToast(res.message, res.success ? 'success' : 'error');
                  }}
                  className="rounded-lg bg-white px-2.5 py-1.5 text-[11px] font-bold text-slate-700 transition hover:bg-slate-100"
                >
                  <span>{Capacitor.isNativePlatform() ? 'Chia sẻ log' : 'Tải log'}</span>
                </button>
                {onCheckUpdates && (
                  <button
                    type="button"
                    onClick={onCheckUpdates}
                    className="flex items-center gap-1 rounded-lg bg-[#0284C7] px-2.5 py-1.5 text-[11px] font-bold text-white transition hover:bg-[#0369a1]"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>Cập nhật</span>
                  </button>
                )}
              </div>
            </div>

            </div>

            {/* Footer Actions */}
            <div className="shrink-0 border-t border-slate-100 bg-white px-4 py-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
              <button
                type="button"
                onClick={onClose}
                className="flex min-h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-[#0284C7] px-4 py-2.5 text-xs font-bold text-white shadow-xs transition hover:bg-[#0369a1] active:scale-[0.99]"
              >
                <Check className="w-4 h-4" />
                <span>Xong</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* POPUP NATIVE XÁC NHẬN XÓA TẤT CẢ SÁCH (ĐƠN GIẢN, GỌN GÀNG) */}
      {showClearConfirm && (
        <div
          className="fixed inset-0 z-60 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
          onClick={() => setShowClearConfirm(false)}
        >
          <div
            className="w-full max-w-xs bg-white rounded-3xl shadow-2xl border border-slate-100 p-5 space-y-4 text-center transform animate-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-12 h-12 rounded-2xl bg-rose-50 text-rose-600 border border-rose-100 flex items-center justify-center mx-auto shadow-3xs">
              <Trash2 className="w-6 h-6" />
            </div>

            <div className="space-y-1">
              <h3 className="text-sm font-black text-slate-900">
                Xóa tất cả sách trên máy?
              </h3>
              <p className="text-xs text-slate-500 leading-normal">
                Toàn bộ <strong className="text-rose-600 font-bold">{books.length} cuốn</strong> sẽ được xóa khỏi thiết bị. Dữ liệu trên Google Sheet vẫn an toàn.
              </p>
            </div>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowClearConfirm(false)}
                className="flex-1 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition active:scale-95 cursor-pointer"
              >
                Hủy bỏ
              </button>
              <button
                type="button"
                onClick={async () => {
                  setShowClearConfirm(false);
                  if (onClearLocalBooksOnly) {
                    await onClearLocalBooksOnly();
                  }
                }}
                className="flex-1 py-2.5 bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold rounded-xl transition active:scale-95 cursor-pointer shadow-xs"
              >
                Xác nhận xóa
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
