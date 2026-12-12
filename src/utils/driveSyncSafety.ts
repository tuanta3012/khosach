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
