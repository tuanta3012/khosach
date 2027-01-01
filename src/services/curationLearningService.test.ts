import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CURATION_RULES_UPDATED_EVENT,
  SEMANTIC_AI_GUIDELINE_PATTERN,
  applyActiveRulesToBookRecord,
  buildSafeCustomConsensusRuleDraft,
  createBookRuleNormalizer,
  createCommunityRulePrepass,
  createDistinctPairChecker,
  formatRulesForGeminiPrompt,
  getActiveLearnedRules,
  guardAiProposalWithRules,
  isSafeLearnedRule,
  recordApprovedProposalsWithCount,
  recordKeptDuplicateGroupsAndHotReload,
  recordMergedDuplicateGroupsAndHotReload,
  saveCustomCommunityRuleAndSync,
  saveLearnedRulesLocally,
  setLocalRuleDisabled,
  shouldRulesMarkPairDistinct,
  synthesizeRulesFromDuplicateMerge,
  synthesizeRulesFromDuplicateReview,
  synthesizeRulesFromProposals,
} from './curationLearningService';
import type { BookRecord, ConsensusRule } from '../types';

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

test('buildSafeCustomConsensusRuleDraft validates deterministic regexes and safely degrades unsafe patterns to AI_GUIDELINE', () => {
  const safeStripDraft = buildSafeCustomConsensusRuleDraft({
    title: 'Xóa nhãn [Bản đẹp]',
    description: 'Xóa cụm [Bản đẹp] hoặc (Bản scan) ở cuối tên sách',
    targetField: 'title',
    action: 'STRIP',
    pattern: '\\s*(\\[Bản đẹp\\]|\\(Bản scan\\))$',
    example: 'Dế Mèn [Bản đẹp] → Dế Mèn',
  });
  assert.equal(safeStripDraft.type, 'CUSTOM_AI_RULE');
  assert.equal(safeStripDraft.action, 'STRIP');
  assert.equal(safeStripDraft.executionMode, 'hybrid');

  // Dangerous wildcard regex degrades to semantic AI_GUIDELINE
  const degradedWildcard = buildSafeCustomConsensusRuleDraft({
    title: 'Quy tắc ngữ nghĩa',
    description: 'Không dịch tên tác giả nước ngoài sang âm Hán Việt',
    targetField: 'author',
    action: 'REPLACE',
    pattern: '.*',
    value: '',
    example: 'Lỗ Tấn → Lu Xun',
  });
  assert.equal(degradedWildcard.action, 'AI_GUIDELINE');
  assert.equal(degradedWildcard.pattern, SEMANTIC_AI_GUIDELINE_PATTERN);
  assert.equal(degradedWildcard.executionMode, 'ai_only');

  // Empty-matching or broken regex degrades to AI_GUIDELINE
  const degradedBroken = buildSafeCustomConsensusRuleDraft({
    title: 'Sửa tên lỗi ngoặc',
    description: 'Giữ nguyên tên tác giả phiên âm đặc biệt',
    targetField: 'author',
    action: 'PRESERVE',
    pattern: '(unclosed',
  });
  assert.equal(degradedBroken.action, 'AI_GUIDELINE');
  assert.equal(degradedBroken.pattern, SEMANTIC_AI_GUIDELINE_PATTERN);
  assert.equal(degradedBroken.executionMode, 'ai_only');

  // SET_CATEGORY without target value degrades safely
  const degradedCategory = buildSafeCustomConsensusRuleDraft({
    title: 'Phân loại Python',
    description: 'Gán thể loại cho sách Python',
    targetField: 'category',
    action: 'SET_CATEGORY',
    pattern: 'python',
    value: '',
  });
  assert.equal(degradedCategory.action, 'AI_GUIDELINE');
  assert.equal(degradedCategory.executionMode, 'ai_only');
});

test('isSafeLearnedRule, normalizer, guardrails, and prompt formatter support custom AI and hybrid rules', () => {
  const aiGuidelineRule: ConsensusRule = {
    id: 'rule_custom_semantic_1',
    type: 'CUSTOM_AI_RULE',
    title: 'Không phiên âm tên tác giả Nhật sang Hán Việt',
    description: 'Giữ nguyên tên La-tinh chuẩn của tác giả Nhật Bản, không đổi sang âm Hán Việt',
    targetField: 'author',
    pattern: SEMANTIC_AI_GUIDELINE_PATTERN,
    action: 'AI_GUIDELINE',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.96,
    updatedAt: Date.now() + 5000,
    enabled: true,
    example: 'Hạ Mục Sấu Thạch → Natsume Soseki',
  };
  assert.equal(isSafeLearnedRule(aiGuidelineRule), true);
  assert.equal(
    isSafeLearnedRule({ ...aiGuidelineRule, description: '   ' }),
    false,
  );
  assert.equal(
    isSafeLearnedRule({
      ...aiGuidelineRule,
      action: 'SET_CATEGORY',
      pattern: 'python',
      value: '',
    }),
    false,
  );

  const customReplacePublisher: ConsensusRule = {
    id: 'rule_custom_pub_1',
    type: 'CUSTOM_AI_RULE',
    title: 'Chuẩn hóa viết tắt NXB',
    description: 'Đổi Nhà xuất bản thành NXB cho gọn',
    targetField: 'publisher',
    pattern: '^Nhà xuất bản\\s+',
    action: 'REPLACE',
    value: 'NXB ',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.96,
    updatedAt: Date.now() + 1000,
    enabled: true,
  };
  const customSetCategory: ConsensusRule = {
    id: 'rule_custom_cat_1',
    type: 'CUSTOM_AI_RULE',
    title: 'Sách Python vào Khoa học & Công nghệ',
    description: 'Xếp sách có từ khóa Python vào thể loại Khoa học & Công nghệ',
    targetField: 'category',
    pattern: '\\bpython\\b',
    action: 'SET_CATEGORY',
    value: 'Khoa học & Công nghệ',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.96,
    updatedAt: Date.now() + 2000,
    enabled: true,
  };
  const customPreserveRule: ConsensusRule = {
    id: 'rule_custom_preserve_1',
    type: 'CUSTOM_AI_RULE',
    title: 'Bảo toàn nhãn [Ấn bản đặc biệt]',
    description: 'Không xóa [Ấn bản đặc biệt] khỏi tên sách',
    targetField: 'title',
    pattern: '\\[Ấn bản đặc biệt\\]',
    action: 'PRESERVE',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.96,
    updatedAt: Date.now() + 3000,
    enabled: true,
  };

  const normalized = applyActiveRulesToBookRecord(
    makeBook({
      id: 'c_custom_1',
      title: 'Lập trình Python cơ bản',
      author: 'Guido van Rossum',
      publisher: 'Nhà xuất bản Trẻ',
      category: 'Chung',
    }),
    [aiGuidelineRule, customReplacePublisher, customSetCategory],
  );
  assert.equal(normalized.publisher, 'NXB Trẻ');
  assert.equal(normalized.category, 'Khoa học & Công nghệ');

  const guarded = guardAiProposalWithRules(
    { title: 'Dế Mèn [Ấn bản đặc biệt]', author: 'Tô Hoài' },
    { title: 'Dế Mèn', author: 'Tô Hoài' },
    [customPreserveRule],
  );
  assert.equal(guarded.title, 'Dế Mèn [Ấn bản đặc biệt]');

  // Even with > 10 baseline rules, custom rules are prioritized in Gemini system prompt
  localStorage.clear();
  const allRules = [...getActiveLearnedRules(), aiGuidelineRule];
  const promptText = formatRulesForGeminiPrompt(allRules);
  assert.ok(promptText.includes(aiGuidelineRule.description));
  assert.ok(promptText.includes('Hạ Mục Sấu Thạch → Natsume Soseki'));
});

test('saveCustomCommunityRuleAndSync saves locally, emits update event, and queues when offline or unauthenticated', async () => {
  localStorage.clear();
  const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const hadNav = Boolean(navDesc);
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: false },
  });

  const globalRecord = globalThis as unknown as { window?: EventTarget };
  const hadWindow = typeof globalRecord.window !== 'undefined';
  const eventTarget: EventTarget = hadWindow ? globalRecord.window! : new EventTarget();
  if (!hadWindow) {
    globalRecord.window = eventTarget;
  }

  let updatedEvents = 0;
  const onUpdate = () => {
    updatedEvents += 1;
  };
  eventTarget.addEventListener(CURATION_RULES_UPDATED_EVENT, onUpdate);

  try {
    const draft = buildSafeCustomConsensusRuleDraft({
      title: 'Không xóa ký hiệu tái bản',
      description: 'Giữ nguyên ký hiệu (Tái bản) ở cuối tên sách',
      targetField: 'title',
      action: 'PRESERVE',
      pattern: '\\(Tái bản\\)$',
      example: 'Số Đỏ (Tái bản) → Số Đỏ (Tái bản)',
    });

    const result = await saveCustomCommunityRuleAndSync(draft);
    assert.equal(result.syncStatus, 'queued_offline');
    assert.equal(result.rule.type, 'CUSTOM_AI_RULE');
    assert.equal(result.rule.source, 'COMMUNITY');
    assert.equal(updatedEvents, 1);
    assert.ok(getActiveLearnedRules().some((r) => r.id === result.rule.id));
  } finally {
    eventTarget.removeEventListener(CURATION_RULES_UPDATED_EVENT, onUpdate);
    if (!hadWindow) {
      delete globalRecord.window;
    }
    if (hadNav && navDesc) {
      Object.defineProperty(globalThis, 'navigator', navDesc);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});

test('createCommunityRulePrepass completes clean/rule-solvable books with 0 AI cost and defers semantic AI_GUIDELINE or unaccented VN titles', () => {
  const stripTagRule: ConsensusRule = {
    id: 'rule_strip_source_tags',
    type: 'TITLE_NORMALIZATION',
    title: 'Strip tags',
    description: 'Strip (Z-Library)',
    targetField: 'title',
    pattern: '\\s*\\(Z-Library\\)',
    action: 'STRIP',
    source: 'COMMUNITY',
    voteCount: 3,
    confidenceRate: 0.99,
    updatedAt: 1000,
    enabled: true,
  };
  const setCategoryRule: ConsensusRule = {
    id: 'rule_python_cat',
    type: 'CUSTOM_AI_RULE',
    title: 'Python category',
    description: 'Set Python to Khoa học & Công nghệ',
    targetField: 'category',
    pattern: '\\bpython\\b',
    action: 'SET_CATEGORY',
    value: 'Khoa học & Công nghệ',
    source: 'COMMUNITY',
    voteCount: 2,
    confidenceRate: 0.98,
    updatedAt: 1000,
    enabled: true,
  };
  const semanticAuthorGuideline: ConsensusRule = {
    id: 'rule_semantic_author',
    type: 'CUSTOM_AI_RULE',
    title: 'Giữ tên tác giả Nhật chuẩn',
    description: 'Chuyển tên Hán Việt về La-tinh chuẩn',
    targetField: 'author',
    pattern: SEMANTIC_AI_GUIDELINE_PATTERN,
    action: 'AI_GUIDELINE',
    source: 'COMMUNITY',
    voteCount: 2,
    confidenceRate: 0.95,
    updatedAt: 1000,
    enabled: true,
  };

  const prepassWithoutSemantic = createCommunityRulePrepass({
    activeRules: [stripTagRule, setCategoryRule],
    targetFields: ['title', 'author', 'category', 'publisher', 'summary', 'cover_url'],
  });

  // 1a) Unnormalized book: Stage 0 strips tags/category rule and resolves ONLY qualifying VN title/author,
  // keeping publisher, category, summary, and cover_url in remainingMissingFields for AI batching.
  const partialSolved = prepassWithoutSemantic(
    makeBook({
      id: 'pre-1',
      title: 'Lập Trình Python Cơ Bản (Z-Library)',
      author: 'Nguyễn Văn A',
      category: 'Chung',
      publisher: 'NXB Trẻ',
      summary: 'Giáo trình thực hành Python từ cơ bản đến nâng cao cho người mới.',
      cover_url: 'https://example.test/py.jpg',
    }),
  );
  assert.equal(partialSolved.changed, true);
  assert.equal(partialSolved.book.title, 'Lập Trình Python Cơ Bản');
  assert.equal(partialSolved.book.category, 'Khoa học & Công nghệ');
  assert.deepEqual(partialSolved.resolvedFields, ['title', 'author']);
  assert.deepEqual(partialSolved.remainingMissingFields, [
    'category',
    'publisher',
    'summary',
    'cover_url',
  ]);

  // 1b) If category/publisher/summary/cover_url were already AI-normalized, Stage 0 completes the book with 0 AI cost
  const fullySolved = prepassWithoutSemantic(
    makeBook({
      id: 'pre-1b',
      title: 'Lập Trình Python Cơ Bản (Z-Library)',
      author: 'Nguyễn Văn A',
      category: 'Chung',
      publisher: 'NXB Trẻ',
      summary: 'Giáo trình thực hành Python từ cơ bản đến nâng cao cho người mới.',
      cover_url: 'https://example.test/py.jpg',
      ai_normalized_fields: ['category', 'publisher', 'summary', 'cover_url'],
    }),
  );
  assert.equal(fullySolved.changed, true);
  assert.deepEqual(fullySolved.resolvedFields, ['title', 'author']);
  assert.deepEqual(fullySolved.remainingMissingFields, []);
  assert.equal(fullySolved.book.is_ai_normalized, true);

  // 2) Unaccented Vietnamese or English title/author stays in remainingMissingFields alongside publisher/category/summary/cover
  const unaccented = prepassWithoutSemantic(
    makeBook({
      id: 'pre-2',
      title: 'dat rung phuong nam nguoi mien tay',
      author: 'Đoàn Giỏi',
      category: 'Văn học',
      publisher: 'NXB Kim Đồng',
      summary: 'Hành trình của cậu bé An tại vùng đất phương Nam.',
      cover_url: 'https://example.test/drpn.jpg',
    }),
  );
  assert.deepEqual(unaccented.resolvedFields, ['author']);
  assert.deepEqual(unaccented.remainingMissingFields, [
    'title',
    'category',
    'publisher',
    'summary',
    'cover_url',
  ]);

  const englishMeta = prepassWithoutSemantic(
    makeBook({
      id: 'pre-2b',
      title: 'Chronicles of a village (Z-Library)',
      author: 'Nguyen Thanh Hien',
      category: 'Văn học Việt Nam',
      publisher: 'Yale University Press',
      summary: 'Tác phẩm văn học viết về làng quê Việt Nam.',
      cover_url: 'https://example.test/chronicles.jpg',
    }),
  );
  assert.equal(englishMeta.book.title, 'Chronicles of a village');
  assert.deepEqual(englishMeta.resolvedFields, []);
  assert.deepEqual(englishMeta.remainingMissingFields, [
    'title',
    'author',
    'category',
    'publisher',
    'summary',
    'cover_url',
  ]);

  // 3) Active AI_GUIDELINE on author keeps 'author' in remainingMissingFields so Gemini verifies semantics
  const prepassWithSemantic = createCommunityRulePrepass({
    activeRules: [stripTagRule, setCategoryRule, semanticAuthorGuideline],
    targetFields: ['title', 'author'],
  });
  const deferredAuthor = prepassWithSemantic(
    makeBook({
      id: 'pre-3',
      title: 'Tôi Là Con Mèo',
      author: 'Hạ Mục Sấu Thạch',
    }),
  );
  assert.ok(deferredAuthor.remainingMissingFields.includes('title') === false);
  assert.ok(deferredAuthor.remainingMissingFields.includes('author'));
});

test('createCommunityRulePrepass defers all fields to AI when the book has a foreign summary', () => {
  const prepass = createCommunityRulePrepass({
    activeRules: [],
    targetFields: ['title', 'author', 'category', 'publisher', 'summary', 'cover_url'],
  });

  const res = prepass(
    makeBook({
      id: 'pre-foreign-summary',
      title: 'Nhật Ký Ngôi Làng',
      author: 'Nguyễn Thanh Hiện',
      category: 'Văn học Việt Nam',
      publisher: 'Yale University Press',
      summary:
        'An incantatory poetic novel that interweaves the legends, tragedies, and histories of a village in Vietnam.',
      cover_url: 'https://example.test/chronicles.jpg',
    }),
  );

  assert.deepEqual(res.resolvedFields, []);
  assert.deepEqual(res.remainingMissingFields, [
    'title',
    'author',
    'category',
    'publisher',
    'summary',
    'cover_url',
  ]);
});


