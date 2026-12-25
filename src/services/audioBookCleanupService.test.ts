import test from 'node:test';
import assert from 'node:assert/strict';
import type { EbookRecord } from '../types';
import {
  AUDIOBOOK_CLEANUP_DELAY_MS,
  enqueueCompletedAudioBookCleanups,
  getAudioBookCleanupDaysRemaining,
  getAudioBookCleanupDueAt,
  processDueAudioBookCleanups,
} from './audioBookCleanupService';

const DAY_MS = 24 * 60 * 60 * 1000;

function makeEbook(overrides: Partial<EbookRecord> = {}): EbookRecord {
  return {
    id: 'eb-1',
    title: 'Tắt đèn',
    author: 'Ngô Tất Tố',
    filePath: 'Van hoc/Tat den.epub',
    format: 'epub',
    fileAvailable: true,
    ...overrides,
  };
}

test('enqueueCompletedAudioBookCleanups queues completed ebooks with AudioBook for 7 days later', () => {
  const completedAt = 1_000_000;
  const activeWithAudio = makeEbook({ id: 'active', isCompleted: false, hasAudioBook: true });
  const doneNoAudio = makeEbook({ id: 'done-no-audio', isCompleted: true, completedAt, hasAudioBook: false });
  const doneWithAudio = makeEbook({ id: 'done-audio', isCompleted: true, completedAt, hasAudioBook: true });
  const alreadyScheduled = makeEbook({
    id: 'scheduled',
    isCompleted: true,
    completedAt,
    hasAudioBook: true,
    audioBookCleanupScheduledAt: completedAt + 3 * DAY_MS,
  });

  const result = enqueueCompletedAudioBookCleanups(
    [activeWithAudio, doneNoAudio, doneWithAudio, alreadyScheduled],
    completedAt + DAY_MS,
  );
  assert.equal(result.changed, true);
  assert.equal(result.books[0].audioBookCleanupScheduledAt, undefined);
  assert.equal(result.books[1].audioBookCleanupScheduledAt, undefined);
  assert.equal(result.books[2].audioBookCleanupScheduledAt, completedAt + AUDIOBOOK_CLEANUP_DELAY_MS);
  assert.equal(result.books[3].audioBookCleanupScheduledAt, completedAt + 3 * DAY_MS);
});

test('getAudioBookCleanupDaysRemaining counts remaining days and clamps overdue to 0', () => {
  const completedAt = 10_000;
  const book = makeEbook({
    isCompleted: true,
    completedAt,
    hasAudioBook: true,
    audioBookCleanupScheduledAt: completedAt + AUDIOBOOK_CLEANUP_DELAY_MS,
  });
  assert.equal(getAudioBookCleanupDueAt(book), completedAt + AUDIOBOOK_CLEANUP_DELAY_MS);
  assert.equal(getAudioBookCleanupDaysRemaining(book, completedAt), 7);
  assert.equal(getAudioBookCleanupDaysRemaining(book, completedAt + 4.2 * DAY_MS), 3);
  assert.equal(getAudioBookCleanupDaysRemaining(book, completedAt + 7 * DAY_MS), 0);
  assert.equal(getAudioBookCleanupDaysRemaining(book, completedAt + 9 * DAY_MS), 0);
  assert.equal(getAudioBookCleanupDaysRemaining({ ...book, hasAudioBook: false }, completedAt), null);
});

test('processDueAudioBookCleanups deletes only due AudioBook packages, keeps EPUB, and skips active/not-due books', async () => {
  const t0 = 1_700_000_000_000;
  const notDue = makeEbook({
    id: 'not-due',
    title: 'Chưa đến hạn',
    isCompleted: true,
    completedAt: t0,
    hasAudioBook: true,
    audioBookCleanupScheduledAt: t0 + AUDIOBOOK_CLEANUP_DELAY_MS,
  });
  const activeNow = makeEbook({
    id: 'active-open',
    title: 'Đang mở',
    isCompleted: true,
    completedAt: t0 - 10 * DAY_MS,
    hasAudioBook: true,
    audioBookCleanupScheduledAt: t0 - 3 * DAY_MS,
  });
  const dueBook = makeEbook({
    id: 'due-book',
    title: 'Đã đến hạn',
    filePath: 'Van hoc/Da den han.epub',
    isCompleted: true,
    completedAt: t0 - 8 * DAY_MS,
    hasAudioBook: true,
    audioBookCleanupScheduledAt: t0 - DAY_MS,
    lastAudioChunkIndex: 12,
    lastAudioTimeSec: 120,
    lastAudioDurationSec: 300,
  });

  const deletedDirs: string[] = [];
  const clearedManifestDirs: string[] = [];
  const clearedTtsIds: string[] = [];

  const result = await processDueAudioBookCleanups({
    books: [notDue, activeNow, dueBook],
    folderUri: 'content://tree/ebooks',
    activeBookId: 'active-open',
    now: t0,
    resolvePackage: async (_uri, target) => ({
      bookDir: target.bookId === 'due-book' ? 'shared_da_den_han_dir' : target.expectedBookDir,
      hasPackage: true,
    }),
    deletePackage: async (_uri, dir) => {
      deletedDirs.push(dir);
    },
    deleteCachedManifest: (_uri, dir) => {
      clearedManifestDirs.push(dir);
    },
    deleteTtsCache: async (ids) => {
      clearedTtsIds.push(...ids);
    },
  });

  assert.equal(result.changed, true);
  assert.equal(result.cleanedBooks.length, 1);
  assert.equal(result.failedBooks.length, 0);
  assert.deepEqual(deletedDirs, ['shared_da_den_han_dir']);
  assert.ok(clearedManifestDirs.includes('shared_da_den_han_dir'));
  assert.deepEqual(clearedTtsIds, ['due-book']);

  assert.equal(result.books[0].hasAudioBook, true);
  assert.equal(result.books[1].hasAudioBook, true);

  const cleaned = result.books[2];
  assert.equal(cleaned.hasAudioBook, false);
  assert.equal(cleaned.audioBookCleanupScheduledAt, undefined);
  assert.equal(cleaned.audioBookCleanedAt, t0);
  assert.equal(cleaned.lastAudioChunkIndex, undefined);
  assert.equal(cleaned.lastAudioTimeSec, undefined);
  assert.equal(cleaned.lastAudioDurationSec, undefined);
  assert.equal(cleaned.isCompleted, true);
  assert.equal(cleaned.filePath, 'Van hoc/Da den han.epub');
  assert.equal(cleaned.fileAvailable, true);
});

test('processDueAudioBookCleanups keeps schedule for retry when deleting fails', async () => {
  const t0 = 1_700_000_000_000;
  const dueBook = makeEbook({
    id: 'failing-book',
    isCompleted: true,
    completedAt: t0 - 8 * DAY_MS,
    hasAudioBook: true,
    audioBookCleanupScheduledAt: t0 - DAY_MS,
  });

  const result = await processDueAudioBookCleanups({
    books: [dueBook],
    folderUri: 'content://tree/ebooks',
    now: t0,
    resolvePackage: async (_uri, target) => ({ bookDir: target.expectedBookDir, hasPackage: true }),
    deletePackage: async () => {
      throw new Error('SAF permission denied');
    },
    deleteCachedManifest: () => undefined,
    deleteTtsCache: async () => undefined,
  });

  assert.equal(result.changed, false);
  assert.equal(result.cleanedBooks.length, 0);
  assert.equal(result.failedBooks.length, 1);
  assert.equal(result.books[0].hasAudioBook, true);
  assert.equal(result.books[0].audioBookCleanupScheduledAt, t0 - DAY_MS);
});

test('processDueAudioBookCleanups immediately cleans partial and incomplete AudioBooks on completed ebooks', async () => {
  const t0 = 1_700_000_000_000;
  const partialMidBook = makeEbook({
    id: 'partial-mid',
    title: 'Đọc dở từ giữa',
    isCompleted: true,
    completedAt: t0,
    hasAudioBook: false,
    lastAudioChunkIndex: 40,
    lastAudioTimeSec: 12,
  });
  const incompleteDownload = makeEbook({
    id: 'incomplete-dl',
    title: 'Tải chưa xong',
    isCompleted: true,
    completedAt: t0,
    hasAudioBook: false,
  });
  const noPackageCompleted = makeEbook({
    id: 'no-audio',
    title: 'Không có audiobook',
    isCompleted: true,
    completedAt: t0,
    hasAudioBook: false,
  });

  const deletedDirs: string[] = [];
  const clearedTtsIds: string[] = [];

  const result = await processDueAudioBookCleanups({
    books: [partialMidBook, incompleteDownload, noPackageCompleted],
    folderUri: 'content://tree/ebooks',
    now: t0,
    resolvePackage: async (_uri, target) => {
      if (target.bookId === 'partial-mid') {
        return { bookDir: 'partial_mid_dir', hasPackage: true, isComplete: false };
      }
      if (target.bookId === 'incomplete-dl') {
        return { bookDir: 'incomplete_dl_dir', hasPackage: true, isComplete: false };
      }
      return { bookDir: target.expectedBookDir, hasPackage: false, isComplete: false };
    },
    deletePackage: async (_uri, dir) => {
      deletedDirs.push(dir);
    },
    deleteCachedManifest: () => undefined,
    deleteTtsCache: async (ids) => {
      clearedTtsIds.push(...ids);
    },
  });

  assert.equal(result.changed, true);
  assert.equal(result.cleanedPartialBooks.length, 2);
  assert.equal(result.cleanedCompleteBooks.length, 0);
  assert.deepEqual(deletedDirs, ['partial_mid_dir', 'incomplete_dl_dir']);
  assert.deepEqual(clearedTtsIds, ['partial-mid', 'incomplete-dl']);

  assert.equal(result.books[0].audioBookCleanedAt, t0);
  assert.equal(result.books[0].lastAudioChunkIndex, undefined);
  assert.equal(result.books[0].isCompleted, true);
  assert.equal(result.books[1].audioBookCleanedAt, t0);
  assert.equal(result.books[1].isCompleted, true);
  assert.equal(result.books[2].audioBookCleanedAt, undefined);
});
