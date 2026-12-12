import type { BookMutation } from './localBooksStorage';

export function shouldRejectEmptyDriveSnapshot({
  remoteBookCount,
  localBookCount,
  previouslySynced,
  pendingMutations,
  restoreRequired,
}: {
  remoteBookCount: number;
  localBookCount: number;
  previouslySynced: boolean;
  pendingMutations: readonly Pick<BookMutation, 'type'>[];
  restoreRequired: boolean;
}): boolean {
  if (remoteBookCount !== 0 || !previouslySynced) return false;

  const isExplicitDeleteAll =
    localBookCount === 0 &&
    !restoreRequired &&
    pendingMutations.length > 0 &&
    pendingMutations.every((mutation) => mutation.type === 'DELETE');

  return !isExplicitDeleteAll;
}

export function isExplicitDeletionOfRemoteBooks(
  remoteBookIds: readonly string[],
  pendingMutations: readonly Pick<BookMutation, 'type' | 'bookId'>[],
): boolean {
  if (remoteBookIds.length === 0 || pendingMutations.length === 0) return false;
  if (!pendingMutations.every((mutation) => mutation.type === 'DELETE')) return false;

  const deletedBookIds = new Set(pendingMutations.map((mutation) => mutation.bookId));
  return remoteBookIds.every((bookId) => deletedBookIds.has(bookId));
}
