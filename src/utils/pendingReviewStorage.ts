import { log } from './logger';
import { BookSource } from '../types';
import { normalizeTitleWithPublishedVietnameseEvidence } from './titleLanguageNormalization';

export type PendingReviewCollection = 'paper' | 'ebook';

export interface TitleAuthorProposal {
  bookId: string;
  collection?: PendingReviewCollection;
  originalTitle: string;
  proposedTitle: string;
  initialAiTitle?: string;
  titleManuallyEdited?: boolean;
  titleChanged: boolean;
  originalAuthor: string;
  proposedAuthor: string;
  initialAiAuthor?: string;
  authorManuallyEdited?: boolean;
  authorChanged: boolean;
  category: string;
  publisher: string;
  summary?: string;
  cover_url?: string;
  sources: BookSource[];
  selected: boolean;
  isEditing?: boolean;
}

export function mergePendingReviewDrafts(
  latest: TitleAuthorProposal[],
  drafts: readonly TitleAuthorProposal[],
): TitleAuthorProposal[] {
  const draftsById = new Map(drafts.map((proposal) => [proposal.bookId, proposal]));
  return latest.map((proposal) => {
    const draft = draftsById.get(proposal.bookId);
    return draft
      ? {
          ...proposal,
          proposedTitle: draft.titleManuallyEdited
            ? draft.proposedTitle
            : normalizeTitleWithPublishedVietnameseEvidence(
                draft.proposedTitle,
                proposal.originalTitle,
                proposal.sources || [],
              ),
          ...(draft.titleManuallyEdited !== undefined
            ? { titleManuallyEdited: draft.titleManuallyEdited }
            : {}),
          titleChanged: draft.titleChanged,
          proposedAuthor: draft.proposedAuthor,
          authorChanged: draft.authorChanged,
          selected: draft.selected,
          isEditing: draft.isEditing,
        }
      : proposal;
  });
}

export function resolveApprovedProposalTitle(proposal: TitleAuthorProposal): string {
  const proposedTitle = proposal.titleManuallyEdited
    ? proposal.proposedTitle
    : normalizeTitleWithPublishedVietnameseEvidence(
        proposal.proposedTitle,
        proposal.originalTitle,
        proposal.sources || [],
      );
  return proposedTitle.trim() || proposal.originalTitle.trim();
}

const PENDING_REVIEW_STORAGE_KEY = 'pending_ai_title_author_reviews_v1';
export const PENDING_REVIEWS_CHANGED_EVENT = 'pending-ai-reviews-changed';

function dispatchReviewsChanged(count: number): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(PENDING_REVIEWS_CHANGED_EVENT, { detail: { count } })
    );
  }
}

export function loadPendingTitleAuthorProposals(): TitleAuthorProposal[] {
  try {
    const raw = localStorage.getItem(PENDING_REVIEW_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is TitleAuthorProposal =>
          Boolean(item && typeof item === 'object' && typeof item.bookId === 'string' && item.bookId)
      )
      .map((item) => {
        const proposedTitle = typeof item.proposedTitle === 'string'
          ? item.proposedTitle
          : item.originalTitle;
        return {
          ...item,
          proposedTitle: item.titleManuallyEdited
            ? proposedTitle
            : normalizeTitleWithPublishedVietnameseEvidence(
                proposedTitle,
                item.originalTitle,
                item.sources || [],
              ),
        };
      });
  } catch {
    return [];
  }
}

export function loadPendingTitleAuthorProposalsForCollection(
  collection: PendingReviewCollection,
  bookIds: ReadonlySet<string> = new Set(),
): TitleAuthorProposal[] {
  const all = loadPendingTitleAuthorProposals();
  const scopedIds = new Set(
    all.filter((proposal) => proposal.collection === collection).map((proposal) => proposal.bookId),
  );
  return all.filter(
    (proposal) =>
      bookIds.has(proposal.bookId) &&
      (proposal.collection === collection || (!proposal.collection && !scopedIds.has(proposal.bookId))),
  );
}

export function savePendingTitleAuthorProposals(
  proposals: TitleAuthorProposal[]
): TitleAuthorProposal[] {
  const deduped = new Map<string, TitleAuthorProposal>();
  for (const item of proposals) {
    if (!item || !item.bookId) continue;
    deduped.set(`${item.collection || 'legacy'}::${item.bookId}`, {
      ...item,
      proposedTitle: item.titleManuallyEdited
        ? item.proposedTitle
        : normalizeTitleWithPublishedVietnameseEvidence(
            item.proposedTitle,
            item.originalTitle,
            item.sources || [],
          ),
    });
  }
  const cleanList = Array.from(deduped.values());
  try {
    if (cleanList.length > 0) {
      localStorage.setItem(PENDING_REVIEW_STORAGE_KEY, JSON.stringify(cleanList));
    } else {
      localStorage.removeItem(PENDING_REVIEW_STORAGE_KEY);
    }
  } catch (err) {
    log.warn('[PendingReviews] Không thể lưu danh sách chờ duyệt:', err);
  }
  dispatchReviewsChanged(cleanList.length);
  return cleanList;
}

export function upsertPendingTitleAuthorProposals(
  newItems: TitleAuthorProposal[]
): TitleAuthorProposal[] {
  if (!newItems || newItems.length === 0) {
    return loadPendingTitleAuthorProposals();
  }
  const existing = loadPendingTitleAuthorProposals();
  const byId = new Map(
    existing.map((item) => [`${item.collection || 'legacy'}::${item.bookId}`, item]),
  );
  for (const item of newItems) {
    if (!item || !item.bookId) continue;
    const key = `${item.collection || 'legacy'}::${item.bookId}`;
    const legacyKey = `legacy::${item.bookId}`;
    const previousKey = byId.has(key) ? key : item.collection && byId.has(legacyKey) ? legacyKey : null;
    if (!previousKey) {
      byId.set(key, item);
    } else {
      const prev = byId.get(previousKey)!;
      if (previousKey !== key) byId.delete(previousKey);
      byId.set(key, {
        ...prev,
        ...item,
        titleManuallyEdited: item.titleManuallyEdited ?? false,
        cover_url: item.cover_url || prev.cover_url || '',
        selected: prev.selected,
      });
    }
  }
  return savePendingTitleAuthorProposals(Array.from(byId.values()));
}

export function updatePendingProposalCovers(
  coverByBookId: Map<string, string>
): TitleAuthorProposal[] {
  if (!coverByBookId || coverByBookId.size === 0) {
    return loadPendingTitleAuthorProposals();
  }
  const current = loadPendingTitleAuthorProposals();
  let changed = false;
  const updated = current.map((item) => {
    const nextCover = coverByBookId.get(item.bookId);
    if (nextCover && nextCover !== item.cover_url) {
      changed = true;
      return { ...item, cover_url: nextCover };
    }
    return item;
  });
  return changed ? savePendingTitleAuthorProposals(updated) : current;
}

export function removePendingTitleAuthorProposalsByIds(bookIds: string[]): TitleAuthorProposal[] {
  if (!bookIds || bookIds.length === 0) return loadPendingTitleAuthorProposals();
  const removeSet = new Set(bookIds);
  const remaining = loadPendingTitleAuthorProposals().filter((p) => !removeSet.has(p.bookId));
  return savePendingTitleAuthorProposals(remaining);
}

export function removePendingTitleAuthorProposalsForCollection(
  bookIds: string[],
  collection: PendingReviewCollection,
): TitleAuthorProposal[] {
  if (!bookIds || bookIds.length === 0) return loadPendingTitleAuthorProposals();
  const removeSet = new Set(bookIds);
  const remaining = loadPendingTitleAuthorProposals().filter(
    (proposal) =>
      !removeSet.has(proposal.bookId) ||
      (proposal.collection !== undefined && proposal.collection !== collection),
  );
  return savePendingTitleAuthorProposals(remaining);
}

export function clearPendingTitleAuthorProposals(
  collection?: PendingReviewCollection,
  legacyBookIds: ReadonlySet<string> = new Set(),
): void {
  if (!collection) {
    savePendingTitleAuthorProposals([]);
    return;
  }
  const remaining = loadPendingTitleAuthorProposals().filter(
    (proposal) =>
      proposal.collection !== collection &&
      !(proposal.collection === undefined && legacyBookIds.has(proposal.bookId)),
  );
  savePendingTitleAuthorProposals(remaining);
}
