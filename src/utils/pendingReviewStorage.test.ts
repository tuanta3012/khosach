import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadPendingTitleAuthorProposals,
  loadPendingTitleAuthorProposalsForCollection,
  mergePendingReviewDrafts,
  removePendingTitleAuthorProposalsForCollection,
  resolveApprovedProposalTitle,
  savePendingTitleAuthorProposals,
  upsertPendingTitleAuthorProposals,
  updatePendingProposalCovers,
  type TitleAuthorProposal,
} from './pendingReviewStorage';

class MemoryStorage {
  private values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) || null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: new MemoryStorage(),
});

function proposal(
  bookId: string,
  selected: boolean,
  collection?: TitleAuthorProposal['collection'],
): TitleAuthorProposal {
  return {
    bookId,
    ...(collection ? { collection } : {}),
    originalTitle: `Original ${bookId}`,
    proposedTitle: `Updated ${bookId}`,
    titleChanged: true,
    originalAuthor: 'Author',
    proposedAuthor: 'Updated author',
    authorChanged: true,
    category: 'Fiction',
    publisher: 'Publisher',
    sources: [],
    selected,
  };
}

test('saving the remaining review proposals preserves unselected books', () => {
  const proposals = [
    proposal('book-1', true),
    proposal('book-2', false),
    proposal('book-3', false),
  ];

  savePendingTitleAuthorProposals(proposals);
  savePendingTitleAuthorProposals(proposals.filter((item) => !item.selected));

  assert.deepEqual(
    loadPendingTitleAuthorProposals().map((item) => item.bookId),
    ['book-2', 'book-3'],
  );
});

test('a not-found cover result is retained in the pending proposal', () => {
  savePendingTitleAuthorProposals([proposal('book-1', true)]);

  updatePendingProposalCovers(new Map([['book-1', 'NONE']]));

  assert.equal(loadPendingTitleAuthorProposals()[0].cover_url, 'NONE');
});

test('review proposals are isolated by collection and legacy entries follow their book ids', () => {
  savePendingTitleAuthorProposals([
    proposal('paper-1', true, 'paper'),
    proposal('ebook-1', true, 'ebook'),
    proposal('legacy-ebook', true),
  ]);

  assert.deepEqual(
    loadPendingTitleAuthorProposalsForCollection('ebook', new Set(['ebook-1', 'legacy-ebook']))
      .map((item) => item.bookId),
    ['ebook-1', 'legacy-ebook'],
  );
  assert.deepEqual(
    loadPendingTitleAuthorProposalsForCollection('paper', new Set(['paper-1']))
      .map((item) => item.bookId),
    ['paper-1'],
  );
});

test('approving one collection does not remove another collection proposal', () => {
  savePendingTitleAuthorProposals([
    proposal('same-id', true, 'paper'),
    proposal('same-id', true, 'ebook'),
  ]);

  removePendingTitleAuthorProposalsForCollection(['same-id'], 'ebook');

  assert.deepEqual(
    loadPendingTitleAuthorProposals().map((item) => item.collection),
    ['paper'],
  );
});

test('upserting a proposal in one collection keeps the other collection item', () => {
  savePendingTitleAuthorProposals([proposal('same-id', true, 'paper')]);

  upsertPendingTitleAuthorProposals([proposal('same-id', true, 'ebook')]);

  assert.deepEqual(
    loadPendingTitleAuthorProposals()
      .map((item) => item.collection)
      .sort(),
    ['ebook', 'paper'],
  );
});

test('loading review proposals strips foreign titles from Vietnamese originals', () => {
  savePendingTitleAuthorProposals([
    {
      ...proposal('đức-me', true),
      originalTitle: 'Đức mẹ mặc áo choàng lông',
      proposedTitle: 'Kürk Mantolu Madonna (Đức mẹ mặc áo choàng lông)',
    },
  ]);

  assert.equal(
    loadPendingTitleAuthorProposals()[0].proposedTitle,
    'Đức mẹ mặc áo choàng lông',
  );
});

test('a manually cleared title remains empty until approval and resolves to the original title', () => {
  const manuallyCleared = {
    ...proposal('book-1', true),
    proposedTitle: '',
    titleManuallyEdited: true,
  };
  savePendingTitleAuthorProposals([manuallyCleared]);

  const loaded = loadPendingTitleAuthorProposals()[0];
  const merged = mergePendingReviewDrafts([proposal('book-1', true)], [loaded])[0];

  assert.equal(loaded.proposedTitle, '');
  assert.equal(merged.proposedTitle, '');
  assert.equal(resolveApprovedProposalTitle(merged), 'Original book-1');
});

test('refreshing proposals keeps unsaved edits and selections while adding new proposals', () => {
  const edited = {
    ...proposal('book-1', false),
    proposedTitle: 'My edited title',
    proposedAuthor: 'My edited author',
    isEditing: true,
  };
  const latest = [
    proposal('book-1', true),
    proposal('book-2', true),
  ];

  assert.deepEqual(
    mergePendingReviewDrafts(latest, [edited]),
    [
      { ...latest[0], proposedTitle: 'My edited title', proposedAuthor: 'My edited author', selected: false, isEditing: true },
      latest[1],
    ],
  );
});
