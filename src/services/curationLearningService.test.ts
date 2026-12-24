import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CURATION_RULES_UPDATED_EVENT,
  applyActiveRulesToBookRecord,
  createBookRuleNormalizer,
  createDistinctPairChecker,
  getActiveLearnedRules,
  guardAiProposalWithRules,
  isSafeLearnedRule,
  recordApprovedProposalsWithCount,
  recordKeptDuplicateGroupsAndHotReload,
  recordMergedDuplicateGroupsAndHotReload,
  saveLearnedRulesLocally,
  setLocalRuleDisabled,
  shouldRulesMarkPairDistinct,
  synthesizeRulesFromDuplicateMerge,
  synthesizeRulesFromDuplicateReview,
  synthesizeRulesFromProposals,
} from './curationLearningService';
import type { BookRecord } from '../types';

function makeBook(overrides: Partial<BookRecord> & { id: string; title: string; author: string }): BookRecord {
  return {
    category: 'Chung',
    publisher: '',
    created_at: 1000,
    updated_at: 1000,
    ...overrides,
  };
}

test('synthesizeRulesFromProposals fixes English parenthetical rule and distinguishes approve, reject, and override signals', () => {
  // Approving removal of English parens + source tag + author prefix
  const approved = synthesizeRulesFromProposals([
    {
      originalTitle: 'Phải sống (To Live) (Z-Library)',
      proposedTitle: 'Phải sống',
      initialAiTitle: 'Phải sống',
      originalAuthor: 'TS. Dư Hoa',
      proposedAuthor: 'Dư Hoa',
      initialAiAuthor: 'Dư Hoa',
      selected: true,
    },
  ]);
  assert.ok(approved.some((r) => r.id === 'rule_strip_english_parenthetical_titles' && r.enabled === true && r.lastSignal === 'APPROVE'));
  assert.ok(approved.some((r) => r.id === 'rule_strip_source_tags' && r.enabled === true));
  assert.ok(approved.some((r) => r.id === 'rule_author_prefix_strip' && r.enabled === true));

  // Keeping English parens (NOT stripped) must NOT falsely synthesize TITLE_CLEAN_ENGLISH
  const kept = synthesizeRulesFromProposals([
    {
      originalTitle: 'Sapiens (A Brief History)',
      proposedTitle: 'Sapiens (A Brief History)',
      initialAiTitle: 'Sapiens (A Brief History)',
      originalAuthor: 'Yuval Noah Harari',
      proposedAuthor: 'Yuval Noah Harari',
      initialAiAuthor: 'Yuval Noah Harari',
      selected: true,
    },
  ]);
  assert.equal(kept.some((r) => r.id === 'rule_strip_english_parenthetical_titles'), false);

  // Rejecting (skipping) a proposal that stripped English parens disables that rule immediately
  const rejected = synthesizeRulesFromProposals([
    {
      originalTitle: 'Phải sống (To Live)',
      proposedTitle: 'Phải sống',
      initialAiTitle: 'Phải sống',
      originalAuthor: 'Dư Hoa',
      proposedAuthor: 'Dư Hoa',
      initialAiAuthor: 'Dư Hoa',
      selected: false,
    },
  ]);
  const engRejected = rejected.find((r) => r.id === 'rule_strip_english_parenthetical_titles');
  assert.equal(engRejected?.enabled, false);
  assert.equal(engRejected?.lastSignal, 'REJECT');

  // User override restoring subtitle enables subtitle preserve and tags signal OVERRIDE
  const overridden = synthesizeRulesFromProposals([
    {
      originalTitle: 'Sapiens: Lược sử loài người',
      proposedTitle: 'Sapiens: Lược sử loài người',
      initialAiTitle: 'Sapiens',
      originalAuthor: 'Harari, Yuval',
      proposedAuthor: 'Yuval Harari',
      initialAiAuthor: 'Harari, Yuval',
      selected: true,
    },
  ]);
  assert.ok(overridden.some((r) => r.id === 'rule_subtitle_preserve' && r.enabled === true && r.lastSignal === 'OVERRIDE'));
  assert.ok(overridden.some((r) => r.id === 'rule_author_order_normalize' && r.enabled === true && r.lastSignal === 'OVERRIDE'));
});

test('synthesizeRulesFromDuplicateReview and Merge learn distinct and cleaning rules', () => {
  const distinct = synthesizeRulesFromDuplicateReview([
    makeBook({ id: '1', title: 'Dế Mèn Phiêu Lưu Ký Tập 1', author: 'Tô Hoài' }),
    makeBook({ id: '2', title: 'Dế Mèn Phiêu Lưu Ký Tập 2', author: 'Tô Hoài' }),
  ]);
  assert.ok(distinct.some((r) => r.id === 'rule_volume_disambiguation' && r.action === 'MARK_DISTINCT'));

  const merged = synthesizeRulesFromDuplicateMerge(
    makeBook({ id: 'k', title: 'Nhà Giả Kim', author: 'Paulo Coelho' }),
    [makeBook({ id: 'r', title: 'Nhà Giả Kim (Z-Library)', author: 'Paulo Coelho (Dịch giả)' })],
  );
  assert.ok(merged.some((r) => r.id === 'rule_strip_source_tags'));
  assert.ok(merged.some((r) => r.id === 'rule_author_editorial_strip'));
});

test('rules apply immediately without vote threshold, respect latest disabled state and local toggle, and reject dangerous regexes', () => {
  localStorage.clear();
  assert.equal(
    isSafeLearnedRule({
      id: 'bad_rule',
      type: 'TITLE_NORMALIZATION',
      title: 'Bad',
      description: 'Wildcard',
      targetField: 'title',
      pattern: '.*',
      action: 'STRIP',
      source: 'COMMUNITY',
      voteCount: 1,
      confidenceRate: 0.9,
      updatedAt: Date.now(),
    }),
    false,
  );

  // Immediately applied with 1 update (no vote gate)
  const book = makeBook({
    id: 'b1',
    title: 'Đắc_Nhân_Tâm (Z-Library)...',
    author: 'TS. Dale Carnegie (Chủ biên)',
  });
  const cleaned = applyActiveRulesToBookRecord(book, getActiveLearnedRules());
  assert.equal(cleaned.title, 'Đắc Nhân Tâm');
  assert.equal(cleaned.author, 'Dale Carnegie');

  // Disabling via rejection takes effect immediately and guards AI proposals
  recordApprovedProposalsWithCount([
    {
      originalTitle: 'Phải sống (To Live)',
      proposedTitle: 'Phải sống',
      initialAiTitle: 'Phải sống',
      originalAuthor: 'Dư Hoa',
      proposedAuthor: 'Dư Hoa',
      selected: false,
    },
  ]);
  const allRules = getActiveLearnedRules({ includeDisabled: true });
  const guarded = guardAiProposalWithRules(
    { title: 'Phải sống (To Live)', author: 'Dư Hoa' },
    { title: 'Phải sống', author: 'Dư Hoa' },
    allRules,
  );
  assert.equal(guarded.title, 'Phải sống (To Live)');

  // Local toggle disables a rule for this device only
  assert.equal(
    getActiveLearnedRules().some((r) => r.id === 'rule_strip_source_tags'),
    true,
  );
  const multiTagBook = makeBook({
    id: 'b2',
    title: 'Nhà Giả Kim (Z-Library) [EPUB]',
    author: 'Paulo Coelho',
  });
  assert.equal(applyActiveRulesToBookRecord(multiTagBook, getActiveLearnedRules()).title, 'Nhà Giả Kim');
  setLocalRuleDisabled('rule_strip_source_tags', true);
  assert.equal(
    getActiveLearnedRules().some((r) => r.id === 'rule_strip_source_tags'),
    false,
  );
  setLocalRuleDisabled('rule_strip_source_tags', false);
  saveLearnedRulesLocally([]);

  assert.equal(
    shouldRulesMarkPairDistinct(
      { title: 'Harry Potter Tập 1', author: 'J.K. Rowling' },
      { title: 'Harry Potter Tập 2', author: 'J.K. Rowling' },
      getActiveLearnedRules(),
    ),
    true,
  );

  // Edition / year disambiguation rule synthesized from duplicate keep
  const editionDistinct = synthesizeRulesFromDuplicateReview([
    makeBook({ id: 'e1', title: 'Kinh Tế Học 2020', author: 'Nguyễn Văn A' }),
    makeBook({ id: 'e2', title: 'Kinh Tế Học 2024', author: 'Nguyễn Văn A' }),
  ]);
  assert.ok(editionDistinct.some((r) => r.id === 'rule_edition_disambiguation' && r.action === 'MARK_DISTINCT'));
  assert.equal(
    shouldRulesMarkPairDistinct(
      { title: 'Kinh Tế Học 2020', author: 'Nguyễn Văn A' },
      { title: 'Kinh Tế Học 2024', author: 'Nguyễn Văn A' },
      editionDistinct,
    ),
    true,
  );
});

test('createBookRuleNormalizer preserves reference when unchanged and batch duplicate recorders emit one update event', () => {
  localStorage.clear();
  const activeRules = getActiveLearnedRules();
  const normalizeBook = createBookRuleNormalizer(activeRules);
  const distinctChecker = createDistinctPairChecker(activeRules);

  const cleanBook = makeBook({ id: 'c1', title: 'Lão Hạc', author: 'Nam Cao', category: 'Văn học Việt Nam' });
  assert.equal(normalizeBook(cleanBook), cleanBook);
  assert.equal(
    distinctChecker(
      { title: 'Harry Potter Tập 1', author: 'J.K. Rowling' },
      { title: 'Harry Potter Tập 3', author: 'J.K. Rowling' },
    ),
    true,
  );

  assert.equal(
    distinctChecker(
      { title: 'Rừng Na Uy', author: 'Haruki Murakami' },
      { title: 'Rừng Na Uy (Tái bản)', author: 'Haruki Murakami' },
    ),
    false,
  );

  const globalRecord = globalThis as unknown as { window?: EventTarget };
  const hadWindow = typeof globalRecord.window !== 'undefined';
  const eventTarget: EventTarget = hadWindow ? globalRecord.window! : new EventTarget();
  if (!hadWindow) {
    globalRecord.window = eventTarget;
  }

  let eventCount = 0;
  const listener = () => {
    eventCount += 1;
  };
  eventTarget.addEventListener(CURATION_RULES_UPDATED_EVENT, listener);
  try {
    recordMergedDuplicateGroupsAndHotReload([
      {
        keptBook: makeBook({ id: 'k1', title: 'Sapiens', author: 'Yuval Noah Harari' }),
        removedBooks: [makeBook({ id: 'r1', title: 'Sapiens (Z-Library)', author: 'Yuval Noah Harari' })],
      },
      {
        keptBook: makeBook({ id: 'k2', title: 'Nhà Giả Kim', author: 'Paulo Coelho' }),
        removedBooks: [makeBook({ id: 'r2', title: 'Nhà Giả Kim [EPUB]', author: 'Paulo Coelho (Dịch giả)' })],
      },
    ]);
    assert.equal(eventCount, 1);

    eventCount = 0;
    recordKeptDuplicateGroupsAndHotReload([
      [
        makeBook({ id: 'v1', title: 'Kính Vạn Hoa Tập 1', author: 'Nguyễn Nhật Ánh' }),
        makeBook({ id: 'v2', title: 'Kính Vạn Hoa Tập 2', author: 'Nguyễn Nhật Ánh' }),
      ],
      [
        makeBook({ id: 'y1', title: 'Tài Chính 2021', author: 'Tác giả A' }),
        makeBook({ id: 'y2', title: 'Tài Chính 2025', author: 'Tác giả A' }),
      ],
    ]);
    assert.equal(eventCount, 1);
  } finally {
    eventTarget.removeEventListener(CURATION_RULES_UPDATED_EVENT, listener);
    if (!hadWindow) {
      delete globalRecord.window;
    }
  }
});
