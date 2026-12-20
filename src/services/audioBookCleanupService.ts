import type { EbookRecord } from '../types';
import { sanitizeAudioBookFolderName } from './audioBookStorage';
import {
  deleteAudioBookPackageData,
  deleteCachedAudioBookManifest,
  resolveAudioBookPackage,
} from './audioBookService';
import { deleteReaderTtsCacheForBooks } from './readerTtsService';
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
  ) => Promise<{ bookDir: string; hasPackage: boolean }>;
  deletePackage?: (folderUri: string | undefined, bookDir: string) => Promise<void>;
  deleteCachedManifest?: (folderUri: string | undefined, bookDir: string) => void;
  deleteTtsCache?: (bookIds: string[]) => Promise<void>;
}

export interface ProcessDueAudioBookCleanupsResult {
  books: EbookRecord[];
  cleanedBooks: EbookRecord[];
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
  const resolvePackage =
    params.resolvePackage ??
    (async (folderUri, target) => {
      const inspection = await resolveAudioBookPackage(folderUri, target, undefined, false);
      return {
        bookDir: inspection.manifest ? inspection.bookDir : target.expectedBookDir,
        hasPackage: Boolean(inspection.manifest),
      };
    });
  const deletePackage = params.deletePackage ?? deleteAudioBookPackageData;
  const deleteCachedManifest = params.deleteCachedManifest ?? deleteCachedAudioBookManifest;
  const deleteTtsCache =
    params.deleteTtsCache ??
    (async (ids: string[]) => {
      await deleteReaderTtsCacheForBooks(ids);
    });

  const cleanedBooks: EbookRecord[] = [];
  const failedBooks: Array<{ book: EbookRecord; error: string }> = [];
  let changed = false;
  const nextBooks: EbookRecord[] = [];

  for (const book of params.books) {
    const dueAt = getAudioBookCleanupDueAt(book);
    const hasPendingCleanup =
      book.isCompleted === true &&
      dueAt !== null &&
      now >= dueAt &&
      (book.hasAudioBook === true ||
        (typeof book.audioBookCleanupScheduledAt === 'number' && !book.audioBookCleanedAt));

    if (!hasPendingCleanup || (params.activeBookId && book.id === params.activeBookId)) {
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

      if (resolved.hasPackage) {
        await deletePackage(params.folderUri, resolved.bookDir);
        deleteCachedManifest(params.folderUri, resolved.bookDir);
        if (resolved.bookDir !== expectedBookDir) {
          deleteCachedManifest(params.folderUri, expectedBookDir);
        }
      } else if (book.hasAudioBook === true) {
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
      changed = true;
      log.info('[AudioBookCleanup] Đã tự động dọn AudioBook sau 7 ngày hoàn thành (giữ EPUB):', {
        bookId: book.id,
        title: book.title,
        bookDir: resolved.bookDir,
        completedAt: book.completedAt,
        dueAt,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failedBooks.push({ book, error: message });
      nextBooks.push(book);
      log.warn('[AudioBookCleanup] Chưa thể dọn AudioBook đến hạn; sẽ thử lại sau:', {
        bookId: book.id,
        title: book.title,
        error: message,
      });
    }
  }

  return { books: nextBooks, cleanedBooks, failedBooks, changed };
}
