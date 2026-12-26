import { Suspense, useState, useEffect, useCallback, useRef } from 'react';
import { Capacitor } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import { useKeepScreenAwake } from './hooks/useKeepScreenAwake';
import { StatusBar, Style } from '@capacitor/status-bar';
import {
  BookRecord,
  DeletedEbookTombstone,
  EbookBookmark,
  EbookRecord,
  BookDeleteFailure,
  EbookLibraryFile,
  EbookRefreshProgress,
  LibrarySettings,
  SyncedReaderPrefs,
  SyncedRecentEbooksState,
  SyncedTtsPrefs,
  SyncedZLibraryQuotaState,
  SyncedZLibraryTasteState,
  AuthUser,
  UserRole,
} from './types';
import {
  initLocalBooksStorage,
  loadLocalBooks,
  saveAllLocalBooks,
  upsertLocalBook,
  deleteLocalBook,
  batchDeleteLocalBooks,
  batchUpsertLocalBooks,
  loadLocalSettings,
  saveLocalSettings,
  setLastDriveSyncTimestamp,
  getLastDriveSyncTimestamp,
  getPendingBookMutations,
  DEFAULT_CATEGORIES,
  clearAllLocalBooks,
  resolveNormalizeFields,
} from './utils/localBooksStorage';
import { resolveCategoryForSave, syncCategoriesWithBooks } from './utils/categoryMatcher';
import { recordLibraryTabInteraction } from './utils/bookSort';
import { Navbar, NavTabType } from './components/Navbar';
import { BookTableView } from './components/BookTableView';
import { SplashScreen } from './components/SplashScreen';
import { lazyWithRetry } from './utils/lazyWithRetry';
const BatchScanner = lazyWithRetry(
  () => import('./components/BatchScanner').then((module) => ({ default: module.BatchScanner })),
  'BatchScanner'
);
const EpubTranslatorView = lazyWithRetry(
  () => import('./components/EpubTranslatorView').then((module) => ({ default: module.EpubTranslatorView })),
  'EpubTranslatorView'
);
const AddEditBookModal = lazyWithRetry(
  () => import('./components/AddEditBookModal').then((module) => ({ default: module.AddEditBookModal })),
  'AddEditBookModal'
);
const ReaderView = lazyWithRetry(
  () => import('./components/ReaderView').then((module) => ({ default: module.ReaderView })),
  'ReaderView'
);
const DataSyncModal = lazyWithRetry(
  () => import('./components/DataSyncModal').then((module) => ({ default: module.DataSyncModal })),
  'DataSyncModal'
);
const SettingsModal = lazyWithRetry(
  () => import('./components/SettingsModal').then((module) => ({ default: module.SettingsModal })),
  'SettingsModal'
);
const FamilyShareModal = lazyWithRetry(
  () => import('./components/FamilyShareModal').then((module) => ({ default: module.FamilyShareModal })),
  'FamilyShareModal'
);
const AppUpdateModal = lazyWithRetry(
  () => import('./components/AppUpdateModal').then((module) => ({ default: module.AppUpdateModal })),
  'AppUpdateModal'
);
import { useToast } from './context/ToastContext';
import { setupBackButtonListener, registerBackButtonHandler } from './services/backButtonService';
import { useAutoUpdate } from './hooks/useAutoUpdate';
import { CURRENT_APP_VERSION } from './version';
import { IS_BUILD_AAB } from './config/buildConfig';
import {
  googleSignIn,
  googleLogout,
  initAuth,
  getAccessToken,
  isGoogleTokenValid,
  handleTokenErrorAndReauthorize,
  ensureFirebaseAuthUser,
} from './services/googleAuthService';
import { setupNetworkRecoveryListener } from './services/networkService';
import { setupAppLifecycleListener } from './services/appLifecycleService';
import {
  createNewLibrarySpreadsheet,
  syncBooksTwoWay,
  determineCurrentUserRole,
  synchronizeDrivePermissionsWithJsonMembers,
  autoDiscoverCentralVault,
  tagSpreadsheetAsAppCreated,
  updateSheetConfigStatus,
  fetchSheetConfigMetadata,
  fetchFamilyMembers,
  unlinkWorkspace,
  SpreadsheetInfo,
  checkSpreadsheetStatusOnDrive,
  removeKnownSpreadsheet,
  saveKnownSpreadsheet,
  saveUserApiKeyToSheetConfig,
  syncUserApiKeyWithSheetConfig,
  syncZLibraryConfigWithSheetConfig,
  fetchAllSharedApiKeys,
  syncSheetConfigVaultName,
  saveCategoriesListToSheetConfig,
  syncCategoriesListWithSheetConfig,
} from './services/driveSyncService';
import {
  batchNormalize,
  getStoredGeminiApiKeys,
  saveStoredGeminiApiKeys,
  saveStoredSharedGeminiApiKeys,
  clearStoredSharedGeminiApiKeys,
} from './services/geminiService';
import {
  isMetadataNotFound,
  METADATA_NOT_FOUND,
  resolveMetadataCategory,
  resolveMetadataText,
} from './utils/metadataSentinel';
import {
  getMissingAiFields,
  groupBooksByMissingAiFields,
  isAiNormalizationCompleteForPair,
  markAiFieldsComplete,
} from './utils/normalizationProgress';
import { batchFindBookCovers, PrecomputedCoverHint } from './services/bookCoverService';
import { scheduleWhenIdle } from './utils/scheduleWhenIdle';
import {
  loadPendingTitleAuthorProposalsForCollection,
  PENDING_REVIEWS_CHANGED_EVENT,
  TitleAuthorProposal,
  updatePendingProposalCovers,
  upsertPendingTitleAuthorProposals,
} from './utils/pendingReviewStorage';
import { checkAndHandleFirstLaunch } from './utils/cleanSlateService';
import {
  createBookRuleNormalizer,
  getActiveLearnedRules,
  guardAiProposalWithRules,
  syncStartupCloudRulesOnce,
} from './services/curationLearningService';
import { 
  consumeAssignedFileForMember, 
  publishAssignedFilesForMembers,
} from './services/firebaseShareRelayService';
import { log } from './utils/logger';
import { normalizeInterruptedJobsOnStartup } from './services/epubCheckpointDb';
import {
  loadLocalEbookBookIds,
  saveLocalEbookBookIds,
  loadLocalEbookFilePaths,
  saveLocalEbookFilePaths,
  loadLocalEbookSelection,
  hasAttachedEbookLibrary,
  disconnectLocalEbookLibrary,
  saveLocalEbookLastScanAt,
  saveLocalEbookSelection,
} from './utils/localEbookStorage';
import type { LocalEbookFilePaths, LocalEbookSelection } from './utils/localEbookStorage';
import { EbookFolderPicker } from '@khosach/ebook-folder-picker';
import type { EbookFolderContents, EpubMetadata } from '@khosach/ebook-folder-picker';
import {
  applySyncedRecentEbooksToBooks,
  areEbookBookListsEqual,
  areSyncedRecentEbooksEqual,
  buildSyncedRecentEbooksFromBooks,
  enqueueEbookLibraryOperation,
  getEbookFilesRemovedFromLibrary,
  getEpubMetadataSignature,
  getScannedEbookPaths,
  getTombstonedLocalFilesToDelete,
  isEpubMetadataComplete,
  isSupportedEbookPath,
  loadCachedEbookLibrary,
  loadCurrentDeviceEbookLibrary,
  loadEbookLibrary,
  loadMergedEbookLibraryDetails,
  mergeDeletedBookTombstones,
  mergeEbookBookmarks,
  mergeEbookRecords,
  mergeScannedEbookFiles,
  mergeSyncedRecentEbooks,
  mergeSyncedZLibraryQuota,
  mergeSyncedZLibraryTaste,
  normalizePath,
  pruneTombstonedEbooks,
  reconcileEbookPairs,
  saveCachedEbookLibrary,
  saveEbookLibrary,
  copySharedMetadata,
  verifyAndDeleteLegacyLibraryFile,
  writeEpubMetadataToSource,
  classifyEpubWritebackError,
  isRecoverableEpubWritebackError,
} from './services/ebookLibraryService';
import {
  ZLIBRARY_QUOTA_CHANGED_EVENT,
  applySyncedZLibraryQuota,
  buildSyncedZLibraryQuotaState,
  type ZLibraryBookItem,
} from './services/zlibraryService';
import {
  ZLIBRARY_TASTE_CHANGED_EVENT,
  loadZLibraryTasteHistory,
  saveZLibraryTasteHistory,
} from './services/zlibraryTasteProfile';
import {
  READER_TTS_STYLE_PRESETS,
  loadReaderTtsSettings,
  saveReaderTtsSettings,
} from './services/readerTtsService';
import { saveAudioBookCompressionMode } from './services/audioPackager';
import {
  AUDIOBOOK_CLEANUP_DELAY_MS,
  enqueueCompletedAudioBookCleanups,
  processDueAudioBookCleanups,
} from './services/audioBookCleanupService';
import { arePaperBookListsEquivalent } from './utils/driveSyncSafety';
import {
  getCachedDeviceIdSync,
  getOrResolveDeviceIdentity,
} from './utils/deviceIdentity';
import {
  flushPendingLibraryJsonProgressSync,
  flushPendingReaderProgressSave,
  notifyReaderRecentUpdated,
  setReaderProgressCloudSyncHook,
} from './utils/readerProgressStorage';
import {
  deleteEbookProgressFromFirestore,
  flushPendingFirestoreProgressSync,
  pickLatestReaderProgress,
  queueAudioBookStatusCloudSync,
  queueEbookProgressCloudSync,
  seedRecentEbookProgressToFirestore,
  subscribeEbookProgressWindow,
} from './services/firestoreProgressService';
import {
  buildSyncedLibraryCuration,
  buildSyncedTtsPrefsFromLocal,
  buildSyncedZLibraryTasteFromLocal,
  flushPendingFirestoreStateSync,
  getKnownRemoteSyncState,
  loadLocalReaderPrefs,
  queueEbookBookmarksCloudSync,
  queueUserSyncStatePatch,
  saveLocalReaderPrefs,
  subscribeEbookBookmarksWindow,
  subscribeUserSyncState,
} from './services/firestoreStateSyncService';
import { reconnectFirestoreNetwork } from './services/firebaseDb';

const BACKGROUND_SYNC_COOLDOWN_MS = 30 * 60 * 1000;
const WORKSPACE_LINK_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const WORKSPACE_LINK_VISIBILITY_COOLDOWN_MS = 3 * 60 * 1000;
const RELAY_UNLINKED_POLL_INTERVAL_MS = 60 * 1000;
const RELAY_LINKED_POLL_INTERVAL_MS = 15 * 60 * 1000;
const RELAY_UNLINKED_VISIBILITY_COOLDOWN_MS = 15 * 1000;
const RELAY_LINKED_VISIBILITY_COOLDOWN_MS = 3 * 60 * 1000;

async function cleanupDeletedBookAudioArtifacts(
  booksToDelete: Array<{ id: string; title: string }>,
  folderUri?: string,
): Promise<string[]> {
  const booksById = new Map(booksToDelete.map((book) => [book.id, book]));
  const books = [...booksById.values()];
  if (books.length === 0) return [];

  const errors: string[] = [];
  try {
    const [{ deleteAudioBookPackageData }, { sanitizeAudioBookFolderName }] = await Promise.all([
      import('./services/audioBookService'),
      import('./services/audioBookStorage'),
    ]);
    const packageDirs = [...new Set(books.map((book) =>
      sanitizeAudioBookFolderName(book.title, book.id),
    ))];
    for (let offset = 0; offset < packageDirs.length; offset += 4) {
      const results = await Promise.all(packageDirs.slice(offset, offset + 4).map(async (bookDir) => {
        try {
          await deleteAudioBookPackageData(folderUri, bookDir);
          return null;
        } catch (error) {
          return `AudioBook/${bookDir}: ${error instanceof Error ? error.message : String(error)}`;
        }
      }));
      errors.push(...results.filter((result): result is string => result !== null));
    }
  } catch (error) {
    errors.push(`Gói AudioBook: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const { deleteReaderTtsCacheForBooks } = await import('./services/readerTtsService');
    await deleteReaderTtsCacheForBooks(books.map((book) => book.id));
  } catch (error) {
    errors.push(`Cache đọc sách: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const { deleteTtsTranslationsForBooks } = await import('./services/ttsTranslationCache');
    await deleteTtsTranslationsForBooks(books.map((book) => book.id));
  } catch (error) {
    errors.push(`Cache dịch sách nói: ${error instanceof Error ? error.message : String(error)}`);
  }

  return errors;
}

function getEbookWritebackCandidateIds(books: EbookRecord[]): string[] {
  return books
    .filter((book) =>
      book.format === 'epub' && (
        book.metadataWritebackStatus === 'pending' ||
        (
          (book.metadataWritebackStatus === 'synced' || book.metadataWritebackStatus === 'error') &&
          Boolean(book.metadataWritebackSignature) &&
          book.metadataWritebackSignature !== getEpubMetadataSignature(book)
        )
      ),
    )
    .map((book) => book.id);
}

export default function App() {
  const { showToast } = useToast();
  const [currentTab, setCurrentTab] = useState<NavTabType>('table');
  const [books, setBooks] = useState<BookRecord[]>(() => loadLocalBooks());
  const [attachedEbookSelection, setAttachedEbookSelection] = useState<LocalEbookSelection>(
    () => loadLocalEbookSelection()
  );
  const [ebookBooks, setEbookBooks] = useState<EbookRecord[]>(() =>
    loadCachedEbookLibrary(loadLocalEbookSelection())
  );
  const [ebookBookIds, setEbookBookIds] = useState<string[]>(() => loadLocalEbookBookIds());
  const [ebookFilePathsByBookId, setEbookFilePathsByBookId] = useState<LocalEbookFilePaths>(
    () => loadLocalEbookFilePaths()
  );
  const ebookRefreshPromiseRef = useRef<Promise<EbookRecord[]> | null>(null);
  const ebookScanStartedThisLaunchRef = useRef(false);
  const [isEbookLibraryHydrated, setIsEbookLibraryHydrated] = useState<boolean>(() => {
    const selection = loadLocalEbookSelection();
    return !hasAttachedEbookLibrary(selection) || loadCachedEbookLibrary(selection).length > 0;
  });
  const ebookLibrarySelectionRef = useRef<string | null>(
    (() => {
      const selection = loadLocalEbookSelection();
      if (!hasAttachedEbookLibrary(selection)) return null;
      return loadCachedEbookLibrary(selection).length > 0
        ? (selection.folderUri || selection.folderName || null)
        : null;
    })()
  );
  const ebookLibraryGenerationRef = useRef(0);
  const ebookBooksRef = useRef(ebookBooks);
  const ebookWritebackQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingDeletingPathsRef = useRef(new Set<string>());
  const ebookMutationEpochRef = useRef(0);
  const activeDeleteTasksCountRef = useRef(0);
  const isEbookLibraryOperationCurrent = useCallback((generation: number): boolean => {
    const selection = loadLocalEbookSelection();
    return generation === ebookLibraryGenerationRef.current &&
      Boolean(selection.folderUri || selection.fileNames.length > 0);
  }, []);
  const filterActiveEbookRecords = useCallback((
    list: EbookRecord[],
    deletedBooks?: Record<string, DeletedEbookTombstone>,
  ): EbookRecord[] => {
    const pruned = pruneTombstonedEbooks(list, deletedBooks).books;
    if (pendingDeletingPathsRef.current.size === 0) return pruned;
    return pruned.filter((book) => !pendingDeletingPathsRef.current.has(normalizePath(book.filePath)));
  }, []);
  const removePathsFromLocalEbookSelection = useCallback((pathsToRemove: ReadonlySet<string>) => {
    if (pathsToRemove.size === 0) return;
    const latestSelection = loadLocalEbookSelection();
    const folderPrefix = latestSelection.folderName ? `${latestSelection.folderName}/` : '';
    const toRelativeNorm = (rawPath: string) => {
      const normalizedSlashes = rawPath.replace(/\\/g, '/');
      const stripped =
        folderPrefix &&
        normalizedSlashes.toLocaleLowerCase().startsWith(folderPrefix.toLocaleLowerCase())
          ? normalizedSlashes.slice(folderPrefix.length)
          : normalizedSlashes;
      return normalizePath(stripped);
    };
    const nextFileNames = latestSelection.fileNames.filter(
      (name) => !pathsToRemove.has(toRelativeNorm(name)) && !pathsToRemove.has(normalizePath(name)),
    );
    if (nextFileNames.length !== latestSelection.fileNames.length) {
      const nextSelection = { ...latestSelection, fileNames: nextFileNames };
      saveLocalEbookSelection(nextSelection);
      setAttachedEbookSelection(nextSelection);
    }
  }, []);
  useEffect(() => {
    ebookBooksRef.current = ebookBooks;
  }, [ebookBooks]);
  const persistEbookWritebackPatches = useCallback(async (
    folderUri: string,
    _generation: number,
    patches: Map<string, Partial<EbookRecord>>,
    options?: { recentEbooks?: SyncedRecentEbooksState },
  ): Promise<EbookRecord[]> => {
    return await enqueueEbookLibraryOperation(folderUri, async () => {
      let currentBooks = ebookBooksRef.current;
      let existingLibrary: EbookLibraryFile | null = null;
      if (folderUri) {
        try {
          existingLibrary = await loadCurrentDeviceEbookLibrary(folderUri);
          currentBooks = existingLibrary.books;
        } catch (error) {
          log.warn('[EbookLibrary] Không thể đọc JSON thiết bị trước khi ghi patch; dùng cache ứng dụng:', error);
        }
      }
      const effectiveDeletedBooks = mergeDeletedBookTombstones(
        existingLibrary?.deletedBooks,
        getKnownRemoteSyncState()?.libraryCuration?.deletedBooks,
      );
      const activeBooks = filterActiveEbookRecords(currentBooks, effectiveDeletedBooks);
      const nextBooks = activeBooks.map((book) => {
        const patch = patches.get(book.id);
        return patch ? { ...book, ...patch } : book;
      });
      if (patches.size > 0 || options?.recentEbooks) {
        ebookMutationEpochRef.current += 1;
      }
      const savedLibrary = await saveEbookLibrary(
        folderUri,
        nextBooks,
        existingLibrary?.blockedFiles,
        existingLibrary?.ignoredDuplicatePairs,
        existingLibrary?.knownFilePaths,
        effectiveDeletedBooks,
        options?.recentEbooks ? { recentEbooks: options.recentEbooks } : undefined,
      );
      const finalBooks = filterActiveEbookRecords(savedLibrary.books, effectiveDeletedBooks);
      ebookBooksRef.current = finalBooks;
      setEbookBooks(finalBooks);
      const selection = loadLocalEbookSelection();
      const selectionKey = selection.folderUri || selection.folderName;
      if (selectionKey) saveCachedEbookLibrary(selectionKey, finalBooks);
      return finalBooks;
    });
  }, [filterActiveEbookRecords]);
  const ttsPrefsUpdatedAtRef = useRef<number>((() => {
    try {
      return Number(localStorage.getItem('khosach_tts_prefs_updated_at_v1') || '0') || 0;
    } catch {
      return 0;
    }
  })());
  const applyRemoteTtsPrefsLocal = useCallback((prefs: SyncedTtsPrefs): boolean => {
    if (!prefs || prefs.updatedAt <= ttsPrefsUpdatedAtRef.current) return false;
    const current = loadReaderTtsSettings();
    const matchedStyle = READER_TTS_STYLE_PRESETS.find((preset) => preset.id === prefs.stylePreset);
    saveReaderTtsSettings({
      ...current,
      mode: prefs.mode,
      singleVoice: prefs.singleVoice || current.singleVoice,
      narratorVoice: prefs.narratorVoice || current.narratorVoice,
      characterVoice: prefs.character1Voice || current.characterVoice,
      character1Voice: prefs.character1Voice || current.character1Voice,
      character2Voice: prefs.character2Voice || current.character2Voice,
      stylePreset: prefs.stylePreset || current.stylePreset,
      style: matchedStyle?.style || current.style,
      presetId: prefs.presetId || current.presetId,
      presetManuallySelected: prefs.presetManuallySelected,
      stylePrompt: prefs.stylePrompt || current.stylePrompt,
      languageOverride: prefs.languageOverride,
      foreignGender: prefs.foreignGender,
      autoLightsOut: prefs.autoLightsOut !== false,
    });
    saveAudioBookCompressionMode(prefs.compressionMode);
    ttsPrefsUpdatedAtRef.current = prefs.updatedAt;
    try {
      localStorage.setItem('khosach_tts_prefs_updated_at_v1', String(prefs.updatedAt));
    } catch {}
    return true;
  }, []);
  const persistLibraryGlobalStateToDeviceJson = useCallback(async (patch: {
    readerPrefs?: SyncedReaderPrefs;
    ttsPrefs?: SyncedTtsPrefs;
    zlibraryQuota?: SyncedZLibraryQuotaState;
    zlibraryTaste?: SyncedZLibraryTasteState;
    recentEbooks?: SyncedRecentEbooksState;
    blockedFiles?: string[];
    ignoredDuplicatePairs?: string[];
    deletedBooks?: Record<string, DeletedEbookTombstone>;
    mergeDeletedBooks?: Record<string, DeletedEbookTombstone>;
    mergeBlockedFiles?: string[];
    mergeIgnoredDuplicatePairs?: string[];
    clearDeletedPaths?: string[];
    removeBooksByPath?: Set<string>;
    triggerLocalFileDeletionForTombstones?: boolean;
  }): Promise<void> => {
    const selection = loadLocalEbookSelection();
    const folderUri = selection.folderUri || '';
    const tombstonedFilesToDeleteOnDisk: string[] = [];

    await enqueueEbookLibraryOperation(folderUri, async () => {
      const existingLibrary = await loadCurrentDeviceEbookLibrary(folderUri).catch(() => null);
      const mergedDeletedBooks = mergeDeletedBookTombstones(
        existingLibrary?.deletedBooks,
        patch.deletedBooks,
        patch.mergeDeletedBooks,
      );
      if (patch.clearDeletedPaths && patch.clearDeletedPaths.length > 0) {
        for (const p of patch.clearDeletedPaths) {
          delete mergedDeletedBooks[normalizePath(p)];
        }
      }
      const existingDeletedCount = Object.keys(existingLibrary?.deletedBooks || {}).length;
      const mergedDeletedCount = Object.keys(mergedDeletedBooks).length;
      const hasNewTombstones =
        mergedDeletedCount !== existingDeletedCount ||
        Object.entries(mergedDeletedBooks).some(
          ([k, v]) => !existingLibrary?.deletedBooks?.[k] || v.deletedAt > existingLibrary.deletedBooks[k].deletedAt,
        );

      const resolvedBlockedFiles = patch.blockedFiles ?? (
        patch.mergeBlockedFiles
          ? Array.from(new Set([...(existingLibrary?.blockedFiles || []), ...patch.mergeBlockedFiles]))
              .map(normalizePath)
              .filter((p) => Boolean(p) && !mergedDeletedBooks[p])
          : existingLibrary?.blockedFiles
      );
      const resolvedIgnoredPairs = patch.ignoredDuplicatePairs ?? (
        patch.mergeIgnoredDuplicatePairs
          ? Array.from(new Set([...(existingLibrary?.ignoredDuplicatePairs || []), ...patch.mergeIgnoredDuplicatePairs]))
          : existingLibrary?.ignoredDuplicatePairs
      );

      const baseBooks = existingLibrary ? existingLibrary.books : ebookBooksRef.current;
      const explicitlyFilteredBooks = patch.removeBooksByPath && patch.removeBooksByPath.size > 0
        ? baseBooks.filter((book) => !patch.removeBooksByPath!.has(normalizePath(book.filePath)))
        : baseBooks;
      const prunedResult = pruneTombstonedEbooks(explicitlyFilteredBooks, mergedDeletedBooks);
      const filteredBooks = filterActiveEbookRecords(prunedResult.books, mergedDeletedBooks);
      const prunedMemory = filterActiveEbookRecords(ebookBooksRef.current, mergedDeletedBooks);
      const removedAnyBooks =
        filteredBooks.length !== baseBooks.length ||
        prunedMemory.length !== ebookBooksRef.current.length ||
        Boolean(patch.removeBooksByPath && patch.removeBooksByPath.size > 0 && ebookBooksRef.current.some((book) => patch.removeBooksByPath!.has(normalizePath(book.filePath))));

      if (patch.triggerLocalFileDeletionForTombstones && folderUri && selection.fileNames.length > 0) {
        const localCandidates = getTombstonedLocalFilesToDelete(
          mergedDeletedBooks,
          selection.fileNames,
          selection.folderName,
          filteredBooks,
        );
        tombstonedFilesToDeleteOnDisk.push(...localCandidates);
      }

      const deletedNormSet = new Set(Object.keys(mergedDeletedBooks));
      const nextKnownFilePaths = existingLibrary?.knownFilePaths?.filter(
        (filePath) => !deletedNormSet.has(normalizePath(filePath)),
      );

      const mergedRecent = patch.recentEbooks
        ? mergeSyncedRecentEbooks(existingLibrary?.recentEbooks, patch.recentEbooks, {
            deletedBooks: mergedDeletedBooks,
          })
        : existingLibrary?.recentEbooks;
      const recentApplied = patch.recentEbooks
        ? applySyncedRecentEbooksToBooks(filteredBooks, mergedRecent)
        : { books: filteredBooks, patches: new Map<string, Partial<EbookRecord>>() };
      const nextBooks = recentApplied.books;
      const blockedChanged = Boolean(
        resolvedBlockedFiles &&
        (resolvedBlockedFiles.length !== (existingLibrary?.blockedFiles || []).length ||
          resolvedBlockedFiles.some((p, idx) => p !== existingLibrary?.blockedFiles?.[idx])),
      );
      const ignoredChanged = Boolean(
        resolvedIgnoredPairs &&
        (resolvedIgnoredPairs.length !== (existingLibrary?.ignoredDuplicatePairs || []).length ||
          resolvedIgnoredPairs.some((p, idx) => p !== existingLibrary?.ignoredDuplicatePairs?.[idx])),
      );
      const hasOtherChanges = Boolean(
        patch.readerPrefs ||
        patch.ttsPrefs ||
        patch.zlibraryQuota ||
        patch.zlibraryTaste ||
        hasNewTombstones ||
        blockedChanged ||
        ignoredChanged ||
        removedAnyBooks ||
        (patch.removeBooksByPath && patch.removeBooksByPath.size > 0) ||
        recentApplied.patches.size > 0,
      );
      const recentChanged = Boolean(
        patch.recentEbooks &&
        mergedRecent &&
        !areSyncedRecentEbooksEqual(mergedRecent, existingLibrary?.recentEbooks),
      );
      if (!hasOtherChanges && !recentChanged) {
        if (prunedMemory.length !== ebookBooksRef.current.length) {
          ebookBooksRef.current = prunedMemory;
          setEbookBooks(prunedMemory);
          const selectionKey = selection.folderUri || selection.folderName;
          if (selectionKey) saveCachedEbookLibrary(selectionKey, prunedMemory);
          notifyReaderRecentUpdated();
        }
        return;
      }
      if (hasNewTombstones || removedAnyBooks) {
        ebookMutationEpochRef.current += 1;
      }
      const savedLibrary = await saveEbookLibrary(
        folderUri,
        nextBooks,
        resolvedBlockedFiles,
        resolvedIgnoredPairs,
        nextKnownFilePaths,
        mergedDeletedBooks,
        {
          readerPrefs: patch.readerPrefs ?? existingLibrary?.readerPrefs,
          ttsPrefs: patch.ttsPrefs ?? existingLibrary?.ttsPrefs,
          zlibraryQuota: patch.zlibraryQuota ?? existingLibrary?.zlibraryQuota,
          zlibraryTaste: patch.zlibraryTaste ?? existingLibrary?.zlibraryTaste,
          recentEbooks: mergedRecent,
        },
      );
      if (removedAnyBooks || hasNewTombstones || (patch.removeBooksByPath && patch.removeBooksByPath.size > 0) || recentApplied.patches.size > 0) {
        const finalPruned = filterActiveEbookRecords(savedLibrary.books, mergedDeletedBooks);
        ebookBooksRef.current = finalPruned;
        setEbookBooks(finalPruned);
        const selectionKey = selection.folderUri || selection.folderName;
        if (selectionKey) saveCachedEbookLibrary(selectionKey, finalPruned);
        if (prunedResult.removedPaths.length > 0) {
          removePathsFromLocalEbookSelection(new Set(prunedResult.removedPaths));
        }
        if (recentApplied.patches.size > 0 || removedAnyBooks) {
          notifyReaderRecentUpdated();
        }
      }
    });

    if (
      tombstonedFilesToDeleteOnDisk.length > 0 &&
      folderUri &&
      Capacitor.getPlatform() === 'android'
    ) {
      try {
        const deleteRes = await EbookFolderPicker.deleteEbooks({
          uri: folderUri,
          relativePaths: tombstonedFilesToDeleteOnDisk,
        });
        if (deleteRes.deletedPaths.length > 0) {
          removePathsFromLocalEbookSelection(new Set(deleteRes.deletedPaths.map(normalizePath)));
          for (const deletedPath of deleteRes.deletedPaths) {
            void deleteEbookProgressFromFirestore(deletedPath).catch(() => {});
          }
        }
      } catch (cleanupErr) {
        log.warn('[FirestoreState] Không thể xóa file EPUB đã có tombstone trên thiết bị này:', cleanupErr);
      }
    }
  }, [filterActiveEbookRecords, removePathsFromLocalEbookSelection]);
  const applyMergedZLibraryTasteLocal = useCallback((incoming?: SyncedZLibraryTasteState): {
    changed: boolean;
    merged: SyncedZLibraryTasteState;
  } => {
    const localHistory = loadZLibraryTasteHistory();
    const localState = buildSyncedZLibraryTasteFromLocal(localHistory);
    const merged = mergeSyncedZLibraryTaste(localState, incoming) || localState;
    const prevKey = JSON.stringify({
      d: localState.downloads.map((x) => `${x.externalSourceId}:${x.timestamp}`),
      c: localState.clicks.map((x) => `${x.externalSourceId}:${x.timestamp}`),
      x: localState.dismissedIds,
    });
    const nextKey = JSON.stringify({
      d: merged.downloads.map((x) => `${x.externalSourceId}:${x.timestamp}`),
      c: merged.clicks.map((x) => `${x.externalSourceId}:${x.timestamp}`),
      x: merged.dismissedIds,
    });
    if (prevKey !== nextKey) {
      saveZLibraryTasteHistory(
        {
          downloads: merged.downloads.map((entry) => ({
            externalSourceId: entry.externalSourceId,
            ...(entry.id ? { id: entry.id } : {}),
            ...(entry.hash ? { hash: entry.hash } : {}),
            title: entry.title,
            author: entry.author,
            ...(entry.language ? { language: entry.language } : {}),
            ...(entry.recommendationTags ? { tags: entry.recommendationTags } : {}),
            timestamp: entry.timestamp,
          })),
          clicks: merged.clicks.map((entry) => ({
            externalSourceId: entry.externalSourceId,
            ...(entry.id ? { id: entry.id } : {}),
            ...(entry.hash ? { hash: entry.hash } : {}),
            title: entry.title,
            author: entry.author,
            ...(entry.language ? { language: entry.language } : {}),
            ...(entry.recommendationTags ? { tags: entry.recommendationTags } : {}),
            timestamp: entry.timestamp,
          })),
          dismissedIds: merged.dismissedIds,
        },
        { notify: false },
      );
      return { changed: true, merged };
    }
    return { changed: false, merged };
  }, []);
  const [isLoading, setIsLoading] = useState(true);
  const [isLocalBooksReady, setIsLocalBooksReady] = useState(false);
  const [isSyncingDrive, setIsSyncingDrive] = useState(false);
  const [isScanningEbooks, setIsScanningEbooks] = useState(false);
  const [settings, setSettings] = useState<LibrarySettings>(() => loadLocalSettings());

  const writeBackCompletedEbooks = useCallback(async (
    booksToWrite: EbookRecord[],
    onlyBookIds?: ReadonlySet<string>,
    approvedProposalIds: ReadonlySet<string> = new Set(),
    onProgress?: (completed: number, total: number) => void,
    preserveCoverIds: ReadonlySet<string> = new Set(),
  ): Promise<EbookRecord[]> => {
    if (Capacitor.getPlatform() !== 'android') return booksToWrite;
    const generation = ebookLibraryGenerationRef.current;
    const folderUri = loadLocalEbookSelection().folderUri;
    if (!folderUri) return booksToWrite;

    const pendingProposalIds = new Set(
      loadPendingTitleAuthorProposalsForCollection(
        'ebook',
        new Set(booksToWrite.map((book) => book.id)),
      )
        .filter((proposal) => proposal.titleChanged || proposal.authorChanged)
        .map((proposal) => proposal.bookId),
    );
    const eligibleCandidates = booksToWrite.filter((book) => {
      if (book.format !== 'epub') return false;
      if (onlyBookIds && !onlyBookIds.has(book.id)) return false;
      if (!isEpubMetadataComplete(book)) return false;
      if (pendingProposalIds.has(book.id) && !approvedProposalIds.has(book.id)) return false;
      const signature = getEpubMetadataSignature(book);
      if (
        book.metadataWritebackStatus === 'error' &&
        book.metadataWritebackSignature === signature
      ) return false;
      return book.metadataWritebackStatus !== 'synced' || book.metadataWritebackSignature !== signature;
    });
    const candidates = eligibleCandidates;
    if (candidates.length === 0) return booksToWrite;
    onProgress?.(0, candidates.length);

    const writebackPatches = new Map<string, Partial<EbookRecord>>();
    candidates.forEach((candidate) => {
      writebackPatches.set(candidate.id, {
        metadataWritebackStatus: 'pending',
        metadataWritebackError: undefined,
      });
    });
    await persistEbookWritebackPatches(folderUri, generation, writebackPatches);
    if (!isEbookLibraryOperationCurrent(generation)) return [];
    writebackPatches.clear();

    let succeeded = 0;
    let unchanged = 0;
    let failed = 0;
    let completed = 0;
    for (const candidate of candidates) {
      if (!isEbookLibraryOperationCurrent(generation)) return [];
      const latestCandidate = ebookBooksRef.current.find((book) => book.id === candidate.id);
      if (
        !latestCandidate ||
        getEpubMetadataSignature(latestCandidate) !== getEpubMetadataSignature(candidate) ||
        latestCandidate.filePath !== candidate.filePath
      ) {
        completed++;
        if (completed % 10 === 0 || completed === candidates.length) {
          if (writebackPatches.size > 0) {
            await persistEbookWritebackPatches(folderUri, generation, writebackPatches);
            writebackPatches.clear();
          }
          onProgress?.(completed, candidates.length);
        }
        continue;
      }
      try {
        const result = await writeEpubMetadataToSource(folderUri, latestCandidate, {
          updateCover: !preserveCoverIds.has(candidate.id),
        });
        const latestAfterWrite = ebookBooksRef.current.find((book) => book.id === candidate.id);
        if (
          latestAfterWrite &&
          getEpubMetadataSignature(latestAfterWrite) === getEpubMetadataSignature(latestCandidate)
        ) {
          writebackPatches.set(candidate.id, {
            fileModifiedAt: result.modifiedAt || latestAfterWrite.fileModifiedAt,
            metadataWritebackStatus: 'synced',
            metadataWritebackSignature: getEpubMetadataSignature(latestCandidate),
            metadataWritebackError: undefined,
          });
          if (result.written) succeeded++;
          else unchanged++;
        }
      } catch (error) {
        const classified = classifyEpubWritebackError(error);
        const message = `[${classified.kind}] ${classified.userMessage}`;
        const latestAfterFailure = ebookBooksRef.current.find((book) => book.id === candidate.id);
        if (
          latestAfterFailure &&
          getEpubMetadataSignature(latestAfterFailure) === getEpubMetadataSignature(latestCandidate)
        ) {
          writebackPatches.set(candidate.id, {
            metadataWritebackStatus: 'error',
            metadataWritebackSignature: getEpubMetadataSignature(latestCandidate),
            metadataWritebackError: message,
          });
        }
        failed++;
        log.warn(`[EpubMetadata] Không ghi được metadata vào ${candidate.filePath} (${classified.kind}):`, error);
      }

      completed++;
      if (completed % 10 === 0 || completed === candidates.length) {
        if (writebackPatches.size > 0) {
          await persistEbookWritebackPatches(folderUri, generation, writebackPatches);
          writebackPatches.clear();
        }
        if (!isEbookLibraryOperationCurrent(generation)) return [];
        onProgress?.(completed, candidates.length);
      }
    }

    if (writebackPatches.size > 0) {
      await persistEbookWritebackPatches(folderUri, generation, writebackPatches);
      writebackPatches.clear();
    }
    const updatedBooks = ebookBooksRef.current;
    if (failed > 0) {
      showToast(
        `Đã cập nhật ${succeeded} EPUB; ${unchanged} tệp đã khớp nên không ghi lại; ${failed} lỗi được lưu để xử lý sau.`,
        'warning',
      );
    } else if (succeeded > 0) {
      showToast(
        `Đã ghi metadata vào ${succeeded} EPUB; ${unchanged} tệp đã khớp nên không cần ghi lại.`,
        'success',
      );
    }
    return updatedBooks;
  }, [isEbookLibraryOperationCurrent, persistEbookWritebackPatches, showToast]);

  const writeBackCompletedEbookIds = useCallback(async (
    bookIds: string[],
    onProgress?: (completed: number, total: number) => void,
    approvedProposalIds: string[] = [],
    preserveCoverIds: string[] = [],
  ) => {
    if (bookIds.length === 0) return;
    const generation = ebookLibraryGenerationRef.current;
    const updateTask = ebookWritebackQueueRef.current.then(async () => {
      try {
        if (!isEbookLibraryOperationCurrent(generation)) return;
        const updatedBooks = await writeBackCompletedEbooks(
          ebookBooksRef.current,
          new Set(bookIds),
          new Set(approvedProposalIds),
          onProgress,
          new Set(preserveCoverIds),
        );
        if (!isEbookLibraryOperationCurrent(generation)) return;
        ebookBooksRef.current = updatedBooks;
        setEbookBooks(updatedBooks);
      } catch (error) {
        log.error('[EpubMetadata] Không thể ghi metadata EPUB:', error);
        showToast(
          `Metadata đã lưu trong JSON nhưng chưa ghi được vào EPUB: ${error instanceof Error ? error.message : String(error)}`,
          'warning',
        );
      }
    });
    ebookWritebackQueueRef.current = updateTask.then(() => undefined, () => undefined);
  }, [isEbookLibraryOperationCurrent, showToast, writeBackCompletedEbooks]);

  useEffect(() => {
    if (!isEbookLibraryHydrated) return;
    const paired = ebookBooks.filter((ebook) => ebook.pairedBookId);
    const nextIds = paired.map((ebook) => ebook.pairedBookId!);
    const folderName = loadLocalEbookSelection().folderName;
    const nextPaths: LocalEbookFilePaths = Object.fromEntries(paired.map((ebook) => [
      ebook.pairedBookId!,
      [`${folderName}/${ebook.filePath}`],
    ]));

    setEbookBookIds((prev) => {
      if (prev.length === nextIds.length && prev.every((id, index) => id === nextIds[index])) {
        return prev;
      }
      return nextIds;
    });

    setEbookFilePathsByBookId((prev) => {
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(nextPaths);
      if (
        prevKeys.length === nextKeys.length &&
        nextKeys.every((key) => {
          const prevArr = prev[key];
          const nextArr = nextPaths[key];
          return prevArr && nextArr && prevArr.length === nextArr.length && prevArr[0] === nextArr[0];
        })
      ) {
        return prev;
      }
      return nextPaths;
    });
  }, [ebookBooks, isEbookLibraryHydrated]);

  const didMountEbookIdsRef = useRef(false);
  useEffect(() => {
    if (!didMountEbookIdsRef.current) {
      didMountEbookIdsRef.current = true;
      return;
    }
    try {
      saveLocalEbookBookIds(ebookBookIds);
    } catch {
      showToast('Không thể lưu trạng thái ebook cục bộ trên thiết bị.', 'error');
    }
  }, [ebookBookIds, showToast]);

  const didMountEbookPathsRef = useRef(false);
  useEffect(() => {
    if (!didMountEbookPathsRef.current) {
      didMountEbookPathsRef.current = true;
      return;
    }
    try {
      saveLocalEbookFilePaths(ebookFilePathsByBookId);
    } catch {
      showToast('Không thể lưu đường dẫn ebook cục bộ trên thiết bị.', 'error');
    }
  }, [ebookFilePathsByBookId, showToast]);

  const refreshEbookLibrary = useCallback(async (
    forceScan = false,
    explicitSelection?: ReturnType<typeof loadLocalEbookSelection>,
    scannedContents?: EbookFolderContents,
    onProgress?: (progress: EbookRefreshProgress) => void,
    options?: { silentWhenUnchanged?: boolean },
  ): Promise<EbookRecord[]> => {
    const selection = explicitSelection || loadLocalEbookSelection();
    setAttachedEbookSelection(selection);
    if (!selection.folderUri && selection.fileNames.length === 0) {
      setIsEbookLibraryHydrated(true);
      ebookLibrarySelectionRef.current = null;
      ebookBooksRef.current = [];
      setEbookBooks([]);
      return [];
    }
    const selectionKey = selection.folderUri || selection.folderName;
    if (ebookLibrarySelectionRef.current !== selectionKey) {
      setIsEbookLibraryHydrated(false);
      if (ebookLibrarySelectionRef.current !== null) {
        ebookBooksRef.current = [];
        setEbookBooks([]);
      }
    }
    const generation = ebookLibraryGenerationRef.current;
    if (ebookRefreshPromiseRef.current) {
      let activeBooks: EbookRecord[] = [];
      try {
        activeBooks = await ebookRefreshPromiseRef.current;
      } catch (error) {
        if (!forceScan) throw error;
      }
      if (!isEbookLibraryOperationCurrent(generation)) return [];
      if (forceScan) return refreshEbookLibrary(true, explicitSelection, scannedContents, onProgress, options);
      return activeBooks;
    }

    const canScanFolder = Boolean(
      (selection.folderUri && Capacitor.isNativePlatform()) || explicitSelection,
    );
    const isQuietAutoCheck = Boolean(options?.silentWhenUnchanged && !forceScan);
    if (canScanFolder && !isQuietAutoCheck) setIsScanningEbooks(true);

    const operation = (async () => {
      const scanStartEpoch = ebookMutationEpochRef.current;
      const scanStartedAt = Date.now();
      const mergedDetails = selection.folderUri
        ? await loadMergedEbookLibraryDetails(selection.folderUri)
        : null;
      const deviceIdentity = mergedDetails
        ? mergedDetails.deviceIdentity
        : await getOrResolveDeviceIdentity();
      const currentLibrary = mergedDetails
        ? mergedDetails.library
        : await loadEbookLibrary('');
      if (!isEbookLibraryOperationCurrent(generation)) return [];
      const knownRemoteSync = getKnownRemoteSyncState();
      const knownRemoteRecent = knownRemoteSync?.recentEbooks;
      const initialDeletedBooks = mergeDeletedBookTombstones(
        currentLibrary.deletedBooks,
        knownRemoteSync?.libraryCuration?.deletedBooks,
      );
      const mergedInitialRecent = mergeSyncedRecentEbooks(
        currentLibrary.recentEbooks,
        knownRemoteRecent,
        { deletedBooks: initialDeletedBooks },
      );
      const hydratedBooks = filterActiveEbookRecords(
        applySyncedRecentEbooksToBooks(
          currentLibrary.books,
          mergedInitialRecent,
        ).books,
        initialDeletedBooks,
      );
      if (
        !isEbookLibraryHydrated ||
        ebookLibrarySelectionRef.current !== selectionKey ||
        (
          scanStartEpoch === ebookMutationEpochRef.current &&
          !areEbookBookListsEqual(ebookBooksRef.current, hydratedBooks)
        )
      ) {
        ebookBooksRef.current = hydratedBooks;
        setEbookBooks(hydratedBooks);
        setIsEbookLibraryHydrated(true);
        ebookLibrarySelectionRef.current = selectionKey;
      }
      if (selectionKey) {
        saveCachedEbookLibrary(selectionKey, hydratedBooks);
      }
      // Áp dụng các trạng thái đồng bộ đa thiết bị từ Device JSON (NAS) & đẩy ngược lên Firestore nếu mới hơn
      if (currentLibrary.readerPrefs) {
        const localPrefs = loadLocalReaderPrefs();
        if (currentLibrary.readerPrefs.updatedAt > localPrefs.updatedAt) {
          saveLocalReaderPrefs(currentLibrary.readerPrefs);
        }
        const remotePrefs = getKnownRemoteSyncState()?.readerPrefs;
        if (!remotePrefs || currentLibrary.readerPrefs.updatedAt > remotePrefs.updatedAt) {
          queueUserSyncStatePatch({ readerPrefs: currentLibrary.readerPrefs });
        }
      }
      if (currentLibrary.ttsPrefs) {
        applyRemoteTtsPrefsLocal(currentLibrary.ttsPrefs);
        const remoteTts = getKnownRemoteSyncState()?.ttsPrefs;
        if (!remoteTts || currentLibrary.ttsPrefs.updatedAt > remoteTts.updatedAt) {
          queueUserSyncStatePatch({ ttsPrefs: currentLibrary.ttsPrefs });
        }
      }
      if (currentLibrary.zlibraryQuota) {
        const localQuota = buildSyncedZLibraryQuotaState();
        const mergedQuota = mergeSyncedZLibraryQuota(localQuota, currentLibrary.zlibraryQuota);
        if (mergedQuota) {
          applySyncedZLibraryQuota(mergedQuota);
          queueUserSyncStatePatch({ zlibraryQuota: mergedQuota });
        }
      }
      if (currentLibrary.zlibraryTaste) {
        const { changed, merged } = applyMergedZLibraryTasteLocal(currentLibrary.zlibraryTaste);
        if (changed) {
          queueUserSyncStatePatch({ zlibraryTaste: merged });
        }
      }
      const reconcileAudioBookFlags = async (booksToCheck: EbookRecord[]): Promise<EbookRecord[]> => {
        let reconciled = booksToCheck;
        try {
          const { reconcileEbookAudioBookStatus } = await import('./services/audioBookService');
          reconciled = await reconcileEbookAudioBookStatus(
            booksToCheck,
            selection.folderUri || undefined,
            undefined,
            deviceIdentity.shortDeviceId,
          );
        } catch (error) {
          log.error('[EbookLibrary] Không thể đối chiếu các gói AudioBook:', error);
          showToast('Không thể quét thư mục AudioBook; trạng thái audiobook đang lưu được giữ nguyên.', 'warning');
        }
        try {
          const enqueued = enqueueCompletedAudioBookCleanups(reconciled);
          const cleanupResult = await processDueAudioBookCleanups({
            books: enqueued.books,
            folderUri: selection.folderUri || undefined,
            activeBookId: readerFileRef.current?.ebookId,
          });
          if (cleanupResult.cleanedBooks.length > 0) {
            showToast(
              `Đã tự động dọn AudioBook của ${cleanupResult.cleanedBooks.length} sách đã hoàn thành quá 7 ngày (vẫn giữ file EPUB).`,
              'info',
            );
          }
          return cleanupResult.books;
        } catch (cleanupError) {
          log.warn('[AudioBookCleanup] Không thể xử lý hàng chờ dọn AudioBook:', cleanupError);
          return reconciled;
        }
      };
      if (!canScanFolder) {
        const checkedBooks = await reconcileAudioBookFlags(hydratedBooks);
        if (!isEbookLibraryOperationCurrent(generation)) return [];
        const currentPapers = loadLocalBooks();
        onProgress?.({ stage: 'matching', ebookCount: checkedBooks.length });
        const reconciled = reconcileEbookPairs(currentPapers, checkedBooks);
        if (!isEbookLibraryOperationCurrent(generation)) return [];

        const commitResult = await enqueueEbookLibraryOperation('', async () => {
          const latestDeviceLibrary = await loadCurrentDeviceEbookLibrary('').catch(() => currentLibrary);
          const effectiveDeletedBooks = mergeDeletedBookTombstones(
            initialDeletedBooks,
            latestDeviceLibrary.deletedBooks,
            getKnownRemoteSyncState()?.libraryCuration?.deletedBooks,
          );
          const latestByPath = new Map(
            latestDeviceLibrary.books.map((book) => [normalizePath(book.filePath), book]),
          );
          const activeNextBooks = filterActiveEbookRecords(
            reconciled.ebooks.map((book) => {
              const latest = latestByPath.get(normalizePath(book.filePath));
              if (!latest) return book;
              const shouldMerge =
                scanStartEpoch !== ebookMutationEpochRef.current ||
                Boolean(latest.isCompleted && !book.isCompleted) ||
                (latest.lastReaderUpdatedAt || 0) > (book.lastReaderUpdatedAt || 0) ||
                Boolean(latest.audioBookCleanedAt && !book.audioBookCleanedAt);
              return shouldMerge ? mergeEbookRecords(book, latest) : book;
            }),
            effectiveDeletedBooks,
          );
          const latestRecent = mergeSyncedRecentEbooks(
            latestDeviceLibrary.recentEbooks,
            mergedInitialRecent,
            { deletedBooks: effectiveDeletedBooks },
          );
          const ebooksWithRecent = applySyncedRecentEbooksToBooks(
            activeNextBooks,
            latestRecent,
          ).books;
          const ebooksChanged = !areEbookBookListsEqual(latestDeviceLibrary.books, ebooksWithRecent);
          const remoteRecentOutdated = Boolean(
            latestRecent &&
            !areSyncedRecentEbooksEqual(latestRecent, latestDeviceLibrary.recentEbooks),
          );
          const savedLibrary = (ebooksChanged || remoteRecentOutdated)
            ? await saveEbookLibrary(
                '',
                ebooksWithRecent,
                latestDeviceLibrary.blockedFiles,
                latestDeviceLibrary.ignoredDuplicatePairs,
                latestDeviceLibrary.knownFilePaths,
                effectiveDeletedBooks,
                { recentEbooks: latestRecent },
              )
            : latestDeviceLibrary;
          return { savedLibrary, ebooksChanged, effectiveDeletedBooks, latestRecent };
        });

        const savedLibrary = commitResult.savedLibrary;
        const latestSyncedRecent = savedLibrary.recentEbooks ?? buildSyncedRecentEbooksFromBooks(
          savedLibrary.books,
          { existing: commitResult.latestRecent, deletedBooks: savedLibrary.deletedBooks },
        );
        if (
          latestSyncedRecent.items.length > 0 &&
          !areSyncedRecentEbooksEqual(latestSyncedRecent, knownRemoteRecent)
        ) {
          queueUserSyncStatePatch({ recentEbooks: latestSyncedRecent });
        }
        if (!isEbookLibraryOperationCurrent(generation)) return [];
        const changedPapers = reconciled.books.filter((book, index) => book !== currentPapers[index]);
        if (changedPapers.length > 0) {
          if (!isEbookLibraryOperationCurrent(generation)) return [];
          const savedPapers = batchUpsertLocalBooks(changedPapers);
          setBooks(savedPapers);
          const isOnlineMode = (() => {
            try {
              return localStorage.getItem('app_mode_v2') === 'online';
            } catch {
              return false;
            }
          })();
          if (isOnlineMode && syncWithGoogleDriveRef.current) {
            void syncWithGoogleDriveRef.current(savedPapers, {
              skipAutoCoverCheck: true,
              silentWhenUnchanged: true,
            }).catch(() => {});
          }
        }
        if (!isEbookLibraryOperationCurrent(generation)) return [];
        const finalBooks = filterActiveEbookRecords(savedLibrary.books, commitResult.effectiveDeletedBooks);
        if (
          commitResult.ebooksChanged ||
          ebookBooksRef.current.length === 0 ||
          !areEbookBookListsEqual(ebookBooksRef.current, finalBooks)
        ) {
          ebookBooksRef.current = finalBooks;
          setEbookBooks(finalBooks);
        }
        if (selectionKey) {
          saveCachedEbookLibrary(selectionKey, finalBooks);
        }
        const pendingWritebackIds = getEbookWritebackCandidateIds(finalBooks);
        if (pendingWritebackIds.length > 0 && !readerFileRef.current) {
          void writeBackCompletedEbookIds(pendingWritebackIds);
        }
        if (!isQuietAutoCheck && (reconciled.pairedCount > 0 || reconciled.reusedAiMetadataCount > 0)) {
          showToast(
            `Đã ghép ${reconciled.pairedCount} sách giấy–ebook; tái sử dụng metadata AI cho ${reconciled.reusedAiMetadataCount} cặp.`,
            'success',
          );
        }
        if (!isQuietAutoCheck && reconciled.conflictCount > 0) {
          showToast(
            `Có ${reconciled.conflictCount} cặp đã Đã AI nhưng metadata khác nhau; cần rà soát thủ công, chưa ghi đè.`,
            'warning',
          );
        }
        return finalBooks;
      }

      let fileNames = selection.fileNames;
      let folderName = selection.folderName;
      let fileModifiedAt: Record<string, number> = {};
      const sourceMetadataByPath: Record<string, EpubMetadata> = {};
      if (selection.folderUri && Capacitor.isNativePlatform()) {
        if (!isQuietAutoCheck) setIsScanningEbooks(true);
        let progressListener: PluginListenerHandle | null = null;
        if (!scannedContents) {
          onProgress?.({ stage: 'scanning', scannedItems: 0, ebookCount: 0 });
          try {
            progressListener = await EbookFolderPicker.addListener('scanProgress', (progress) => {
              onProgress?.({
                stage: 'scanning',
                scannedItems: progress.scannedItems,
                ebookCount: progress.ebookCount,
              });
            });
          } catch (error) {
            log.warn('[EbookLibrary] Không thể theo dõi tiến trình quét:', error);
          }
        }
        try {
          const contents = scannedContents || await EbookFolderPicker.listEbooks({ uri: selection.folderUri });
          if (!Array.isArray(contents.files)) {
            throw new Error('Bộ chọn thư mục không trả về danh sách tệp hợp lệ.');
          }
          fileNames = contents.files;
          folderName = contents.folderName || folderName;
          fileModifiedAt = contents.modifiedAt || {};
        } finally {
          if (progressListener) {
            try {
              await progressListener.remove();
            } catch (error) {
              log.warn('[EbookLibrary] Không thể đóng listener tiến trình quét:', error);
            }
          }
        }

        if (Capacitor.getPlatform() === 'android') {
          const tombstonedPaths = getTombstonedLocalFilesToDelete(
            initialDeletedBooks,
            fileNames,
            folderName,
            hydratedBooks,
          );
          const legacyOrphanedPaths = getEbookFilesRemovedFromLibrary(currentLibrary, fileNames, folderName);
          const orphanedPaths = Array.from(new Set([...tombstonedPaths, ...legacyOrphanedPaths]));
          if (orphanedPaths.length > 0) {
            try {
              const result = await EbookFolderPicker.deleteEbooks({
                uri: selection.folderUri,
                relativePaths: orphanedPaths,
              });
              const deletedPathKeys = new Set(result.deletedPaths.map(normalizePath));
              for (const deletedPath of result.deletedPaths) {
                void deleteEbookProgressFromFirestore(deletedPath).catch(() => {});
              }
              const folderPrefix = `${folderName}/`;
              fileNames = fileNames.filter((path) => {
                const normalized = path.replace(/\\/g, '/');
                const relativePath = normalized.toLocaleLowerCase().startsWith(folderPrefix.toLocaleLowerCase())
                  ? normalized.slice(folderPrefix.length)
                  : normalized;
                return !deletedPathKeys.has(normalizePath(relativePath));
              });
              if (result.failures.length > 0) {
                log.warn('[EbookLibrary] Không xóa được một số EPUB đã bị xóa khỏi JSON:', result.failures);
                showToast(
                  `Không xóa được ${result.failures.length} file EPUB đã bị xóa khỏi JSON; các file này sẽ được giữ lại trong danh sách.`,
                  'warning',
                );
              }
            } catch (error) {
              log.error('[EbookLibrary] Không thể xóa EPUB đã bị xóa khỏi JSON:', error);
              showToast(
                `Không thể đồng bộ file EPUB đã bị xóa khỏi JSON: ${error instanceof Error ? error.message : String(error)}`,
                'warning',
              );
            }
          }
        }

        const existingByPath = new Map(
          currentLibrary.books.map((book) => [book.filePath.replace(/\\/g, '/').toLocaleLowerCase(), book]),
        );
        const pathsToRead = fileNames
          .filter((path) => /\.epub$/i.test(path))
          .map((path) => {
            const normalizedPath = path.replace(/\\/g, '/');
            const rootPrefix = `${folderName}/`;
            return normalizedPath.toLocaleLowerCase().startsWith(rootPrefix.toLocaleLowerCase())
              ? normalizedPath.slice(rootPrefix.length)
              : normalizedPath;
          })
          .filter((relativePath) => {
            const existing = existingByPath.get(relativePath.replace(/\\/g, '/').toLocaleLowerCase());
            if (!existing) return true;
            const scannedTimestamp = fileModifiedAt[`${folderName}/${relativePath}`] || fileModifiedAt[relativePath];
            const hasRecoverableError =
              existing.metadataWritebackStatus === 'error' &&
              isRecoverableEpubWritebackError(existing.metadataWritebackError);
            return !existing.fileModifiedAt ||
              hasRecoverableError ||
              Boolean(scannedTimestamp && scannedTimestamp !== existing.fileModifiedAt);
          });
        if (pathsToRead.length > 0) {
          setIsScanningEbooks(true);
          onProgress?.({
            stage: 'reading-metadata',
            completed: 0,
            total: pathsToRead.length,
          });
          let metadataProgressListener: PluginListenerHandle | null = null;
          try {
            metadataProgressListener = await EbookFolderPicker.addListener('metadataReadProgress', (progress) => {
              onProgress?.({
                stage: 'reading-metadata',
                completed: progress.processed,
                total: progress.total,
              });
            });
          } catch (error) {
            log.warn('[EbookLibrary] Không thể theo dõi tiến trình đọc metadata EPUB:', error);
          }
          try {
            const extracted = await EbookFolderPicker.readEpubMetadata({
              uri: selection.folderUri,
              relativePaths: pathsToRead,
            });
            let metadataWarnings = 0;
            for (const item of extracted.items) {
              if (item.metadata) sourceMetadataByPath[item.relativePath] = item.metadata;
              if (item.modifiedAt) {
                fileModifiedAt[`${folderName}/${item.relativePath}`] = item.modifiedAt;
              }
              if (item.warning) {
                metadataWarnings++;
                log.debug(`[EpubMetadata] Fallback tên tệp cho ${item.relativePath}: ${item.warning}`);
              } else if (item.error) {
                metadataWarnings++;
                log.warn(`[EpubMetadata] Không đọc được metadata nhúng ${item.relativePath}: ${item.error}`);
              }
            }
            if (metadataWarnings > 0) {
              log.info(`[EpubMetadata] Đã nạp ${metadataWarnings} tệp EPUB bằng metadata dự phòng từ tên tệp.`);
            }
          } finally {
            if (metadataProgressListener) {
              try {
                await metadataProgressListener.remove();
              } catch (error) {
                log.warn('[EbookLibrary] Không thể đóng listener đọc metadata EPUB:', error);
              }
            }
          }
        }
      }

      const supportedScannedPaths = fileNames.filter((path) => isSupportedEbookPath(path));
      const scannedBooks = mergeScannedEbookFiles(
        currentLibrary.books,
        supportedScannedPaths,
        folderName,
        currentLibrary.blockedFiles,
        sourceMetadataByPath,
        fileModifiedAt,
        {
          pendingRemotePaths: mergedDetails?.remoteFilePaths,
          deletedBooks: initialDeletedBooks,
        },
      );
      if (!isEbookLibraryOperationCurrent(generation)) return [];
      let nextBooks = await reconcileAudioBookFlags(scannedBooks);
      if (!isEbookLibraryOperationCurrent(generation)) return [];
      const currentPapers = loadLocalBooks();
      onProgress?.({
        stage: 'matching',
        ebookCount: supportedScannedPaths.length,
      });
      const reconciled = reconcileEbookPairs(currentPapers, nextBooks);
      if (!isEbookLibraryOperationCurrent(generation)) return [];

      const folderUriToCommit = selection.folderUri || '';
      const commitResult = await enqueueEbookLibraryOperation(folderUriToCommit, async () => {
        const latestDeviceLibrary = folderUriToCommit
          ? await loadCurrentDeviceEbookLibrary(folderUriToCommit).catch(() => currentLibrary)
          : await loadEbookLibrary('').catch(() => currentLibrary);
        const latestKnownRemote = getKnownRemoteSyncState();
        const effectiveDeletedBooks = mergeDeletedBookTombstones(
          initialDeletedBooks,
          latestDeviceLibrary.deletedBooks,
          latestKnownRemote?.libraryCuration?.deletedBooks,
        );
        const latestByPath = new Map(
          latestDeviceLibrary.books.map((book) => [normalizePath(book.filePath), book]),
        );
        const reconciledScanned = reconciled.ebooks.map((book) => {
          const latest = latestByPath.get(normalizePath(book.filePath));
          if (!latest) return book;
          const shouldMerge =
            scanStartEpoch !== ebookMutationEpochRef.current ||
            Boolean(latest.isCompleted && !book.isCompleted) ||
            (latest.lastReaderUpdatedAt || 0) > (book.lastReaderUpdatedAt || 0) ||
            Boolean(latest.audioBookCleanedAt && !book.audioBookCleanedAt);
          return shouldMerge ? mergeEbookRecords(book, latest) : book;
        });
        const extraConcurrentPaths: string[] = [];
        if (scanStartEpoch !== ebookMutationEpochRef.current) {
          const scannedNormSet = new Set(reconciledScanned.map((book) => normalizePath(book.filePath)));
          for (const latestBook of latestDeviceLibrary.books) {
            const norm = normalizePath(latestBook.filePath);
            if (!norm || scannedNormSet.has(norm)) continue;
            if (pendingDeletingPathsRef.current.has(norm)) continue;
            const addedOrUpdatedAt = Math.max(latestBook.updated_at || 0, latestBook.created_at || 0);
            if (addedOrUpdatedAt >= scanStartedAt || latestBook.id.startsWith('ebook_zlib_')) {
              reconciledScanned.unshift(latestBook);
              scannedNormSet.add(norm);
              extraConcurrentPaths.push(`${folderName}/${latestBook.filePath}`);
            }
          }
        }
        const activeBooks = filterActiveEbookRecords(reconciledScanned, effectiveDeletedBooks);
        const mergedBlockedFiles = Array.from(
          new Set([
            ...currentLibrary.blockedFiles,
            ...latestDeviceLibrary.blockedFiles,
          ].map(normalizePath).filter((p) => Boolean(p) && !effectiveDeletedBooks[p])),
        );
        const mergedIgnoredPairs = Array.from(
          new Set([
            ...currentLibrary.ignoredDuplicatePairs,
            ...latestDeviceLibrary.ignoredDuplicatePairs,
          ]),
        );
        const effectiveRecent = mergeSyncedRecentEbooks(
          latestDeviceLibrary.recentEbooks,
          mergedInitialRecent,
          { deletedBooks: effectiveDeletedBooks },
        );
        const nextBooksWithRecent = applySyncedRecentEbooksToBooks(activeBooks, effectiveRecent).books;
        const activePathSet = new Set(nextBooksWithRecent.map((book) => normalizePath(book.filePath)));
        const filteredFileNames = Array.from(new Set([...fileNames, ...extraConcurrentPaths])).filter((path) => {
          const normalizedSlashes = path.replace(/\\/g, '/');
          const prefix = `${folderName}/`;
          const rel = normalizedSlashes.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase())
            ? normalizedSlashes.slice(prefix.length)
            : normalizedSlashes;
          const norm = normalizePath(rel);
          if (pendingDeletingPathsRef.current.has(norm)) return false;
          if (effectiveDeletedBooks[norm] && !activePathSet.has(norm)) return false;
          return true;
        });

        const ebooksChanged = !areEbookBookListsEqual(latestDeviceLibrary.books, nextBooksWithRecent) ||
          !areEbookBookListsEqual(currentLibrary.books, nextBooksWithRecent);
        const knownFilePaths = getScannedEbookPaths(filteredFileNames, folderName);
        const knownPathsChanged = JSON.stringify(
          (latestDeviceLibrary.knownFilePaths || []).map(normalizePath).sort(),
        ) !== JSON.stringify(knownFilePaths.map(normalizePath).sort());
        const remoteRecentOutdated = Boolean(
          effectiveRecent &&
          !areSyncedRecentEbooksEqual(effectiveRecent, latestDeviceLibrary.recentEbooks),
        );
        const mustCreateOrMigrateDeviceFile = Boolean(
          selection.folderUri &&
          Capacitor.isNativePlatform() &&
          mergedDetails &&
          (!mergedDetails.hasCurrentDeviceFile || mergedDetails.hasLegacyFile),
        );
        const tombstonesChanged =
          Object.keys(effectiveDeletedBooks).length !== Object.keys(latestDeviceLibrary.deletedBooks || {}).length;
        const savedLibrary =
          ebooksChanged || knownPathsChanged || remoteRecentOutdated || mustCreateOrMigrateDeviceFile || tombstonesChanged
            ? await saveEbookLibrary(
                folderUriToCommit,
                nextBooksWithRecent,
                mergedBlockedFiles,
                mergedIgnoredPairs,
                knownFilePaths,
                effectiveDeletedBooks,
                {
                  deviceId: deviceIdentity.shortDeviceId,
                  deviceName: deviceIdentity.deviceName,
                  fileName: deviceIdentity.libraryFileName,
                  recentEbooks: effectiveRecent,
                  readerPrefs: latestDeviceLibrary.readerPrefs ?? currentLibrary.readerPrefs,
                  ttsPrefs: latestDeviceLibrary.ttsPrefs ?? currentLibrary.ttsPrefs,
                  zlibraryQuota: latestDeviceLibrary.zlibraryQuota ?? currentLibrary.zlibraryQuota,
                  zlibraryTaste: latestDeviceLibrary.zlibraryTaste ?? currentLibrary.zlibraryTaste,
                },
              )
            : latestDeviceLibrary;
        return {
          savedLibrary,
          ebooksChanged,
          effectiveDeletedBooks,
          effectiveRecent,
          filteredFileNames,
        };
      });

      const savedLibrary = commitResult.savedLibrary;
      const effectiveDeletedBooks = commitResult.effectiveDeletedBooks;
      fileNames = commitResult.filteredFileNames;
      const changedPapers = reconciled.books.filter((book, index) => book !== currentPapers[index]);
      if ((commitResult.ebooksChanged || changedPapers.length > 0) && isQuietAutoCheck) {
        setIsScanningEbooks(true);
      }
      const latestSyncedRecent = savedLibrary.recentEbooks ?? buildSyncedRecentEbooksFromBooks(
        savedLibrary.books,
        { existing: commitResult.effectiveRecent, deletedBooks: savedLibrary.deletedBooks },
      );
      if (
        latestSyncedRecent.items.length > 0 &&
        !areSyncedRecentEbooksEqual(latestSyncedRecent, knownRemoteRecent)
      ) {
        queueUserSyncStatePatch({ recentEbooks: latestSyncedRecent });
      }
      if (
        selection.folderUri &&
        mergedDetails?.hasLegacyFile &&
        mergedDetails.legacyLibrary
      ) {
        void verifyAndDeleteLegacyLibraryFile(
          selection.folderUri,
          mergedDetails.legacyLibrary,
          savedLibrary,
          deviceIdentity.libraryFileName,
        );
      }
      if (!isEbookLibraryOperationCurrent(generation)) return [];
      if (changedPapers.length > 0) {
        if (!isEbookLibraryOperationCurrent(generation)) return [];
        const savedPapers = batchUpsertLocalBooks(changedPapers);
        setBooks(savedPapers);
        const isOnlineMode = (() => {
          try {
            return localStorage.getItem('app_mode_v2') === 'online';
          } catch {
            return false;
          }
        })();
        if (isOnlineMode && syncWithGoogleDriveRef.current) {
          void syncWithGoogleDriveRef.current(savedPapers, {
            skipAutoCoverCheck: true,
            silentWhenUnchanged: true,
          }).catch(() => {});
        }
      }
      if (!isEbookLibraryOperationCurrent(generation)) return [];
      if (!isQuietAutoCheck && (reconciled.pairedCount > 0 || reconciled.reusedAiMetadataCount > 0)) {
        showToast(
          `Đã ghép ${reconciled.pairedCount} sách giấy–ebook; tái sử dụng metadata AI cho ${reconciled.reusedAiMetadataCount} cặp.`,
          'success',
        );
      }
      if (!isQuietAutoCheck && reconciled.conflictCount > 0) {
        showToast(
          `Có ${reconciled.conflictCount} cặp đã Đã AI nhưng metadata khác nhau; cần rà soát thủ công, chưa ghi đè.`,
          'warning',
        );
      }
      const selectionChanged =
        selection.folderName !== folderName ||
        selection.fileNames.length !== fileNames.length ||
        selection.fileNames.some((name, index) => name !== fileNames[index]);
      if (selectionChanged || forceScan) {
        const nextSelection = { ...selection, folderName, fileNames };
        if (!isEbookLibraryOperationCurrent(generation)) return [];
        saveLocalEbookSelection(nextSelection);
        setAttachedEbookSelection(nextSelection);
        saveLocalEbookLastScanAt();
      }
      const finalBooks = filterActiveEbookRecords(savedLibrary.books, effectiveDeletedBooks);
      if (
        commitResult.ebooksChanged ||
        ebookBooksRef.current.length === 0 ||
        !areEbookBookListsEqual(ebookBooksRef.current, finalBooks)
      ) {
        ebookBooksRef.current = finalBooks;
        setEbookBooks(finalBooks);
      }
      if (selectionKey) {
        saveCachedEbookLibrary(selectionKey, finalBooks);
      }
      const pendingWritebackIds = getEbookWritebackCandidateIds(finalBooks);
      if (pendingWritebackIds.length > 0 && !readerFileRef.current) {
        void writeBackCompletedEbookIds(pendingWritebackIds);
      }
      ebookScanStartedThisLaunchRef.current = true;
      return finalBooks;
    })();
    ebookRefreshPromiseRef.current = operation;
    try {
      return await operation;
    } catch (error) {
      if (forceScan) {
        ebookScanStartedThisLaunchRef.current = false;
      }
      log.warn('[EbookLibrary] Không thể nạp hoặc cập nhật kho ebook:', error);
      showToast(
        `Không thể cập nhật kho ebook: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
      throw error;
    } finally {
      setIsScanningEbooks(false);
      if (ebookRefreshPromiseRef.current === operation) {
        ebookRefreshPromiseRef.current = null;
      }
    }
  }, [isEbookLibraryHydrated, isEbookLibraryOperationCurrent, showToast, writeBackCompletedEbookIds]);

  const reconcileActiveEbookPairs = useCallback(async (
    paperBooks: BookRecord[],
  ): Promise<BookRecord[]> => {
    if (ebookRefreshPromiseRef.current) {
      await ebookRefreshPromiseRef.current.catch(() => undefined);
    }
    const selection = loadLocalEbookSelection();
    if (!selection.folderUri && selection.fileNames.length === 0) return paperBooks;

    const generation = ebookLibraryGenerationRef.current;
    const folderUri = selection.folderUri || '';
    const txResult = await enqueueEbookLibraryOperation(folderUri, async () => {
      const library = await loadCurrentDeviceEbookLibrary(folderUri);
      if (!isEbookLibraryOperationCurrent(generation)) return null;
      const effectiveDeletedBooks = mergeDeletedBookTombstones(
        library.deletedBooks,
        getKnownRemoteSyncState()?.libraryCuration?.deletedBooks,
      );
      const activeInputBooks = filterActiveEbookRecords(library.books, effectiveDeletedBooks);
      const reconciliation = reconcileEbookPairs(paperBooks, activeInputBooks);
      if (!isEbookLibraryOperationCurrent(generation)) return null;
      const ebooksChanged =
        !areEbookBookListsEqual(library.books, reconciliation.ebooks) ||
        activeInputBooks.length !== library.books.length;
      const savedLibrary = !ebooksChanged
        ? library
        : await saveEbookLibrary(
            folderUri,
            reconciliation.ebooks,
            library.blockedFiles,
            library.ignoredDuplicatePairs,
            library.knownFilePaths,
            effectiveDeletedBooks,
          );
      return { savedLibrary, reconciliation, ebooksChanged, effectiveDeletedBooks };
    });

    if (!txResult || !isEbookLibraryOperationCurrent(generation)) return paperBooks;
    const { savedLibrary, reconciliation, ebooksChanged, effectiveDeletedBooks } = txResult;
    const finalBooks = filterActiveEbookRecords(savedLibrary.books, effectiveDeletedBooks);
    if (
      ebooksChanged ||
      ebookBooksRef.current.length === 0 ||
      !areEbookBookListsEqual(ebookBooksRef.current, finalBooks)
    ) {
      ebookBooksRef.current = finalBooks;
      setEbookBooks(finalBooks);
    }
    const selectionKey = selection.folderUri || selection.folderName;
    if (selectionKey) {
      saveCachedEbookLibrary(selectionKey, finalBooks);
    }

    const changedPapers = reconciliation.books.filter((book, index) => book !== paperBooks[index]);
    const savedPapers = changedPapers.length > 0
      ? batchUpsertLocalBooks(changedPapers)
      : paperBooks;
    if (changedPapers.length > 0) setBooks(savedPapers);

    if (reconciliation.pairedCount > 0 || reconciliation.reusedAiMetadataCount > 0) {
      showToast(
        `Đã tự ghép ${reconciliation.pairedCount} sách giấy–ebook; tái sử dụng metadata AI cho ${reconciliation.reusedAiMetadataCount} cặp.`,
        'success',
      );
    }
    if (reconciliation.conflictCount > 0) {
      showToast(
        `Có ${reconciliation.conflictCount} cặp metadata AI khác nhau cần rà soát thủ công; chưa ghi đè.`,
        'warning',
      );
    }
    const pendingWritebackIds = getEbookWritebackCandidateIds(finalBooks);
    if (pendingWritebackIds.length > 0 && !readerFileRef.current) {
      void writeBackCompletedEbookIds(pendingWritebackIds);
    }
    return savedPapers;
  }, [filterActiveEbookRecords, isEbookLibraryOperationCurrent, showToast, writeBackCompletedEbookIds]);

  const handleDisconnectEbookLibrary = useCallback(() => {
    if (
      isScanningEbooks ||
      ebookAutoNormalizeRunningRef.current ||
      isBatchTaskActiveRef.current
    ) {
      throw new Error('Hãy chờ tác vụ hiện tại hoàn tất trước khi gỡ kho.');
    }
    ebookLibraryGenerationRef.current += 1;
    setIsEbookLibraryHydrated(true);
    ebookLibrarySelectionRef.current = null;
    ebookScanStartedThisLaunchRef.current = true;
    ebookAutoNormalizeStopRef.current = true;
    ebookAutoNormalizeAbortControllerRef.current?.abort();
    ebookAutoNormalizeAbortControllerRef.current = null;
    disconnectLocalEbookLibrary();
    setAttachedEbookSelection(loadLocalEbookSelection());
    ebookBooksRef.current = [];
    setEbookBooks([]);
    setEbookBookIds([]);
    setEbookFilePathsByBookId({});
  }, [isScanningEbooks]);

  useEffect(() => {
    if (!isLocalBooksReady || ebookScanStartedThisLaunchRef.current) return;
    ebookScanStartedThisLaunchRef.current = true;
    void refreshEbookLibrary(false, undefined, undefined, undefined, { silentWhenUnchanged: true }).catch((error) => {
      log.warn('[EbookLibrary] Nạp kho ebook thất bại:', error);
    });
  }, [isLocalBooksReady, refreshEbookLibrary]);

  // Trạng thái Chế Độ (Offline Local-First vs Online Google Sync)
  const [appMode, setAppMode] = useState<'offline' | 'online'>(() => {
    try {
      const saved = localStorage.getItem('app_mode_v2');
      if (saved === 'offline' || saved === 'online') return saved;
    } catch {}
    return 'offline';
  });
  const appModeRef = useRef(appMode);
  useEffect(() => {
    appModeRef.current = appMode;
  }, [appMode]);

  const [showSplash, setShowSplash] = useState<boolean>(true);
  const firstLaunchGateRef = useRef<Promise<boolean> | null>(null);

  // TẦNG 3: KIỂM TRA LẦN ĐẦU CÀI ĐẶT (CHỐNG DỮ LIỆU RÁC AUTO-RESTORE CỦA ANDROID)
  useEffect(() => {
    const gate = (async () => {
      try {
        const isFirstLaunch = await checkAndHandleFirstLaunch(CURRENT_APP_VERSION);
        if (isFirstLaunch) {
          log.info('[CleanSlate] Phát hiện lần đầu mở app mới. Khởi tạo kho sạch sẽ 100%...');
          setBooks([]);
          ebookBooksRef.current = [];
          setEbookBooks([]);
          setAttachedEbookSelection(loadLocalEbookSelection());
          setSettings(loadLocalSettings());
          setAppMode('offline');
          setCurrentUser(null);
          setSpreadsheetInfo(null);
        }
        return isFirstLaunch;
      } catch (e) {
        log.warn('[CleanSlate] Lỗi khởi tạo lần đầu:', e);
        return false;
      }
    })();
    firstLaunchGateRef.current = gate;
  }, []);

  // Tự động kiểm tra và cập nhật quy tắc cộng đồng từ Cloud Firestore khi đang ở chế độ Online
  useEffect(() => {
    if (appMode !== 'online') return;
    syncStartupCloudRulesOnce(true).catch((err) => {
      log.warn('[CurationLearning] Startup cloud sync silent warning:', err);
    });
  }, [appMode]);

  // Nếu app từng bị tắt/kill giữa chừng khi đang dịch sách, tự động dừng về trạng thái paused để giữ tiến độ
  useEffect(() => {
    normalizeInterruptedJobsOnStartup().catch(() => {});
  }, []);

  // User Auth & Google Spreadsheet Info
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(() => {
    try {
      const saved = localStorage.getItem('library_user_v2');
      if (saved) return JSON.parse(saved);
      const profile = localStorage.getItem('google_drive_user_profile');
      if (profile) {
        const p = JSON.parse(profile);
        return {
          email: p.email || '',
          name: p.name || p.displayName || 'Người dùng Google',
          photoURL: p.picture || p.photoURL || undefined,
          userRole: 'ADMIN',
        };
      }
    } catch {}
    return null;
  });

  const [spreadsheetInfo, setSpreadsheetInfo] = useState<SpreadsheetInfo | null>(() => {
    try {
      const saved = localStorage.getItem('library_spreadsheet_info_v2');
      if (saved) return JSON.parse(saved);
    } catch {}
    return null;
  });
  const spreadsheetInfoRef = useRef<SpreadsheetInfo | null>(spreadsheetInfo);
  const currentUserRef = useRef<AuthUser | null>(currentUser);

  useEffect(() => {
    spreadsheetInfoRef.current = spreadsheetInfo;
  }, [spreadsheetInfo]);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  // Modals state
  const [isAddEditModalOpen, setIsAddEditModalOpen] = useState(false);
  const [editingBook, setEditingBook] = useState<BookRecord | null>(null);
  const [editingEbookId, setEditingEbookId] = useState<string | null>(null);
  const [addBookTarget, setAddBookTarget] = useState<'paper' | 'ebook'>('paper');
  const [deleteEbookId, setDeleteEbookId] = useState<string | null>(null);
  const [isDeletingEbook, setIsDeletingEbook] = useState(false);
  const [readerFile, setReaderFile] = useState<{
    title: string;
    filePath: string;
    folderUri?: string;
    ebookId?: string;
    category?: string;
  } | null>(null);
  const readerFileRef = useRef(readerFile);
  readerFileRef.current = readerFile;
  const audioBookCleanupInFlightRef = useRef(false);
  const lastAudioBookCleanupCheckAtRef = useRef(0);
  const pendingCompletedCleanupOnExitRef = useRef(false);

  const runCompletedAudioBookCleanupCheck = useCallback(async (force = false) => {
    if (audioBookCleanupInFlightRef.current) return;
    const now = Date.now();
    if (!force && now - lastAudioBookCleanupCheckAtRef.current < 10 * 60 * 1000) return;
    const currentBooks = ebookBooksRef.current;
    if (currentBooks.length === 0) return;
    const selection = loadLocalEbookSelection();
    const folderUri = selection.folderUri || '';

    const hasCandidate = currentBooks.some(
      (book) =>
        book.isCompleted === true &&
        (book.hasAudioBook === true ||
          !book.audioBookCleanedAt ||
          (typeof book.audioBookCleanupScheduledAt === 'number' && !book.audioBookCleanedAt)),
    );
    if (!hasCandidate) {
      lastAudioBookCleanupCheckAtRef.current = now;
      return;
    }

    audioBookCleanupInFlightRef.current = true;
    lastAudioBookCleanupCheckAtRef.current = now;
    try {
      const generation = ebookLibraryGenerationRef.current;
      const enqueued = enqueueCompletedAudioBookCleanups(currentBooks, now);
      const cleanupResult = await processDueAudioBookCleanups({
        books: enqueued.books,
        folderUri: folderUri || undefined,
        activeBookId: readerFileRef.current?.ebookId,
        now,
      });
      if (!enqueued.changed && !cleanupResult.changed) return;
      if (!isEbookLibraryOperationCurrent(generation)) return;

      const patches = new Map<string, Partial<EbookRecord>>();
      cleanupResult.books.forEach((nextBook, idx) => {
        const prevBook = currentBooks[idx];
        if (prevBook && prevBook !== nextBook) {
          const audioChanged = nextBook.hasAudioBook !== prevBook.hasAudioBook;
          const deviceId = getCachedDeviceIdSync() || undefined;
          patches.set(nextBook.id, {
            ...(audioChanged
              ? {
                  hasAudioBook: nextBook.hasAudioBook,
                  audioBookUpdatedAt: now,
                  ...(deviceId ? { audioBookUpdatedBy: deviceId } : {}),
                  audioBookLocalStatus: nextBook.hasAudioBook ? 'ready' : undefined,
                }
              : {}),
            ...(nextBook.completedAt !== prevBook.completedAt
              ? { completedAt: nextBook.completedAt }
              : {}),
            audioBookCleanupScheduledAt: nextBook.audioBookCleanupScheduledAt,
            audioBookCleanedAt: nextBook.audioBookCleanedAt,
            ...(cleanupResult.cleanedBooks.some((item) => item.id === nextBook.id)
              ? {
                  lastAudioChunkIndex: undefined,
                  lastAudioTimeSec: undefined,
                  lastAudioDurationSec: undefined,
                }
              : {}),
          });
        }
      });
      if (patches.size > 0) {
        await persistEbookWritebackPatches(folderUri, generation, patches);
        cleanupResult.books.forEach((nextBook) => {
          const patch = patches.get(nextBook.id);
          if (!patch) return;
          if (
            patch.hasAudioBook !== undefined ||
            patch.audioBookCleanedAt !== undefined ||
            patch.audioBookCleanupScheduledAt !== undefined
          ) {
            queueAudioBookStatusCloudSync({
              relativePath: nextBook.filePath,
              format: nextBook.format,
              bookTitle: nextBook.title,
              hasAudioBook: Boolean(nextBook.hasAudioBook),
              audioBookUpdatedAt: patch.audioBookUpdatedAt || nextBook.audioBookUpdatedAt || now,
              audioBookUpdatedBy: patch.audioBookUpdatedBy || nextBook.audioBookUpdatedBy,
              audioBookCleanupScheduledAt:
                nextBook.audioBookCleanupScheduledAt === undefined ? null : nextBook.audioBookCleanupScheduledAt,
              audioBookCleanedAt:
                nextBook.audioBookCleanedAt === undefined ? null : nextBook.audioBookCleanedAt,
              isCompleted: nextBook.isCompleted,
              completedAt: nextBook.completedAt,
              lastLocator: nextBook.lastLocator,
              lastProgress: nextBook.lastProgress,
              lastReaderUpdatedAt: nextBook.lastReaderUpdatedAt,
              immediate: true,
            });
          }
        });
      }
      if (cleanupResult.cleanedBooks.length > 0) {
        const partialCount = cleanupResult.cleanedPartialBooks.length;
        const completeCount = cleanupResult.cleanedCompleteBooks.length;
        if (partialCount > 0 && completeCount > 0) {
          showToast(
            `Đã dọn ${partialCount} AudioBook dang dở và ${completeCount} AudioBook quá 7 ngày của sách đã hoàn thành (giữ EPUB).`,
            'info',
          );
        } else if (partialCount > 0) {
          showToast(
            `Đã tự động dọn ${partialCount} AudioBook dang dở/một phần của sách đã hoàn thành (giữ EPUB).`,
            'info',
          );
        } else {
          showToast(
            `Đã tự động dọn AudioBook của ${completeCount} sách đã hoàn thành quá 7 ngày (vẫn giữ file EPUB).`,
            'info',
          );
        }
      }
    } catch (error) {
      log.warn('[AudioBookCleanup] Lỗi kiểm tra hàng chờ dọn AudioBook:', error);
    } finally {
      audioBookCleanupInFlightRef.current = false;
    }
  }, [isEbookLibraryOperationCurrent, persistEbookWritebackPatches, showToast]);
  const runCompletedAudioBookCleanupCheckRef = useRef(runCompletedAudioBookCleanupCheck);
  useEffect(() => {
    runCompletedAudioBookCleanupCheckRef.current = runCompletedAudioBookCleanupCheck;
  }, [runCompletedAudioBookCleanupCheck]);

  useEffect(() => {
    if (!readerFile) {
      const shouldForce = pendingCompletedCleanupOnExitRef.current;
      pendingCompletedCleanupOnExitRef.current = false;
      void runCompletedAudioBookCleanupCheck(shouldForce);
    }
  }, [readerFile, runCompletedAudioBookCleanupCheck]);

  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void runCompletedAudioBookCleanupCheck(false);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [runCompletedAudioBookCleanupCheck]);

  const handleReaderOpened = useCallback(async (openedAt: number) => {
    recordLibraryTabInteraction('ebook', openedAt);
    const ebookId = readerFile?.ebookId;
    if (!ebookId || !readerFile) {
      throw new Error('Không xác định được ebook cần lưu nhật ký mở.');
    }
    const generation = ebookLibraryGenerationRef.current;
    const updatedBooks = await persistEbookWritebackPatches(
      readerFile.folderUri || '',
      generation,
      new Map([[ebookId, { lastOpenedAt: openedAt }]]),
    );
    if (updatedBooks.find((book) => book.id === ebookId)?.lastOpenedAt !== openedAt) {
      throw new Error('Thư viện ebook đã thay đổi trước khi lưu nhật ký mở.');
    }
    const remoteState = getKnownRemoteSyncState();
    const recentEbooks = buildSyncedRecentEbooksFromBooks(updatedBooks, {
      existing: remoteState?.recentEbooks,
      deletedBooks: remoteState?.libraryCuration?.deletedBooks,
      updatedAt: openedAt,
    });
    if (recentEbooks.items.length > 0) {
      queueUserSyncStatePatch({ recentEbooks });
    }
    notifyReaderRecentUpdated();
  }, [persistEbookWritebackPatches, readerFile]);
  const handleAudioBookStatusChanged = useCallback(async (ebookId: string, hasAudioBook: boolean) => {
    if (!readerFile?.ebookId || readerFile.ebookId !== ebookId) return;
    const existing = ebookBooksRef.current.find((book) => book.id === ebookId);
    const desiredLocalStatus = hasAudioBook ? 'ready' : undefined;
    const needsCleanupSchedule =
      hasAudioBook &&
      Boolean(existing?.isCompleted) &&
      !existing?.audioBookCleanupScheduledAt;
    if (
      existing &&
      existing.hasAudioBook === hasAudioBook &&
      existing.audioBookLocalStatus === desiredLocalStatus &&
      !needsCleanupSchedule
    ) {
      return;
    }
    const deviceId = (await getOrResolveDeviceIdentity().catch(() => null))?.shortDeviceId || getCachedDeviceIdSync() || undefined;
    const patch: Partial<EbookRecord> = {
      hasAudioBook,
      audioBookUpdatedAt: Date.now(),
      ...(deviceId ? { audioBookUpdatedBy: deviceId } : {}),
      audioBookLocalStatus: desiredLocalStatus,
    };
    if (!hasAudioBook) {
      patch.audioBookCleanupScheduledAt = undefined;
    } else if (existing?.isCompleted) {
      const baseCompletedAt = existing.completedAt && existing.completedAt > 0
        ? existing.completedAt
        : Date.now();
      patch.audioBookCleanupScheduledAt = baseCompletedAt + AUDIOBOOK_CLEANUP_DELAY_MS;
      patch.audioBookCleanedAt = undefined;
    }
    if (existing) {
      const optimisticBooks = ebookBooksRef.current.map((book) =>
        book.id === ebookId ? { ...book, ...patch } : book,
      );
      ebookBooksRef.current = optimisticBooks;
      setEbookBooks(optimisticBooks);
    }
    const updatedBooks = await persistEbookWritebackPatches(
      readerFile.folderUri || '',
      ebookLibraryGenerationRef.current,
      new Map([[ebookId, patch]]),
    );
    const savedBook = updatedBooks.find((book) => book.id === ebookId);
    if (savedBook?.hasAudioBook !== hasAudioBook) {
      throw new Error('Không thể đồng bộ trạng thái audiobook vào JSON ebook.');
    }
    queueAudioBookStatusCloudSync({
      relativePath: savedBook.filePath,
      format: savedBook.format,
      bookTitle: savedBook.title,
      hasAudioBook,
      audioBookUpdatedAt: patch.audioBookUpdatedAt || Date.now(),
      audioBookUpdatedBy: patch.audioBookUpdatedBy,
      audioBookCleanupScheduledAt:
        savedBook.audioBookCleanupScheduledAt === undefined ? null : savedBook.audioBookCleanupScheduledAt,
      audioBookCleanedAt:
        savedBook.audioBookCleanedAt === undefined ? null : savedBook.audioBookCleanedAt,
      isCompleted: savedBook.isCompleted,
      completedAt: savedBook.completedAt,
      lastLocator: savedBook.lastLocator,
      lastProgress: savedBook.lastProgress,
      lastReaderUpdatedAt: savedBook.lastReaderUpdatedAt,
      immediate: true,
    });
  }, [persistEbookWritebackPatches, readerFile]);
  const handleBookmarksChanged = useCallback(async (
    ebookId: string,
    bookmarks: EbookBookmark[],
    updatedAt: number,
  ) => {
    const target = ebookBooksRef.current.find((book) => book.id === ebookId);
    if (!target) return;
    const selection = loadLocalEbookSelection();
    const folderUri = readerFile?.folderUri || selection.folderUri || '';
    await persistEbookWritebackPatches(
      folderUri,
      ebookLibraryGenerationRef.current,
      new Map([[ebookId, { bookmarks, bookmarksUpdatedAt: updatedAt }]]),
    );
    queueEbookBookmarksCloudSync({
      relativePath: target.filePath,
      items: bookmarks,
      updatedAtMs: updatedAt,
    });
  }, [persistEbookWritebackPatches, readerFile]);
  const handleReaderPrefsChanged = useCallback((prefs: SyncedReaderPrefs) => {
    void persistLibraryGlobalStateToDeviceJson({ readerPrefs: prefs }).catch((err) => {
      log.warn('[ReaderPrefs] Không thể lưu tùy chỉnh đọc vào device JSON:', err);
    });
    queueUserSyncStatePatch({ readerPrefs: prefs });
  }, [persistLibraryGlobalStateToDeviceJson]);
  const handleTtsPrefsChanged = useCallback(() => {
    const now = Date.now();
    const ttsPrefs = buildSyncedTtsPrefsFromLocal(now);
    ttsPrefsUpdatedAtRef.current = ttsPrefs.updatedAt;
    try {
      localStorage.setItem('khosach_tts_prefs_updated_at_v1', String(ttsPrefs.updatedAt));
    } catch {}
    void persistLibraryGlobalStateToDeviceJson({ ttsPrefs }).catch((err) => {
      log.warn('[TtsPrefs] Không thể lưu tùy chỉnh TTS vào device JSON:', err);
    });
    queueUserSyncStatePatch({ ttsPrefs });
  }, [persistLibraryGlobalStateToDeviceJson]);
  const handleEbookCompleted = useCallback(async (ebookId: string, isCompleted: boolean, completedAt: number) => {
    if (!readerFile?.ebookId || readerFile.ebookId !== ebookId) return;
    const existing = ebookBooksRef.current.find((book) => book.id === ebookId);
    const patch: Partial<EbookRecord> = { isCompleted, completedAt };
    if (isCompleted) {
      pendingCompletedCleanupOnExitRef.current = true;
      if (existing?.hasAudioBook === true && !existing.audioBookCleanupScheduledAt) {
        patch.audioBookCleanupScheduledAt = completedAt + AUDIOBOOK_CLEANUP_DELAY_MS;
        patch.audioBookCleanedAt = undefined;
      }
    }
    const updatedBooks = await persistEbookWritebackPatches(
      readerFile.folderUri || '',
      ebookLibraryGenerationRef.current,
      new Map([[ebookId, patch]]),
    );
    const updatedBook = updatedBooks.find((book) => book.id === ebookId);
    if (updatedBook?.isCompleted !== isCompleted) {
      throw new Error('Không thể lưu trạng thái Hoàn thành vào JSON ebook.');
    }
    if (isCompleted && updatedBook) {
      queueAudioBookStatusCloudSync({
        relativePath: updatedBook.filePath,
        format: updatedBook.format,
        bookTitle: updatedBook.title,
        hasAudioBook: Boolean(updatedBook.hasAudioBook),
        audioBookUpdatedAt: updatedBook.audioBookUpdatedAt || completedAt,
        audioBookUpdatedBy: updatedBook.audioBookUpdatedBy,
        audioBookCleanupScheduledAt:
          updatedBook.audioBookCleanupScheduledAt === undefined
            ? undefined
            : updatedBook.audioBookCleanupScheduledAt,
        audioBookCleanedAt:
          updatedBook.audioBookCleanedAt === undefined
            ? undefined
            : updatedBook.audioBookCleanedAt,
        isCompleted: true,
        completedAt: updatedBook.completedAt || completedAt,
        lastLocator: updatedBook.lastLocator,
        lastProgress: updatedBook.lastProgress,
        lastReaderUpdatedAt: Math.max(updatedBook.lastReaderUpdatedAt || 0, completedAt),
        immediate: true,
      });
    }
  }, [persistEbookWritebackPatches, readerFile]);
  const [isSyncModalOpen, setIsSyncModalOpen] = useState(false);
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
  const [isFamilyShareModalOpen, setIsFamilyShareModalOpen] = useState(false);
  const [settingsInitialExpandKey, setSettingsInitialExpandKey] = useState(false);
  const [isAutoNormalizing, setIsAutoNormalizing] = useState(false);
  const [isAutoFetchingCovers, setIsAutoFetchingCovers] = useState(false);
  useKeepScreenAwake(
    isSyncingDrive ||
      isScanningEbooks ||
      isAutoNormalizing ||
      isAutoFetchingCovers ||
      Boolean(readerFile),
  );
  const [pendingPaperReviewCount, setPendingPaperReviewCount] = useState(0);
  useEffect(() => {
    const syncPending = () => {
      const paperBookIds = new Set(books.map((book) => book.id));
      const ebookBookIds = new Set(ebookBooks.map((book) => book.id));
      const paperPendingCount = loadPendingTitleAuthorProposalsForCollection(
        'paper',
        new Set([...paperBookIds].filter((bookId) => !ebookBookIds.has(bookId))),
      ).length;
      setPendingPaperReviewCount(paperPendingCount);
    };
    syncPending();
    window.addEventListener(PENDING_REVIEWS_CHANGED_EVENT, syncPending);
    return () => window.removeEventListener(PENDING_REVIEWS_CHANGED_EVENT, syncPending);
  }, [books, ebookBooks]);

  const handleOpenEbookReader = useCallback((ebook: EbookRecord) => {
    const selection = loadLocalEbookSelection();
    if (!selection.folderUri) {
      showToast('Chưa gắn thư mục ebook trên thiết bị.', 'warning');
      return;
    }
    const normalizedPath = ebook.filePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const fullPath = selection.folderName && !normalizedPath.toLocaleLowerCase().startsWith(`${selection.folderName.toLocaleLowerCase()}/`)
      ? `${selection.folderName}/${normalizedPath}`
      : normalizedPath;
    recordLibraryTabInteraction('ebook', Date.now());
    setReaderFile({
      title: ebook.title,
      filePath: fullPath,
      folderUri: selection.folderUri,
      ebookId: ebook.id,
      category: ebook.category,
    });
  }, [showToast]);

  const handleEnsureEbookFolder = useCallback(async (): Promise<LocalEbookSelection | null> => {
    const existingSelection = loadLocalEbookSelection();
    if (existingSelection.folderUri) return existingSelection;
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
      showToast('Hãy chọn thư mục ebook trong Cài đặt trước khi tải sách.', 'warning');
      return null;
    }
    try {
      const picked = await EbookFolderPicker.ensureDefaultEbooksFolder();
      if (picked.cancelled || !picked.uri) return null;
      const contents = await EbookFolderPicker.listEbooks({ uri: picked.uri });
      const nextSelection: LocalEbookSelection = {
        folderName: contents.folderName || picked.folderName || 'eBooks',
        fileNames: Array.isArray(contents.files) ? contents.files : [],
        folderUri: picked.uri,
      };
      saveLocalEbookSelection(nextSelection);
      saveLocalEbookLastScanAt(0);
      await refreshEbookLibrary(true, nextSelection, contents);
      showToast(
        picked.reused
          ? `Đã tự gắn lại thư mục "${nextSelection.folderName}" và bật đồng bộ.`
          : `Đã gắn thư mục "${nextSelection.folderName}" và bật đồng bộ.`,
        'success',
      );
      return nextSelection;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('[EbookLibrary] Không thể tự tạo/gắn thư mục eBooks:', error);
      showToast(`Không thể tự gắn thư mục eBooks: ${message}`, 'error');
      return null;
    }
  }, [refreshEbookLibrary, showToast]);

  const handleRegisterDownloadedEbook = useCallback(async (payload: {
    fileName: string;
    relativePath: string;
    modifiedAt?: number;
    item: ZLibraryBookItem;
  }): Promise<EbookRecord | null> => {
    const selection = loadLocalEbookSelection();
    const folderUri = selection.folderUri || '';
    const rawRelPath = payload.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const folderPrefix = selection.folderName ? `${selection.folderName.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/` : '';
    const relPath =
      folderPrefix && rawRelPath.toLocaleLowerCase().startsWith(folderPrefix.toLocaleLowerCase())
        ? rawRelPath.slice(folderPrefix.length)
        : rawRelPath;
    const normalizedRel = normalizePath(relPath);
    const normalizedFormat: EbookRecord['format'] =
      String(payload.item.format || '').trim().toLowerCase() === 'pdf' ? 'pdf' : 'epub';
    const now = Date.now();
    let savedRecord: EbookRecord | null = null;

    const currentEbooksSnapshot = ebookBooksRef.current;
    const existingSnapshot = currentEbooksSnapshot.find((ebook) =>
      normalizePath(ebook.filePath) === normalizedRel ||
      (ebook.externalSourceId && ebook.externalSourceId === payload.item.externalSourceId),
    );
    const optimisticRecord: EbookRecord = existingSnapshot
      ? {
          ...existingSnapshot,
          title: existingSnapshot.title || payload.item.title,
          author: existingSnapshot.author && existingSnapshot.author !== 'Chưa rõ' ? existingSnapshot.author : payload.item.author,
          publisher: existingSnapshot.publisher || payload.item.publisher || '',
          summary: existingSnapshot.summary || payload.item.description,
          cover_url: existingSnapshot.cover_url || payload.item.coverUrl,
          filePath: relPath,
          format: normalizedFormat,
          externalSourceId: payload.item.externalSourceId,
          fileAvailable: true,
          fileModifiedAt: payload.modifiedAt || existingSnapshot.fileModifiedAt || now,
          lastOpenedAt: Math.max(existingSnapshot.lastOpenedAt || 0, now),
          updated_at: now,
        }
      : {
          id: `ebook_zlib_${payload.item.id}_${now}`,
          title: payload.item.title,
          author: payload.item.author || 'Chưa rõ',
          category: 'Chung',
          publisher: payload.item.publisher || '',
          ...(payload.item.description ? { summary: payload.item.description } : {}),
          ...(payload.item.coverUrl ? { cover_url: payload.item.coverUrl } : {}),
          created_at: now,
          updated_at: now,
          lastOpenedAt: now,
          filePath: relPath,
          format: normalizedFormat,
          externalSourceId: payload.item.externalSourceId,
          fileAvailable: true,
          fileModifiedAt: payload.modifiedAt || now,
        };

    const selectionKey = folderUri || selection.folderName;

    ebookMutationEpochRef.current += 1;
    pendingDeletingPathsRef.current.delete(normalizedRel);

    await enqueueEbookLibraryOperation(folderUri, async () => {
      let existingLibrary: EbookLibraryFile | null = null;
      if (folderUri) {
        try {
          existingLibrary = await loadCurrentDeviceEbookLibrary(folderUri);
        } catch (error) {
          log.warn('[ZLibrary] Không thể đọc JSON thiết bị trước khi thêm sách mới:', error);
        }
      }
      const currentEbooks =
        existingLibrary && existingLibrary.books.length > 0
          ? existingLibrary.books
          : ebookBooksRef.current;
      const existing = currentEbooks.find((ebook) =>
        ebook.id === optimisticRecord.id ||
        normalizePath(ebook.filePath) === normalizedRel ||
        (ebook.externalSourceId && ebook.externalSourceId === payload.item.externalSourceId),
      );
      const nextList = existing
        ? currentEbooks.map((ebook) => (ebook.id === existing.id ? { ...existing, ...optimisticRecord, id: existing.id } : ebook))
        : [optimisticRecord, ...currentEbooks];

      const nextBlockedFiles = existingLibrary?.blockedFiles
        ? existingLibrary.blockedFiles.filter((path) => normalizePath(path) !== normalizedRel)
        : undefined;
      const nextKnownFilePaths = Array.from(new Set([
        ...(existingLibrary?.knownFilePaths || []),
        relPath,
      ]));
      let tombstoneRemoved = false;
      const nextDeletedBooks = existingLibrary?.deletedBooks
        ? Object.fromEntries(
            Object.entries(existingLibrary.deletedBooks).filter(([key, tomb]) => {
              const keep = normalizePath(tomb?.filePath || key) !== normalizedRel;
              if (!keep) tombstoneRemoved = true;
              return keep;
            }),
          )
        : undefined;

      const remoteState = getKnownRemoteSyncState();
      if (remoteState?.libraryCuration?.deletedBooks?.[normalizedRel]) {
        tombstoneRemoved = true;
      }
      const nextRecentEbooks = buildSyncedRecentEbooksFromBooks(nextList, {
        existing: remoteState?.recentEbooks,
        deletedBooks: nextDeletedBooks ?? remoteState?.libraryCuration?.deletedBooks,
        updatedAt: now,
      });

      const savedLibrary = await saveEbookLibrary(
        folderUri,
        nextList,
        nextBlockedFiles,
        existingLibrary?.ignoredDuplicatePairs,
        nextKnownFilePaths,
        nextDeletedBooks,
        nextRecentEbooks.items.length > 0 ? { recentEbooks: nextRecentEbooks } : undefined,
      );
      const registeredRecord = savedLibrary.books.find((ebook) =>
        normalizePath(ebook.filePath) === normalizedRel ||
        ebook.externalSourceId === payload.item.externalSourceId,
      );
      if (!registeredRecord) {
        throw new Error('Không tìm thấy ebook vừa tải trong dữ liệu thư viện đã lưu.');
      }

      const latestSelection = loadLocalEbookSelection();
      const alreadyListed = latestSelection.fileNames.some(
        (name) => normalizePath(name) === normalizedRel,
      );
      if (!alreadyListed) {
        const nextSelection: LocalEbookSelection = {
          ...latestSelection,
          fileNames: [...latestSelection.fileNames, relPath],
        };
        saveLocalEbookSelection(nextSelection);
        setAttachedEbookSelection(nextSelection);
      }

      const activeSaved = filterActiveEbookRecords(savedLibrary.books, savedLibrary.deletedBooks);
      ebookBooksRef.current = activeSaved;
      setEbookBooks(activeSaved);
      if (selectionKey) saveCachedEbookLibrary(selectionKey, activeSaved);
      if (tombstoneRemoved) {
        queueUserSyncStatePatch({
          libraryCuration: {
            updatedAt: now,
            blockedFiles: nextBlockedFiles || [],
            ignoredDuplicatePairs: existingLibrary?.ignoredDuplicatePairs || [],
            deletedBooks: nextDeletedBooks || {},
          },
          clearDeletedPaths: [normalizedRel],
          ...(nextRecentEbooks.items.length > 0 ? { recentEbooks: nextRecentEbooks } : {}),
        });
      } else if (nextRecentEbooks.items.length > 0) {
        queueUserSyncStatePatch({ recentEbooks: nextRecentEbooks });
      }
      recordLibraryTabInteraction('ebook', now);
      notifyReaderRecentUpdated();
      savedRecord = registeredRecord;
    }).catch((error) => {
      log.warn('[ZLibrary] Không thể cập nhật JSON kho ebook sau khi tải:', error);
      throw error;
    });
    return savedRecord;
  }, [filterActiveEbookRecords]);
  const autoNormalizeAttemptsRef = useRef(new Set<string>());
  const activeSyncPromiseRef = useRef<Promise<BookRecord[]> | null>(null);
  const driveSyncOutcomeRef = useRef<'pending' | 'success' | 'skipped' | 'failed'>('skipped');
  const isBatchTaskActiveRef = useRef(false);
  const autoCoverCheckedIdsRef = useRef(new Set<string>());
  const isAutoFetchingCoversRef = useRef(false);
  const autoNormalizeRunningRef = useRef(false);
  const autoNormalizeStopRef = useRef(false);
  const autoNormalizeAbortControllerRef = useRef<AbortController | null>(null);
  const ebookAutoNormalizeRunningRef = useRef(false);
  const ebookAutoNormalizeStopRef = useRef(false);
  const ebookAutoNormalizeAbortControllerRef = useRef<AbortController | null>(null);
  const ebookAutoNormalizeAttemptsRef = useRef(new Set<string>());
  const lastWorkspaceCheckAtRef = useRef(0);
  const lastRelayPollAtRef = useRef(0);
  const autoDiscoverInFlightRef = useRef<Promise<SpreadsheetInfo | null> | null>(null);
  const lastSilentSyncRef = useRef<{ sheetId: string; completedAt: number }>({ sheetId: '', completedAt: 0 });
  const syncWithGoogleDriveRef = useRef<
    ((
      currentBooks: BookRecord[],
      options?: { skipAutoCoverCheck?: boolean; manual?: boolean; silentWhenUnchanged?: boolean },
    ) => Promise<BookRecord[]>) | null
  >(null);
  
  // App Auto Update
  const {
    updateInfo,
    isModalOpen: isUpdateModalOpen,
    checkForUpdate,
    closeModal: closeUpdateModal
  } = useAutoUpdate();

  // LẮNG NGHE PHÍM CỨNG VÀ CỬ CHỈ BACK CỦA HỆ ĐIỀU HÀNH ANDROID (CAPACITOR)
  useEffect(() => {
    const unbind = setupBackButtonListener(() => {
      showToast('Nhấn lần nữa để thoát ứng dụng', 'info');
    });
    return unbind;
  }, [showToast]);

  // Xử lý phím Back Android cho các Modal và Tab của App (LIFO: Modal mở sau đóng trước)
  useEffect(() => {
    if (!isUpdateModalOpen) return;
    return registerBackButtonHandler(() => {
      closeUpdateModal();
      return true;
    });
  }, [isUpdateModalOpen, closeUpdateModal]);

  useEffect(() => {
    if (!isFamilyShareModalOpen) return;
    return registerBackButtonHandler(() => {
      setIsFamilyShareModalOpen(false);
      return true;
    });
  }, [isFamilyShareModalOpen]);

  useEffect(() => {
    if (!isSettingsModalOpen) return;
    return registerBackButtonHandler(() => {
      setIsSettingsModalOpen(false);
      setSettingsInitialExpandKey(false);
      return true;
    });
  }, [isSettingsModalOpen]);

  useEffect(() => {
    if (!isSyncModalOpen) return;
    return registerBackButtonHandler(() => {
      setIsSyncModalOpen(false);
      return true;
    });
  }, [isSyncModalOpen]);

  useEffect(() => {
    if (!isAddEditModalOpen) return;
    return registerBackButtonHandler(() => {
      setIsAddEditModalOpen(false);
      setEditingBook(null);
      return true;
    });
  }, [isAddEditModalOpen]);

  useEffect(() => {
    if (!readerFile) return;
    return registerBackButtonHandler(() => {
      setReaderFile(null);
      return true;
    });
  }, [readerFile]);

  useEffect(() => {
    if (!deleteEbookId) return;
    return registerBackButtonHandler(() => {
      if (!isDeletingEbook) setDeleteEbookId(null);
      return true;
    });
  }, [deleteEbookId, isDeletingEbook]);

  useEffect(() => {
    if (currentTab === 'table') return;
    return registerBackButtonHandler(() => {
      setCurrentTab('table');
      return true;
    });
  }, [currentTab]);

  const preloadValidCoverUrls = useCallback((bookList: BookRecord[]) => {
    if (typeof window === 'undefined' || !Array.isArray(bookList)) return;
    let queued = 0;
    for (const book of bookList) {
      const url = (book.cover_url || '').trim();
      if (!url || url === 'NONE' || (!url.startsWith('http://') && !url.startsWith('https://'))) {
        continue;
      }
      if (queued >= 24) break;
      queued += 1;
      try {
        const img = new window.Image();
        img.decoding = 'async';
        img.src = url;
      } catch {}
    }
  }, []);

  // Tự động kiểm tra cột cover_url sau khi đăng nhập trên thiết bị khác & đồng bộ dữ liệu thành công:
  // - Warm preload cho các URL bìa đã có
  // - Tự động tìm & tải bìa về ngầm cho các sách còn trống cover_url, lưu local theo lô và đồng bộ 2 chiều 1 lần khi xong
  const triggerAutoCoverLoadAfterSync = useCallback(
    async (syncedBooks: BookRecord[], roleOverride?: UserRole) => {
      if (!Array.isArray(syncedBooks) || syncedBooks.length === 0) return;
      preloadValidCoverUrls(syncedBooks);

      if (
        isAutoFetchingCoversRef.current ||
        isBatchTaskActiveRef.current ||
        autoNormalizeRunningRef.current
      ) {
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

      const missingCoverBooks = syncedBooks.filter((b) => {
        const cover = (b.cover_url || '').trim();
        return !cover && !autoCoverCheckedIdsRef.current.has(b.id);
      });
      if (missingCoverBooks.length === 0) return;

      missingCoverBooks.forEach((b) => autoCoverCheckedIdsRef.current.add(b.id));
      isAutoFetchingCoversRef.current = true;
      setIsAutoFetchingCovers(true);
      isBatchTaskActiveRef.current = true;
      let hasLocalUpdates = false;
      const effectiveRole = roleOverride || currentUserRef.current?.userRole || 'VIEWER';

      try {
        log.info(`[AutoCover] Phát hiện ${missingCoverBooks.length} sách chưa có URL bìa sau đồng bộ. Tự động tìm kiếm ngầm...`);
        const res = await batchFindBookCovers(missingCoverBooks, {
          overwriteExisting: false,
          enrichSummary: false,
          useAiFallback: true,
          skipGrounding: true,
          catalogWorkers: 12,
          onChunkSave: async (chunk) => {
            if (!chunk || chunk.length === 0) return;
            hasLocalUpdates = true;
            const saved = batchUpsertLocalBooks(chunk);
            setBooks(saved);
          },
        });

        if (res.updatedCount > 0) {
          showToast(`🖼️ Đã tự động tải về ${res.updatedCount} ảnh bìa sách còn thiếu.`, 'success');
        }
      } catch (err) {
        log.warn('[AutoCover] Lỗi tự động tải ảnh bìa sau đồng bộ:', err);
      } finally {
        isAutoFetchingCoversRef.current = false;
        setIsAutoFetchingCovers(false);
        isBatchTaskActiveRef.current = false;
      }

      if (hasLocalUpdates && effectiveRole !== 'VIEWER') {
        const isOnlineMode = (() => {
          try {
            return localStorage.getItem('app_mode_v2') === 'online';
          } catch {
            return false;
          }
        })();
        if (isOnlineMode && syncWithGoogleDriveRef.current) {
          await syncWithGoogleDriveRef.current(loadLocalBooks(), { skipAutoCoverCheck: true }).catch(() => {});
        }
      }
    },
    [preloadValidCoverUrls, showToast]
  );

  // LUỒNG TỰ ĐỘNG KẾT NỐI (AUTO-DISCOVERY & FALLBACK FLOW)
  // Đăng nhập trên bất kỳ thiết bị nào (Web hay APK Android) tự động nhận diện tệp dữ liệu ngầm qua Firestore & Google Drive
  const handleAutoDiscoverAndConnect = useCallback(
    async (
      token: string,
      userEmail: string,
      options?: { isBackgroundPoll?: boolean; silentWhenUnchanged?: boolean; skipSyncIfAlreadyLinked?: boolean }
    ): Promise<SpreadsheetInfo | null> => {
      if (!token || !userEmail) return null;
      if (autoDiscoverInFlightRef.current) {
        return autoDiscoverInFlightRef.current;
      }

      const runDiscovery = (async (): Promise<SpreadsheetInfo | null> => {
        const currentLinkedId = spreadsheetInfoRef.current?.id;
        const currentCachedRole = currentUserRef.current?.userRole;

      // Khi chạy polling ngầm định kỳ hoặc khởi động lại phiên đã liên kết sẵn:
      // Chỉ kiểm tra nhẹ bản ghi relay trên Firestore để phát hiện đổi file hoặc đổi vai trò,
      // tránh đồng bộ lại toàn bộ và hiện toast/spinner lặp lại khi không có thay đổi.
      if ((options?.isBackgroundPoll || options?.skipSyncIfAlreadyLinked) && currentLinkedId) {
        try {
          const relay = await consumeAssignedFileForMember(userEmail);
          if (!relay || relay.status === 'unlinked') {
            return spreadsheetInfoRef.current;
          }
          const relayRole: UserRole =
            relay.role === 'Owner' ? 'ADMIN' : relay.role === 'Editor' ? 'EDITOR' : 'VIEWER';
          if (relay.assignedFileId === currentLinkedId && relayRole === currentCachedRole) {
            return spreadsheetInfoRef.current;
          }
        } catch {
          return spreadsheetInfoRef.current;
        }
      }

      const isQuietDiscovery = Boolean(options?.silentWhenUnchanged && currentLinkedId);
      if (!isQuietDiscovery) setIsSyncingDrive(true);
      try {
        log.info('[AutoConnect] Khởi chạy luồng Auto-Discovery & Firestore Relay cho:', userEmail);
        const discovery = await autoDiscoverCentralVault(token, userEmail);

        if (discovery.matchedSheet) {
          const activeSheet = discovery.matchedSheet;
          const isNewOrChangedSheet = currentLinkedId !== activeSheet.id;
          const role =
            discovery.role ||
            (await determineCurrentUserRole(token, activeSheet.id, userEmail).catch(() => 'VIEWER' as const));

          log.info(`[AutoConnect] Đã tự động nhận diện file dữ liệu (${discovery.source}):`, activeSheet.id, activeSheet.name, role);

          if (
            currentLinkedId !== activeSheet.id ||
            spreadsheetInfoRef.current?.name !== activeSheet.name
          ) {
            spreadsheetInfoRef.current = activeSheet;
            setSpreadsheetInfo(activeSheet);
            saveKnownSpreadsheet(activeSheet);
            try {
              localStorage.setItem('library_spreadsheet_info_v2', JSON.stringify(activeSheet));
              localStorage.removeItem('unlinked_spreadsheet_explicitly');
              localStorage.removeItem('explicitly_unlinked');
            } catch {}
          }

          if (currentUserRef.current?.userRole !== role) {
            setCurrentUser((prev) => {
              if (!prev || prev.userRole === role) return prev;
              const nextUser = { ...prev, userRole: role };
              currentUserRef.current = nextUser;
              try {
                localStorage.setItem('library_user_v2', JSON.stringify(nextUser));
              } catch {}
              return nextUser;
            });
          }

          // Đồng bộ 2 chiều dữ liệu tức thì (chờ sync đang chạy nếu có, chỉ ghi cục bộ & báo UI khi có thay đổi thật)
          if (activeSyncPromiseRef.current) {
            await activeSyncPromiseRef.current.catch(() => undefined);
          }
          const localBooks = loadLocalBooks();
          let latestBooksForCategories = localBooks;
          try {
            const syncRes = await syncBooksTwoWay(localBooks, token, activeSheet.id, role);
            latestBooksForCategories = syncRes.mergedBooks;
            if (syncRes.hasLocalChanges) {
              if (isQuietDiscovery) setIsSyncingDrive(true);
              saveAllLocalBooks(syncRes.mergedBooks);
              setBooks(syncRes.mergedBooks);
              latestBooksForCategories = await reconcileActiveEbookPairs(syncRes.mergedBooks);
            }
            if (syncRes.hasChanges || localBooks.length === 0) {
              setLastDriveSyncTimestamp(Date.now(), activeSheet.id);
            }
            if (syncRes.hasLocalChanges || autoCoverCheckedIdsRef.current.size === 0) {
              void triggerAutoCoverLoadAfterSync(latestBooksForCategories, role);
            }
          } catch (syncErr) {
            log.warn('[AutoConnect] Lỗi đồng bộ dữ liệu sau liên kết:', syncErr);
          }

          // Đồng bộ tuần tự API key và danh sách thể loại chung trong Tab __CONFIG__
          await (async () => {
            try {
              const localKeys = getStoredGeminiApiKeys();
              const latestLocalSettings = loadLocalSettings();
              const res = await syncUserApiKeyWithSheetConfig(
                token,
                activeSheet.id,
                userEmail,
                role,
                localKeys,
                latestLocalSettings.shareGeminiKeys
              );
              if (res.hasUpdatedLocal || res.hasUpdatedShareSetting) {
                const updatedSettings: LibrarySettings = {
                  ...loadLocalSettings(),
                  ...(res.hasUpdatedLocal ? { geminiApiKeys: res.syncedKeys } : {}),
                  ...(res.hasUpdatedShareSetting ? { shareGeminiKeys: res.resolvedShareKeys } : {}),
                };
                saveLocalSettings(updatedSettings);
                setSettings((prev) => ({
                  ...prev,
                  ...(res.hasUpdatedLocal ? { geminiApiKeys: res.syncedKeys } : {}),
                  ...(res.hasUpdatedShareSetting ? { shareGeminiKeys: res.resolvedShareKeys } : {}),
                }));
                if (res.hasUpdatedLocal) {
                  saveStoredGeminiApiKeys(res.syncedKeys);
                }
              }
            } catch {}

            try {
              const localCats = loadLocalSettings().categoriesList || DEFAULT_CATEGORIES;
              const catRes = await syncCategoriesListWithSheetConfig(
                token,
                activeSheet.id,
                localCats,
                DEFAULT_CATEGORIES,
                latestBooksForCategories,
                role
              );
              if (catRes.hasUpdatedLocal) {
                const updatedSettings = { ...loadLocalSettings(), categoriesList: catRes.syncedCategories };
                saveLocalSettings(updatedSettings);
                setSettings((prev) => ({ ...prev, categoriesList: catRes.syncedCategories }));
              }
            } catch {}

            try {
              await syncZLibraryConfigWithSheetConfig(token, activeSheet.id, role);
            } catch (err) {
              log.warn('[AutoConnect] Đồng bộ cấu hình Z-Library thất bại:', err);
            }
          })();

          lastWorkspaceCheckAtRef.current = Date.now();
          lastRelayPollAtRef.current = Date.now();

          if (isNewOrChangedSheet) {
            tagSpreadsheetAsAppCreated(token, activeSheet.id).catch(() => {});
            const roleLabel = role === 'ADMIN' ? 'Quản trị viên' : role === 'EDITOR' ? 'Quyền Chỉnh sửa' : 'Quyền Xem';
            showToast(`✨ Đã tự động kết nối với "${activeSheet.name}" (${roleLabel})`, 'success');
          }
          return activeSheet;
        } else {
          log.info('[AutoConnect] Không tìm thấy file active phù hợp trong config.');
          if (discovery.taggedSheets.length > 0 && !options?.isBackgroundPoll) {
            log.info('[AutoConnect] Tìm thấy', discovery.taggedSheets.length, 'file gắn nhãn com.khosach.app.');
            showToast(`Tìm thấy ${discovery.taggedSheets.length} file Kho Sách trên Drive. Vui lòng chọn file liên kết.`, 'info');
            setIsSyncModalOpen(true);
          }
          return null;
        }
      } catch (err: any) {
        log.warn('[AutoConnect] Lỗi quá trình Auto-Discovery:', err);
        return null;
      } finally {
        setIsSyncingDrive(false);
      }
      })().finally(() => {
        autoDiscoverInFlightRef.current = null;
      });
      autoDiscoverInFlightRef.current = runDiscovery;
      return runDiscovery;
    },
    [reconcileActiveEbookPairs, showToast, triggerAutoCoverLoadAfterSync]
  );

  const getCachedUserRole = (): UserRole => {
    try {
      const saved = localStorage.getItem('library_user_v2');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.userRole) return parsed.userRole;
      }
    } catch {}
    return 'VIEWER';
  };

  const [firebaseUid, setFirebaseUid] = useState<string | null>(null);
  const seededFirestoreForUidRef = useRef<string | null>(null);

  // Đăng ký hook đẩy tiến độ đọc/nghe lên Firestore + flush khi đóng tab/app nền
  useEffect(() => {
    setReaderProgressCloudSyncHook((event) => {
      queueEbookProgressCloudSync(event);
    });
    const handlePageHide = () => {
      void flushPendingReaderProgressSave(undefined, { immediateCloud: true });
      void flushPendingLibraryJsonProgressSync();
      void flushPendingFirestoreProgressSync();
      void flushPendingFirestoreStateSync();
    };
    const handleOnline = () => {
      void flushPendingFirestoreProgressSync();
      void flushPendingFirestoreStateSync();
    };
    const handleQuotaChanged = () => {
      const zlibraryQuota = buildSyncedZLibraryQuotaState();
      if (Object.keys(zlibraryQuota.byAccount).length === 0) return;
      void persistLibraryGlobalStateToDeviceJson({ zlibraryQuota }).catch(() => {});
      queueUserSyncStatePatch({ zlibraryQuota });
    };
    const handleTasteChanged = () => {
      const zlibraryTaste = buildSyncedZLibraryTasteFromLocal(undefined, Date.now());
      void persistLibraryGlobalStateToDeviceJson({ zlibraryTaste }).catch(() => {});
      queueUserSyncStatePatch({ zlibraryTaste });
    };
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('online', handleOnline);
    window.addEventListener(ZLIBRARY_QUOTA_CHANGED_EVENT, handleQuotaChanged);
    window.addEventListener(ZLIBRARY_TASTE_CHANGED_EVENT, handleTasteChanged);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener(ZLIBRARY_QUOTA_CHANGED_EVENT, handleQuotaChanged);
      window.removeEventListener(ZLIBRARY_TASTE_CHANGED_EVENT, handleTasteChanged);
      setReaderProgressCloudSyncHook(null);
    };
  }, [persistLibraryGlobalStateToDeviceJson]);

  // Lắng nghe cửa sổ tiến độ đọc/nghe trên Firestore (≤ 150 sách đang hoạt động)
  useEffect(() => {
    if (!firebaseUid) return;
    const unsubscribe = subscribeEbookProgressWindow(
      firebaseUid,
      (remoteDocs) => {
        if (
          seededFirestoreForUidRef.current !== firebaseUid &&
          ebookBooksRef.current.length > 0
        ) {
          seededFirestoreForUidRef.current = firebaseUid;
          void seedRecentEbookProgressToFirestore(ebookBooksRef.current).catch((err) => {
            log.warn('[FirestoreProgress] Không thể seed tiến độ đọc ban đầu:', err);
          });
        }

        if (remoteDocs.length === 0 || ebookBooksRef.current.length === 0) return;

        const remoteByNormPath = new Map(
          remoteDocs.map((doc) => [normalizePath(doc.normalizedPath), doc]),
        );
        const patches = new Map<string, Partial<EbookRecord>>();
        let hasNewlyCompletedBook = false;
        for (const book of ebookBooksRef.current) {
          const remote = remoteByNormPath.get(normalizePath(book.filePath));
          if (!remote || remote.format !== book.format) continue;

          const winner = pickLatestReaderProgress({
            format: book.format,
            libraryBook: book,
            firestoreDoc: remote,
          });
          const hasRemoteCompletion = Boolean(remote.isCompleted && !book.isCompleted);
          const remoteAudioBookNewer =
            remote.hasAudioBook !== undefined &&
            Math.max(remote.audioBookUpdatedAt || 0, remote.audioBookCleanedAt || 0) >
              Math.max(book.audioBookUpdatedAt || 0, book.audioBookCleanedAt || 0);
          if (!winner) continue;
          if (winner.source !== 'firestore' && !hasRemoteCompletion && !remoteAudioBookNewer) continue;

          const localUpdatedAt = book.lastReaderUpdatedAt || 0;
          const isNewer = winner.source === 'firestore' && winner.updatedAt > localUpdatedAt;
          const newlyCompleted = Boolean((winner.isCompleted || remote.isCompleted) && !book.isCompleted);
          if (!isNewer && !newlyCompleted && !remoteAudioBookNewer) continue;
          if (newlyCompleted) {
            hasNewlyCompletedBook = true;
          }

          patches.set(book.id, {
            ...(isNewer
              ? {
                  lastLocator: winner.locator,
                  lastProgress: winner.progress,
                  lastReaderUpdatedAt: winner.updatedAt,
                  ...(winner.lastOpenedAt ? { lastOpenedAt: Math.max(book.lastOpenedAt || 0, winner.lastOpenedAt) } : {}),
                  ...(winner.tts
                    ? { lastTtsLocator: winner.tts.locator, lastTtsOffset: winner.tts.offset }
                    : {}),
                  ...(winner.audio
                    ? {
                        lastAudioChunkIndex: winner.audio.chunkIndex,
                        lastAudioTimeSec: winner.audio.timeSec,
                        ...(winner.audio.durationSec !== undefined
                          ? { lastAudioDurationSec: winner.audio.durationSec }
                          : {}),
                      }
                    : winner.audio === null
                      ? {
                          lastAudioChunkIndex: undefined,
                          lastAudioTimeSec: undefined,
                          lastAudioDurationSec: undefined,
                        }
                      : {}),
                }
              : {}),
            ...(newlyCompleted
              ? {
                  isCompleted: true,
                  ...(winner.completedAt || remote.completedAt
                    ? { completedAt: winner.completedAt || remote.completedAt }
                    : {}),
                }
              : {}),
            ...(remoteAudioBookNewer
              ? {
                  hasAudioBook: remote.hasAudioBook,
                  ...(remote.audioBookUpdatedAt !== undefined ? { audioBookUpdatedAt: remote.audioBookUpdatedAt } : {}),
                  ...(remote.audioBookUpdatedBy ? { audioBookUpdatedBy: remote.audioBookUpdatedBy } : {}),
                  ...(remote.audioBookCleanupScheduledAt !== undefined
                    ? { audioBookCleanupScheduledAt: remote.audioBookCleanupScheduledAt }
                    : {}),
                  ...(remote.audioBookCleanedAt !== undefined
                    ? { audioBookCleanedAt: remote.audioBookCleanedAt }
                    : {}),
                  ...(remote.hasAudioBook ? { audioBookLocalStatus: book.audioBookLocalStatus || 'syncing' } : { audioBookLocalStatus: undefined }),
                }
              : {}),
          });
        }

        if (patches.size > 0) {
          const selection = loadLocalEbookSelection();
          void persistEbookWritebackPatches(
            selection.folderUri || '',
            ebookLibraryGenerationRef.current,
            patches,
          ).then(() => {
            if (hasNewlyCompletedBook) {
              void runCompletedAudioBookCleanupCheckRef.current(true);
            }
          }).catch((err) => {
            log.warn('[FirestoreProgress] Không thể ghi tiến độ đồng bộ về device JSON:', err);
          });
        }
      },
      (error) => {
        log.warn('[FirestoreProgress] Lỗi đồng bộ realtime tiến độ đọc:', error);
      },
    );
    const unsubState = subscribeUserSyncState(
      firebaseUid,
      (remoteState) => {
        if (!remoteState) {
          // Seed initial local state once if remote sync_state doesn't exist yet
          const localPrefs = loadLocalReaderPrefs();
          const zlibraryQuota = buildSyncedZLibraryQuotaState();
          const zlibraryTaste = buildSyncedZLibraryTasteFromLocal();
          const localRecent = ebookBooksRef.current.length > 0
            ? buildSyncedRecentEbooksFromBooks(ebookBooksRef.current)
            : undefined;
          queueUserSyncStatePatch({
            ...(localPrefs.updatedAt > 0 ? { readerPrefs: localPrefs } : {}),
            ...(ttsPrefsUpdatedAtRef.current > 0 ? { ttsPrefs: buildSyncedTtsPrefsFromLocal(ttsPrefsUpdatedAtRef.current) } : {}),
            ...(Object.keys(zlibraryQuota.byAccount).length > 0 ? { zlibraryQuota } : {}),
            ...(zlibraryTaste.downloads.length > 0 || zlibraryTaste.clicks.length > 0 || zlibraryTaste.dismissedIds.length > 0
              ? { zlibraryTaste }
              : {}),
            ...(localRecent && localRecent.items.length > 0 ? { recentEbooks: localRecent } : {}),
          });
          return;
        }
        const jsonPatch: {
          readerPrefs?: SyncedReaderPrefs;
          ttsPrefs?: SyncedTtsPrefs;
          zlibraryQuota?: SyncedZLibraryQuotaState;
          zlibraryTaste?: SyncedZLibraryTasteState;
          recentEbooks?: SyncedRecentEbooksState;
          blockedFiles?: string[];
          ignoredDuplicatePairs?: string[];
          deletedBooks?: Record<string, DeletedEbookTombstone>;
          removeBooksByPath?: Set<string>;
        } = {};
        let hasJsonPatch = false;

        if (remoteState.readerPrefs) {
          const localPrefs = loadLocalReaderPrefs();
          if (remoteState.readerPrefs.updatedAt > localPrefs.updatedAt) {
            saveLocalReaderPrefs(remoteState.readerPrefs);
            jsonPatch.readerPrefs = remoteState.readerPrefs;
            hasJsonPatch = true;
          }
        }
        if (remoteState.ttsPrefs) {
          if (applyRemoteTtsPrefsLocal(remoteState.ttsPrefs)) {
            jsonPatch.ttsPrefs = remoteState.ttsPrefs;
            hasJsonPatch = true;
          }
        }
        if (remoteState.zlibraryQuota) {
          const localQuota = buildSyncedZLibraryQuotaState();
          const mergedQuota = mergeSyncedZLibraryQuota(localQuota, remoteState.zlibraryQuota);
          if (mergedQuota) {
            if (applySyncedZLibraryQuota(mergedQuota)) {
              jsonPatch.zlibraryQuota = mergedQuota;
              hasJsonPatch = true;
            }
          }
        }
        if (remoteState.zlibraryTaste) {
          const { changed, merged } = applyMergedZLibraryTasteLocal(remoteState.zlibraryTaste);
          if (changed) {
            jsonPatch.zlibraryTaste = merged;
            hasJsonPatch = true;
          }
        }
        const curationDeleted = remoteState.libraryCuration?.deletedBooks;
        const currentBooks = ebookBooksRef.current;
        const localRecent = currentBooks.length > 0
          ? buildSyncedRecentEbooksFromBooks(currentBooks, { deletedBooks: curationDeleted })
          : undefined;
        const mergedRecent = mergeSyncedRecentEbooks(localRecent, remoteState.recentEbooks, {
          deletedBooks: curationDeleted,
        });
        if (mergedRecent) {
          const appliedRecent = applySyncedRecentEbooksToBooks(currentBooks, mergedRecent);
          if (appliedRecent.patches.size > 0) {
            const selection = loadLocalEbookSelection();
            void persistEbookWritebackPatches(
              selection.folderUri || '',
              ebookLibraryGenerationRef.current,
              appliedRecent.patches,
              { recentEbooks: mergedRecent },
            ).then(() => {
              notifyReaderRecentUpdated();
            }).catch((err) => {
              log.warn('[FirestoreState] Không thể lưu thứ tự recent ebook về device JSON:', err);
            });
          } else {
            jsonPatch.recentEbooks = mergedRecent;
            hasJsonPatch = true;
          }
          if (!areSyncedRecentEbooksEqual(mergedRecent, remoteState.recentEbooks)) {
            queueUserSyncStatePatch({ recentEbooks: mergedRecent });
          }
        }
        if (remoteState.libraryCuration) {
          void persistLibraryGlobalStateToDeviceJson({
            mergeDeletedBooks: remoteState.libraryCuration.deletedBooks,
            mergeBlockedFiles: remoteState.libraryCuration.blockedFiles,
            mergeIgnoredDuplicatePairs: remoteState.libraryCuration.ignoredDuplicatePairs,
            triggerLocalFileDeletionForTombstones: true,
          }).catch((err) => {
            log.warn('[FirestoreState] Không thể hợp nhất sự kiện dọn kho về device JSON:', err);
          });
        }
        if (hasJsonPatch) {
          void persistLibraryGlobalStateToDeviceJson(jsonPatch).catch((err) => {
            log.warn('[FirestoreState] Không thể lưu tùy chỉnh đồng bộ về device JSON:', err);
          });
        }
      },
      (error) => {
        log.warn('[FirestoreState] Lỗi đồng bộ realtime sync_state:', error);
      },
    );
    const unsubBookmarks = subscribeEbookBookmarksWindow(
      firebaseUid,
      (remoteBookmarkDocs) => {
        if (remoteBookmarkDocs.length === 0 || ebookBooksRef.current.length === 0) return;
        const remoteByNormPath = new Map(
          remoteBookmarkDocs.map((docItem) => [normalizePath(docItem.normalizedPath), docItem]),
        );
        const patches = new Map<string, Partial<EbookRecord>>();
        for (const book of ebookBooksRef.current) {
          const remoteDoc = remoteByNormPath.get(normalizePath(book.filePath));
          if (!remoteDoc) continue;
          const merged = mergeEbookBookmarks(book.bookmarks, remoteDoc.items);
          const localUpdatedAt = book.bookmarksUpdatedAt || 0;
          if (remoteDoc.updatedAtMs > localUpdatedAt || merged.length !== (book.bookmarks?.length || 0)) {
            patches.set(book.id, {
              bookmarks: merged,
              bookmarksUpdatedAt: Math.max(localUpdatedAt, remoteDoc.updatedAtMs),
            });
          }
        }
        if (patches.size > 0) {
          const selection = loadLocalEbookSelection();
          void persistEbookWritebackPatches(
            selection.folderUri || '',
            ebookLibraryGenerationRef.current,
            patches,
          ).catch((err) => {
            log.warn('[FirestoreState] Không thể lưu bookmark đồng bộ về device JSON:', err);
          });
        }
      },
      (error) => {
        log.warn('[FirestoreState] Lỗi đồng bộ realtime bookmarks:', error);
      },
    );
    return () => {
      unsubscribe();
      unsubState();
      unsubBookmarks();
    };
  }, [
    applyMergedZLibraryTasteLocal,
    applyRemoteTtsPrefsLocal,
    firebaseUid,
    persistEbookWritebackPatches,
    persistLibraryGlobalStateToDeviceJson,
  ]);

  // Khởi tạo Auth listener
  useEffect(() => {
    const unsubscribe = initAuth(
      (user, token) => {
        const u: AuthUser = {
          email: user.email || '',
          name: user.displayName || 'Người dùng Google',
          photoURL: user.photoURL || undefined,
          userRole: getCachedUserRole(),
        };
        currentUserRef.current = u;
        setCurrentUser(u);

        if (user?.uid) {
          setFirebaseUid(user.uid);
        } else {
          void ensureFirebaseAuthUser().then((fbUser) => {
            if (fbUser?.uid) setFirebaseUid(fbUser.uid);
          });
        }

        // NẾU phát hiện phiên Google Auth hợp lệ, tự động chuyển sang chế độ Online và kiểm tra liên kết nếu chưa có
        if (token) {
          appModeRef.current = 'online';
          setAppMode('online');
          try {
            localStorage.setItem('app_mode_v2', 'online');
          } catch {}

          if (user.email) {
            lastRelayPollAtRef.current = Date.now();
            handleAutoDiscoverAndConnect(token, user.email, {
              silentWhenUnchanged: true,
              skipSyncIfAlreadyLinked: true,
            }).catch((e) => {
              log.warn('[InitAuth] Auto-Discovery gặp lỗi:', e);
            });
          }
        } else {
          log.info('[Auth] Chưa có token Google Drive hợp lệ. Giữ trạng thái local offline an toàn.');
        }
      },
      () => {
        // Sign out callback (khi user chủ động đăng xuất hoặc Firebase mất phiên)
        log.info('[Auth] Người dùng đã đăng xuất hoặc mất phiên.');
        currentUserRef.current = null;
        setCurrentUser(null);
        setFirebaseUid(null);
        seededFirestoreForUidRef.current = null;
      }
    );
    return () => unsubscribe();
  }, [handleAutoDiscoverAndConnect]);

  // Hàm Đồng Bộ 2 Chiều với Google Drive (Sheets API v4) - có khóa chống chạy chồng chéo
  const syncWithGoogleDrive = useCallback(
    async (
      currentBooks: BookRecord[],
      options?: { skipAutoCoverCheck?: boolean; manual?: boolean; silentWhenUnchanged?: boolean }
    ): Promise<BookRecord[]> => {
      if (activeSyncPromiseRef.current) {
        return activeSyncPromiseRef.current;
      }

      const executeSync = async (): Promise<BookRecord[]> => {
        driveSyncOutcomeRef.current = 'pending';
        if (appModeRef.current !== 'online') {
          driveSyncOutcomeRef.current = 'skipped';
          return currentBooks;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          log.info('[Sync] Thiết bị đang ngoại tuyến, giữ nguyên dữ liệu trên máy.');
          driveSyncOutcomeRef.current = 'skipped';
          return currentBooks;
        }

        const token = await getAccessToken();
        if (!token) {
          log.info('[Sync] Chưa có token Google Drive trong bộ nhớ, giữ nguyên dữ liệu máy.');
          driveSyncOutcomeRef.current = 'skipped';
          return currentBooks;
        }

        const hasPendingMutations = getPendingBookMutations().length > 0;
        const isQuietCheck = Boolean(options?.silentWhenUnchanged && !options?.manual && !hasPendingMutations);
        if (!isQuietCheck) {
          setIsSyncingDrive(true);
        }

        // Reload spreadsheetInfo from localStorage/ref to ensure we have the latest
        let currentSpreadsheetInfo = spreadsheetInfoRef.current;
        try {
          const saved = localStorage.getItem('library_spreadsheet_info_v2');
          if (saved) {
            currentSpreadsheetInfo = JSON.parse(saved);
          }
        } catch (e) {
          log.error('[Sync] Lỗi đọc localStorage:', e);
        }

        const sheetInfo = currentSpreadsheetInfo;
        const activeUser = currentUserRef.current;
        let activeRole = activeUser?.userRole || 'VIEWER';

        try {
          if (!sheetInfo || !sheetInfo.id) {
            log.info('[Sync] Chưa có Google Sheet nào được liên kết. Bỏ qua đồng bộ Drive.');
            driveSyncOutcomeRef.current = 'skipped';
            return currentBooks;
          }

          if (
            isQuietCheck &&
            lastSilentSyncRef.current.sheetId === sheetInfo.id &&
            Date.now() - lastSilentSyncRef.current.completedAt < 15_000
          ) {
            driveSyncOutcomeRef.current = 'success';
            return currentBooks;
          }

          log.info(`[Sync] Bắt đầu kiểm tra & đồng bộ file "${sheetInfo.name}" (${sheetInfo.id})...`);

          // 0. Xác thực sự tồn tại thực tế của file trên Google Drive trước khi đồng bộ
          const fileStatus = await checkSpreadsheetStatusOnDrive(token, sheetInfo.id);
          if (fileStatus.trashed) {
            log.warn(`[Sync] File liên kết "${sheetInfo.name}" (${sheetInfo.id}) đã bị đưa vào thùng rác trên Drive`);
            spreadsheetInfoRef.current = null;
            setSpreadsheetInfo(null);
            localStorage.removeItem('library_spreadsheet_info_v2');
            localStorage.removeItem('last_drive_sync_time');
            removeKnownSpreadsheet(sheetInfo.id);
            showToast(`⚠️ File "${sheetInfo.name}" đã bị đưa vào thùng rác trên Google Drive.`, 'warning');
            driveSyncOutcomeRef.current = 'failed';
            return currentBooks;
          }

          // Tự động cập nhật tên file hiển thị nếu fileStatus trả về tên thực tế khác với cache
          if (fileStatus.name && fileStatus.name !== sheetInfo.name) {
            log.info(`[Sync] Tên file Google Drive thực tế đã thay đổi: "${sheetInfo.name}" -> "${fileStatus.name}"`);
            const updatedSheet: SpreadsheetInfo = {
              ...sheetInfo,
              name: fileStatus.name,
            };
            spreadsheetInfoRef.current = updatedSheet;
            setSpreadsheetInfo(updatedSheet);
            saveKnownSpreadsheet(updatedSheet);
            try {
              localStorage.setItem('library_spreadsheet_info_v2', JSON.stringify(updatedSheet));
            } catch {}
          }

          let workspaceMetadata = await fetchSheetConfigMetadata(token, sheetInfo.id);
          const userEmailClean = (activeUser?.email || '').trim().toLowerCase();

          // CHỈ CÓ QUẢN TRỊ VIÊN (ADMIN) mới được quyền khởi tạo cấu hình nếu thiếu Tab __CONFIG__
          if (!workspaceMetadata && activeUser?.userRole === 'ADMIN') {
            log.info('[Sync] Tab __CONFIG__ chưa có dữ liệu. Admin khởi tạo cấu hình mặc định...');
            try {
              await updateSheetConfigStatus(token, sheetInfo.id, 'active', activeUser?.email || '', sheetInfo.name);
              workspaceMetadata = await fetchSheetConfigMetadata(token, sheetInfo.id);
            } catch (initErr) {
              log.warn('[Sync] Không thể tự tạo cấu hình ngầm, vẫn tiếp tục đồng bộ sách:', initErr);
            }
          }

          if (workspaceMetadata && (workspaceMetadata.status === 'unlinked' || workspaceMetadata.lastAction === 'unlink')) {
            const adminEmailClean = (workspaceMetadata.adminEmail || '').trim().toLowerCase();
            const isCurrentUserAdmin = userEmailClean && adminEmailClean && userEmailClean === adminEmailClean;

            if (isCurrentUserAdmin) {
              log.info('[Sync] Admin tái kích hoạt Workspace. Đang cập nhật trạng thái active lên Drive...');
              await updateSheetConfigStatus(token, sheetInfo.id, 'active', activeUser?.email || '', sheetInfo.name).catch(() => {});
            } else {
              log.info('[Sync] Workspace đã bị Admin hủy liên kết; ngắt liên kết trên thiết bị thành viên.');
              spreadsheetInfoRef.current = null;
              setSpreadsheetInfo(null);
              localStorage.removeItem('library_spreadsheet_info_v2');
              localStorage.removeItem('last_drive_sync_time');
              removeKnownSpreadsheet(sheetInfo.id);
              showToast('⚡ Admin đã hủy liên kết Workspace. Thiết bị này đã ngắt kết nối.', 'warning');
              driveSyncOutcomeRef.current = 'failed';
              return currentBooks;
            }
          }

          // 1. Dynamic Authorization: Xác thực chéo vai trò thực tế từ Tab Config ẩn
          activeRole = await determineCurrentUserRole(token, sheetInfo.id, activeUser?.email || '');
          if (activeUser && activeUser.userRole !== activeRole) {
            log.info(`[Sync] Cập nhật vai trò thành viên thực tế: ${activeUser.userRole} -> ${activeRole}`);
            const updatedUser = { ...activeUser, userRole: activeRole };
            currentUserRef.current = updatedUser;
            setCurrentUser(updatedUser);
            try {
              localStorage.setItem('library_user_v2', JSON.stringify(updatedUser));
            } catch {}
          }

          // 2. Thực hiện đồng bộ 2 chiều
          const syncRes = await syncBooksTwoWay(
            currentBooks,
            token,
            sheetInfo.id,
            activeRole
          );

          const hasDataSyncActivity = syncRes.hasLocalChanges || syncRes.hasRemoteChanges;
          if (hasDataSyncActivity && isQuietCheck) {
            setIsSyncingDrive(true);
          }

          // 3. Nếu là ADMIN (Owner), chạy kiểm toán quyền trên Google Drive & đồng bộ tuần tự cấu hình __CONFIG__
          const liveDriveName = fileStatus.name || sheetInfo.name;
          if (activeRole === 'ADMIN') {
            synchronizeDrivePermissionsWithJsonMembers(token, sheetInfo.id, activeUser?.email || '')
              .then(() => log.info('[Sync] Đã tự động dọn dẹp và kiểm toán quyền truy cập Drive thành công.'))
              .catch((err) => log.warn('[Sync] Kiểm toán quyền Drive thất bại:', err));
          }

          // 3b. Chạy tuần tự các thao tác cập nhật Tab __CONFIG__ (Vault Name, API Key, Danh sách thể loại)
          let configUpdatedLocal = false;
          await (async () => {
            if (
              activeRole === 'ADMIN' &&
              liveDriveName &&
              (!workspaceMetadata || workspaceMetadata.activeFileName !== liveDriveName)
            ) {
              try {
                log.info(`[Sync] Quản trị viên tự động cập nhật Vault Name trong Sheet thành "${liveDriveName}"...`);
                await syncSheetConfigVaultName(token, sheetInfo.id, liveDriveName, activeUser?.email || '');
              } catch (e) {
                log.warn('[Sync] Đồng bộ Vault Name với Drive thất bại:', e);
              }
            }

            if (activeUser?.email) {
              try {
                const localKeys = getStoredGeminiApiKeys();
                const latestLocalSettings = loadLocalSettings();
                const keyRes = await syncUserApiKeyWithSheetConfig(
                  token,
                  sheetInfo.id,
                  activeUser.email,
                  activeRole,
                  localKeys,
                  latestLocalSettings.shareGeminiKeys
                );
                if (keyRes.hasUpdatedLocal || keyRes.hasUpdatedShareSetting) {
                  configUpdatedLocal = true;
                  const updatedSettings: LibrarySettings = {
                    ...loadLocalSettings(),
                    ...(keyRes.hasUpdatedLocal ? { geminiApiKeys: keyRes.syncedKeys } : {}),
                    ...(keyRes.hasUpdatedShareSetting ? { shareGeminiKeys: keyRes.resolvedShareKeys } : {}),
                  };
                  saveLocalSettings(updatedSettings);
                  setSettings((prev) => ({
                    ...prev,
                    ...(keyRes.hasUpdatedLocal ? { geminiApiKeys: keyRes.syncedKeys } : {}),
                    ...(keyRes.hasUpdatedShareSetting ? { shareGeminiKeys: keyRes.resolvedShareKeys } : {}),
                  }));
                  if (keyRes.hasUpdatedLocal) {
                    saveStoredGeminiApiKeys(keyRes.syncedKeys);
                  }
                }
              } catch (err) {
                log.warn('[Sync] Đồng bộ API Key trong 2-way sync thất bại:', err);
              }
            }

            try {
              const localCats = loadLocalSettings().categoriesList || DEFAULT_CATEGORIES;
              const catRes = await syncCategoriesListWithSheetConfig(
                token,
                sheetInfo.id,
                localCats,
                DEFAULT_CATEGORIES,
                syncRes.mergedBooks,
                activeRole
              );
              if (catRes.hasUpdatedLocal) {
                configUpdatedLocal = true;
                const updatedSettings = { ...loadLocalSettings(), categoriesList: catRes.syncedCategories };
                saveLocalSettings(updatedSettings);
                setSettings((prev) => ({ ...prev, categoriesList: catRes.syncedCategories }));
              }
            } catch (err) {
              log.warn('[Sync] Đồng bộ danh sách thể loại trong 2-way sync thất bại:', err);
            }

            try {
              const zlibRes = await syncZLibraryConfigWithSheetConfig(token, sheetInfo.id, activeRole);
              if (zlibRes.hasUpdatedLocal) {
                configUpdatedLocal = true;
              }
            } catch (err) {
              log.warn('[Sync] Đồng bộ cấu hình Z-Library trong 2-way sync thất bại:', err);
            }
          })();

          lastWorkspaceCheckAtRef.current = Date.now();

          let finalBooks = syncRes.mergedBooks;
          const localListChanged = syncRes.hasLocalChanges || !arePaperBookListsEquivalent(currentBooks, syncRes.mergedBooks);
          if (localListChanged) {
            saveAllLocalBooks(syncRes.mergedBooks);
            setBooks(syncRes.mergedBooks);
            // Đối chiếu ghép cặp trong bộ nhớ nếu kho sách giấy thực sự có thay đổi từ Drive (không quét lại thư mục SAF)
            finalBooks = await reconcileActiveEbookPairs(syncRes.mergedBooks).catch(() => syncRes.mergedBooks);
          }

          setLastDriveSyncTimestamp(Date.now(), sheetInfo.id);
          lastSilentSyncRef.current = { sheetId: sheetInfo.id, completedAt: Date.now() };
          driveSyncOutcomeRef.current = 'success';

          if (hasDataSyncActivity || configUpdatedLocal) {
            log.info(`[Sync] Đồng bộ có thay đổi (${finalBooks.length} cuốn, localChanged=${localListChanged}, remoteChanged=${syncRes.hasRemoteChanges}).`);
            if (!options?.manual) {
              showToast(`🔄 Đã đồng bộ cập nhật mới (${finalBooks.length} sách) với Google Drive.`, 'success');
            } else {
              showToast(`🚀 Đã đồng bộ thành công ${finalBooks.length} sách với Google Drive!`, 'success');
            }
          } else {
            log.info('[Sync] Hai kho đã khớp 100%, bỏ qua yên tĩnh không ghi đè lại máy.');
            if (options?.manual) {
              showToast('✅ Dữ liệu đã khớp mới nhất với Google Drive (không có thay đổi).', 'info');
            }
          }

          if (!options?.skipAutoCoverCheck && (options?.manual || localListChanged || autoCoverCheckedIdsRef.current.size === 0)) {
            void triggerAutoCoverLoadAfterSync(finalBooks, activeRole);
          }
          return finalBooks;
        } catch (err: any) {
          driveSyncOutcomeRef.current = 'failed';
          if (!sheetInfo) return currentBooks;
          const errMsg = err?.message || String(err);
          const isNetworkErr =
            errMsg.includes('Failed to fetch') ||
            errMsg.includes('NetworkError') ||
            errMsg.includes('network') ||
            errMsg.includes('Load failed') ||
            err instanceof TypeError;
          if (isNetworkErr) {
            log.warn('[Sync] Không thể kết nối tới Google Drive (mạng/CORS):', errMsg);
            if (!isQuietCheck) {
              showToast('⚠️ Mất kết nối mạng hoặc không thể kết nối tới Google Drive. Đang sử dụng dữ liệu trên thiết bị.', 'warning');
            }
            return currentBooks;
          }
          log.error('[Sync] Đồng bộ Google Drive gặp lỗi:', errMsg);
          if (
            errMsg.includes('FILE_TRASHED') ||
            errMsg.includes('đã bị xóa')
          ) {
            showToast(`⚠️ File "${sheetInfo?.name || 'liên kết'}" đã bị đưa vào thùng rác trên Google Drive.`, 'warning');
            return currentBooks;
          } else if (err.message === 'Tài khoản Google hiện tại không có trong danh sách thành viên của Workspace.') {
            showToast('⚡ Tài khoản này chưa được thêm vào danh sách thành viên của Workspace.', 'warning');
            return currentBooks;
          } else if (err.message === 'READ_ONLY_SCOPE_OR_PERMISSION') {
            showToast('⚠️ File này chỉ được cấp quyền Đọc (Read-Only). Đã lấy sách thành công, nhưng không thể đồng bộ 2 chiều ngược lên Drive.', 'warning');
            return currentBooks;
          } else if (
            errMsg.includes('invalid authentication credentials') ||
            errMsg.includes('401') ||
            errMsg.includes('TOKEN_EXPIRED')
          ) {
            log.warn('[Sync] Nhận mã lỗi token (401/hết hạn). Đang thử tự động gia hạn ngầm hoặc xin cấp lại quyền...');
            const freshToken = await handleTokenErrorAndReauthorize();
            if (freshToken) {
              log.info('[Sync] Token đã hoạt động tốt trở lại. Đang tự động tiếp tục đồng bộ...');
              try {
                const retryRes = await syncBooksTwoWay(
                  currentBooks,
                  freshToken,
                  sheetInfo.id,
                  activeRole
                );
                let finalRetryBooks = retryRes.mergedBooks;
                if (retryRes.hasLocalChanges || !arePaperBookListsEquivalent(currentBooks, retryRes.mergedBooks)) {
                  saveAllLocalBooks(retryRes.mergedBooks);
                  setBooks(retryRes.mergedBooks);
                  finalRetryBooks = await reconcileActiveEbookPairs(retryRes.mergedBooks).catch(() => retryRes.mergedBooks);
                }
                setLastDriveSyncTimestamp(Date.now(), sheetInfo.id);
                if (retryRes.hasChanges || options?.manual) {
                  showToast(`🚀 Đã khôi phục và đồng bộ thành công ${finalRetryBooks.length} sách với Google Drive!`, 'success');
                }
                driveSyncOutcomeRef.current = 'success';
                if (!options?.skipAutoCoverCheck && (options?.manual || retryRes.hasLocalChanges || autoCoverCheckedIdsRef.current.size === 0)) {
                  void triggerAutoCoverLoadAfterSync(finalRetryBooks, activeRole);
                }
                return finalRetryBooks;
              } catch (retryErr: any) {
                log.error('[Sync] Thử lại sau khi khôi phục token thất bại:', retryErr?.message || retryErr);
              }
            } else if (!isQuietCheck) {
              showToast('⚠️ Không thể xác thực với Google Drive. Kho sách vẫn được lưu an toàn trên máy.', 'warning');
            }
            return currentBooks;
          } else if (!isQuietCheck) {
            showToast(`⚠️ Đồng bộ thất bại: ${errMsg}`, 'error');
          }
          return currentBooks;
        } finally {
          setIsSyncingDrive(false);
        }
      };

      const promise = executeSync().finally(() => {
        activeSyncPromiseRef.current = null;
      });
      activeSyncPromiseRef.current = promise;
      return promise;
    },
    [reconcileActiveEbookPairs, showToast, triggerAutoCoverLoadAfterSync]
  );

  const syncDriveNow = useCallback(async () => {
    driveSyncOutcomeRef.current = 'pending';
    await syncWithGoogleDrive(loadLocalBooks(), { skipAutoCoverCheck: true, manual: true });
    const getOutcome = (): 'pending' | 'success' | 'skipped' | 'failed' =>
      driveSyncOutcomeRef.current;
    const outcome = getOutcome();
    if (outcome !== 'success') {
      const message =
        outcome === 'skipped'
          ? 'Đồng bộ Google Drive chưa được thực hiện. Hãy kiểm tra kết nối, đăng nhập và kho Drive đã liên kết.'
          : 'Đồng bộ Google Drive thất bại. Dữ liệu trên thiết bị vẫn được giữ nguyên.';
      throw new Error(message);
    }
  }, [syncWithGoogleDrive]);

  useEffect(() => {
    syncWithGoogleDriveRef.current = syncWithGoogleDrive;
  }, [syncWithGoogleDrive]);

  // Kiểm tra lại định kỳ (mỗi 15 phút, có cooldown 3 phút khi mở lại tab) để nhận biết unlink/thu hồi quyền từ Admin.
  useEffect(() => {
    if (appMode !== 'online' || !spreadsheetInfo?.id) return;

    let checkInProgress = false;
    const checkWorkspaceLink = async (forceCheck = false) => {
      const activeSheet = spreadsheetInfoRef.current;
      if (!activeSheet?.id || checkInProgress) return;
      if (!forceCheck && Date.now() - lastWorkspaceCheckAtRef.current < WORKSPACE_LINK_VISIBILITY_COOLDOWN_MS) {
        return;
      }
      checkInProgress = true;
      lastWorkspaceCheckAtRef.current = Date.now();
      try {
        const token = await getAccessToken();
        if (!token) return;

        const driveStatus = await checkSpreadsheetStatusOnDrive(token, activeSheet.id);
        if (driveStatus.trashed) {
          spreadsheetInfoRef.current = null;
          setSpreadsheetInfo(null);
          localStorage.removeItem('library_spreadsheet_info_v2');
          localStorage.removeItem('last_drive_sync_time');
          removeKnownSpreadsheet(activeSheet.id);
          showToast('⚡ File Workspace đã bị chuyển vào thùng rác trên Google Drive.', 'warning');
          return;
        }

        const liveDriveName = driveStatus.name || activeSheet.name;
        if (driveStatus.name && driveStatus.name !== activeSheet.name) {
          log.info(`[Workspace] Tự động cập nhật tên file thực tế từ Google Drive: "${activeSheet.name}" -> "${driveStatus.name}"`);
          const updatedSheet: SpreadsheetInfo = {
            ...activeSheet,
            name: driveStatus.name,
          };
          spreadsheetInfoRef.current = updatedSheet;
          setSpreadsheetInfo(updatedSheet);
          saveKnownSpreadsheet(updatedSheet);
          try {
            localStorage.setItem('library_spreadsheet_info_v2', JSON.stringify(updatedSheet));
          } catch {}
        }

        const metadata = await fetchSheetConfigMetadata(token, activeSheet.id);
        const activeUser = currentUserRef.current;
        const userEmailClean = (activeUser?.email || '').trim().toLowerCase();
        const adminEmailClean = (metadata?.adminEmail || '').trim().toLowerCase();
        const isCurrentUserAdmin = activeUser?.userRole === 'ADMIN' || (userEmailClean && adminEmailClean && userEmailClean === adminEmailClean);

        if (isCurrentUserAdmin && metadata && liveDriveName && metadata.activeFileName !== liveDriveName) {
          log.info(`[Workspace] Admin tự động đồng bộ tên thật "${liveDriveName}" vào Tab __CONFIG__ và Firestore Relay...`);
          syncSheetConfigVaultName(token, activeSheet.id, liveDriveName, activeUser?.email || '').catch((e) => {
            log.warn('[Workspace] Đồng bộ Vault Name với Drive thất bại:', e);
          });
        }

        if (metadata && (metadata.status === 'unlinked' || metadata.lastAction === 'unlink')) {
          if (!isCurrentUserAdmin) {
            spreadsheetInfoRef.current = null;
            setSpreadsheetInfo(null);
            clearStoredSharedGeminiApiKeys();
            localStorage.removeItem('library_spreadsheet_info_v2');
            localStorage.removeItem('last_drive_sync_time');
            removeKnownSpreadsheet(activeSheet.id);
            showToast('⚡ Admin đã hủy liên kết Workspace. Thiết bị này đã ngắt kết nối.', 'warning');
          }
        } else if (userEmailClean) {
          try {
            const sharedResult = await fetchAllSharedApiKeys(token, activeSheet.id, userEmailClean, false);
            const personalSet = new Set(getStoredGeminiApiKeys());
            saveStoredSharedGeminiApiKeys(sharedResult.keys.filter((k) => !personalSet.has(k)));
          } catch {}
        }
      } catch (err) {
        log.warn('[Workspace] Không thể kiểm tra trạng thái liên kết:', err);
      } finally {
        checkInProgress = false;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void checkWorkspaceLink(false);
    };
    const timer = window.setInterval(() => void checkWorkspaceLink(true), WORKSPACE_LINK_CHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [appMode, spreadsheetInfo?.id, showToast]);

  // 1. Khởi tạo Native Status Bar trên Android Capacitor
  useEffect(() => {
    const initStatusBar = async () => {
      try {
        if (Capacitor.isNativePlatform() || (typeof window !== 'undefined' && 'Capacitor' in window)) {
          await StatusBar.setOverlaysWebView({ overlay: false });
          await StatusBar.setBackgroundColor({ color: '#2b170e' });
          await StatusBar.setStyle({ style: Style.Dark });
        }
      } catch {}
    };
    initStatusBar();
  }, []);

  // 2. Nạp dữ liệu ban đầu từ IndexedDB (chỉ chạy đúng 1 lần khi mở app) & đồng bộ yên tĩnh nếu đang Online
  useEffect(() => {
    const initData = async () => {
      setIsLoading(true);
      try {
        let isFirstLaunch = false;
        if (firstLaunchGateRef.current) {
          isFirstLaunch = await firstLaunchGateRef.current;
        }
        const localBooks = await initLocalBooksStorage();
        setBooks(localBooks);

        const localSettings = loadLocalSettings();
        setSettings(localSettings);
        setIsLocalBooksReady(true);

        if (!isFirstLaunch && appModeRef.current === 'online') {
          if (isGoogleTokenValid()) {
            await syncWithGoogleDriveRef.current?.(localBooks, { silentWhenUnchanged: true }).catch(() => {});
          } else {
            log.info('[Init] Phiên Google chưa sẵn sàng hoặc đã hết hạn, giữ nguyên kho sách trên máy.');
          }
        }
      } catch (err: any) {
        log.warn('Fallback to local storage cache:', err);
        setBooks(loadLocalBooks());
        setIsLocalBooksReady(true);
      } finally {
        setIsLoading(false);
      }
    };

    void initData();
  }, []);

  // Tự động kiểm tra mạng (Wifi + Mobile Data) và chỉ đồng bộ khi có thay đổi chờ đẩy hoặc đã quá 30 phút
  useEffect(() => {
    const cleanup = setupNetworkRecoveryListener(() => {
      void flushPendingFirestoreProgressSync().catch(() => {});
      if (isBatchTaskActiveRef.current || activeSyncPromiseRef.current) {
        log.info('[Network] Đang có tác vụ hàng loạt/đồng bộ đang chạy, hoãn đồng bộ khi có mạng lại.');
        return;
      }
      if (appModeRef.current === 'online' && spreadsheetInfoRef.current?.id) {
        const pending = getPendingBookMutations();
        const lastSync = getLastDriveSyncTimestamp();
        if (pending.length > 0 || !lastSync || Date.now() - lastSync > BACKGROUND_SYNC_COOLDOWN_MS) {
          log.info('[Network] Internet thực tế đã sẵn sàng & cần đồng bộ, tiến hành đồng bộ ngầm...');
          syncWithGoogleDriveRef.current?.(loadLocalBooks(), { silentWhenUnchanged: true }).catch((err) => {
            log.warn('[Network] Tự động đồng bộ khi có mạng gặp lỗi:', err);
          });
        }
      }
    });

    return () => {
      cleanup();
    };
  }, []);

  // Tự động đón đầu token và chỉ đồng bộ ngầm khi quay lại app nếu có thay đổi chờ hoặc quá 30 phút
  useEffect(() => {
    const cleanupLifecycle = setupAppLifecycleListener({
      onTokenRefreshed: (_newToken) => {
        log.info('[AppLifecycle] Token Google mới đã được gia hạn ngầm thành công khi quay lại app.');
      },
      onBackground: () => {
        void flushPendingReaderProgressSave(undefined, { immediateCloud: true });
        void flushPendingLibraryJsonProgressSync();
        void flushPendingFirestoreProgressSync();
        void flushPendingFirestoreStateSync();
      },
      onForeground: () => {
        void reconnectFirestoreNetwork().finally(() => {
          void flushPendingFirestoreProgressSync().catch(() => {});
          void flushPendingFirestoreStateSync().catch(() => {});
        });
        if (isBatchTaskActiveRef.current || activeSyncPromiseRef.current) {
          log.info('[AppLifecycle] Đang chạy tác vụ hàng loạt, bỏ qua đồng bộ ngầm khi quay lại app.');
          return;
        }
        if (appModeRef.current === 'online' && spreadsheetInfoRef.current?.id) {
          const pending = getPendingBookMutations();
          const lastSync = getLastDriveSyncTimestamp();
          if (pending.length > 0 || !lastSync || Date.now() - lastSync > BACKGROUND_SYNC_COOLDOWN_MS) {
            log.info('[AppLifecycle] Phát hiện thay đổi chờ hoặc đã quá 30 phút, tiến hành đồng bộ ngầm...');
            syncWithGoogleDriveRef.current?.(loadLocalBooks(), { silentWhenUnchanged: true }).catch((err) => {
              log.warn('[AppLifecycle] Đồng bộ ngầm khi mở lại app gặp lỗi:', err);
            });
          }
        }
      },
    });

    return () => {
      cleanupLifecycle();
    };
  }, []);

  // Kiểm tra liên kết chuyển tiếp Firestore cho thành viên (60s khi chưa liên kết, 15 phút khi đã liên kết ổn định)
  useEffect(() => {
    if (appMode !== 'online' || !currentUser?.email) return;
    if (spreadsheetInfo?.id && currentUser?.userRole === 'ADMIN') return;

    const isLinkedMember = Boolean(spreadsheetInfo?.id);
    const intervalMs = isLinkedMember ? RELAY_LINKED_POLL_INTERVAL_MS : RELAY_UNLINKED_POLL_INTERVAL_MS;
    const visibilityCooldownMs = isLinkedMember ? RELAY_LINKED_VISIBILITY_COOLDOWN_MS : RELAY_UNLINKED_VISIBILITY_COOLDOWN_MS;

    let isPolling = false;
    const pollRelay = async (forcePoll = false) => {
      if (isPolling) return;
      if (!forcePoll && Date.now() - lastRelayPollAtRef.current < visibilityCooldownMs) {
        return;
      }
      isPolling = true;
      lastRelayPollAtRef.current = Date.now();
      try {
        const token = await getAccessToken();
        const email = currentUserRef.current?.email;
        if (token && email) {
          await handleAutoDiscoverAndConnect(token, email, {
            isBackgroundPoll: true,
            silentWhenUnchanged: true,
          });
        }
      } catch (err) {
        log.warn('[ShareRelay] Polling background relay error:', err);
      } finally {
        isPolling = false;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') void pollRelay(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    const intervalTimer = setInterval(() => void pollRelay(true), intervalMs);
    if (!isLinkedMember && Date.now() - lastRelayPollAtRef.current > RELAY_UNLINKED_VISIBILITY_COOLDOWN_MS) {
      void pollRelay(true);
    }

    return () => {
      clearInterval(intervalTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [appMode, currentUser?.email, currentUser?.userRole, spreadsheetInfo?.id, handleAutoDiscoverAndConnect]);

  // 3. Tự động kiểm tra bản cập nhật mới khi mở ứng dụng (sau 1.5 giây, chỉ áp dụng cho bản APK)
  useEffect(() => {
    if (IS_BUILD_AAB) return;

    const isAiStudioPreview = typeof window !== 'undefined' && window.location.hostname.includes('run.app');
    if (isAiStudioPreview) return;

    const timer = setTimeout(() => {
      checkForUpdate(false).catch((err) => {
        log.info('[AutoUpdate] Bỏ qua kiểm tra ngầm:', err);
      });
    }, 1500);

    return () => clearTimeout(timer);
  }, [checkForUpdate]);

  // 4. Xử lý Chọn Chế Độ (Offline vs Online)
  const handleSelectMode = async (selectedMode: 'offline' | 'online') => {
    if (selectedMode === 'offline') {
      setAppMode('offline');
      try {
        localStorage.setItem('app_mode_v2', 'offline');
      } catch {}
    } else if (selectedMode === 'online') {
      try {
        // KIỂM TRA TRƯỚC: Nếu đã có phiên Google Auth hợp lệ sẵn rồi, chuyển thẳng vào trang và đồng bộ ngay
        const existingToken = await getAccessToken();
        if (existingToken && currentUser) {
          setAppMode('online');
          try {
            localStorage.setItem('app_mode_v2', 'online');
          } catch {}
          await syncWithGoogleDrive(books).catch((e) => {
            log.warn('[Sync] Đồng bộ khi chuyển chế độ Online:', e);
          });
          return;
        }

        const res = await googleSignIn();
        if (res) {
          if (res.isIframeRedirect) {
            return;
          }
          
          let token = res.accessToken;
          if (!token) {
            log.info('[GoogleAuth] res.accessToken trống, đang gọi getAccessToken() làm fallback...');
            token = await getAccessToken() || '';
          }
          
          if (token) {
            setAppMode('online');
            try {
              localStorage.setItem('app_mode_v2', 'online');
            } catch {}
            
            // Cập nhật ngay lập tức thông tin người dùng đang đăng nhập
            const loggedInUser: AuthUser = res.authUser || {
              email: res.user.email || '',
              name: res.user.displayName || 'Người dùng Google',
              photoURL: res.user.photoURL,
              userRole: getCachedUserRole(),
            };
            setCurrentUser(loggedInUser);
            try {
              localStorage.setItem('library_user_v2', JSON.stringify(loggedInUser));
            } catch {}

            // Tự động nhận diện & kết nối file qua Auto-Discovery & Firestore Relay
            if (loggedInUser.email) {
              await handleAutoDiscoverAndConnect(token, loggedInUser.email);
            }
          } else {
            log.warn('[GoogleAuth] Không thể lấy được token từ cả res.accessToken lẫn getAccessToken()');
          }
        }
      } catch (err: any) {
        if (err?.code === 'auth/popup-closed-by-user' || /popup-closed-by-user/i.test(err?.message || '')) {
          log.info('[GoogleAuth] Người dùng đã hủy hoặc đóng popup đăng nhập.');
          return;
        }
        if (err?.code === 'auth/unauthorized-domain' || /unauthorized-domain/i.test(err?.message || '')) {
          log.warn('[GoogleAuth] Tên miền chưa được khai báo Authorized Domains trong Firebase Console.');
          return;
        }
        if (err?.code === 'auth/popup-blocked' || /popup-blocked/i.test(err?.message || '')) {
          log.warn('[GoogleAuth] Trình duyệt chặn popup đăng nhập.');
          return;
        }
        log.error('[GoogleAuth] Đăng nhập Google thất bại:', err);
      }
    }
  };

  // Đăng xuất Google & Chuyển về Offline
  const handleGoogleLogout = async () => {
    await googleLogout();
    clearStoredSharedGeminiApiKeys();
    setCurrentUser(null);
    setSpreadsheetInfo(null);
    setAppMode('offline');
    try {
      localStorage.setItem('app_mode_v2', 'offline');
      localStorage.removeItem('library_spreadsheet_info_v2');
    } catch {}
  };

  // Hỗ trợ Tự Động Kích Hoạt Đăng Nhập khi chuyển tiếp từ Iframe sang Tab mới
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('autoLogin') === 'true') {
      log.info('[AutoLogin] Phát hiện tham số autoLogin, tự động khởi chạy đăng nhập Google...');
      // Xóa tham số khỏi URL để giữ URL đẹp mắt
      const newUrl = new URL(window.location.href);
      newUrl.searchParams.delete('autoLogin');
      window.history.replaceState({}, '', newUrl.toString());

      // Tự động kích hoạt đăng nhập online
      handleSelectMode('online');
    }
  }, [handleSelectMode]);

  // Tự động khôi phục thông tin Profile của Google nếu đang ở chế độ online nhưng chưa có ảnh/tên
  useEffect(() => {
    (async () => {
      if (appMode !== 'online') return;
      const token = await getAccessToken();
      if (!token) return;

      if (!currentUser || !currentUser.email) {
        try {
          const resp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (resp.ok) {
            const info = await resp.json();
            const u: AuthUser = {
              email: info.email || '',
              name: info.name || 'Người dùng Google',
              photoURL: info.picture,
              userRole: getCachedUserRole(),
            };
            setCurrentUser(u);
            try {
              localStorage.setItem('library_user_v2', JSON.stringify(u));
            } catch {}
          }
        } catch (err) {
          log.warn('[Profile Recovery] Không tải được userinfo:', err);
        }
      }
    })();
  }, [appMode, currentUser]);

  // 5. Tự động hiệu chỉnh toàn bộ kho sách ngầm (6 trường + ghi cột G Đã AI = Có, hoãn sync Drive tới khi xong hoặc tắt)
  useEffect(() => {
    if (!settings.autoNormalizePaperEnabled) {
      autoNormalizeStopRef.current = true;
      if (autoNormalizeAbortControllerRef.current) {
        autoNormalizeAbortControllerRef.current.abort();
        autoNormalizeAbortControllerRef.current = null;
      }
      return;
    }
    if (
      autoNormalizeRunningRef.current ||
      isAutoNormalizing ||
      isLoading ||
      currentUserRef.current?.userRole === 'VIEWER'
    ) {
      return;
    }

    const activeFields = resolveNormalizeFields(settings.normalizeFields);
    const pendingProposalIds = new Set(loadPendingTitleAuthorProposalsForCollection(
      'paper',
      new Set(books.map((book) => book.id)),
    ).map((proposal) => proposal.bookId));
    const pairedEbooksByPaperId = new Map(
      ebookBooks.filter((ebook) => ebook.pairedBookId).map((ebook) => [ebook.pairedBookId!, ebook]),
    );
    const pending = books.filter((book) => {
      if (
        getMissingAiFields(book, activeFields).length === 0 ||
        pendingProposalIds.has(book.id) ||
        isAiNormalizationCompleteForPair(book, pairedEbooksByPaperId.get(book.id), activeFields)
      ) return false;
      const missingFields = getMissingAiFields(book, activeFields).join(',');
      const attemptKey = `${book.id}::${book.title}::${book.author || ''}::${missingFields}`;
      return !autoNormalizeAttemptsRef.current.has(attemptKey);
    });
    if (pending.length === 0) return;

    const runAutoNormalize = async () => {
      if (
        autoNormalizeRunningRef.current ||
        ebookAutoNormalizeRunningRef.current ||
        isBatchTaskActiveRef.current
      ) return;
      const abortController = new AbortController();
      autoNormalizeAbortControllerRef.current = abortController;
      autoNormalizeRunningRef.current = true;
      autoNormalizeStopRef.current = false;
      isBatchTaskActiveRef.current = true;
      setIsAutoNormalizing(true);

      const autoStartedAt = Date.now();
      let hasUpdatedBooks = false;
      let autoProposalsAdded = 0;
      const coverHintsMap = new Map<string, PrecomputedCoverHint>();
      const booksNeedingCoverMap = new Map<string, BookRecord>();
      const pendingProposalBookIds = new Set<string>();

      const activeFields = resolveNormalizeFields(settings.normalizeFields);
      const applyCover = activeFields.includes('cover_url');
      let fieldsForCurrentBatch = activeFields;

      try {
        log.info(
          `[AutoNormalize] Bắt đầu hiệu chỉnh tự động ngầm ${pending.length} cuốn • ` +
            `trường=[${activeFields.join(', ')}] • model=gemini-3.5-flash-lite...`
        );
        pending.forEach((book) => {
          const missingFields = getMissingAiFields(book, activeFields).join(',');
          const attemptKey = `${book.id}::${book.title}::${book.author || ''}::${missingFields}`;
          autoNormalizeAttemptsRef.current.add(attemptKey);
        });

        const allRulesForAuto = getActiveLearnedRules({ includeDisabled: true });
        const activeRulesForAuto = allRulesForAuto.filter((r) => r.enabled !== false);
        const applyRulesForAuto = createBookRuleNormalizer(activeRulesForAuto);
        const bufferedAutoPaperUpdates = new Map<string, BookRecord>();
        const bufferedAutoPaperProposals = new Map<string, TitleAuthorProposal>();
        let lastPaperAutoFlushAt = Date.now();
        let paperAutoFlushChain: Promise<void> = Promise.resolve();

        const flushAutoPaperPhase1 = async (force = false) => {
          const doFlush = async () => {
            const now = Date.now();
            const hasPending =
              bufferedAutoPaperUpdates.size > 0 || bufferedAutoPaperProposals.size > 0;
            if (!hasPending) return;
            const shouldFlush =
              force ||
              bufferedAutoPaperUpdates.size >= 36 ||
              bufferedAutoPaperProposals.size >= 36 ||
              now - lastPaperAutoFlushAt >= 8000;
            if (!shouldFlush) return;

            lastPaperAutoFlushAt = now;
            const proposalsBatch = Array.from(bufferedAutoPaperProposals.values());
            bufferedAutoPaperProposals.clear();
            const updatesBatch = Array.from(bufferedAutoPaperUpdates.values());
            bufferedAutoPaperUpdates.clear();

            if (proposalsBatch.length > 0) {
              autoProposalsAdded += proposalsBatch.length;
              upsertPendingTitleAuthorProposals(proposalsBatch);
            }
            if (updatesBatch.length > 0) {
              hasUpdatedBooks = true;
              const saved = batchUpsertLocalBooks(updatesBatch);
              setBooks(saved);
            }
          };
          const next = paperAutoFlushChain.then(doFlush, doFlush);
          paperAutoFlushChain = next.catch(() => {});
          return next;
        };

        const result: Awaited<ReturnType<typeof batchNormalize>> = {
          normalized: [],
          failedChunks: [],
          stopped: false,
          success: true,
        };
        try {
          for (const group of groupBooksByMissingAiFields(pending, activeFields)) {
            fieldsForCurrentBatch = group.fields;
            const groupResult = await batchNormalize(group.books, {
            categories: settings.categoriesList,
            normalizeFields: group.fields,
            stopSignal: autoNormalizeStopRef,
            abortSignal: abortController.signal,
            onChunkComplete: async (normalizedChunk) => {
              if (!normalizedChunk || normalizedChunk.length === 0) return;
              const currentLocal = loadLocalBooks();
              const bookById = new Map(currentLocal.map((b) => [b.id, b]));

              for (const found of normalizedChunk) {
                const orig = bookById.get(found.id);
                if (!orig) continue;

                const ruleCleaned = applyRulesForAuto(orig);
                const guardedAi = guardAiProposalWithRules(
                  { title: (orig.title || '').trim(), author: (orig.author || '').trim() },
                  {
                    title: (found.title || ruleCleaned.title || orig.title).trim(),
                    author: (found.author || ruleCleaned.author || orig.author || '').trim(),
                  },
                  allRulesForAuto,
                );
                const normTitle = guardedAi.title;
                const normAuthor = guardedAi.author;
                const nextTitle = !fieldsForCurrentBatch.includes('title')
                  ? orig.title
                  : (normTitle || ruleCleaned.title || orig.title);
                const nextAuthor = !fieldsForCurrentBatch.includes('author')
                  ? orig.author
                  : (normAuthor || ruleCleaned.author || orig.author?.trim() || 'NONE');
                const nextPublisher = fieldsForCurrentBatch.includes('publisher')
                  ? resolveMetadataText(found.publisher, orig.publisher)
                  : (orig.publisher || '');
                const nextCategory = fieldsForCurrentBatch.includes('category')
                  ? resolveMetadataCategory(found.category, ruleCleaned.category || orig.category)
                  : (orig.category || 'Chung');
                const nextSummary = fieldsForCurrentBatch.includes('summary')
                  ? resolveMetadataText(found.summary, orig.summary)
                  : (orig.summary || '');

                coverHintsMap.set(orig.id, {
                  alreadyAnalyzedByAi: true,
                  ...(found.originalTitle ? { originalTitle: String(found.originalTitle).trim() } : {}),
                  ...(found.isbn ? { isbn: String(found.isbn).trim() } : {}),
                });

                const existingCover = (orig.cover_url || '').trim();
                const hasValidExistingCover = Boolean(existingCover && existingCover.toUpperCase() !== 'NONE');

                const completedFields = fieldsForCurrentBatch.filter((field) =>
                  !(field === 'cover_url' && !hasValidExistingCover),
                );
                const updatedBook: BookRecord = markAiFieldsComplete({
                  ...orig,
                  title: nextTitle,
                  author: nextAuthor,
                  category: nextCategory,
                  publisher: nextPublisher,
                  summary: nextSummary,
                  ...(hasValidExistingCover ? { cover_url: existingCover } : {}),
                  is_ai_normalized: true,
                  updated_at: Date.now(),
                }, completedFields);

                if (fieldsForCurrentBatch.includes('cover_url') && !hasValidExistingCover) {
                  booksNeedingCoverMap.set(orig.id, updatedBook);
                }
                bufferedAutoPaperUpdates.set(updatedBook.id, updatedBook);
              }

              await flushAutoPaperPhase1(false);
            },
            });
            result.normalized.push(...groupResult.normalized);
            result.failedChunks.push(...groupResult.failedChunks);
            result.stopped = result.stopped || groupResult.stopped;
            result.success = result.success && groupResult.success;
            if (result.stopped || autoNormalizeStopRef.current || abortController.signal.aborted) break;
          }
        } finally {
          await flushAutoPaperPhase1(true);
        }

        log.info(
          `[AutoNormalize] Xong pha 1 sau ${((Date.now() - autoStartedAt) / 1000).toFixed(1)}s: ` +
            `chuẩn hóa=${result.normalized.length}, đề xuất=${autoProposalsAdded}, thiếu bìa=${booksNeedingCoverMap.size}`
        );

        // Pha 2: Tự động tìm bìa song song qua thư mục mở cho các cuốn vừa hiệu chỉnh chưa có ảnh bìa (chỉ khi có chọn cover_url)
        const missingCoverTargets = applyCover ? Array.from(booksNeedingCoverMap.values()) : [];
        if (applyCover && !autoNormalizeStopRef.current && !abortController.signal.aborted && missingCoverTargets.length > 0) {
          const phase2Started = Date.now();
          const coverRes = await batchFindBookCovers(missingCoverTargets, {
            overwriteExisting: false,
            enrichSummary: false,
            useAiFallback: false,
            skipGrounding: true,
            precomputedHints: coverHintsMap,
            catalogWorkers: 12,
            saveChunkSize: 30,
            stopSignal: autoNormalizeStopRef,
            onChunkSave: async (coverUpdates) => {
              if (!coverUpdates || coverUpdates.length === 0) return;
              hasUpdatedBooks = true;
              const currentLocalById = new Map(loadLocalBooks().map((b) => [b.id, b]));
              const coverMap = new Map<string, string>();
              const safeCoverRecords = coverUpdates.map((cu) => {
                if (cu.cover_url?.trim()) {
                  coverMap.set(cu.id, cu.cover_url);
                }
                const latestLocal = currentLocalById.get(cu.id);
                return {
                  ...markAiFieldsComplete(cu, ['cover_url']),
                  title: pendingProposalBookIds.has(cu.id)
                    ? (latestLocal?.title || cu.title)
                    : cu.title,
                  author: pendingProposalBookIds.has(cu.id)
                    ? (latestLocal?.author || cu.author)
                    : cu.author,
                  is_ai_normalized: true,
                };
              });
              if (coverMap.size > 0) {
                updatePendingProposalCovers(coverMap);
              }
              const saved = batchUpsertLocalBooks(safeCoverRecords);
              setBooks(saved);
            },
          });
          log.info(
            `[AutoNormalize] Xong pha 2 (bìa) sau ${((Date.now() - phase2Started) / 1000).toFixed(1)}s: cập nhật ${coverRes.updatedCount} bìa`
          );
        }

        if (autoProposalsAdded > 0) {
          const totalPendingReviews = loadPendingTitleAuthorProposalsForCollection(
            'paper',
            new Set(loadLocalBooks().map((book) => book.id)),
          ).length;
          showToast(
            `✨ AI đã xử lý xong. Có ${totalPendingReviews} cuốn đổi tên/tác giả cần duyệt trong Cài đặt; các cuốn này chỉ được tính hoàn tất sau khi xử lý duyệt.`,
            'info'
          );
        } else if (result.normalized.length > 0) {
          log.info(
            `[AutoNormalize] Đã xử lý AI ${result.normalized.length} cuốn trong ${((Date.now() - autoStartedAt) / 1000).toFixed(1)}s.`
          );
        }
        if (result.failedChunks.length > 0 && !autoNormalizeStopRef.current && !abortController.signal.aborted) {
          const failedCount = result.failedChunks.reduce((count, chunk) => count + chunk.bookIds.length, 0);
          showToast(`Tự động hiệu chỉnh chưa xử lý được ${failedCount} cuốn. Có thể thử lại thủ công trong Cài đặt.`, 'warning');
        }
      } catch (err) {
        if (autoNormalizeStopRef.current || abortController.signal.aborted) {
          log.info('[AutoNormalize] Đã dừng theo yêu cầu.');
        } else {
          log.error('[AutoNormalize] Lỗi chuẩn hóa tự động ngầm:', err);
          showToast(`Tự động hiệu chỉnh sách thất bại: ${err instanceof Error ? err.message : String(err)}`, 'warning');
        }
      } finally {
        autoNormalizeRunningRef.current = false;
        isBatchTaskActiveRef.current = false;
        setIsAutoNormalizing(false);
        autoNormalizeAbortControllerRef.current = null;

        if (hasUpdatedBooks) {
          const isOnlineMode = (() => {
            try {
              return localStorage.getItem('app_mode_v2') === 'online';
            } catch {
              return false;
            }
          })();
          if (isOnlineMode && syncWithGoogleDriveRef.current) {
            await syncWithGoogleDriveRef.current(loadLocalBooks(), { skipAutoCoverCheck: true }).catch(() => {});
          }
        }
      }
    };

    return scheduleWhenIdle(
      () =>
        autoNormalizeRunningRef.current ||
        ebookAutoNormalizeRunningRef.current ||
        isBatchTaskActiveRef.current,
      () => { void runAutoNormalize(); },
    );
  }, [books, ebookBooks, settings.autoNormalizePaperEnabled, settings.normalizeFields, isAutoNormalizing, isLoading, settings.categoriesList, showToast]);

  useEffect(() => {
    if (!settings.autoNormalizeEbookEnabled) {
      ebookAutoNormalizeStopRef.current = true;
      ebookAutoNormalizeAbortControllerRef.current?.abort();
      ebookAutoNormalizeAbortControllerRef.current = null;
      return;
    }
    if (
      ebookAutoNormalizeRunningRef.current ||
      autoNormalizeRunningRef.current ||
      isAutoNormalizing ||
      isLoading ||
      currentUserRef.current?.userRole === 'VIEWER'
    ) return;

    const activeFields = resolveNormalizeFields(settings.normalizeEbookFields);
    const papersById = new Map(books.map((book) => [book.id, book]));
    const pendingEbookReviewIds = new Set(loadPendingTitleAuthorProposalsForCollection(
      'ebook',
      new Set(ebookBooks.map((ebook) => ebook.id)),
    ).map((proposal) => proposal.bookId));
    const pending = ebookBooks.filter((ebook) => {
      const pairedPaper = ebook.pairedBookId ? papersById.get(ebook.pairedBookId) : undefined;
      if (
        getMissingAiFields(ebook, activeFields).length === 0 ||
        pendingEbookReviewIds.has(ebook.id) ||
        isAiNormalizationCompleteForPair(ebook, pairedPaper, activeFields)
      ) return false;
      const missingFields = getMissingAiFields(ebook, activeFields).join(',');
      const attemptKey = `${ebook.id}::${ebook.title}::${ebook.author}::${missingFields}`;
      return !ebookAutoNormalizeAttemptsRef.current.has(attemptKey);
    });
    if (pending.length === 0) return;

    const startAutoNormalize = () => {
      if (
        ebookAutoNormalizeRunningRef.current ||
        autoNormalizeRunningRef.current ||
        isBatchTaskActiveRef.current
      ) return;
      const abortController = new AbortController();
      ebookAutoNormalizeAbortControllerRef.current = abortController;
      ebookAutoNormalizeRunningRef.current = true;
      isBatchTaskActiveRef.current = true;
      ebookAutoNormalizeStopRef.current = false;
      setIsAutoNormalizing(true);
      void (async () => {
        const autoStartedAt = Date.now();
        const ebookGeneration = ebookLibraryGenerationRef.current;
        let hasUpdatedBooks = false;
        let hasUpdatedPapers = false;
        const updatedEbookIds = new Set<string>();
        const updatedCoverEbookIds = new Set<string>();
        const activeFields = resolveNormalizeFields(settings.normalizeEbookFields);
        let fieldsForCurrentBatch = activeFields;
        const coverHintsMap = new Map<string, PrecomputedCoverHint>();
        const booksNeedingCover = new Map<string, EbookRecord>();
        const pendingProposalBookIds = new Set<string>();

        const persistEbookUpdates = async (
          updates: BookRecord[],
          options?: { trackForEpubWriteback?: boolean },
        ) => {
          if (updates.length === 0) return;
          const trackForEpubWriteback = options?.trackForEpubWriteback !== false &&
            fieldsForCurrentBatch.some((field) => field !== 'cover_url');
          if (trackForEpubWriteback) {
            updates.forEach((book) => updatedEbookIds.add(book.id));
          }
          const folderUri = loadLocalEbookSelection().folderUri || '';
          await enqueueEbookLibraryOperation(folderUri, async () => {
            if (!isEbookLibraryOperationCurrent(ebookGeneration)) return;
            const existingLibrary = await loadCurrentDeviceEbookLibrary(folderUri).catch(() => null);
            const effectiveDeletedBooks = mergeDeletedBookTombstones(
              existingLibrary?.deletedBooks,
              getKnownRemoteSyncState()?.libraryCuration?.deletedBooks,
            );
            const currentEbooks = filterActiveEbookRecords(
              existingLibrary ? existingLibrary.books : ebookBooksRef.current,
              effectiveDeletedBooks,
            );
            const updatesById = new Map(updates.map((book) => [book.id, book]));
            const deviceId = getCachedDeviceIdSync() || undefined;
            const now = Date.now();
            const nextEbooks = currentEbooks.map((ebook) => {
              const update = updatesById.get(ebook.id);
              return update
                ? {
                    ...ebook,
                    ...update,
                    filePath: ebook.filePath,
                    format: ebook.format,
                    fileAvailable: ebook.fileAvailable,
                    metadataUpdatedAt: now,
                    ...(deviceId ? { metadataUpdatedBy: deviceId } : {}),
                  }
                : ebook;
            });
            ebookMutationEpochRef.current += 1;
            const savedLib = await saveEbookLibrary(
              folderUri,
              nextEbooks,
              existingLibrary?.blockedFiles,
              existingLibrary?.ignoredDuplicatePairs,
              existingLibrary?.knownFilePaths,
              effectiveDeletedBooks,
            );
            if (!isEbookLibraryOperationCurrent(ebookGeneration)) return;
            ebookBooksRef.current = filterActiveEbookRecords(savedLib.books, effectiveDeletedBooks);
            hasUpdatedBooks = true;

            const currentPapers = loadLocalBooks();
            const paperUpdates = new Map<string, BookRecord>();
            for (const ebook of ebookBooksRef.current) {
              const update = updatesById.get(ebook.id);
              if (!update || !ebook.pairedBookId) continue;
              const paper = currentPapers.find((book) => book.id === ebook.pairedBookId);
              if (paper) {
                paperUpdates.set(paper.id, {
                  ...paper,
                  ...copySharedMetadata(ebook),
                  updated_at: Date.now(),
                });
              }
            }
            if (paperUpdates.size > 0) {
              batchUpsertLocalBooks(Array.from(paperUpdates.values()));
              hasUpdatedPapers = true;
            }
          });
        };

        try {
          pending.forEach((ebook) => {
            const missingFields = getMissingAiFields(ebook, activeFields).join(',');
            ebookAutoNormalizeAttemptsRef.current.add(`${ebook.id}::${ebook.title}::${ebook.author}::${missingFields}`);
          });
          const allRulesForEbookAuto = getActiveLearnedRules({ includeDisabled: true });
          const activeRulesForEbookAuto = allRulesForEbookAuto.filter((r) => r.enabled !== false);
          const applyRulesForEbookAuto = createBookRuleNormalizer(activeRulesForEbookAuto);
          const bufferedAutoEbookUpdates = new Map<string, EbookRecord>();
          const bufferedAutoEbookProposals = new Map<string, TitleAuthorProposal>();
          let lastEbookAutoFlushAt = Date.now();
          let ebookAutoFlushChain: Promise<void> = Promise.resolve();

          const flushAutoEbookPhase1 = async (force = false) => {
            const doFlush = async () => {
              const now = Date.now();
              const hasPending =
                bufferedAutoEbookUpdates.size > 0 || bufferedAutoEbookProposals.size > 0;
              if (!hasPending) return;
              const shouldFlush =
                force ||
                bufferedAutoEbookUpdates.size >= 36 ||
                bufferedAutoEbookProposals.size >= 36 ||
                now - lastEbookAutoFlushAt >= 8000;
              if (!shouldFlush) return;

              lastEbookAutoFlushAt = now;
              const proposalsBatch = Array.from(bufferedAutoEbookProposals.values());
              bufferedAutoEbookProposals.clear();
              const updatesBatch = Array.from(bufferedAutoEbookUpdates.values());
              bufferedAutoEbookUpdates.clear();

              if (proposalsBatch.length > 0) upsertPendingTitleAuthorProposals(proposalsBatch);
              if (updatesBatch.length > 0) await persistEbookUpdates(updatesBatch);
            };
            const next = ebookAutoFlushChain.then(doFlush, doFlush);
            ebookAutoFlushChain = next.catch(() => {});
            return next;
          };

          const result: Awaited<ReturnType<typeof batchNormalize>> = {
            normalized: [],
            failedChunks: [],
            stopped: false,
            success: true,
          };
          try {
            for (const group of groupBooksByMissingAiFields(pending, activeFields)) {
              fieldsForCurrentBatch = group.fields;
              const groupResult = await batchNormalize(group.books, {
              categories: settings.categoriesList,
              normalizeFields: group.fields,
              stopSignal: ebookAutoNormalizeStopRef,
              abortSignal: abortController.signal,
              onChunkComplete: async (normalizedChunk) => {
                if (!normalizedChunk?.length) return;
                const currentById = new Map(ebookBooksRef.current.map((ebook) => [ebook.id, ebook]));
                for (const found of normalizedChunk) {
                  const original = currentById.get(found.id);
                  if (!original) continue;
                  const ruleCleaned = applyRulesForEbookAuto(original);
                  const guardedAi = guardAiProposalWithRules(
                    { title: (original.title || '').trim(), author: (original.author || '').trim() },
                    {
                      title: (found.title || ruleCleaned.title || original.title).trim(),
                      author: (found.author || ruleCleaned.author || original.author || '').trim(),
                    },
                    allRulesForEbookAuto,
                  );
                  const proposedTitle = guardedAi.title;
                  const proposedAuthor = guardedAi.author;
                  const existingCover = (original.cover_url || '').trim();
                  const hasValidExistingCover = Boolean(
                    existingCover && existingCover.toUpperCase() !== 'NONE',
                  );
                  const completedFields = fieldsForCurrentBatch.filter((field) =>
                    !(field === 'cover_url' && !hasValidExistingCover),
                  );
                  const updated: EbookRecord = markAiFieldsComplete({
                    ...original,
                    title: fieldsForCurrentBatch.includes('title')
                      ? (proposedTitle || ruleCleaned.title || original.title)
                      : original.title,
                    author: fieldsForCurrentBatch.includes('author')
                      ? (proposedAuthor || ruleCleaned.author || original.author || 'NONE')
                      : original.author,
                    category: fieldsForCurrentBatch.includes('category')
                      ? resolveMetadataCategory(found.category, ruleCleaned.category || original.category)
                      : original.category,
                    publisher: fieldsForCurrentBatch.includes('publisher')
                      ? resolveMetadataText(found.publisher, original.publisher)
                      : original.publisher,
                    summary: fieldsForCurrentBatch.includes('summary')
                      ? resolveMetadataText(found.summary, original.summary)
                      : original.summary,
                    is_ai_normalized: true,
                    updated_at: Date.now(),
                  }, completedFields);
                  const cover = existingCover;
                  if (cover && cover.toUpperCase() !== 'NONE') updated.cover_url = cover;
                  coverHintsMap.set(original.id, {
                    alreadyAnalyzedByAi: true,
                    ...(found.originalTitle ? { originalTitle: String(found.originalTitle).trim() } : {}),
                    ...(found.isbn ? { isbn: String(found.isbn).trim() } : {}),
                  });
                  if (
                    fieldsForCurrentBatch.includes('cover_url') &&
                    (!cover || cover.toUpperCase() === 'NONE')
                  ) {
                    booksNeedingCover.set(original.id, updated);
                  }
                  bufferedAutoEbookUpdates.set(updated.id, updated);
                }
                await flushAutoEbookPhase1(false);
              },
              });
              result.normalized.push(...groupResult.normalized);
              result.failedChunks.push(...groupResult.failedChunks);
              result.stopped = result.stopped || groupResult.stopped;
              result.success = result.success && groupResult.success;
              if (result.stopped || ebookAutoNormalizeStopRef.current || abortController.signal.aborted) break;
            }
          } finally {
            await flushAutoEbookPhase1(true);
          }

          if (
            activeFields.includes('cover_url') &&
            booksNeedingCover.size > 0 &&
            !ebookAutoNormalizeStopRef.current &&
            !abortController.signal.aborted
          ) {
            await batchFindBookCovers(Array.from(booksNeedingCover.values()), {
              overwriteExisting: false,
              enrichSummary: false,
              useAiFallback: false,
              skipGrounding: true,
              precomputedHints: coverHintsMap,
              catalogWorkers: 12,
              perBookSearchTimeoutMs: 4000,
              parallelProbes: true,
              saveChunkSize: 30,
              stopSignal: ebookAutoNormalizeStopRef,
              onChunkSave: async (coverUpdates) => {
                coverUpdates.forEach((cover) => updatedCoverEbookIds.add(cover.id));
                const coverMap = new Map<string, string>();
                coverUpdates.forEach((cover) => {
                  if (cover.cover_url?.trim()) coverMap.set(cover.id, cover.cover_url);
                });
                if (coverMap.size > 0) updatePendingProposalCovers(coverMap);
                const latestEbooksById = new Map(ebookBooksRef.current.map((ebook) => [ebook.id, ebook]));
                const updates = coverUpdates.map((cover) => markAiFieldsComplete({
                  ...cover,
                  ...(pendingProposalBookIds.has(cover.id)
                    ? (() => {
                        const latest = latestEbooksById.get(cover.id);
                        return latest ? { title: latest.title, author: latest.author } : {};
                      })()
                    : {}),
                  is_ai_normalized: true,
                }, ['cover_url']));
                await persistEbookUpdates(updates, { trackForEpubWriteback: false });
              },
            });
          }

          if (result.failedChunks.length > 0 && !ebookAutoNormalizeStopRef.current) {
            const failedCount = result.failedChunks.reduce((count, chunk) => count + chunk.bookIds.length, 0);
            showToast(`Tự động hiệu chỉnh ebook chưa xử lý được ${failedCount} cuốn.`, 'warning');
          }
        } catch (error) {
          if (!ebookAutoNormalizeStopRef.current && !abortController.signal.aborted) {
            log.error('[EbookAutoNormalize] Lỗi hiệu chỉnh ebook tự động:', error);
            showToast(
              `Tự động hiệu chỉnh ebook thất bại: ${error instanceof Error ? error.message : String(error)}`,
              'warning',
            );
          }
        } finally {
          if (updatedEbookIds.size > 0) {
            void writeBackCompletedEbookIds(
              Array.from(updatedEbookIds),
              undefined,
              [],
              Array.from(updatedCoverEbookIds),
            );
          }
          ebookAutoNormalizeRunningRef.current = false;
          isBatchTaskActiveRef.current = false;
          setIsAutoNormalizing(false);
          ebookAutoNormalizeAbortControllerRef.current = null;
          const isOnlineMode = (() => {
            try {
              return localStorage.getItem('app_mode_v2') === 'online';
            } catch {
              return false;
            }
          })();
          if (hasUpdatedPapers && isOnlineMode && syncWithGoogleDriveRef.current) {
            await syncWithGoogleDriveRef.current(loadLocalBooks(), { skipAutoCoverCheck: true }).catch((error) => {
              log.error('[EbookAutoNormalize] Không thể đồng bộ metadata sách giấy lên Drive:', error);
              showToast('Metadata ebook đã lưu cục bộ nhưng chưa đồng bộ sách giấy lên Drive.', 'warning');
            });
          }
          if (hasUpdatedBooks) {
            log.info(
              `[EbookAutoNormalize] Hoàn tất ${pending.length} ebook sau ${((Date.now() - autoStartedAt) / 1000).toFixed(1)} giây.`,
            );
          }
        }
      })();
    };

    return scheduleWhenIdle(
      () =>
        ebookAutoNormalizeRunningRef.current ||
        autoNormalizeRunningRef.current ||
        isBatchTaskActiveRef.current,
      startAutoNormalize,
    );
  }, [
    ebookBooks,
    books,
    settings.autoNormalizeEbookEnabled,
    settings.normalizeEbookFields,
    settings.categoriesList,
    isAutoNormalizing,
    isLoading,
    showToast,
    writeBackCompletedEbookIds,
    isEbookLibraryOperationCurrent,
  ]);

  // Kiểm tra cập nhật thủ công khi người dùng bấm nút (Chỉ khả dụng ở bản APK)
  const handleManualCheckUpdates = async () => {
    if (IS_BUILD_AAB) return;
    try {
      const res = await checkForUpdate(true);
      if (!res.hasUpdate) {
        showToast(`Bạn đang sử dụng phiên bản mới nhất (v${res.currentVersion})!`, 'success');
      }
    } catch {
      showToast('Không thể kết nối đến máy chủ kiểm tra cập nhật.', 'warning');
    }
  };

  // Tự động đồng bộ thể loại mới từ kho sách (ví dụ sau khi đồng bộ từ thiết bị khác hoặc nhập file)
  useEffect(() => {
    const baseList = settings.categoriesList && settings.categoriesList.length > 0
      ? settings.categoriesList
      : DEFAULT_CATEGORIES;
    const synced = syncCategoriesWithBooks(baseList, books, DEFAULT_CATEGORIES);
    if (synced.hasChanges) {
      const updatedSettings = { ...settings, categoriesList: synced.categories };
      saveLocalSettings(updatedSettings);
      setSettings(updatedSettings);
    }
  }, [books, settings]);

  // Lưu 1 cuốn sách (Đối chiếu thể loại + Lưu máy + Đẩy lên Google Drive nếu Online)
  const handleSaveBook = async (book: BookRecord) => {
    if (currentUser?.userRole === 'VIEWER') {
      showToast('⚠️ Bạn đang ở chế độ CHỈ XEM (Viewer). Không có quyền Thêm/Sửa sách!', 'warning');
      return;
    }

    const bookInput = book;

    const baseCategories = settings.categoriesList && settings.categoriesList.length > 0
      ? settings.categoriesList
      : DEFAULT_CATEGORIES;
    const categoryResolution = isMetadataNotFound(bookInput.category)
      ? {
          resolvedCategory: METADATA_NOT_FOUND,
          isNewCategory: false,
          wasAutoCorrected: false,
          updatedCategoriesList: baseCategories,
        }
      : resolveCategoryForSave(
          bookInput.category || 'Chung',
          baseCategories,
          books,
          DEFAULT_CATEGORIES
        );

    const bookToSave: BookRecord = {
      ...bookInput,
      category: categoryResolution.resolvedCategory,
    };

    const sharedPaperMeta = copySharedMetadata(bookToSave);
    const pairedEbooksToUpdate = ebookBooks.filter((ebook) => {
      if (ebook.pairedBookId !== bookToSave.id) return false;
      const nextPreview = { ...ebook, ...sharedPaperMeta };
      return (
        getEpubMetadataSignature(ebook) !== getEpubMetadataSignature(nextPreview) ||
        Boolean(ebook.is_ai_normalized) !== Boolean(bookToSave.is_ai_normalized)
      );
    });
    if (pairedEbooksToUpdate.length > 0) {
      const updateIdSet = new Set(pairedEbooksToUpdate.map((ebook) => ebook.id));
      const now = Date.now();
      const deviceId = getCachedDeviceIdSync() || undefined;
      const folderUri = loadLocalEbookSelection().folderUri || '';
      ebookMutationEpochRef.current += 1;
      const updatedEbooks = await enqueueEbookLibraryOperation(folderUri, async () => {
        const existingLibrary = await loadCurrentDeviceEbookLibrary(folderUri).catch(() => null);
        const effectiveDeletedBooks = mergeDeletedBookTombstones(
          existingLibrary?.deletedBooks,
          getKnownRemoteSyncState()?.libraryCuration?.deletedBooks,
        );
        const baseEbooks = filterActiveEbookRecords(
          existingLibrary ? existingLibrary.books : ebookBooksRef.current,
          effectiveDeletedBooks,
        );
        const nextEbooks = baseEbooks.map((ebook) =>
          updateIdSet.has(ebook.id)
            ? {
                ...ebook,
                ...sharedPaperMeta,
                updated_at: now,
                metadataUpdatedAt: now,
                ...(deviceId ? { metadataUpdatedBy: deviceId } : {}),
                metadataConflict: false,
              }
            : ebook,
        );
        const savedLib = await saveEbookLibrary(
          folderUri,
          nextEbooks,
          existingLibrary?.blockedFiles,
          existingLibrary?.ignoredDuplicatePairs,
          existingLibrary?.knownFilePaths,
          effectiveDeletedBooks,
        );
        return filterActiveEbookRecords(savedLib.books, effectiveDeletedBooks);
      });
      ebookBooksRef.current = updatedEbooks;
      setEbookBooks(updatedEbooks);
      void writeBackCompletedEbookIds(pairedEbooksToUpdate.map((ebook) => ebook.id));
    }

    const listChanged =
      categoryResolution.updatedCategoriesList.length !== baseCategories.length ||
      categoryResolution.updatedCategoriesList.some((c, i) => c !== baseCategories[i]);

    if (listChanged) {
      const nextSettings: LibrarySettings = {
        ...settings,
        categoriesList: categoryResolution.updatedCategoriesList,
      };
      saveLocalSettings(nextSettings);
      setSettings(nextSettings);
    }

    const updatedBooks = upsertLocalBook(bookToSave);
    setBooks(updatedBooks);
    recordLibraryTabInteraction('paper', Date.now());
    let booksAfterPairing = updatedBooks;
    try {
      booksAfterPairing = await reconcileActiveEbookPairs(updatedBooks);
    } catch (error) {
      log.error('[EbookPairing] Không thể tự ghép sau khi lưu sách giấy:', error);
      showToast(
        `Sách giấy đã lưu, nhưng chưa thể đối chiếu với kho ebook: ${error instanceof Error ? error.message : String(error)}`,
        'warning',
      );
    }

    if (categoryResolution.isNewCategory) {
      showToast(`Đã lưu sách & thêm thể loại mới "${categoryResolution.resolvedCategory}"!`, 'success');
    } else if (categoryResolution.wasAutoCorrected) {
      showToast(`Đã lưu sách (tự chuẩn hóa thể loại thành "${categoryResolution.resolvedCategory}")!`, 'success');
    } else {
      showToast('Đã lưu sách thành công!', 'success');
    }

    if (appMode === 'online') {
      (async () => {
        if (listChanged && spreadsheetInfo?.id && currentUser?.userRole !== 'VIEWER') {
          try {
            const token = await getAccessToken();
            if (token) {
              await saveCategoriesListToSheetConfig(
                token,
                spreadsheetInfo.id,
                categoryResolution.updatedCategoriesList,
                currentUser?.userRole
              );
            }
          } catch (catErr) {
            log.warn('[SaveBook] Lỗi lưu danh sách thể loại lên Sheet Config:', catErr);
          }
        }
        await syncWithGoogleDrive(booksAfterPairing);
      })()
        .then(() => {
          log.info('[SaveBook] Sách đã được lưu và đồng bộ lên Google Drive thành công.');
        })
        .catch((err) => {
          log.warn('[SaveBook] Lỗi đẩy sách lên Google Drive:', err);
          showToast(`⚠️ Sách đã lưu vào máy nhưng chưa lên Google Drive: ${err.message || String(err)}`, 'warning');
        });
    }
  };

  const handleSaveEbook = async (book: BookRecord) => {
    if (currentUser?.userRole === 'VIEWER') {
      showToast('⚠️ Bạn đang ở chế độ CHỈ XEM (Viewer). Không có quyền Thêm/Sửa ebook!', 'warning');
      return;
    }
    const existing = ebookBooks.find((ebook) => ebook.id === book.id);
    if (!existing) {
      throw new Error('Hãy quét và chọn tệp ebook trong Cài đặt trước khi thêm metadata.');
    }
    const now = Date.now();
    const deviceId = getCachedDeviceIdSync() || undefined;
    const nextEbook: EbookRecord = {
      ...existing,
      ...book,
      filePath: existing.filePath,
      format: existing.format,
      fileAvailable: existing.fileAvailable,
      updated_at: now,
      metadataUpdatedAt: now,
      ...(deviceId ? { metadataUpdatedBy: deviceId } : {}),
      metadataConflict: false,
    };
    const pairedPaper = nextEbook.pairedBookId
      ? books.find((paper) => paper.id === nextEbook.pairedBookId)
      : undefined;
    const folderUri = loadLocalEbookSelection().folderUri || '';
    ebookMutationEpochRef.current += 1;
    const savedNextEbooks = await enqueueEbookLibraryOperation(folderUri, async () => {
      const existingLibrary = await loadCurrentDeviceEbookLibrary(folderUri).catch(() => null);
      const effectiveDeletedBooks = mergeDeletedBookTombstones(
        existingLibrary?.deletedBooks,
        getKnownRemoteSyncState()?.libraryCuration?.deletedBooks,
      );
      const baseEbooks = filterActiveEbookRecords(
        existingLibrary ? existingLibrary.books : ebookBooksRef.current,
        effectiveDeletedBooks,
      );
      const nextEbooks = baseEbooks.map((ebook) => ebook.id === nextEbook.id
        ? {
            ...nextEbook,
            ...(pairedPaper ? copySharedMetadata(book) : {}),
          }
        : ebook);
      const savedLib = await saveEbookLibrary(
        folderUri,
        nextEbooks,
        existingLibrary?.blockedFiles,
        existingLibrary?.ignoredDuplicatePairs,
        existingLibrary?.knownFilePaths,
        effectiveDeletedBooks,
      );
      return filterActiveEbookRecords(savedLib.books, effectiveDeletedBooks);
    });
    ebookBooksRef.current = savedNextEbooks;
    setEbookBooks(savedNextEbooks);
    recordLibraryTabInteraction('ebook', Date.now());
    void writeBackCompletedEbookIds([nextEbook.id]);

    if (pairedPaper) {
      const updatedPaper = { ...pairedPaper, ...copySharedMetadata(book), updated_at: Date.now() };
      const updatedPapers = upsertLocalBook(updatedPaper);
      setBooks(updatedPapers);
      if (appMode === 'online') {
        try {
          await syncWithGoogleDrive(updatedPapers);
        } catch (syncError) {
          showToast(
            `Metadata đã lưu cục bộ ở cả hai kho, nhưng chưa đồng bộ lên Drive: ${syncError instanceof Error ? syncError.message : String(syncError)}`,
            'warning',
          );
          return;
        }
      }
    }
    showToast('Đã lưu metadata ebook thành công.', 'success');
  };

  const handleSaveLibraryRecord = async (book: BookRecord) => {
    if (editingEbookId || addBookTarget === 'ebook') {
      await handleSaveEbook(book);
      return;
    }
    await handleSaveBook(book);
  };

  // Xóa 1 cuốn sách
  const handleDeleteBook = async (id: string) => {
    if (currentUser?.userRole === 'VIEWER') {
      showToast('⚠️ Bạn đang ở chế độ CHỈ XEM (Viewer). Không có quyền Xóa sách!', 'warning');
      return;
    }
    const ebookToDelete = ebookBooks.find((ebook) => ebook.id === id);
    if (ebookToDelete) {
      setDeleteEbookId(ebookToDelete.id);
      return;
    }
    const pairedEbookToDelete = ebookBooks.find((ebook) => ebook.pairedBookId === id);
    if (pairedEbookToDelete) {
      setDeleteEbookId(pairedEbookToDelete.id);
      return;
    }
    const unpairedEbooks = ebookBooks.map((ebook) =>
      ebook.pairedBookId === id ? { ...ebook, pairedBookId: undefined, updated_at: Date.now() } : ebook,
    );
    if (unpairedEbooks.some((ebook, index) => ebook !== ebookBooks[index])) {
      ebookBooksRef.current = unpairedEbooks;
      setEbookBooks(unpairedEbooks);
    }
    const deletedPaper = books.find((book) => book.id === id);
    const deletionFolderUri = loadLocalEbookSelection().folderUri;
    const updatedBooks = deleteLocalBook(id);
    setBooks(updatedBooks);
    recordLibraryTabInteraction('paper', Date.now());
    setEbookBookIds((currentIds) => currentIds.filter((bookId) => bookId !== id));
    setEbookFilePathsByBookId((currentPaths) => {
      const nextPaths = { ...currentPaths };
      delete nextPaths[id];
      return nextPaths;
    });
    showToast('Đã xóa cuốn sách khỏi kho!', 'info');
    void (async () => {
      const backgroundErrors: string[] = [];
      backgroundErrors.push(...await cleanupDeletedBookAudioArtifacts(
        [{ id, title: deletedPaper?.title || id }],
        deletionFolderUri,
      ));
      if (unpairedEbooks.some((ebook, index) => ebook !== ebookBooks[index])) {
        try {
          const folderUri = loadLocalEbookSelection().folderUri || '';
          await enqueueEbookLibraryOperation(folderUri, async () => {
            const existingLibrary = await loadCurrentDeviceEbookLibrary(folderUri).catch(() => null);
            const effectiveDeletedBooks = mergeDeletedBookTombstones(
              existingLibrary?.deletedBooks,
              getKnownRemoteSyncState()?.libraryCuration?.deletedBooks,
            );
            const baseEbooks = filterActiveEbookRecords(
              existingLibrary ? existingLibrary.books : ebookBooksRef.current,
              effectiveDeletedBooks,
            );
            const nextEbooks = baseEbooks.map((ebook) =>
              ebook.pairedBookId === id ? { ...ebook, pairedBookId: undefined, updated_at: Date.now() } : ebook,
            );
            const savedLib = await saveEbookLibrary(
              folderUri,
              nextEbooks,
              existingLibrary?.blockedFiles,
              existingLibrary?.ignoredDuplicatePairs,
              existingLibrary?.knownFilePaths,
              effectiveDeletedBooks,
            );
            const active = filterActiveEbookRecords(savedLib.books, effectiveDeletedBooks);
            ebookBooksRef.current = active;
            setEbookBooks(active);
          });
        } catch (error) {
          log.error('[DeleteBook] Không thể cập nhật JSON ebook sau khi xóa sách giấy:', error);
          backgroundErrors.push(`JSON ebook: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      let booksAfterPairing = updatedBooks;
      try {
        booksAfterPairing = await reconcileActiveEbookPairs(updatedBooks);
      } catch (error) {
        log.error('[EbookPairing] Không thể tự ghép sau khi xóa sách giấy:', error);
        backgroundErrors.push(`Đối chiếu ebook: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (appMode === 'online') {
        try {
          await syncWithGoogleDrive(booksAfterPairing);
          log.info('[DeleteBook] Sách đã được xóa và đồng bộ 2 chiều với Google Drive.');
        } catch (error) {
          log.error('[DeleteBook] Không thể đồng bộ xóa sách lên Drive:', error);
          backgroundErrors.push(`Đồng bộ Drive: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (backgroundErrors.length > 0) {
        showToast(`Đã xóa sách nhưng tác vụ nền chưa hoàn tất: ${backgroundErrors.join('. ')}`, 'warning');
      }
    })();
  };

  const handleConfirmEbookDelete = async () => {
    const ebook = ebookBooksRef.current.find((item) => item.id === deleteEbookId);
    if (!ebook || isDeletingEbook) return;
    setIsDeletingEbook(true);
    setDeleteEbookId(null);
    recordLibraryTabInteraction('ebook', Date.now());
    showToast('Đang xóa tệp và đồng bộ danh sách...', 'info');
    try {
      await handleBatchDeleteBooks([ebook.id]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('[Ebook] Không thể khởi chạy tác vụ xóa nền:', error);
      showToast(`Không thể xóa ebook: ${message}`, 'error');
    } finally {
      setIsDeletingEbook(false);
    }
  };

  // Cập nhật hàng loạt (chuẩn hóa AI / sửa nhanh - hỗ trợ skipSync để hoãn sync Drive tới khi xong lô)
  const handleBatchUpdateBooks = async (
    updatedBooksList: BookRecord[],
    options?: {
      skipSync?: boolean;
      approvedProposalIds?: string[];
      skipEpubWriteback?: boolean;
      deferEbookUiUpdate?: boolean;
    }
  ) => {
    const ebookGeneration = ebookLibraryGenerationRef.current;
    const ebookIdsAtRequest = new Set(ebookBooksRef.current.map((ebook) => ebook.id));
    const writebackIds = new Set<string>();
    if (currentUser?.userRole === 'VIEWER') {
      showToast('⚠️ Bạn đang ở chế độ CHỈ XEM (Viewer). Không có quyền cập nhật sách!', 'warning');
      return;
    }
    const folderUri = loadLocalEbookSelection().folderUri || '';
    await enqueueEbookLibraryOperation(folderUri, async () => {
      const existingLibrary = folderUri
        ? await loadCurrentDeviceEbookLibrary(folderUri).catch(() => null)
        : null;
      const effectiveDeletedBooks = mergeDeletedBookTombstones(
        existingLibrary?.deletedBooks,
        getKnownRemoteSyncState()?.libraryCuration?.deletedBooks,
      );
      const currentEbooks = filterActiveEbookRecords(
        existingLibrary ? existingLibrary.books : ebookBooksRef.current,
        effectiveDeletedBooks,
      );
      const currentPapers = loadLocalBooks();
      const currentPapersById = new Map(currentPapers.map((book) => [book.id, book]));
      const canUpdateEbookLibrary = isEbookLibraryOperationCurrent(ebookGeneration);
      const ebookIds = new Set(
        canUpdateEbookLibrary ? currentEbooks.map((ebook) => ebook.id) : ebookIdsAtRequest,
      );
      const ebookUpdates = canUpdateEbookLibrary
        ? updatedBooksList.filter((book) => ebookIds.has(book.id))
        : [];
      const requestedPaperUpdates = updatedBooksList.filter((book) => !ebookIds.has(book.id));
      const paperUpdateMap = new Map(
        requestedPaperUpdates.map((book) => [book.id, book]),
      );
      const ebookUpdateMap = new Map(ebookUpdates.map((book) => [book.id, book]));
      for (const ebook of currentEbooks) {
        const update = ebookUpdateMap.get(ebook.id);
        if (update && ebook.pairedBookId) {
          const pairedPaper = currentPapersById.get(ebook.pairedBookId);
          if (pairedPaper) {
            paperUpdateMap.set(pairedPaper.id, {
              ...pairedPaper,
              ...copySharedMetadata(update),
              updated_at: Date.now(),
            });
          }
        }
      }

      const now = Date.now();
      const deviceId = getCachedDeviceIdSync() || undefined;
      const nextEbooks = currentEbooks.map((ebook) => {
        const update = ebookUpdateMap.get(ebook.id);
        if (update) {
          return {
            ...ebook,
            ...update,
            filePath: ebook.filePath,
            format: ebook.format,
            fileAvailable: ebook.fileAvailable,
            metadataUpdatedAt: now,
            ...(deviceId ? { metadataUpdatedBy: deviceId } : {}),
          };
        }
        const pairedPaperUpdate = ebook.pairedBookId ? paperUpdateMap.get(ebook.pairedBookId) : undefined;
        return pairedPaperUpdate
          ? {
              ...ebook,
              ...copySharedMetadata(pairedPaperUpdate),
              updated_at: now,
              metadataUpdatedAt: now,
              ...(deviceId ? { metadataUpdatedBy: deviceId } : {}),
            }
          : ebook;
      });
      const ebookNeedsSave = ebookUpdateMap.size > 0 ||
        nextEbooks.some((ebook, index) => ebook !== currentEbooks[index]);
      if (ebookNeedsSave) {
        ebookMutationEpochRef.current += 1;
        const savedLib = await saveEbookLibrary(
          folderUri,
          nextEbooks,
          existingLibrary?.blockedFiles,
          existingLibrary?.ignoredDuplicatePairs,
          existingLibrary?.knownFilePaths,
          effectiveDeletedBooks,
        );
        const stillCurrent = isEbookLibraryOperationCurrent(ebookGeneration);
        if (stillCurrent && !options?.skipEpubWriteback) {
          ebookUpdateMap.forEach((_book, id) => writebackIds.add(id));
          for (const ebook of currentEbooks) {
            if (ebook.pairedBookId && paperUpdateMap.has(ebook.pairedBookId)) {
              writebackIds.add(ebook.id);
            }
          }
        }
        const finalEbooks = filterActiveEbookRecords(savedLib.books, effectiveDeletedBooks);
        if (stillCurrent) ebookBooksRef.current = finalEbooks;
        if (stillCurrent && !options?.deferEbookUiUpdate) {
          setEbookBooks(finalEbooks);
        }
      }
      if (ebookUpdateMap.size > 0) {
        recordLibraryTabInteraction('ebook', Date.now());
      }
      if (!paperUpdateMap.size) return;
      const saved = batchUpsertLocalBooks(Array.from(paperUpdateMap.values()));
      if (requestedPaperUpdates.length > 0) {
        recordLibraryTabInteraction('paper', Date.now());
      }
      if (!options?.deferEbookUiUpdate) {
        setBooks(saved);
      }
      let booksAfterPairing = saved;
      if (requestedPaperUpdates.length > 0) {
        try {
          booksAfterPairing = await reconcileActiveEbookPairs(saved);
        } catch (error) {
          log.error('[EbookPairing] Không thể tự ghép sau khi cập nhật sách giấy:', error);
          showToast(
            `Sách giấy đã cập nhật, nhưng chưa thể đối chiếu với kho ebook: ${error instanceof Error ? error.message : String(error)}`,
            'warning',
          );
        }
      }
      if (appMode === 'online' && !options?.skipSync) {
        syncWithGoogleDrive(booksAfterPairing)
          .then(() => {
            log.info('[BatchUpdate] Sách đã được cập nhật và đồng bộ 2 chiều với Google Drive.');
          })
          .catch((err) => {
            log.warn('[BatchUpdate] Lỗi đồng bộ 2 chiều lên Google Drive:', err);
          });
      }
    });
    if (writebackIds.size > 0) {
      void writeBackCompletedEbookIds(
        Array.from(writebackIds),
        undefined,
        options?.approvedProposalIds || [],
      );
    }
  };

  // Xóa hàng loạt (Dọn trùng lặp / Dọn nhiều cuốn)
  const handleBatchDeleteBooks = async (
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
  ): Promise<{ deletedIds: string[]; failures: BookDeleteFailure[]; syncError?: string; pending?: boolean }> => {
    if (currentUser?.userRole === 'VIEWER') {
      throw new Error('Bạn đang ở chế độ CHỈ XEM, không có quyền xóa sách hàng loạt.');
    }
    if (isBatchTaskActiveRef.current && activeDeleteTasksCountRef.current === 0) {
      throw new Error('Hãy chờ tác vụ hàng loạt hiện tại hoàn tất trước khi xóa sách.');
    }
    if (idsToDelete.length === 0) {
      return { deletedIds: [], failures: [] };
    }
    const currentEbooks = ebookBooksRef.current;
    const currentPapers = loadLocalBooks();
    const deletePairedRecords = options?.deletePairedRecords !== false;
    const currentEbookFilePaths = ebookFilePathsByBookId;
    const ebookIds = new Set(currentEbooks.map((ebook) => ebook.id));
    const paperIds = new Set(currentPapers.map((book) => book.id));
    const requestedIds = new Set(idsToDelete);
    const requestedPaperIds = Array.from(requestedIds).filter((id) => !ebookIds.has(id) && paperIds.has(id));
    const ebookIdsToDelete = new Set(
      currentEbooks
        .filter((ebook) =>
          requestedIds.has(ebook.id) ||
          Boolean(
            deletePairedRecords &&
            ebook.pairedBookId &&
            requestedPaperIds.includes(ebook.pairedBookId),
          ),
        )
        .map((ebook) => ebook.id),
    );
    const ebooksToDelete = currentEbooks.filter((ebook) => ebookIdsToDelete.has(ebook.id));
    const failures: BookDeleteFailure[] = idsToDelete
      .filter((id) => !ebookIds.has(id) && !paperIds.has(id))
      .map((id) => ({
        id,
        title: id,
        reason: 'Không tìm thấy bản ghi trong kho sách hiện tại.',
      }));
    const selection = loadLocalEbookSelection();
    const folderUri = selection.folderUri || '';
    const selectionKey = folderUri || selection.folderName;
    const paperDeleteCandidates = new Set(requestedPaperIds);
    for (const ebook of deletePairedRecords ? ebooksToDelete : []) {
      if (ebook.pairedBookId && paperIds.has(ebook.pairedBookId)) {
        paperDeleteCandidates.add(ebook.pairedBookId);
      }
    }
    const initialPaperDeleteIds = new Set(paperDeleteCandidates);
    const failedEbooks: EbookRecord[] = [];
    const preflightFailures: BookDeleteFailure[] = [];
    const ebooksEligibleForDeletion: EbookRecord[] = [];
    const ebooksNeedingFileDelete: EbookRecord[] = [];
    const ebooksMetadataOnlyDelete: EbookRecord[] = [];
    for (const ebook of ebooksToDelete) {
      if (Capacitor.getPlatform() === 'android' && ebook.fileAvailable && !folderUri) {
        failedEbooks.push(ebook);
        preflightFailures.push({
          id: ebook.id,
          title: ebook.title,
          filePath: ebook.filePath,
          reason: 'Chưa có quyền truy cập SAF vào thư mục EPUB; hãy chọn lại thư mục.',
        });
        continue;
      }
      ebooksEligibleForDeletion.push(ebook);
      if (Capacitor.getPlatform() === 'android' && folderUri && ebook.fileAvailable) {
        ebooksNeedingFileDelete.push(ebook);
      } else {
        ebooksMetadataOnlyDelete.push(ebook);
      }
    }
    const optimisticDeletedEbookIds = new Set(ebooksEligibleForDeletion.map((ebook) => ebook.id));
    const deletingNormPaths = new Set(ebooksEligibleForDeletion.map((ebook) => normalizePath(ebook.filePath)));
    const optimisticPaperDeleteIds = new Set(initialPaperDeleteIds);
    for (const paperId of Array.from(optimisticPaperDeleteIds)) {
      const pairedEbooks = currentEbooks.filter((ebook) => ebook.pairedBookId === paperId);
      if (pairedEbooks.some((ebook) => !optimisticDeletedEbookIds.has(ebook.id))) {
        optimisticPaperDeleteIds.delete(paperId);
      }
    }

    if (ebooksEligibleForDeletion.length > 0) {
      ebookMutationEpochRef.current += 1;
      deletingNormPaths.forEach((norm) => pendingDeletingPathsRef.current.add(norm));
      ebookBooksRef.current = currentEbooks.filter(
        (ebook) => !optimisticDeletedEbookIds.has(ebook.id) && !deletingNormPaths.has(normalizePath(ebook.filePath)),
      );
      setEbookBooks(ebookBooksRef.current);
      if (selectionKey) {
        saveCachedEbookLibrary(selectionKey, ebookBooksRef.current);
      }
      removePathsFromLocalEbookSelection(deletingNormPaths);
    }

    if (idsToDelete.some((id) => ebookIds.has(id))) {
      recordLibraryTabInteraction('ebook', Date.now());
    }
    if (requestedPaperIds.length > 0) {
      recordLibraryTabInteraction('paper', Date.now());
    }
    if (optimisticPaperDeleteIds.size > 0) {
      setBooks(batchDeleteLocalBooks(Array.from(optimisticPaperDeleteIds)));
      setEbookBookIds((currentIds) =>
        currentIds.filter((bookId) => !optimisticPaperDeleteIds.has(bookId)),
      );
      setEbookFilePathsByBookId((currentPaths) => {
        const nextPaths = { ...currentPaths };
        optimisticPaperDeleteIds.forEach((id) => delete nextPaths[id]);
        return nextPaths;
      });
    }

    activeDeleteTasksCountRef.current += 1;
    isBatchTaskActiveRef.current = true;
    const totalRequested = ebooksToDelete.length + initialPaperDeleteIds.size;
    onProgress?.({ phase: 'deleting', completed: 0, total: totalRequested });

    let fileDeletionPromise:
      | Promise<{ result: Awaited<ReturnType<typeof EbookFolderPicker.deleteEbooks>> } | { error: unknown }>
      | null = null;
    if (ebooksNeedingFileDelete.length > 0) {
      try {
        fileDeletionPromise = EbookFolderPicker.deleteEbooks({
          uri: folderUri,
          relativePaths: ebooksNeedingFileDelete.map((ebook) => ebook.filePath),
        }).then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        );
      } catch (error) {
        fileDeletionPromise = Promise.resolve({ error });
      }
    }

    const maxExistingMetaTime = Math.max(
      0,
      ...ebooksEligibleForDeletion.map((ebook) => ebook.metadataUpdatedAt ?? ebook.updated_at ?? ebook.created_at ?? 0),
    );
    const deletionTimestamp = Math.max(Date.now(), maxExistingMetaTime + 1000);
    const deletedBy = getCachedDeviceIdSync() || undefined;

    const optimisticJsonSyncPromise = ebooksEligibleForDeletion.length > 0
      ? enqueueEbookLibraryOperation(folderUri, async () => {
          try {
            const library = await loadCurrentDeviceEbookLibrary(folderUri);
            const newTombstones: Record<string, DeletedEbookTombstone> = {};
            for (const ebook of ebooksEligibleForDeletion) {
              const norm = normalizePath(ebook.filePath);
              newTombstones[norm] = {
                filePath: ebook.filePath,
                deletedAt: deletionTimestamp,
                ...(deletedBy ? { deletedBy } : {}),
              };
            }
            const nextDeletedBooks = mergeDeletedBookTombstones(
              library.deletedBooks,
              getKnownRemoteSyncState()?.libraryCuration?.deletedBooks,
              newTombstones,
            );
            const remainingBooks = filterActiveEbookRecords(
              library.books.filter(
                (ebook) =>
                  !optimisticDeletedEbookIds.has(ebook.id) &&
                  !deletingNormPaths.has(normalizePath(ebook.filePath)),
              ),
              nextDeletedBooks,
            );
            const savedLib = await saveEbookLibrary(
              folderUri,
              remainingBooks,
              library.blockedFiles.filter((filePath) => !deletingNormPaths.has(normalizePath(filePath))),
              Array.from(new Set([
                ...library.ignoredDuplicatePairs,
                ...(options?.ignoredDuplicatePairsToAdd || []),
              ])),
              library.knownFilePaths?.filter((filePath) => !deletingNormPaths.has(normalizePath(filePath))),
              nextDeletedBooks,
            );
            queueUserSyncStatePatch(
              {
                libraryCuration: buildSyncedLibraryCuration({
                  deletedBooks: savedLib.deletedBooks,
                  blockedFiles: savedLib.blockedFiles,
                  ignoredDuplicatePairs: savedLib.ignoredDuplicatePairs,
                  updatedAt: savedLib.updatedAt,
                }),
                ...(savedLib.recentEbooks ? { recentEbooks: savedLib.recentEbooks } : {}),
              },
              { immediate: true },
            );
            return { library: savedLib };
          } catch (error) {
            return { error };
          }
        })
      : null;

    void (async () => {
      const deletedEbookIds = new Set<string>(ebooksMetadataOnlyDelete.map((ebook) => ebook.id));
      const backgroundFailures = [...failures, ...preflightFailures];
      let jsonSaveError: string | undefined;
      let syncError: string | undefined;

      if (ebooksNeedingFileDelete.length > 0 && fileDeletionPromise) {
        try {
          const deletionOutcome = await fileDeletionPromise;
          if ('error' in deletionOutcome) throw deletionOutcome.error;
          const result = deletionOutcome.result;
          const deletedPaths = new Set(result.deletedPaths.map(normalizePath));
          const failuresByNormPath = new Map(
            result.failures.map((failure) => [normalizePath(failure.relativePath), failure.error]),
          );
          for (const ebook of ebooksNeedingFileDelete) {
            const norm = normalizePath(ebook.filePath);
            if (deletedPaths.has(norm)) {
              deletedEbookIds.add(ebook.id);
              continue;
            }
            const reason = failuresByNormPath.get(norm) || 'Không nhận được kết quả xóa tệp EPUB.';
            if (/không tìm thấy tệp/i.test(reason)) {
              // File đã không còn trên thiết bị; giữ quyết định xóa bản ghi + tombstone
              deletedEbookIds.add(ebook.id);
              continue;
            }
            log.error(`[DeleteBook] Không xóa được file EPUB ${ebook.filePath}: ${reason}`);
            failedEbooks.push(ebook);
            backgroundFailures.push({
              id: ebook.id,
              title: ebook.title,
              filePath: ebook.filePath,
              reason,
            });
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          log.error('[DeleteBook] Không thể xóa lô tệp EPUB:', error);
          ebooksNeedingFileDelete.forEach((ebook) => {
            failedEbooks.push(ebook);
            backgroundFailures.push({
              id: ebook.id,
              title: ebook.title,
              filePath: ebook.filePath,
              reason,
            });
          });
        }
      }

      const actualPaperDeleteIds = new Set(optimisticPaperDeleteIds);
      for (const paperId of Array.from(actualPaperDeleteIds)) {
        const pairedEbooks = currentEbooks.filter((ebook) => ebook.pairedBookId === paperId);
        if (pairedEbooks.some((ebook) => !deletedEbookIds.has(ebook.id))) {
          actualPaperDeleteIds.delete(paperId);
          backgroundFailures.push({
            id: paperId,
            title: currentPapers.find((book) => book.id === paperId)?.title || paperId,
            reason: 'Không xóa sách giấy ghép vì chưa xóa được EPUB nguồn.',
          });
        }
      }

      const actuallyDeletedPaperIds = Array.from(actualPaperDeleteIds);
      if (failedEbooks.length > 0) {
        const failedNormPaths = new Set(failedEbooks.map((ebook) => normalizePath(ebook.filePath)));
        failedNormPaths.forEach((norm) => pendingDeletingPathsRef.current.delete(norm));
        const remainingEbooks = new Map(ebookBooksRef.current.map((ebook) => [ebook.id, ebook]));
        failedEbooks.forEach((ebook) => remainingEbooks.set(ebook.id, ebook));
        ebookBooksRef.current = Array.from(remainingEbooks.values());
        setEbookBooks(ebookBooksRef.current);
        if (selectionKey) saveCachedEbookLibrary(selectionKey, ebookBooksRef.current);
      }
      const papersToRestore = currentPapers.filter((book) =>
        optimisticPaperDeleteIds.has(book.id) && !actualPaperDeleteIds.has(book.id),
      );
      if (papersToRestore.length > 0) {
        setBooks(batchUpsertLocalBooks(papersToRestore));
        setEbookBookIds((currentIds) =>
          Array.from(new Set([...currentIds, ...papersToRestore.map((book) => book.id)])),
        );
        setEbookFilePathsByBookId((currentPaths) => {
          const restoredPaths = papersToRestore
            .filter((book) => currentEbookFilePaths[book.id])
            .map((book) => [book.id, currentEbookFilePaths[book.id]] as const);
          return { ...currentPaths, ...Object.fromEntries(restoredPaths) };
        });
      }
      let optimisticSavedLibrary: EbookLibraryFile | null = null;
      if (optimisticJsonSyncPromise) {
        const syncOutcome = await optimisticJsonSyncPromise;
        if ('error' in syncOutcome) {
          jsonSaveError = syncOutcome.error instanceof Error
            ? syncOutcome.error.message
            : String(syncOutcome.error);
          log.error('[DeleteBook] Không thể đồng bộ JSON song song với lệnh SAF:', syncOutcome.error);
        } else {
          optimisticSavedLibrary = syncOutcome.library;
        }
      }

      for (const deletedId of deletedEbookIds) {
        const deletedEbook = currentEbooks.find((ebook) => ebook.id === deletedId);
        if (deletedEbook) {
          void deleteEbookProgressFromFirestore(deletedEbook.filePath).catch(() => {});
        }
      }

      if (ebooksToDelete.length > 0 && (failedEbooks.length > 0 || jsonSaveError)) {
        try {
          await enqueueEbookLibraryOperation(folderUri, async () => {
            const library = await loadCurrentDeviceEbookLibrary(folderUri);
            const latestById = new Map(library.books.map((ebook) => [ebook.id, ebook]));
            deletedEbookIds.forEach((id) => latestById.delete(id));
            failedEbooks.forEach((ebook) => latestById.set(ebook.id, ebook));
            const deletedPaths = new Set(
              Array.from(deletedEbookIds)
                .map((id) => currentEbooks.find((ebook) => ebook.id === id)?.filePath)
                .filter((path): path is string => Boolean(path))
                .map(normalizePath),
            );
            const nextDeletedBooks = mergeDeletedBookTombstones(
              library.deletedBooks,
              getKnownRemoteSyncState()?.libraryCuration?.deletedBooks,
            );
            const clearFailedPaths: string[] = [];
            for (const failed of failedEbooks) {
              const norm = normalizePath(failed.filePath);
              delete nextDeletedBooks[norm];
              clearFailedPaths.push(norm);
            }
            for (const deletedId of deletedEbookIds) {
              const deletedEbook = currentEbooks.find((ebook) => ebook.id === deletedId);
              if (deletedEbook) {
                nextDeletedBooks[normalizePath(deletedEbook.filePath)] = {
                  filePath: deletedEbook.filePath,
                  deletedAt: deletionTimestamp,
                  ...(deletedBy ? { deletedBy } : {}),
                };
              }
            }
            const knownFilePaths = library.knownFilePaths
              ? Array.from(new Set([
                  ...library.knownFilePaths.filter((filePath) => !deletedPaths.has(normalizePath(filePath))),
                  ...failedEbooks.map((ebook) => ebook.filePath),
                ]))
              : undefined;
            const prunedRecoveryBooks = filterActiveEbookRecords(
              Array.from(latestById.values()),
              nextDeletedBooks,
            );
            const savedLibrary = await saveEbookLibrary(
              folderUri,
              prunedRecoveryBooks,
              library.blockedFiles.filter((filePath) => !deletedPaths.has(normalizePath(filePath))),
              Array.from(new Set([
                ...library.ignoredDuplicatePairs,
                ...(options?.ignoredDuplicatePairsToAdd || []),
              ])),
              knownFilePaths,
              nextDeletedBooks,
            );
            queueUserSyncStatePatch(
              {
                libraryCuration: buildSyncedLibraryCuration({
                  deletedBooks: savedLibrary.deletedBooks,
                  blockedFiles: savedLibrary.blockedFiles,
                  ignoredDuplicatePairs: savedLibrary.ignoredDuplicatePairs,
                  updatedAt: savedLibrary.updatedAt,
                }),
                ...(clearFailedPaths.length > 0 ? { clearDeletedPaths: clearFailedPaths } : {}),
                ...(savedLibrary.recentEbooks ? { recentEbooks: savedLibrary.recentEbooks } : {}),
              },
              { immediate: true },
            );
            optimisticSavedLibrary = savedLibrary;
            jsonSaveError = undefined;
          });
        } catch (error) {
          jsonSaveError = error instanceof Error ? error.message : String(error);
          log.error('[DeleteBook] Không thể sửa JSON sau kết quả xóa SAF:', error);
        }
      }

      if (jsonSaveError) {
        backgroundFailures.push({
          id: 'ebook-json',
          title: 'Lưu JSON ebook',
          reason: jsonSaveError,
        });
      } else if (optimisticSavedLibrary) {
        const finalBooks = filterActiveEbookRecords(
          optimisticSavedLibrary.books,
          optimisticSavedLibrary.deletedBooks,
        );
        ebookBooksRef.current = finalBooks;
        setEbookBooks(finalBooks);
        if (selectionKey) saveCachedEbookLibrary(selectionKey, finalBooks);
      }

      const papersAfterDelete = loadLocalBooks();
      if (actuallyDeletedPaperIds.length > 0) {
        let booksAfterPairing = papersAfterDelete;
        try {
          booksAfterPairing = await reconcileActiveEbookPairs(papersAfterDelete);
        } catch (error) {
          log.error('[EbookPairing] Không thể tự ghép sau khi xóa sách hàng loạt:', error);
          backgroundFailures.push({
            id: 'ebook-pairing',
            title: 'Đối chiếu kho ebook',
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        if (appMode === 'online') {
          try {
            await syncWithGoogleDrive(booksAfterPairing);
            log.info('[BatchDelete] Sách đã được xóa và đồng bộ 2 chiều với Google Drive.');
          } catch (error) {
            log.error('[BatchDelete] Lỗi đồng bộ 2 chiều lên Google Drive:', error);
            syncError = error instanceof Error ? error.message : String(error);
            backgroundFailures.push({
              id: 'drive-sync',
              title: 'Đồng bộ Google Drive',
              reason: syncError,
            });
          }
        }
      }

      const deletedBookAudioOwners = [
        ...ebooksToDelete
          .filter((ebook) => deletedEbookIds.has(ebook.id))
          .map(({ id, title, filePath }) => ({
            id,
            title: title || filePath.split(/[\\/]/).pop() || id,
          })),
        ...currentPapers
          .filter((book) => actuallyDeletedPaperIds.includes(book.id))
          .map(({ id, title }) => ({ id, title })),
      ];
      const audioCleanupErrors = await cleanupDeletedBookAudioArtifacts(
        deletedBookAudioOwners,
        selection.folderUri,
      );
      for (const reason of audioCleanupErrors) {
        backgroundFailures.push({
          id: 'audio-cleanup',
          title: 'Dọn AudioBook/cache',
          reason,
        });
      }

      const messages = [];
      if (backgroundFailures.length > 0) {
        messages.push(`${backgroundFailures.length} mục cần chú ý: ${backgroundFailures[0].reason}`);
      }
      if (jsonSaveError) {
        messages.push(`Chưa cập nhật được JSON: ${jsonSaveError}`);
        void refreshEbookLibrary(true).catch((refreshError) => {
          log.error('[DeleteBook] Không thể làm mới kho ebook sau lỗi lưu JSON:', refreshError);
        });
      }
      if (messages.length > 0) {
        showToast(`Đã cập nhật giao diện; ${messages.join('. ')}`, 'warning', 10000);
      }
      return {
        deletedIds: [...deletedEbookIds, ...actuallyDeletedPaperIds],
        failures: backgroundFailures,
        ...(syncError ? { syncError } : {}),
      };
    })()
      .catch((error: unknown) => {
        log.error('[DeleteBook] Tác vụ xóa nền thất bại:', error);
        showToast(
          `Yêu cầu đã được gửi nhưng tác vụ nền gặp lỗi: ${error instanceof Error ? error.message : String(error)}`,
          'warning',
          10000,
        );
      })
      .finally(() => {
        deletingNormPaths.forEach((norm) => pendingDeletingPathsRef.current.delete(norm));
        activeDeleteTasksCountRef.current = Math.max(0, activeDeleteTasksCountRef.current - 1);
        if (activeDeleteTasksCountRef.current === 0) {
          isBatchTaskActiveRef.current = false;
        }
      });
    return {
      deletedIds: [...optimisticDeletedEbookIds, ...optimisticPaperDeleteIds],
      failures: [...failures, ...preflightFailures],
      pending: true,
    };
  };

  // Xóa sạch bộ nhớ máy LƯU Ý: CHỈ xóa trên ứng dụng & LocalStorage máy, TUYỆT ĐỐI KHÔNG đồng bộ ngược lên Google Drive
  const handleClearLocalBooksOnly = async () => {
    if (currentUser?.userRole === 'VIEWER') {
      showToast('⚠️ Bạn đang ở chế độ CHỈ XEM (Viewer). Không có quyền xóa sạch thư viện!', 'warning');
      return;
    }
    clearAllLocalBooks();
    setBooks([]);
    setAppMode('offline');
    try {
      localStorage.setItem('app_mode_v2', 'offline');
    } catch {}
    showToast('Đã xóa toàn bộ sách trên thiết bị!', 'info');
  };

  // Nạp sách nhập từ Smart Importer (Excel, Ảnh OCR, Google Sheet)
  const handleImportBooks = async (
    importedBooks: BookRecord[],
    replace = false
  ): Promise<{ addedCount: number; skippedCount: number }> => {
    if (currentUser?.userRole === 'VIEWER') {
      showToast('⚠️ Bạn đang ở chế độ CHỈ XEM (Viewer). Không có quyền nạp/nhập sách mới!', 'warning');
      return { addedCount: 0, skippedCount: importedBooks.length };
    }
    let finalBooks: BookRecord[];
    let addedCount = 0;

    if (replace) {
      saveAllLocalBooks(importedBooks);
      finalBooks = importedBooks;
      addedCount = importedBooks.length;
    } else {
      finalBooks = batchUpsertLocalBooks(importedBooks);
      addedCount = importedBooks.length;
    }

    setBooks(finalBooks);
    if (importedBooks.length > 0) {
      recordLibraryTabInteraction('paper', Date.now());
    }
    try {
      finalBooks = await reconcileActiveEbookPairs(finalBooks);
    } catch (error) {
      log.error('[EbookPairing] Không thể tự ghép sau khi nhập sách giấy:', error);
      showToast(
        `Sách giấy đã nhập, nhưng chưa thể đối chiếu với kho ebook: ${error instanceof Error ? error.message : String(error)}`,
        'warning',
      );
    }
    if (appMode === 'online') {
      syncWithGoogleDrive(finalBooks).catch(() => {});
    }

    return { addedCount, skippedCount: 0 };
  };

  // Lưu cài đặt
  const handleSaveSettings = async (newSettings: LibrarySettings) => {
    saveLocalSettings(newSettings);
    setSettings(newSettings);

    // Đồng bộ API Key lên Google Sheet Config nếu người dùng là Admin hoặc Editor
    if (
      currentUser &&
      (currentUser.userRole === 'ADMIN' || currentUser.userRole === 'EDITOR') &&
      currentUser.email &&
      spreadsheetInfo?.id
    ) {
      try {
        const token = await getAccessToken();
        if (token) {
          const updatedKeys = newSettings.geminiApiKeys || getStoredGeminiApiKeys();
          const synced = await saveUserApiKeyToSheetConfig(
            token,
            spreadsheetInfo.id,
            currentUser.email,
            updatedKeys,
            newSettings.shareGeminiKeys ?? false,
            currentUser.userRole
          );
          if (synced) {
            log.info('[Settings] Đã lưu & đồng bộ API Key lên Sheet Config thành công');
            showToast('Đã lưu cấu hình & đồng bộ API Key lên Google Sheet!', 'success');
            return;
          }
        }
      } catch (keySyncErr) {
        log.warn('[Settings] Lỗi đồng bộ API Key lên Sheet Config:', keySyncErr);
      }
    }

    showToast('Đã lưu cấu hình cài đặt thành công!', 'success');
  };

  const currentCategories = settings.categoriesList && settings.categoriesList.length > 0
    ? settings.categoriesList
    : DEFAULT_CATEGORIES;
  const isBookTableTab = currentTab === 'table';

  return (
    <div className={`${isBookTableTab ? 'h-[100dvh] min-h-0' : 'min-h-screen'} bg-[#f1f5f9] text-slate-900 flex flex-col font-sans pb-[calc(5.25rem+env(safe-area-inset-bottom,0px))] xl:pb-0`}>
      {/* Navbar Header & Bottom Dock */}
      <Navbar
        currentTab={currentTab}
        onTabChange={setCurrentTab}
        currentUser={currentUser}
        onOpenSyncModal={() => setIsSyncModalOpen(true)}
        onOpenAddModal={(target = 'paper') => {
          if (target === 'ebook') {
            const selection = loadLocalEbookSelection();
            if (!selection.folderUri && !selection.fileNames.length) {
              setIsSettingsModalOpen(true);
              showToast('Hãy chọn folder ebook trong Cài đặt để nhập sách.', 'info');
            } else {
              recordLibraryTabInteraction('ebook', Date.now());
              void refreshEbookLibrary(true, selection).catch((error) => {
                log.warn('[EbookLibrary] Không thể quét kho ebook:', error);
              });
            }
            return;
          }
          setAddBookTarget('paper');
          setEditingEbookId(null);
          setEditingBook(null);
          setIsAddEditModalOpen(true);
        }}
        onOpenSettingsModal={() => setIsSettingsModalOpen(true)}
        onOpenFamilyShare={() => setIsFamilyShareModalOpen(true)}
        appMode={appMode}
        isSyncingDrive={isSyncingDrive}
        isScanningEbooks={isScanningEbooks}
        hasLinkedSpreadsheet={!!spreadsheetInfo?.id}
        spreadsheetInfo={spreadsheetInfo}
        pendingPaperAiCount={pendingPaperReviewCount}
        onGoogleSignIn={() => handleSelectMode('online')}
        onGoogleLogout={handleGoogleLogout}
      />

      {/* Main Content Area */}
      <main className={`flex-1 max-w-7xl w-full mx-auto p-3 sm:p-5 overflow-x-hidden ${
        isBookTableTab ? 'min-h-0 flex flex-col overflow-y-hidden' : ''
      }`}>
        {currentTab === 'table' && (
          <BookTableView
            books={books}
            categories={currentCategories}
            ebooks={ebookBooks}
            ebookBookIds={ebookBookIds}
            hasAttachedEbookFolder={hasAttachedEbookLibrary(attachedEbookSelection)}
            attachedEbookCount={attachedEbookSelection.fileNames.length}
            isScanningEbooks={isScanningEbooks}
            onSaveBook={handleSaveBook}
            onDeleteBook={handleDeleteBook}
            onBatchDeleteBooks={handleBatchDeleteBooks}
            onBatchUpdateBooks={handleBatchUpdateBooks}
            onSyncDriveNow={syncDriveNow}
            onOpenAddModal={(target = 'paper') => {
              if (target === 'ebook') {
                const selection = loadLocalEbookSelection();
                if (!selection.folderUri && !selection.fileNames.length) {
                  setIsSettingsModalOpen(true);
                  showToast('Hãy chọn folder ebook trong Cài đặt để nhập sách.', 'info');
                } else {
                  recordLibraryTabInteraction('ebook', Date.now());
                  void refreshEbookLibrary(true, selection).catch((error) => {
                    log.warn('[EbookLibrary] Không thể quét kho ebook:', error);
                  });
                }
                return;
              }
              setAddBookTarget('paper');
              setEditingEbookId(null);
              setEditingBook(null);
              setIsAddEditModalOpen(true);
            }}
            onOpenEditModal={(book) => {
              const isEbook = ebookBooks.some((ebook) => ebook.id === book.id);
              setEditingEbookId(isEbook ? book.id : null);
              setAddBookTarget(isEbook ? 'ebook' : 'paper');
              setEditingBook(book);
              setIsAddEditModalOpen(true);
            }}
            onOpenImportModal={() => setIsSyncModalOpen(true)}
            onSwitchToScanner={() => setCurrentTab('scanner')}
            onOpenSettingsKey={() => {
              setSettingsInitialExpandKey(true);
              setIsSettingsModalOpen(true);
            }}
            onOpenSettings={() => {
              setSettingsInitialExpandKey(false);
              setIsSettingsModalOpen(true);
            }}
            onOpenEbookReader={handleOpenEbookReader}
            onEnsureEbookFolder={handleEnsureEbookFolder}
            onRegisterDownloadedEbook={handleRegisterDownloadedEbook}
            userRole={currentUser?.userRole}
            appMode={appMode}
            isSyncingDrive={isSyncingDrive}
          />
        )}

        {currentTab === 'scanner' && (
          <Suspense fallback={<div className="py-8 text-center text-sm text-slate-500">Đang tải công cụ quét...</div>}>
          <BatchScanner
            categories={currentCategories}
            existingBooks={books}
            onSaveToLibrary={async (newBooks) => {
              const result = await handleImportBooks(newBooks, false);
              if (result.addedCount > 0) {
                showToast(`🎉 Đã thêm ${result.addedCount} cuốn sách vào kho!`, 'success');
              }
              return result;
            }}
            onSwitchToTable={() => setCurrentTab('table')}
            onOpenSettingsKey={() => {
              setSettingsInitialExpandKey(true);
              setIsSettingsModalOpen(true);
            }}
          />
          </Suspense>
        )}

        {currentTab === 'translator' && (
          <Suspense fallback={<div className="py-8 text-center text-sm text-slate-500">Đang tải trình dịch EPUB...</div>}>
            <EpubTranslatorView />
          </Suspense>
        )}
      </main>

      {deleteEbookId && (() => {
        const ebook = ebookBooks.find((item) => item.id === deleteEbookId);
        if (!ebook) return null;
        const pairedPaper = ebook.pairedBookId
          ? books.find((book) => book.id === ebook.pairedBookId)
          : undefined;
        const selection = loadLocalEbookSelection();
        const canDeleteSourceFile =
          Capacitor.getPlatform() === 'android' &&
          Boolean(selection.folderUri) &&
          ebook.fileAvailable;
        return (
          <div
            className="fixed inset-0 z-[100] flex items-end justify-center bg-slate-950/60 p-0 sm:items-center sm:p-4"
            onClick={() => {
              if (!isDeletingEbook) setDeleteEbookId(null);
            }}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="ebook-delete-title"
              onClick={(event) => event.stopPropagation()}
              className="w-full max-w-md space-y-3 rounded-t-2xl bg-white p-4 shadow-2xl sm:rounded-2xl"
            >
              <div>
                <h2 id="ebook-delete-title" className="text-sm font-extrabold text-slate-900">
                  {pairedPaper ? 'Xóa sách ghép' : 'Xóa ebook'}
                </h2>
                <p className="mt-1 truncate text-xs text-slate-600">{ebook.title}</p>
                {pairedPaper && (
                  <p className="mt-1 truncate text-xs text-slate-600">
                    Sách giấy: {pairedPaper.title}
                  </p>
                )}
                <p className="mt-1 break-all text-[10px] text-slate-400">{ebook.filePath}</p>
              </div>
              <p className="text-xs leading-relaxed text-slate-600">
                {pairedPaper
                  ? 'Thao tác này sẽ xóa sách giấy khỏi kho cục bộ và Drive, đồng thời xóa bản ghi ebook khỏi JSON và tệp EPUB trong folder. Không thể hoàn tác.'
                  : 'Thao tác này sẽ xóa bản ghi ebook khỏi JSON và tệp EPUB trong folder. Không thể hoàn tác.'}
              </p>
              <button
                type="button"
                disabled={isDeletingEbook || !canDeleteSourceFile}
                onClick={() => void handleConfirmEbookDelete()}
                className="min-h-11 w-full rounded-xl bg-rose-600 px-3 text-left text-xs font-bold text-white disabled:opacity-50"
              >
                {isDeletingEbook
                  ? 'Đang xóa…'
                  : pairedPaper
                    ? 'Xóa sách ghép khỏi Drive, JSON và folder'
                    : 'Xóa ebook khỏi JSON và folder'}
              </button>
              {!canDeleteSourceFile && (
                <p className="text-[10px] text-amber-700">
                  Không thể xóa tệp EPUB ở thiết bị này hoặc tệp không còn trong folder. Không xóa metadata hay sách giấy để tránh xóa dở sách ghép.
                </p>
              )}
              <button
                type="button"
                disabled={isDeletingEbook}
                onClick={() => setDeleteEbookId(null)}
                className="min-h-10 w-full rounded-xl bg-slate-100 text-xs font-bold text-slate-700 disabled:opacity-50"
              >
                Hủy
              </button>
            </section>
          </div>
        );
      })()}

      {/* Modal 1: Thêm/Sửa Sách */}
      <Suspense fallback={null}>
      {isAddEditModalOpen && <AddEditBookModal
        isOpen={isAddEditModalOpen}
        onClose={() => {
          setIsAddEditModalOpen(false);
          setEditingBook(null);
          setEditingEbookId(null);
          setAddBookTarget('paper');
        }}
        onSave={handleSaveLibraryRecord}
        initialBook={editingBook}
        ebookFilePaths={editingBook
          ? (ebookBooks.find((ebook) => ebook.id === editingBook.id)
            ? [`${loadLocalEbookSelection().folderName}/${ebookBooks.find((ebook) => ebook.id === editingBook.id)?.filePath || ''}`]
            : ebookFilePathsByBookId[editingBook.id] || [])
          : []}
        ebookFormats={editingBook
          ? (() => {
              const matched = ebookBooks.find((ebook) => ebook.id === editingBook.id);
              if (matched?.format) return [matched.format];
              const paths = ebookFilePathsByBookId[editingBook.id] || [];
              return paths.map((p) => (p.toLowerCase().endsWith('.pdf') ? 'pdf' : 'epub'));
            })()
          : []}
        hasPaper={editingBook
          ? !ebookBooks.some((ebook) => ebook.id === editingBook.id) ||
            Boolean(
              ebookBooks.find((ebook) => ebook.id === editingBook.id)?.pairedBookId &&
              books.some((book) =>
                book.id === ebookBooks.find((ebook) => ebook.id === editingBook.id)?.pairedBookId,
              ),
            )
          : addBookTarget === 'paper'}
        hasEbook={editingBook
          ? ebookBooks.some((ebook) => ebook.id === editingBook.id) || ebookBookIds.includes(editingBook.id)
          : addBookTarget === 'ebook'}
        onOpenEbook={(filePath) => {
          if (!editingBook) return;
          const selection = loadLocalEbookSelection();
          const normalizePortable = (value: string) =>
            value.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.?\//, '').normalize('NFC').trim().toLocaleLowerCase();
          const stripRoot = (value: string) => {
            const idx = value.indexOf('/');
            return idx > 0 && idx < value.length - 1 ? value.slice(idx + 1) : value;
          };
          const normalizedFilePath = normalizePortable(filePath);
          const strippedFilePath = stripRoot(normalizedFilePath);
          const ebook =
            ebookBooks.find((item) => item.id === editingBook.id) ||
            ebookBooks.find((item) => item.pairedBookId && item.pairedBookId === editingBook.id) ||
            ebookBooks.find((item) => normalizePortable(`${selection.folderName}/${item.filePath}`) === normalizedFilePath) ||
            ebookBooks.find((item) => normalizePortable(item.filePath) === strippedFilePath) ||
            ebookBooks.find((item) => stripRoot(normalizePortable(item.filePath)) === strippedFilePath);
          setReaderFile({
            title: ebook?.title || editingBook.title,
            filePath,
            folderUri: selection.folderUri,
            ebookId: ebook?.id,
            category: editingBook.category,
          });
        }}
        categories={currentCategories}
        books={books}
      />}

      {/* Modal 2: Đồng Bộ & Nhập Xuất Thông Minh */}
      {isSyncModalOpen && <DataSyncModal
        isOpen={isSyncModalOpen}
        onClose={() => setIsSyncModalOpen(false)}
        books={books}
        onImportBooks={handleImportBooks}
        userEmail={currentUser?.email}
        appMode={appMode}
        onSignInGoogle={() => handleSelectMode('online')}
        onSyncDriveNow={syncDriveNow}
        isSyncingDrive={isSyncingDrive}
        spreadsheetInfo={spreadsheetInfo}
        canUnlinkWorkspace={currentUser?.userRole === 'ADMIN'}
        canManageDriveFiles={currentUser?.userRole === 'ADMIN'}
        onSelectSpreadsheet={async (sheet) => {
          if (!sheet) {
            setSpreadsheetInfo(null);
            clearStoredSharedGeminiApiKeys();
            localStorage.removeItem('library_spreadsheet_info_v2');
            localStorage.setItem('unlinked_spreadsheet_explicitly', 'true');
            return;
          }
          
          const token = await getAccessToken();
          if (!token) {
            return;
          }
          setIsSyncingDrive(true);
          try {
            const userEmail = currentUser?.email || '';
            const role: UserRole = await determineCurrentUserRole(token, sheet.id, userEmail).catch(() => 'VIEWER');

            log.info('[SelectSheet] Đang lưu vào localStorage:', sheet.id, sheet.name);
            setSpreadsheetInfo(sheet);
            localStorage.setItem('library_spreadsheet_info_v2', JSON.stringify(sheet));
            localStorage.removeItem('unlinked_spreadsheet_explicitly');

            // Gắn nhãn com.khosach.app lên Google Drive
            tagSpreadsheetAsAppCreated(token, sheet.id).catch(() => {});

            setCurrentUser((prev) => (prev ? { ...prev, userRole: role } : null));
            await syncWithGoogleDrive(books);

            const roleLabel = role === 'ADMIN' ? 'Quản trị viên' : role === 'EDITOR' ? 'Quyền Chỉnh sửa' : 'Quyền Xem';
            showToast(`✨ Đã tự động liên kết với "${sheet.name}" (${roleLabel})`, 'success');

            // Tự động phát hành relay cho toàn bộ thành viên trong file vừa liên kết
            if (currentUser?.email) {
              fetchFamilyMembers(token, sheet.id)
                .then((members) => {
                  if (members && members.length > 0) {
                    publishAssignedFilesForMembers(
                      members,
                      sheet.id,
                      sheet.name || 'Kho Sách',
                      currentUser.email
                    ).catch(() => {});
                  }
                })
                .catch(() => {});
            }
          } catch (err: any) {
            showToast(`Lỗi liên kết: ${err.message || String(err)}`, 'error');
          } finally {
            setIsSyncingDrive(false);
          }
        }}
        onUnlinkWorkspace={async () => {
          if (currentUser?.userRole !== 'ADMIN' || !currentUser.email || !spreadsheetInfo?.id) {
            throw new Error('Chỉ Admin của Workspace mới có thể hủy liên kết.');
          }
          const token = await getAccessToken();
          if (!token) throw new Error('Phiên đăng nhập Google đã hết hạn.');
          const unlinkResult = await unlinkWorkspace(token, spreadsheetInfo.id, currentUser.email);
          saveAllLocalBooks([]);
          setBooks([]);
          setSpreadsheetInfo(null);
          clearStoredSharedGeminiApiKeys();
          localStorage.removeItem('library_spreadsheet_info_v2');
          localStorage.removeItem('last_drive_sync_time');
          removeKnownSpreadsheet(spreadsheetInfo.id);
          if (unlinkResult.failedRevocations.length > 0) {
            showToast(`Đã hủy liên kết, nhưng chưa thu hồi được quyền Drive của: ${unlinkResult.failedRevocations.join(', ')}. Trạng thái Workspace đã được cập nhật.`, 'warning');
          } else {
            showToast('Đã hủy liên kết Workspace và thu hồi quyền của các thành viên.', 'success');
          }
        }}
        onCreateSpreadsheet={async (customTitle) => {
          let token = await getAccessToken();
          if (!token) {
            const res = await googleSignIn();
            token = res?.accessToken || '';
          }
          if (!token) throw new Error('Chưa đăng nhập tài khoản Google.');

          const creatorEmail = currentUser?.email || '';

          try {
            const newSheet = await createNewLibrarySpreadsheet(token, creatorEmail, customTitle);
            tagSpreadsheetAsAppCreated(token, newSheet.id).catch(() => {});
            setSpreadsheetInfo(newSheet);
            try {
              localStorage.setItem('library_spreadsheet_info_v2', JSON.stringify(newSheet));
              localStorage.removeItem('unlinked_spreadsheet_explicitly');
              await updateSheetConfigStatus(token, newSheet.id, 'active', creatorEmail, newSheet.name);
            } catch {}
            setCurrentUser((prev) => (prev ? { ...prev, userRole: 'ADMIN' } : null));
            showToast(`Đã tạo và liên kết Google Sheet mới: "${newSheet.name}"`, 'success');
            await syncWithGoogleDrive(books);

            // Tự động phát hành relay cho toàn bộ thành viên
            if (creatorEmail) {
              fetchFamilyMembers(token, newSheet.id)
                .then((members) => {
                  if (members && members.length > 0) {
                    publishAssignedFilesForMembers(members, newSheet.id, newSheet.name, creatorEmail).catch(() => {});
                  }
                })
                .catch(() => {});
            }
            return newSheet;
          } catch (err: any) {
            log.warn('[onCreateSpreadsheet] Lỗi tạo file, tiến hành tự động làm mới phiên Google Sign-In:', err);
            // Nếu token đã hết hạn hoặc không hợp lệ, tự động gọi đăng nhập làm mới ngầm/popup và thử lại ngay lập tức
            const retryAuth = await googleSignIn().catch(() => null);
            if (retryAuth && retryAuth.accessToken) {
              const freshToken = retryAuth.accessToken;
              const freshEmail = retryAuth.authUser?.email || creatorEmail;
              const newSheet = await createNewLibrarySpreadsheet(freshToken, freshEmail, customTitle);
              tagSpreadsheetAsAppCreated(freshToken, newSheet.id).catch(() => {});
              setSpreadsheetInfo(newSheet);
              try {
                localStorage.setItem('library_spreadsheet_info_v2', JSON.stringify(newSheet));
                localStorage.removeItem('unlinked_spreadsheet_explicitly');
                await updateSheetConfigStatus(freshToken, newSheet.id, 'active', freshEmail);
              } catch {}
              showToast(`Đã tạo và liên kết Google Sheet mới: "${newSheet.name}"`, 'success');
              await syncWithGoogleDrive(books);
              return newSheet;
            }
            throw err;
          }
        }}
      />}

      {/* Modal 3: Cài Đặt Hệ Thống */}
      {isSettingsModalOpen && <SettingsModal
        isOpen={isSettingsModalOpen}
        onClose={() => {
          setIsSettingsModalOpen(false);
          setSettingsInitialExpandKey(false);
        }}
        initialExpandKeySection={settingsInitialExpandKey}
        settings={settings}
        onSaveSettings={handleSaveSettings}
        onCheckUpdates={!IS_BUILD_AAB ? handleManualCheckUpdates : undefined}
        books={books}
        ebookBooks={ebookBooks}
        onDisconnectEbookLibrary={handleDisconnectEbookLibrary}
        isLibraryScanning={isScanningEbooks}
        onRefreshEbookLibrary={refreshEbookLibrary}
        onBatchUpdateBooks={handleBatchUpdateBooks}
        onFinalizeEbookWriteback={(bookIds, onProgress, preserveCoverIds) =>
          writeBackCompletedEbookIds(bookIds, onProgress, [], preserveCoverIds)}
        onSyncDriveNow={syncDriveNow}
        onBatchStateChange={(active) => {
          isBatchTaskActiveRef.current = active;
        }}
        onBatchDeleteBooks={handleBatchDeleteBooks}
        onClearLocalBooksOnly={handleClearLocalBooksOnly}
        isAutoNormalizing={isAutoNormalizing}
        appMode={appMode}
        onOpenFamilyShare={() => setIsFamilyShareModalOpen(true)}
        currentUser={currentUser}
        onGoogleSignIn={() => handleSelectMode('online')}
        onGoogleLogout={handleGoogleLogout}
        spreadsheetInfo={spreadsheetInfo}
      />}

      {/* Modal 5: Chia Sẻ Tủ Sách Gia Đình */}
      {isFamilyShareModalOpen && <FamilyShareModal
        isOpen={isFamilyShareModalOpen}
        onClose={() => setIsFamilyShareModalOpen(false)}
        spreadsheetInfo={spreadsheetInfo}
        currentUser={currentUser}
      />}

      {/* SplashScreen khi khởi động ứng dụng */}
      {showSplash && (
        <SplashScreen onFinished={() => setShowSplash(false)} minDurationMs={800} />
      )}

      {/* Modal 7: Auto Update (Chỉ khả dụng ở bản APK) */}
      {!IS_BUILD_AAB && isUpdateModalOpen && (
        <AppUpdateModal
          isOpen={isUpdateModalOpen}
          currentVersion={CURRENT_APP_VERSION}
          updateInfo={updateInfo}
          onClose={closeUpdateModal}
        />
      )}
      {readerFile && (() => {
        const activeEbook = readerFile.ebookId
          ? ebookBooks.find((item) => item.id === readerFile.ebookId)
          : undefined;
        return (
          <ReaderView
            title={readerFile.title}
            filePath={readerFile.filePath}
            relativePath={activeEbook?.filePath}
            folderUri={readerFile.folderUri}
            bookId={readerFile.ebookId}
            initialBookProgress={activeEbook}
            initialBookmarks={activeEbook?.bookmarks}
            category={readerFile.category}
            onClose={() => {
              void flushPendingReaderProgressSave(undefined, { immediateCloud: true });
              void flushPendingLibraryJsonProgressSync(readerFile.folderUri);
              void flushPendingFirestoreProgressSync();
              void flushPendingFirestoreStateSync();
              setReaderFile(null);
              const pendingWritebackIds = getEbookWritebackCandidateIds(ebookBooksRef.current);
              if (pendingWritebackIds.length > 0) {
                void writeBackCompletedEbookIds(pendingWritebackIds);
              }
            }}
            onReaderOpened={handleReaderOpened}
            onAudioBookStatusChanged={handleAudioBookStatusChanged}
            onEbookCompleted={handleEbookCompleted}
            onBookmarksChanged={handleBookmarksChanged}
            onReaderPrefsChanged={handleReaderPrefsChanged}
            onTtsPrefsChanged={handleTtsPrefsChanged}
          />
        );
      })()}
      </Suspense>
    </div>
  );
}
