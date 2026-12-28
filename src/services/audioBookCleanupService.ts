import type { EbookRecord } from '../types';
import { sanitizeAudioBookFolderName } from './audioBookStorage';
import { log } from '../utils/logger';

export const AUDIOBOOK_CLEANUP_DELAY_DAYS = 7;
export const AUDIOBOOK_CLEANUP_DELAY_MS = AUDIOBOOK_CLEANUP_DELAY_DAYS * 24 * 60 * 60 * 1000;

export function getAudioBookCleanupDueAt(book: EbookRecord): number | null {
  if (!book.isCompleted) return null;
  if (
    typeof book.audioBookCleanupScheduledAt === 'number' &&
    Number.isFinite(book.audioBookCleanupScheduledAt) &&
    book.audioBookCleanupScheduledAt > 0
  ) {
    return book.audioBookCleanupScheduledAt;
  }
  if (
    typeof book.completedAt === 'number' &&
    Number.isFinite(book.completedAt) &&
    book.completedAt > 0
  ) {
    return book.completedAt + AUDIOBOOK_CLEANUP_DELAY_MS;
  }
  return null;
}

export function getAudioBookCleanupDaysRemaining(
  book: EbookRecord,
  now = Date.now(),
): number | null {
  if (!book.isCompleted || book.hasAudioBook !== true) return null;
  const dueAt = getAudioBookCleanupDueAt(book);
  if (dueAt === null) return null;
  if (now >= dueAt) return 0;
  return Math.max(1, Math.ceil((dueAt - now) / (24 * 60 * 60 * 1000)));
}

export function enqueueCompletedAudioBookCleanups(
  books: readonly EbookRecord[],
  now = Date.now(),
): { books: EbookRecord[]; changed: boolean } {
  let changed = false;
  const nextBooks = books.map((book) => {
    if (!book.isCompleted || book.hasAudioBook !== true) {
      return book;
    }
    const baseCompletedAt =
      typeof book.completedAt === 'number' &&
      Number.isFinite(book.completedAt) &&
      book.completedAt > 0
        ? book.completedAt
        : now;
    const expectedSchedule =
      typeof book.audioBookCleanupScheduledAt === 'number' &&
      Number.isFinite(book.audioBookCleanupScheduledAt) &&
      book.audioBookCleanupScheduledAt > 0
        ? book.audioBookCleanupScheduledAt
        : baseCompletedAt + AUDIOBOOK_CLEANUP_DELAY_MS;

    if (
      book.audioBookCleanupScheduledAt === expectedSchedule &&
      book.audioBookCleanedAt === undefined
    ) {
      return book;
    }
    changed = true;
    return {
      ...book,
      completedAt: baseCompletedAt,
      audioBookCleanupScheduledAt: expectedSchedule,
      audioBookCleanedAt: undefined,
    };
  });

  return { books: nextBooks, changed };
}

export interface ProcessDueAudioBookCleanupsDeps {
  resolvePackage?: (
    folderUri: string | undefined,
    target: {
      bookId: string;
      bookTitle: string;
      filePath: string;
      expectedBookDir: string;
    },
  ) => Promise<{ bookDir: string; hasPackage: boolean; isComplete?: boolean }>;
  deletePackage?: (folderUri: string | undefined, bookDir: string) => Promise<void>;
  deleteCachedManifest?: (folderUri: string | undefined, bookDir: string) => void;
  deleteTtsCache?: (bookIds: string[]) => Promise<void>;
}

export interface ProcessDueAudioBookCleanupsResult {
  books: EbookRecord[];
  cleanedBooks: EbookRecord[];
  cleanedCompleteBooks: EbookRecord[];
  cleanedPartialBooks: EbookRecord[];
  failedBooks: Array<{ book: EbookRecord; error: string }>;
  changed: boolean;
}

export async function processDueAudioBookCleanups(
  params: {
    books: readonly EbookRecord[];
    folderUri?: string;
    activeBookId?: string;
    now?: number;
  } & ProcessDueAudioBookCleanupsDeps,
): Promise<ProcessDueAudioBookCleanupsResult> {
  const now = params.now ?? Date.now();
  const eligibleBooks = params.books.filter(
    (book) => book.isCompleted === true && !(params.activeBookId && book.id === params.activeBookId),
  );

  // Only load heavy AudioBook / TTS modules when there are completed books to inspect or clean.
  const audioBookServiceModule =
    eligibleBooks.length > 0 && (!params.deletePackage || !params.deleteCachedManifest || !params.resolvePackage)
      ? await import('./audioBookService')
      : null;

  const deletePackage =
    params.deletePackage ??
    (async (folderUri: string | undefined, bookDir: string) => {
      const mod = audioBookServiceModule ?? (await import('./audioBookService'));
      await mod.deleteAudioBookPackageData(folderUri, bookDir);
    });
  const deleteCachedManifest =
    params.deleteCachedManifest ??
    ((folderUri: string | undefined, bookDir: string) => {
      audioBookServiceModule?.deleteCachedAudioBookManifest(folderUri, bookDir);
    });
  const deleteTtsCache =
    params.deleteTtsCache ??
    (async (ids: string[]) => {
      const { deleteReaderTtsCacheForBooks } = await import('./readerTtsService');
      await deleteReaderTtsCacheForBooks(ids);
    });

  // Batch-scan local AudioBook packages once when using default storage so we catch
  // complete, partial-from-mid-book, and incomplete/interrupted packages without N+1 SAF scans.
  const scannedMatches =
    !params.resolvePackage && eligibleBooks.length > 0 && audioBookServiceModule
      ? await audioBookServiceModule.scanAudioBookPackageMatches(
          params.folderUri,
          eligibleBooks.map((book) => ({
            bookId: book.id,
            bookTitle: book.title,
            filePath: book.filePath,
            expectedBookDir: sanitizeAudioBookFolderName(book.title, book.id),
          })),
        )
      : null;

  const resolvePackage =
    params.resolvePackage ??
    (async (_folderUri, target) => {
      const matched = scannedMatches?.get(target.bookId);
      if (matched) {
        return {
          bookDir: matched.bookDir,
          hasPackage: matched.hasPackage,
          isComplete: matched.isComplete,
        };
      }
      return {
        bookDir: target.expectedBookDir,
        hasPackage: false,
        isComplete: false,
      };
    });

  const cleanedBooks: EbookRecord[] = [];
  const cleanedCompleteBooks: EbookRecord[] = [];
  const cleanedPartialBooks: EbookRecord[] = [];
  const failedBooks: Array<{ book: EbookRecord; error: string }> = [];
  let changed = false;
  const nextBooks: EbookRecord[] = [];

  for (const book of params.books) {
    if (book.isCompleted !== true || (params.activeBookId && book.id === params.activeBookId)) {
      nextBooks.push(book);
      continue;
    }

    const dueAt = getAudioBookCleanupDueAt(book);
    const hasCompleteMetadataCandidate =
      book.hasAudioBook === true ||
      (typeof book.audioBookCleanupScheduledAt === 'number' && !book.audioBookCleanedAt);
    const isCompleteDue = hasCompleteMetadataCandidate && dueAt !== null && now >= dueAt;

    // Skip completed books whose complete AudioBook is still inside its 7-day grace window
    // unless a custom resolvePackage wasn't needed and our batch scan detected a partial/incomplete package.
    const batchMatch = scannedMatches?.get(book.id);
    const hasImmediatePartialFromScan = Boolean(batchMatch?.hasPackage && batchMatch.isComplete === false);
    const hasUndetectedLocalPackageCheck =
      Boolean(params.resolvePackage)
        ? hasCompleteMetadataCandidate || !book.audioBookCleanedAt
        : Boolean(batchMatch?.hasPackage) || isCompleteDue;

    if (!isCompleteDue && !hasImmediatePartialFromScan && !hasUndetectedLocalPackageCheck) {
      nextBooks.push(book);
      continue;
    }

    const expectedBookDir = sanitizeAudioBookFolderName(book.title, book.id);
    try {
      const resolved = await resolvePackage(params.folderUri, {
        bookId: book.id,
        bookTitle: book.title,
        filePath: book.filePath,
        expectedBookDir,
      });

      const isPartialOrIncompletePackage =
        resolved.hasPackage && resolved.isComplete === false;
      const isCompletePackage =
        resolved.hasPackage && resolved.isComplete !== false;

      if (isPartialOrIncompletePackage) {
        // Partial (from middle of book) and incomplete/interrupted downloads are cleaned immediately on completion.
        await deletePackage(params.folderUri, resolved.bookDir);
        deleteCachedManifest(params.folderUri, resolved.bookDir);
        if (resolved.bookDir !== expectedBookDir) {
          deleteCachedManifest(params.folderUri, expectedBookDir);
        }
        await deleteTtsCache([book.id]).catch(() => undefined);

        const updated: EbookRecord = {
          ...book,
          hasAudioBook: false,
          audioBookCleanupScheduledAt: undefined,
          audioBookCleanedAt: now,
          lastAudioChunkIndex: undefined,
          lastAudioTimeSec: undefined,
          lastAudioDurationSec: undefined,
        };
        nextBooks.push(updated);
        cleanedBooks.push(updated);
        cleanedPartialBooks.push(updated);
        changed = true;
        log.info('[AudioBookCleanup] Đã tự động dọn AudioBook dang dở/một phần ngay khi sách hoàn thành (giữ EPUB):', {
          bookId: book.id,
          title: book.title,
          bookDir: resolved.bookDir,
          completedAt: book.completedAt,
        });
        continue;
      }

      if (isCompletePackage) {
        if (dueAt !== null && now >= dueAt) {
          await deletePackage(params.folderUri, resolved.bookDir);
          deleteCachedManifest(params.folderUri, resolved.bookDir);
          if (resolved.bookDir !== expectedBookDir) {
            deleteCachedManifest(params.folderUri, expectedBookDir);
          }
          await deleteTtsCache([book.id]).catch(() => undefined);

          const updated: EbookRecord = {
            ...book,
            hasAudioBook: false,
            audioBookCleanupScheduledAt: undefined,
            audioBookCleanedAt: now,
            lastAudioChunkIndex: undefined,
            lastAudioTimeSec: undefined,
            lastAudioDurationSec: undefined,
          };
          nextBooks.push(updated);
          cleanedBooks.push(updated);
          cleanedCompleteBooks.push(updated);
          changed = true;
          log.info('[AudioBookCleanup] Đã tự động dọn AudioBook hoàn chỉnh sau 7 ngày hoàn thành (giữ EPUB):', {
            bookId: book.id,
            title: book.title,
            bookDir: resolved.bookDir,
            completedAt: book.completedAt,
            dueAt,
          });
        } else if (book.hasAudioBook !== true || !book.audioBookCleanupScheduledAt) {
          // Ensure a complete package discovered on disk is properly marked & scheduled for cleanup.
          const baseCompletedAt =
            typeof book.completedAt === 'number' &&
            Number.isFinite(book.completedAt) &&
            book.completedAt > 0
              ? book.completedAt
              : now;
          const scheduledAt =
            typeof book.audioBookCleanupScheduledAt === 'number' &&
            Number.isFinite(book.audioBookCleanupScheduledAt) &&
            book.audioBookCleanupScheduledAt > 0
              ? book.audioBookCleanupScheduledAt
              : baseCompletedAt + AUDIOBOOK_CLEANUP_DELAY_MS;
          const updated: EbookRecord = {
            ...book,
            hasAudioBook: true,
            completedAt: baseCompletedAt,
            audioBookCleanupScheduledAt: scheduledAt,
            audioBookCleanedAt: undefined,
          };
          nextBooks.push(updated);
          changed = true;
        } else {
          nextBooks.push(book);
        }
        continue;
      }

      if (isCompleteDue) {
        if (book.hasAudioBook === true) {
          await deletePackage(params.folderUri, expectedBookDir).catch(() => undefined);
          deleteCachedManifest(params.folderUri, expectedBookDir);
        }
        await deleteTtsCache([book.id]).catch(() => undefined);

        const updated: EbookRecord = {
          ...book,
          hasAudioBook: false,
          audioBookCleanupScheduledAt: undefined,
          audioBookCleanedAt: now,
          lastAudioChunkIndex: undefined,
          lastAudioTimeSec: undefined,
          lastAudioDurationSec: undefined,
        };
        nextBooks.push(updated);
        cleanedBooks.push(updated);
        cleanedCompleteBooks.push(updated);
        changed = true;
        log.info('[AudioBookCleanup] Đã tự động dọn AudioBook đến hạn (giữ EPUB):', {
          bookId: book.id,
          title: book.title,
          bookDir: expectedBookDir,
          completedAt: book.completedAt,
          dueAt,
        });
      } else {
        nextBooks.push(book);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failedBooks.push({ book, error: message });
      nextBooks.push(book);
      log.warn('[AudioBookCleanup] Chưa thể dọn AudioBook; sẽ thử lại sau:', {
        bookId: book.id,
        title: book.title,
        error: message,
      });
    }
  }

  return {
    books: nextBooks,
    cleanedBooks,
    cleanedCompleteBooks,
    cleanedPartialBooks,
    failedBooks,
    changed,
  };
}
