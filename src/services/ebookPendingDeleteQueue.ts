export interface PendingEbookDeleteItem {
  filePath: string;
  normalizedPath: string;
  enqueuedAt: number;
  attempts: number;
  lastAttemptAt?: number;
  lastError?: string;
}

export interface PendingEbookDeleteStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const PENDING_EBOOK_DELETE_QUEUE_KEY = 'khosach_pending_ebook_deletes_v1';

export function normalizeDeleteQueuePath(filePath: string): string {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim()
    .toLocaleLowerCase();
}

export function normalizeFolderQueueKey(folderUri: string): string {
  return String(folderUri || '').trim() || '__default__';
}

function getDefaultStorage(): PendingEbookDeleteStorage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // ignore storage access errors
  }
  return null;
}

function readAllQueues(
  storage: PendingEbookDeleteStorage | null,
): Record<string, PendingEbookDeleteItem[]> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(PENDING_EBOOK_DELETE_QUEUE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, PendingEbookDeleteItem[]> = {};
    for (const [folderKey, value] of Object.entries(parsed)) {
      if (!Array.isArray(value)) continue;
      const items: PendingEbookDeleteItem[] = [];
      const seen = new Set<string>();
      for (const entry of value) {
        if (!entry || typeof entry !== 'object') continue;
        const candidate = entry as Partial<PendingEbookDeleteItem>;
        const filePath = typeof candidate.filePath === 'string' ? candidate.filePath.trim() : '';
        const normalizedPath = normalizeDeleteQueuePath(candidate.normalizedPath || filePath);
        if (!filePath || !normalizedPath || seen.has(normalizedPath)) continue;
        seen.add(normalizedPath);
        items.push({
          filePath,
          normalizedPath,
          enqueuedAt:
            typeof candidate.enqueuedAt === 'number' && Number.isFinite(candidate.enqueuedAt)
              ? candidate.enqueuedAt
              : Date.now(),
          attempts:
            typeof candidate.attempts === 'number' && Number.isFinite(candidate.attempts) && candidate.attempts >= 0
              ? Math.floor(candidate.attempts)
              : 0,
          ...(typeof candidate.lastAttemptAt === 'number' && Number.isFinite(candidate.lastAttemptAt)
            ? { lastAttemptAt: candidate.lastAttemptAt }
            : {}),
          ...(typeof candidate.lastError === 'string' && candidate.lastError.trim()
            ? { lastError: candidate.lastError.trim() }
            : {}),
        });
      }
      if (items.length > 0) {
        result[folderKey] = items;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeAllQueues(
  storage: PendingEbookDeleteStorage | null,
  queues: Record<string, PendingEbookDeleteItem[]>,
): void {
  if (!storage) return;
  try {
    storage.setItem(PENDING_EBOOK_DELETE_QUEUE_KEY, JSON.stringify(queues));
  } catch {
    // ignore quota / storage write failures
  }
}

export function loadPendingEbookDeletes(
  folderUri: string,
  storage: PendingEbookDeleteStorage | null = getDefaultStorage(),
): PendingEbookDeleteItem[] {
  const queues = readAllQueues(storage);
  return queues[normalizeFolderQueueKey(folderUri)] || [];
}

export function enqueuePendingEbookDeletes(
  folderUri: string,
  relativePaths: string[],
  storage: PendingEbookDeleteStorage | null = getDefaultStorage(),
  now = Date.now(),
): PendingEbookDeleteItem[] {
  const folderKey = normalizeFolderQueueKey(folderUri);
  const queues = readAllQueues(storage);
  const existing = queues[folderKey] ? [...queues[folderKey]] : [];
  const byNorm = new Map(existing.map((item) => [item.normalizedPath, item]));

  for (const rawPath of relativePaths) {
    const filePath = String(rawPath || '').trim();
    const normalizedPath = normalizeDeleteQueuePath(filePath);
    if (!filePath || !normalizedPath) continue;
    const prev = byNorm.get(normalizedPath);
    if (prev) {
      byNorm.set(normalizedPath, {
        ...prev,
        filePath,
      });
    } else {
      byNorm.set(normalizedPath, {
        filePath,
        normalizedPath,
        enqueuedAt: now,
        attempts: 0,
      });
    }
  }

  const next = Array.from(byNorm.values());
  if (next.length > 0) {
    queues[folderKey] = next;
  } else {
    delete queues[folderKey];
  }
  writeAllQueues(storage, queues);
  return next;
}

export function markPendingEbookDeletesFailed(
  folderUri: string,
  failures: Array<{ relativePath: string; error: string }>,
  storage: PendingEbookDeleteStorage | null = getDefaultStorage(),
  now = Date.now(),
): PendingEbookDeleteItem[] {
  if (failures.length === 0) return loadPendingEbookDeletes(folderUri, storage);
  const folderKey = normalizeFolderQueueKey(folderUri);
  const queues = readAllQueues(storage);
  const existing = queues[folderKey] ? [...queues[folderKey]] : [];
  const byNorm = new Map(existing.map((item) => [item.normalizedPath, item]));

  for (const failure of failures) {
    const filePath = String(failure.relativePath || '').trim();
    const normalizedPath = normalizeDeleteQueuePath(filePath);
    if (!filePath || !normalizedPath) continue;
    const prev = byNorm.get(normalizedPath);
    byNorm.set(normalizedPath, {
      filePath: prev?.filePath || filePath,
      normalizedPath,
      enqueuedAt: prev?.enqueuedAt ?? now,
      attempts: (prev?.attempts ?? 0) + 1,
      lastAttemptAt: now,
      lastError: failure.error || 'Chưa xóa được tệp ebook.',
    });
  }

  const next = Array.from(byNorm.values());
  if (next.length > 0) {
    queues[folderKey] = next;
  } else {
    delete queues[folderKey];
  }
  writeAllQueues(storage, queues);
  return next;
}

export function dequeuePendingEbookDeletes(
  folderUri: string,
  deletedPaths: string[],
  storage: PendingEbookDeleteStorage | null = getDefaultStorage(),
): PendingEbookDeleteItem[] {
  if (deletedPaths.length === 0) return loadPendingEbookDeletes(folderUri, storage);
  const folderKey = normalizeFolderQueueKey(folderUri);
  const queues = readAllQueues(storage);
  const existing = queues[folderKey];
  if (!existing || existing.length === 0) return [];

  const removed = new Set(deletedPaths.map(normalizeDeleteQueuePath).filter(Boolean));
  const next = existing.filter((item) => !removed.has(item.normalizedPath));
  if (next.length > 0) {
    queues[folderKey] = next;
  } else {
    delete queues[folderKey];
  }
  writeAllQueues(storage, queues);
  return next;
}

export function canStartDeleteDuringBatchState(state: {
  isBatchTaskActive: boolean;
  activeDeleteTasksCount: number;
  isPaperAutoNormalizeRunning: boolean;
  isEbookAutoNormalizeRunning: boolean;
}): boolean {
  if (!state.isBatchTaskActive) return true;
  if (state.activeDeleteTasksCount > 0) return true;
  return state.isPaperAutoNormalizeRunning || state.isEbookAutoNormalizeRunning;
}

export function shouldKeepBatchLockAfterDeleteFinishes(state: {
  activeDeleteTasksCount: number;
  isPaperAutoNormalizeRunning: boolean;
  isEbookAutoNormalizeRunning: boolean;
}): boolean {
  if (state.activeDeleteTasksCount > 0) return true;
  return state.isPaperAutoNormalizeRunning || state.isEbookAutoNormalizeRunning;
}
