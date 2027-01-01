import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord, ConsensusRule, NormalizeFieldKey } from '../types';
import type {
  StreamingCoverQueue,
  StreamingCoverQueueOptions,
} from './bookCoverService';
import type { TitleAuthorProposal } from '../utils/pendingReviewStorage';
import { runUnifiedLibraryNormalization } from './libraryNormalizationService';

const ALL_SIX_FIELDS: NormalizeFieldKey[] = [
  'title',
  'author',
  'category',
  'publisher',
  'summary',
  'cover_url',
];

function makeBook(overrides: Partial<BookRecord> & { id: string }): BookRecord {
  return {
    title: 'Đắc Nhân Tâm',
    author: 'Dale Carnegie',
    category: 'Kỹ năng sống',
    publisher: 'NXB Trẻ',
    summary: 'Cuốn sách kinh điển về nghệ thuật giao tiếp và ứng xử.',
    cover_url: 'https://example.test/dac-nhan-tam.jpg',
    created_at: 1000,
    updated_at: 1000,
    ...overrides,
  };
}

function makeFakeCoverQueue(
  opts: StreamingCoverQueueOptions = {},
  foundByBookId: Record<string, string> = {},
): { queue: StreamingCoverQueue; enqueuedIds: string[] } {
  const enqueuedIds: string[] = [];
  const savedBatches: BookRecord[] = [];
  let inputDone = false;
  let processed = 0;
  let foundCount = 0;
  let notFoundCount = 0;

  const queue: StreamingCoverQueue = {
    enqueue(books) {
      for (const book of books) {
        if (enqueuedIds.includes(book.id)) continue;
        enqueuedIds.push(book.id);
        const url = foundByBookId[book.id];
        processed += 1;
        if (url) {
          foundCount += 1;
          savedBatches.push({ ...book, cover_url: url });
        } else {
          notFoundCount += 1;
          savedBatches.push({ ...book, cover_url: 'NONE' });
        }
      }
      opts.onProgress?.({
        queued: enqueuedIds.length,
        processed,
        foundCount,
        notFoundCount,
        activeGrounding: 0,
        statusMessage: `Tìm bìa (${processed}/${enqueuedIds.length})`,
      });
    },
    markInputComplete() {
      inputDone = true;
    },
    async waitForIdle() {
      if (!inputDone) inputDone = true;
      if (savedBatches.length > 0 && opts.onChunkSave) {
        await opts.onChunkSave(savedBatches.splice(0, savedBatches.length));
      }
      return {
        queuedCount: enqueuedIds.length,
        processedCount: processed,
        foundCount,
        notFoundCount,
        stopped: false,
      };
    },
    getStats() {
      return {
        queued: enqueuedIds.length,
        processed,
        foundCount,
        notFoundCount,
        activeGrounding: 0,
        statusMessage: `Tìm bìa (${processed}/${enqueuedIds.length})`,
      };
    },
  };
  return { queue, enqueuedIds };
}

test('Stage 0 Community Rules solve dirty metadata at zero Gemini cost while coverOnly books go straight to cover queue', async () => {
  const rules: ConsensusRule[] = [
    {
      id: 'rule_strip_source_tags',
      type: 'TITLE_NORMALIZATION',
      title: 'Xóa nhãn nguồn',
      description: 'Xóa (Z-Library)',
      targetField: 'title',
      pattern: '\\s*\\(Z-Library\\)',
      action: 'STRIP',
      source: 'COMMUNITY',
      voteCount: 5,
      confidenceRate: 0.99,
      updatedAt: 1000,
      enabled: true,
    },
    {
      id: 'rule_author_prefix_strip',
      type: 'AUTHOR_PREFIX_STRIP',
      title: 'Xóa tiền tố học hàm',
      description: 'Xóa TS.',
      targetField: 'author',
      pattern: '^TS\\.\\s*',
      action: 'STRIP',
      source: 'COMMUNITY',
      voteCount: 5,
      confidenceRate: 0.99,
      updatedAt: 1000,
      enabled: true,
    },
  ];

  // Book 1: publisher/category/summary/cover already AI-normalized; only dirty title/author left -> Stage 0 solves completely (0 Gemini)
  const bookRuleSolved = makeBook({
    id: 'rule-only',
    title: 'Phải Sống (Z-Library)',
    author: 'TS. Dư Hoa',
    category: 'Văn học',
    publisher: 'NXB Văn học',
    summary: 'Tiểu thuyết về nghị lực sống của Phú Quý qua nhiều biến cố lịch sử.',
    cover_url: 'https://example.test/phai-song.jpg',
    ai_normalized_fields: ['category', 'publisher', 'summary', 'cover_url'],
  });

  // Book 2: all 5 text fields already AI-normalized, only missing cover_url -> routed directly to parallel cover queue (0 Gemini)
  const bookCoverOnly = makeBook({
    id: 'cover-only',
    title: 'Số Đỏ',
    author: 'Vũ Trọng Phụng',
    category: 'Văn học Việt Nam',
    publisher: 'NXB Văn học',
    summary: 'Tác phẩm trào phúng kinh điển khắc họa xã hội thành thị Việt Nam.',
    cover_url: '',
    ai_normalized_fields: ['title', 'author', 'category', 'publisher', 'summary'],
  });

  // Book 3: missing summary & cover -> calls Gemini once then streams into cover queue
  const bookNeedsAi = makeBook({
    id: 'needs-ai',
    title: 'Mắt Biếc',
    author: 'Nguyễn Nhật Ánh',
    category: 'Văn học Việt Nam',
    publisher: 'NXB Trẻ',
    summary: '',
    cover_url: '',
  });

  let batchNormalizeCalls = 0;
  const geminiCalledIds: string[] = [];
  const persistedReasons: string[] = [];
  const persistedBooks = new Map<string, BookRecord>();
  let queuedCoverIds: string[] = [];

  const result = await runUnifiedLibraryNormalization({
    mode: 'auto',
    target: 'paper',
    books: [bookRuleSolved, bookCoverOnly, bookNeedsAi],
    selectedFields: ALL_SIX_FIELDS,
    categoriesList: ['Văn học', 'Văn học Việt Nam', 'Kỹ năng sống'],
    onPersistBooks: async (updates, meta) => {
      persistedReasons.push(meta.reason);
      updates.forEach((u) => persistedBooks.set(u.id, u));
    },
    deps: {
      syncStartupCloudRulesOnce: async () => undefined,
      getActiveLearnedRules: () => rules,
      ensureGeminiAccessAvailable: async () => true,
      batchNormalize: async (batchBooks, opts) => {
        batchNormalizeCalls += 1;
        batchBooks.forEach((b) => geminiCalledIds.push(b.id));
        const normalized = batchBooks.map((b) => ({
          id: b.id,
          title: b.title,
          author: b.author,
          category: b.category || 'Chung',
          publisher: b.publisher || '',
          summary: 'Tóm tắt câu chuyện tình buồn giữa Ngạn và Hà Lan ở làng Đo Đo.',
          is_ai_normalized: true,
        }));
        await opts?.onChunkComplete?.(normalized, 0);
        return {
          success: true,
          normalized,
          failedChunks: [],
          stopped: false,
        };
      },
      createStreamingCoverQueue: (opts) => {
        const fake = makeFakeCoverQueue(opts, {
          'cover-only': 'https://tiki.vn/so-do.jpg',
          'needs-ai': 'https://tiki.vn/mat-biec.jpg',
        });
        queuedCoverIds = fake.enqueuedIds;
        return fake.queue;
      },
    },
  });

  assert.equal(result.rulesSolvedCount, 1);
  assert.equal(result.aiTargetCount, 1);
  assert.equal(result.aiProcessedCount, 1);
  assert.equal(batchNormalizeCalls, 1);
  assert.deepEqual(geminiCalledIds, ['needs-ai']);
  assert.deepEqual(queuedCoverIds.sort(), ['cover-only', 'needs-ai']);
  assert.equal(result.coverFoundCount, 2);
  assert.equal(persistedBooks.get('rule-only')?.title, 'Phải Sống');
  assert.equal(persistedBooks.get('rule-only')?.author, 'Dư Hoa');
  assert.equal(persistedBooks.get('cover-only')?.cover_url, 'https://tiki.vn/so-do.jpg');
  assert.equal(persistedBooks.get('needs-ai')?.cover_url, 'https://tiki.vn/mat-biec.jpg');
  assert.ok(persistedReasons.includes('rules'));
  assert.ok(persistedReasons.includes('ai'));
  assert.ok(persistedReasons.includes('cover'));
});

test('Auto mode applies Title & Author changes directly without creating Chờ duyệt proposals, whereas Manual emits proposals', async () => {
  const dirtyBook = makeBook({
    id: 'b-dirty',
    title: 'dac nhan tam (ban dich cu)...',
    author: 'carnegie',
    summary: '',
    cover_url: '',
  });

  // 1) Auto mode: must NOT emit proposals and must apply directly
  const autoProposals: TitleAuthorProposal[] = [];
  const autoPersisted = new Map<string, BookRecord>();
  const autoRes = await runUnifiedLibraryNormalization({
    mode: 'auto',
    target: 'paper',
    books: [dirtyBook],
    selectedFields: ALL_SIX_FIELDS,
    onUpsertProposals: (p) => autoProposals.push(...p),
    onPersistBooks: async (updates) => {
      updates.forEach((u) => autoPersisted.set(u.id, u));
    },
    deps: {
      syncStartupCloudRulesOnce: async () => undefined,
      getActiveLearnedRules: () => [],
      ensureGeminiAccessAvailable: async () => true,
      batchNormalize: async (batchBooks, opts) => {
        const normalized = batchBooks.map((b) => ({
          id: b.id,
          title: 'Đắc Nhân Tâm',
          author: 'Dale Carnegie',
          category: 'Kỹ năng sống',
          publisher: 'NXB Tổng Hợp',
          summary: 'Nghệ thuật thu phục lòng người.',
          is_ai_normalized: true,
        }));
        await opts?.onChunkComplete?.(normalized, 0);
        return { success: true, normalized, failedChunks: [], stopped: false };
      },
      createStreamingCoverQueue: (opts) =>
        makeFakeCoverQueue(opts, { 'b-dirty': 'https://tiki.vn/dac-nhan-tam.jpg' }).queue,
    },
  });

  assert.equal(autoProposals.length, 0);
  assert.equal(autoRes.proposalsAddedCount, 0);
  assert.equal(autoPersisted.get('b-dirty')?.title, 'Đắc Nhân Tâm');
  assert.equal(autoPersisted.get('b-dirty')?.author, 'Dale Carnegie');
  assert.equal(autoPersisted.get('b-dirty')?.cover_url, 'https://tiki.vn/dac-nhan-tam.jpg');
  assert.ok(autoPersisted.get('b-dirty')?.ai_normalized_fields?.includes('title'));
  assert.ok(autoPersisted.get('b-dirty')?.ai_normalized_fields?.includes('author'));
  assert.ok(autoPersisted.get('b-dirty')?.ai_normalized_fields?.includes('cover_url'));

  // 2) Manual mode: holds meaningful Title/Author change in Chờ duyệt while still fetching cover using proposed Title/Author
  const manualProposals: TitleAuthorProposal[] = [];
  const manualPersisted = new Map<string, BookRecord>();
  const coverSearchTitles: string[] = [];

  const manualRes = await runUnifiedLibraryNormalization({
    mode: 'manual',
    target: 'paper',
    books: [dirtyBook],
    selectedFields: ALL_SIX_FIELDS,
    onUpsertProposals: (p) => manualProposals.push(...p),
    onPersistBooks: async (updates) => {
      updates.forEach((u) => manualPersisted.set(u.id, u));
    },
    deps: {
      syncStartupCloudRulesOnce: async () => undefined,
      getActiveLearnedRules: () => [],
      ensureGeminiAccessAvailable: async () => true,
      batchNormalize: async (batchBooks, opts) => {
        const normalized = batchBooks.map((b) => ({
          id: b.id,
          title: 'Đắc Nhân Tâm',
          author: 'Dale Carnegie',
          category: 'Kỹ năng sống',
          publisher: 'NXB Tổng Hợp',
          summary: 'Nghệ thuật thu phục lòng người.',
          is_ai_normalized: true,
        }));
        await opts?.onChunkComplete?.(normalized, 0);
        return { success: true, normalized, failedChunks: [], stopped: false };
      },
      createStreamingCoverQueue: (opts) => {
        const base = makeFakeCoverQueue(opts, { 'b-dirty': 'https://tiki.vn/dac-nhan-tam.jpg' });
        return {
          ...base.queue,
          enqueue(books, hints) {
            books.forEach((b) => coverSearchTitles.push(b.title));
            base.queue.enqueue(books, hints);
          },
        };
      },
    },
  });

  assert.equal(manualRes.proposalsAddedCount, 1);
  assert.equal(manualProposals[0]?.proposedTitle, 'Đắc Nhân Tâm');
  assert.equal(coverSearchTitles[0], 'Đắc Nhân Tâm');
  // Stored book title remains original until approved in Manual mode
  assert.equal(manualPersisted.get('b-dirty')?.title, 'dac nhan tam (ban dich cu)...');
  assert.equal(manualPersisted.get('b-dirty')?.cover_url, 'https://tiki.vn/dac-nhan-tam.jpg');
});

test('Auto mode enables shared source lookup, re-queues foreign summaries, and skips already-complete Vietnamese books', async () => {
  const alreadyVietnameseBook = makeBook({
    id: 'vi-complete',
    title: 'Sapiens',
    author: 'Yuval Noah Harari',
    category: 'Lịch sử',
    publisher: 'NXB Tri Thức',
    summary:
      'Cuốn sách Sapiens khái quát lịch sử phát triển của loài người từ thời tiền sử đến hiện đại với nhiều góc nhìn mới mẻ và sâu sắc.',
    cover_url: 'https://example.test/sapiens.jpg',
    is_ai_normalized: true,
    ai_normalized_fields: [...ALL_SIX_FIELDS],
  });

  const englishSummaryBook = makeBook({
    id: 'en-summary',
    title: 'Chronicles of a village',
    author: 'Nguyen Thanh Hien',
    category: 'Văn học Việt Nam',
    publisher: 'Yale University Press',
    summary:
      'An incantatory poetic novel that interweaves the legends, tragedies, and histories of a village in Vietnam. The book bursts with characters, poetry, and philosophy.',
    cover_url: 'https://example.test/chronicles.jpg',
    is_ai_normalized: true,
    ai_normalized_fields: [...ALL_SIX_FIELDS],
  });

  const calledIds: string[] = [];
  let passedWithSources: boolean | undefined;
  let passedFields: NormalizeFieldKey[] | undefined;
  const persisted = new Map<string, BookRecord>();

  const result = await runUnifiedLibraryNormalization({
    mode: 'auto',
    target: 'ebook',
    books: [alreadyVietnameseBook, englishSummaryBook],
    selectedFields: ALL_SIX_FIELDS,
    onPersistBooks: async (updates) => {
      updates.forEach((u) => persisted.set(u.id, u));
    },
    deps: {
      syncStartupCloudRulesOnce: async () => undefined,
      getActiveLearnedRules: () => [],
      ensureGeminiAccessAvailable: async () => true,
      batchNormalize: async (batchBooks, opts) => {
        passedWithSources = opts?.withSources;
        passedFields = opts?.normalizeFields;
        batchBooks.forEach((b) => calledIds.push(b.id));
        const normalized = batchBooks.map((b) => ({
          id: b.id,
          title: b.title,
          author: b.author,
          category: b.category || 'Văn học Việt Nam',
          publisher: b.publisher || 'Yale University Press',
          summary:
            'Tiểu thuyết giàu chất thơ đan xen những truyền thuyết, bi kịch và lịch sử của một ngôi làng Việt Nam qua nhiều số phận đầy ám ảnh và hy vọng.',
          is_ai_normalized: true,
        }));
        await opts?.onChunkComplete?.(normalized, 0);
        return { success: true, normalized, failedChunks: [], stopped: false };
      },
      createStreamingCoverQueue: (opts) => makeFakeCoverQueue(opts).queue,
    },
  });

  assert.equal(passedWithSources, true);
  assert.deepEqual(passedFields, ['title', 'author', 'category', 'publisher', 'summary']);
  assert.deepEqual(calledIds, ['en-summary']);
  assert.equal(result.candidateCount, 1);
  assert.equal(result.aiProcessedCount, 1);
  assert.equal(persisted.has('vi-complete'), false);
  assert.match(persisted.get('en-summary')?.summary || '', /Tiểu thuyết giàu chất thơ/);
});

test('Auto mode marks foreign-summary book as failed when AI echoes an untranslated English summary', async () => {
  const englishText =
    'An incantatory poetic novel that interweaves the legends, tragedies, and histories of a village in Vietnam. The book bursts with characters, poetry, and philosophy.';
  const englishSummaryBook = makeBook({
    id: 'en-echo',
    title: 'Chronicles of a village',
    author: 'Nguyen Thanh Hien',
    category: 'Văn học Việt Nam',
    publisher: 'Yale University Press',
    summary: englishText,
    cover_url: 'https://example.test/chronicles.jpg',
    is_ai_normalized: true,
    ai_normalized_fields: [...ALL_SIX_FIELDS],
  });

  const persisted = new Map<string, BookRecord>();
  const result = await runUnifiedLibraryNormalization({
    mode: 'auto',
    target: 'ebook',
    books: [englishSummaryBook],
    selectedFields: ALL_SIX_FIELDS,
    onPersistBooks: async (updates) => {
      updates.forEach((u) => persisted.set(u.id, u));
    },
    deps: {
      syncStartupCloudRulesOnce: async () => undefined,
      getActiveLearnedRules: () => [],
      ensureGeminiAccessAvailable: async () => true,
      batchNormalize: async (batchBooks, opts) => {
        const normalized = batchBooks.map((b) => ({
          id: b.id,
          title: b.title,
          author: 'Nguyễn Thanh Hiện',
          category: b.category || 'Văn học Việt Nam',
          publisher: b.publisher || 'Yale University Press',
          summary: englishText,
          is_ai_normalized: true,
        }));
        await opts?.onChunkComplete?.(normalized, 0);
        return { success: true, normalized, failedChunks: [], stopped: false };
      },
      createStreamingCoverQueue: (opts) => makeFakeCoverQueue(opts).queue,
    },
  });

  assert.deepEqual(result.aiFailedBookIds, ['en-echo']);
  assert.equal(result.aiProcessedCount, 0);
  assert.equal(persisted.get('en-echo')?.author, 'Nguyễn Thanh Hiện');
});

test('Auto mode batches publisher, category, summary, cover, and non-qualifying title/author to Gemini when not yet AI-normalized', async () => {
  const vnBookNeedsRestAi = makeBook({
    id: 'vn-needs-rest',
    title: 'Mắt Biếc',
    author: 'Nguyễn Nhật Ánh',
    category: 'Văn học Việt Nam',
    publisher: 'NXB Trẻ',
    summary: 'Câu chuyện tình yêu học trò trong sáng và đầy nuối tiếc ở làng Đo Đo.',
    cover_url: 'https://example.test/mat-biec.jpg',
  });

  const englishBookNeedsAllAi = makeBook({
    id: 'en-needs-all',
    title: 'Chronicles of a village',
    author: 'Nguyen Thanh Hien',
    category: 'Văn học Việt Nam',
    publisher: 'Yale University Press',
    summary:
      'An incantatory poetic novel that interweaves the legends, tragedies, and histories of a village in Vietnam.',
    cover_url: '',
  });

  const batchesByBookId = new Map<string, NormalizeFieldKey[]>();
  const persisted = new Map<string, BookRecord>();

  const result = await runUnifiedLibraryNormalization({
    mode: 'auto',
    target: 'ebook',
    books: [vnBookNeedsRestAi, englishBookNeedsAllAi],
    selectedFields: ALL_SIX_FIELDS,
    onPersistBooks: async (updates) => {
      updates.forEach((u) => persisted.set(u.id, u));
    },
    deps: {
      syncStartupCloudRulesOnce: async () => undefined,
      getActiveLearnedRules: () => [],
      ensureGeminiAccessAvailable: async () => true,
      batchNormalize: async (batchBooks, opts) => {
        for (const b of batchBooks) {
          batchesByBookId.set(b.id, [...(opts?.normalizeFields || [])]);
        }
        const normalized = batchBooks.map((b) => ({
          id: b.id,
          title: b.id === 'en-needs-all' ? 'Ký sự ngôi làng' : b.title,
          author: b.id === 'en-needs-all' ? 'Nguyễn Thanh Hiện' : b.author,
          category: 'Văn học Việt Nam',
          publisher: b.publisher || 'NXB Trẻ',
          summary:
            'Tiểu thuyết giàu chất thơ khắc họa những truyền thuyết và số phận con người tại một ngôi làng Việt Nam.',
          is_ai_normalized: true,
        }));
        await opts?.onChunkComplete?.(normalized, 0);
        return { success: true, normalized, failedChunks: [], stopped: false };
      },
      createStreamingCoverQueue: (opts) =>
        makeFakeCoverQueue(opts, { 'en-needs-all': 'https://example.test/chronicles-vi.jpg' }).queue,
    },
  });

  assert.equal(result.rulesSolvedCount, 0);
  assert.equal(result.aiTargetCount, 2);
  assert.deepEqual(batchesByBookId.get('vn-needs-rest'), [
    'category',
    'publisher',
    'summary',
    'cover_url',
  ]);
  assert.deepEqual(batchesByBookId.get('en-needs-all'), ALL_SIX_FIELDS);
  assert.equal(persisted.get('en-needs-all')?.title, 'Ký sự ngôi làng');
  assert.equal(persisted.get('en-needs-all')?.author, 'Nguyễn Thanh Hiện');
  assert.equal(persisted.get('en-needs-all')?.cover_url, 'https://example.test/chronicles-vi.jpg');
});

