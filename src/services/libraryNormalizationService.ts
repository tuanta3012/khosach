import { BatchNormalizeResult, BookRecord, NormalizeFieldKey } from '../types';
import { log } from '../utils/logger';
import { isMeaningfulChange } from '../utils/fuzzyMatcher';
import {
  isMetadataNotFound,
  resolveMetadataCategory,
  resolveMetadataText,
} from '../utils/metadataSentinel';
import {
  getMissingAiFields,
  isForeignSummary,
  markAiFieldsComplete,
} from '../utils/normalizationProgress';
import { TitleAuthorProposal } from '../utils/pendingReviewStorage';
import {
  createCommunityRulePrepass,
  getActiveLearnedRules,
  guardAiProposalWithRules,
  syncStartupCloudRulesOnce,
} from './curationLearningService';
import {
  batchNormalize,
  BatchNormalizeOptions,
  ensureGeminiAccessAvailable,
} from './geminiService';
import {
  createStreamingCoverQueue,
  PrecomputedCoverHint,
  StreamingCoverQueue,
  StreamingCoverQueueOptions,
} from './bookCoverService';

export type NormalizationExecutionMode = 'auto' | 'manual';
export type NormalizationCollectionTarget = 'paper' | 'ebook';

export interface UnifiedNormalizationProgress {
  phase: 'rules' | 'ai' | 'covers' | 'done';
  rulesSolvedCount: number;
  rulesCleanedCount: number;
  aiTargetCount: number;
  aiProcessedCount: number;
  coverQueuedCount: number;
  coverProcessedCount: number;
  coverFoundCount: number;
  statusMessage: string;
}

export interface UnifiedNormalizationPersistMeta {
  reason: 'rules' | 'ai' | 'cover';
  hasCoverUpdate?: boolean;
}

export interface UnifiedNormalizationDeps {
  syncStartupCloudRulesOnce?: typeof syncStartupCloudRulesOnce;
  getActiveLearnedRules?: typeof getActiveLearnedRules;
  ensureGeminiAccessAvailable?: typeof ensureGeminiAccessAvailable;
  batchNormalize?: (
    books: BookRecord[],
    options?: BatchNormalizeOptions,
  ) => Promise<BatchNormalizeResult>;
  createStreamingCoverQueue?: (options?: StreamingCoverQueueOptions) => StreamingCoverQueue;
}

export interface UnifiedNormalizationOptions {
  mode: NormalizationExecutionMode;
  target: NormalizationCollectionTarget;
  books: readonly BookRecord[];
  selectedFields: readonly NormalizeFieldKey[];
  categoriesList?: readonly string[];
  pendingReviewIds?: ReadonlySet<string>;
  shouldSkipBook?: (book: BookRecord, missingFields: NormalizeFieldKey[]) => boolean;
  onProgress?: (progress: UnifiedNormalizationProgress) => void;
  onPersistBooks: (
    updates: BookRecord[],
    meta: UnifiedNormalizationPersistMeta,
  ) => Promise<void>;
  onUpsertProposals?: (proposals: TitleAuthorProposal[]) => void;
  onUpdateProposalCovers?: (coverByBookId: Map<string, string>) => void;
  stopSignal?: { current: boolean };
  abortSignal?: AbortSignal;
  deps?: UnifiedNormalizationDeps;
}

export interface UnifiedNormalizationResult {
  candidateCount: number;
  rulesSolvedCount: number;
  rulesCleanedCount: number;
  aiTargetCount: number;
  aiProcessedCount: number;
  aiFailedBookIds: string[];
  aiFailureMessages: string[];
  coverQueuedCount: number;
  coverFoundCount: number;
  coverNotFoundCount: number;
  proposalsAddedCount: number;
  updatedBookIds: string[];
  updatedCoverBookIds: string[];
  missingApiKey: boolean;
  stopped: boolean;
}

function hasUsableCoverUrl(coverUrl?: string): boolean {
  const trimmed = (coverUrl || '').trim();
  return Boolean(trimmed && !isMetadataNotFound(trimmed));
}

/**
 * Bộ điều phối chuẩn hóa 6 trường hợp nhất cho cả AI Tự động và Hiệu chỉnh Thủ công (Sách Giấy & Ebook):
 * - Tầng 0: Quy tắc cộng đồng miễn phí (0 tốn AI) -> làm sạch & đánh dấu hoàn tất các trường hợp lệ ngay.
 * - Tầng 1: Gọi Gemini chỉ cho các cuốn còn thiếu trường chữ hoặc chịu quy tắc ngữ nghĩa AI.
 * - Tầng 2: Hàng đợi tìm ảnh bìa song song chạy tức thì ngay từ các sách chỉ thiếu bìa và nhận thêm từng lô AI ngay khi hoàn tất, bật nguồn sách Việt.
 */
export async function runUnifiedLibraryNormalization(
  options: UnifiedNormalizationOptions,
): Promise<UnifiedNormalizationResult> {
  const {
    mode,
    target,
    books,
    selectedFields,
    categoriesList,
    pendingReviewIds,
    shouldSkipBook,
    onProgress,
    onPersistBooks,
    onUpsertProposals,
    onUpdateProposalCovers,
    stopSignal,
    abortSignal,
    deps,
  } = options;

  const isStopped = () => Boolean(stopSignal?.current || abortSignal?.aborted);
  const syncRulesFn = deps?.syncStartupCloudRulesOnce || syncStartupCloudRulesOnce;
  const getRulesFn = deps?.getActiveLearnedRules || getActiveLearnedRules;
  const ensureAiFn = deps?.ensureGeminiAccessAvailable || ensureGeminiAccessAvailable;
  const batchNormalizeFn =
    deps?.batchNormalize ||
    ((batchBooks: BookRecord[], batchOpts?: BatchNormalizeOptions) =>
      batchNormalize(batchBooks, batchOpts));
  const createCoverQueueFn = deps?.createStreamingCoverQueue || createStreamingCoverQueue;

  const activeFields = selectedFields.length > 0 ? [...selectedFields] : [];
  const applyCover = activeFields.includes('cover_url');

  // 0. Đồng bộ Quy tắc cộng đồng 1 lần/phiên (hoặc on-demand ở chế độ Thủ công)
  await syncRulesFn(mode === 'manual').catch(() => undefined);

  const activeRules = getRulesFn();
  const allRules = getRulesFn({ includeDisabled: true });

  const candidates = books.filter((book) => {
    if (pendingReviewIds?.has(book.id)) return false;
    const missing = getMissingAiFields(book, activeFields);
    if (missing.length === 0) return false;
    if (shouldSkipBook?.(book, missing)) return false;
    return true;
  });

  if (candidates.length === 0 || isStopped()) {
    return {
      candidateCount: 0,
      rulesSolvedCount: 0,
      rulesCleanedCount: 0,
      aiTargetCount: 0,
      aiProcessedCount: 0,
      aiFailedBookIds: [],
      aiFailureMessages: [],
      coverQueuedCount: 0,
      coverFoundCount: 0,
      coverNotFoundCount: 0,
      proposalsAddedCount: 0,
      updatedBookIds: [],
      updatedCoverBookIds: [],
      missingApiKey: false,
      stopped: isStopped(),
    };
  }

  const latestBookById = new Map<string, BookRecord>(books.map((b) => [b.id, b]));
  const updatedBookIds = new Set<string>();
  const updatedCoverBookIds = new Set<string>();
  const proposalBookIds = new Set<string>(pendingReviewIds ? Array.from(pendingReviewIds) : []);
  const aiFailedBookIdSet = new Set<string>();
  const aiFailureMessages: string[] = [];

  let rulesSolvedCount = 0;
  let rulesCleanedCount = 0;
  let aiProcessedCount = 0;
  let proposalsAddedCount = 0;
  let aiTargetCount = 0;
  let coverStats = {
    queued: 0,
    processed: 0,
    foundCount: 0,
    notFoundCount: 0,
  };

  const emitProgress = (
    phase: UnifiedNormalizationProgress['phase'],
    statusMessage: string,
  ) => {
    onProgress?.({
      phase,
      rulesSolvedCount,
      rulesCleanedCount,
      aiTargetCount,
      aiProcessedCount,
      coverQueuedCount: coverStats.queued,
      coverProcessedCount: coverStats.processed,
      coverFoundCount: coverStats.foundCount,
      statusMessage,
    });
  };

  // === TẦNG 0: TIỀN XỬ LÝ QUY TẮC CỘNG ĐỒNG (0 TỐN AI) ===
  const prepass = createCommunityRulePrepass({
    activeRules,
    targetFields: activeFields,
    categoriesList,
  });

  const stage0Updates: BookRecord[] = [];
  const coverOnlyTargets: BookRecord[] = [];
  const aiPendingTargets: BookRecord[] = [];

  for (const book of candidates) {
    const res = prepass(book);
    if (res.changed) {
      stage0Updates.push(res.book);
      latestBookById.set(res.book.id, res.book);
      updatedBookIds.add(res.book.id);
      rulesCleanedCount += 1;
    }

    if (res.remainingMissingFields.length === 0) {
      rulesSolvedCount += 1;
    } else if (
      applyCover &&
      res.remainingMissingFields.length === 1 &&
      res.remainingMissingFields[0] === 'cover_url'
    ) {
      coverOnlyTargets.push(res.book);
    } else {
      aiPendingTargets.push(res.book);
    }
  }

  aiTargetCount = aiPendingTargets.length;
  log.info(
    `[UnifiedNormalize] (${mode}/${target}) Phân loại ${candidates.length} cuốn: ` +
      `quy_tắc_xong=${rulesSolvedCount}, chỉ_thiếu_bìa=${coverOnlyTargets.length}, cần_AI=${aiTargetCount}`,
  );

  if (stage0Updates.length > 0 && !isStopped()) {
    await onPersistBooks(stage0Updates, { reason: 'rules' });
  }

  emitProgress(
    'rules',
    rulesSolvedCount > 0
      ? `Quy tắc cộng đồng hoàn tất miễn phí ${rulesSolvedCount} cuốn · Chuẩn bị xử lý ${aiTargetCount + coverOnlyTargets.length} cuốn...`
      : `Đã kiểm tra quy tắc cộng đồng · Đang xử lý ${aiTargetCount + coverOnlyTargets.length} cuốn...`,
  );

  // === TẦNG 2 (CHẠY SONG SONG TỨC THÌ): HÀNG ĐỢI TÌM ẢNH BÌA ===
  const hasAnyCoverWork =
    applyCover &&
    (coverOnlyTargets.length > 0 ||
      aiPendingTargets.some((b) => !hasUsableCoverUrl(b.cover_url)));

  const coverQueue: StreamingCoverQueue | null = hasAnyCoverWork
    ? createCoverQueueFn({
        useAiFallback: true,
        skipGrounding: false,
        catalogWorkers: 12,
        groundingWorkers: mode === 'auto' ? 1 : 2,
        perBookSearchTimeoutMs: 4500,
        parallelProbes: true,
        saveChunkSize: mode === 'auto' ? 12 : 16,
        stopSignal,
        abortSignal,
        onProgress: (prog) => {
          coverStats = {
            queued: prog.queued,
            processed: prog.processed,
            foundCount: prog.foundCount,
            notFoundCount: prog.notFoundCount,
          };
          if (!isStopped()) {
            emitProgress(
              aiTargetCount > 0 && aiProcessedCount < aiTargetCount ? 'ai' : 'covers',
              aiTargetCount > 0 && aiProcessedCount < aiTargetCount
                ? `AI (${aiProcessedCount}/${aiTargetCount}) · Bìa (${prog.processed}/${prog.queued}, khớp ${prog.foundCount})`
                : prog.statusMessage,
            );
          }
        },
        onChunkSave: async (coverUpdates) => {
          if (!coverUpdates || coverUpdates.length === 0) return;
          const coverMap = new Map<string, string>();
          let hasRealCover = false;
          const syncedUpdates: BookRecord[] = coverUpdates.map((cu) => {
            const latest = latestBookById.get(cu.id) || cu;
            const nextCover = (cu.cover_url || '').trim();
            if (nextCover && !isMetadataNotFound(nextCover)) {
              coverMap.set(cu.id, nextCover);
              hasRealCover = true;
            }
            const nextSummary =
              !latest.summary || isMetadataNotFound(latest.summary)
                ? (cu.summary || latest.summary)
                : latest.summary;
            const merged = markAiFieldsComplete(
              {
                ...latest,
                cover_url: cu.cover_url || latest.cover_url,
                ...(nextSummary ? { summary: nextSummary } : {}),
                // Ở chế độ thủ công, sách đang chờ duyệt giữ nguyên title/author gốc đến khi duyệt
                ...(mode === 'manual' && proposalBookIds.has(cu.id)
                  ? { title: latest.title, author: latest.author }
                  : {}),
                is_ai_normalized: true,
                updated_at: Date.now(),
              },
              ['cover_url'],
            );
            latestBookById.set(merged.id, merged);
            updatedBookIds.add(merged.id);
            updatedCoverBookIds.add(merged.id);
            return merged;
          });

          if (coverMap.size > 0) {
            onUpdateProposalCovers?.(coverMap);
          }
          await onPersistBooks(syncedUpdates, {
            reason: 'cover',
            hasCoverUpdate: hasRealCover,
          });
        },
      })
    : null;

  // Đẩy ngay nhóm sách chỉ thiếu ảnh bìa vào hàng đợi tìm bìa (chạy song song với AI text!)
  if (coverQueue && coverOnlyTargets.length > 0 && !isStopped()) {
    const coverOnlyHints = new Map<string, PrecomputedCoverHint>();
    coverOnlyTargets.forEach((b) => {
      coverOnlyHints.set(b.id, { alreadyAnalyzedByAi: false });
    });
    coverQueue.enqueue(coverOnlyTargets, coverOnlyHints);
  }

  // === TẦNG 1: CHUẨN HÓA AI CHO PHẦN DỮ LIỆU CHỮ CÒN THIẾU ===
  let missingApiKey = false;

  if (aiPendingTargets.length > 0 && !isStopped()) {
    const hasAiAccess = await ensureAiFn(abortSignal).catch(() => false);
    if (!hasAiAccess) {
      missingApiKey = true;
      aiPendingTargets.forEach((b) => aiFailedBookIdSet.add(b.id));
    } else {
      const bufferedBookUpdates = new Map<string, BookRecord>();
      const bufferedProposals = new Map<string, TitleAuthorProposal>();
      let lastFlushAt = Date.now();
      let flushChain: Promise<void> = Promise.resolve();

      const flushPhase1 = async (force = false) => {
        const doFlush = async () => {
          const now = Date.now();
          const hasPending = bufferedBookUpdates.size > 0 || bufferedProposals.size > 0;
          if (!hasPending) return;
          const thresholdReached =
            bufferedBookUpdates.size >= 12 ||
            bufferedProposals.size >= 12 ||
            now - lastFlushAt >= 6000;
          if (!force && !thresholdReached) return;

          lastFlushAt = now;
          const proposalsBatch = Array.from(bufferedProposals.values());
          bufferedProposals.clear();
          const updatesBatch = Array.from(bufferedBookUpdates.values());
          bufferedBookUpdates.clear();

          if (proposalsBatch.length > 0 && onUpsertProposals) {
            proposalsAddedCount += proposalsBatch.length;
            onUpsertProposals(proposalsBatch);
          }
          if (updatesBatch.length > 0) {
            await onPersistBooks(updatesBatch, { reason: 'ai' });
          }
        };
        const next = flushChain.then(doFlush, doFlush);
        flushChain = next.catch((err) => {
          log.warn('[UnifiedNormalize] Lỗi ghi lô AI:', err);
        });
        return next;
      };

      let fieldsForCurrentGroup: NormalizeFieldKey[] = activeFields;

      const onChunkComplete = async (normalizedChunk: any[]) => {
        if (!normalizedChunk || normalizedChunk.length === 0) return;
        const chunkCoverBooks: BookRecord[] = [];
        const chunkCoverHints = new Map<string, PrecomputedCoverHint>();

        for (const normItem of normalizedChunk) {
          const orig = latestBookById.get(normItem.id);
          if (!orig) continue;

          const origTitleTrim = (orig.title || '').trim();
          const origAuthorTrim = (orig.author || '').trim();
          const guardedAi = guardAiProposalWithRules(
            { title: origTitleTrim, author: origAuthorTrim },
            {
              title: String(normItem.title || orig.title).trim(),
              author: String(normItem.author || '').trim(),
            },
            allRules,
          );
          const normTitleTrim = guardedAi.title;
          const normAuthorTrim = guardedAi.author;

          const titleMeaningfullyChanged =
            mode === 'manual' &&
            fieldsForCurrentGroup.includes('title') &&
            isMeaningfulChange(origTitleTrim, normTitleTrim, false);
          const authorMeaningfullyChanged =
            mode === 'manual' &&
            fieldsForCurrentGroup.includes('author') &&
            isMeaningfulChange(origAuthorTrim, normAuthorTrim, true);

          const resolvedTitle = !fieldsForCurrentGroup.includes('title')
            ? orig.title
            : titleMeaningfullyChanged
              ? orig.title
              : normTitleTrim || orig.title;
          const resolvedAuthor = !fieldsForCurrentGroup.includes('author')
            ? orig.author
            : authorMeaningfullyChanged
              ? orig.author
              : normAuthorTrim || orig.author?.trim() || 'NONE';
          const enrichedCategory = fieldsForCurrentGroup.includes('category')
            ? resolveMetadataCategory(normItem.category, orig.category)
            : orig.category || 'Chung';
          const enrichedPublisher = fieldsForCurrentGroup.includes('publisher')
            ? resolveMetadataText(normItem.publisher, orig.publisher)
            : orig.publisher || '';
          const origHadForeignSummary =
            fieldsForCurrentGroup.includes('summary') && isForeignSummary(orig.summary);
          const candidateSummary = fieldsForCurrentGroup.includes('summary')
            ? String(normItem.summary || '').trim()
            : '';
          const summaryTranslationFailed =
            origHadForeignSummary &&
            (!candidateSummary ||
              isMetadataNotFound(candidateSummary) ||
              isForeignSummary(candidateSummary));
          if (summaryTranslationFailed) {
            aiFailedBookIdSet.add(orig.id);
            aiFailureMessages.push('AI chưa dịch được bản tóm tắt ngoại ngữ sang tiếng Việt.');
          }
          const enrichedSummary = fieldsForCurrentGroup.includes('summary')
            ? summaryTranslationFailed
              ? orig.summary || ''
              : resolveMetadataText(normItem.summary, orig.summary)
            : orig.summary || '';

          const hasValidExistingCover = hasUsableCoverUrl(orig.cover_url);
          const completedFields = fieldsForCurrentGroup.filter(
            (field) =>
              !(field === 'title' && titleMeaningfullyChanged) &&
              !(field === 'author' && authorMeaningfullyChanged) &&
              !(field === 'summary' && summaryTranslationFailed) &&
              !(field === 'cover_url' && !hasValidExistingCover),
          );

          const updatedBook: BookRecord = markAiFieldsComplete(
            {
              ...orig,
              title: resolvedTitle,
              author: resolvedAuthor,
              category: enrichedCategory,
              publisher: enrichedPublisher,
              ...(enrichedSummary ? { summary: enrichedSummary } : {}),
              ...(hasValidExistingCover ? { cover_url: (orig.cover_url || '').trim() } : {}),
              is_ai_normalized: true,
              updated_at: Date.now(),
            },
            completedFields,
          );

          latestBookById.set(updatedBook.id, updatedBook);
          updatedBookIds.add(updatedBook.id);
          bufferedBookUpdates.set(updatedBook.id, updatedBook);
          if (!summaryTranslationFailed) {
            aiProcessedCount += 1;
          }

          if (mode === 'manual' && (titleMeaningfullyChanged || authorMeaningfullyChanged)) {
            proposalBookIds.add(orig.id);
            bufferedProposals.set(orig.id, {
              bookId: orig.id,
              collection: target,
              originalTitle: orig.title,
              proposedTitle: normTitleTrim,
              initialAiTitle: normTitleTrim,
              titleChanged: titleMeaningfullyChanged,
              originalAuthor: orig.author,
              proposedAuthor: normAuthorTrim,
              initialAiAuthor: normAuthorTrim,
              authorChanged: authorMeaningfullyChanged,
              category: enrichedCategory,
              publisher: enrichedPublisher,
              summary: enrichedSummary,
              cover_url: hasValidExistingCover ? (orig.cover_url || '').trim() : '',
              sources: normItem.sources || [],
              selected: true,
            });
          }

          if (applyCover && !hasValidExistingCover && coverQueue) {
            chunkCoverHints.set(orig.id, {
              alreadyAnalyzedByAi: true,
              ...(normItem.originalTitle
                ? { originalTitle: String(normItem.originalTitle).trim() }
                : {}),
              ...(normItem.isbn ? { isbn: String(normItem.isbn).trim() } : {}),
            });
            chunkCoverBooks.push({
              ...updatedBook,
              title: normTitleTrim || resolvedTitle,
              author: normAuthorTrim || resolvedAuthor,
            });
          }
        }

        await flushPhase1(false);

        // Đẩy ngay sách thiếu bìa của lô vừa xong sang hàng đợi tìm bìa song song!
        if (chunkCoverBooks.length > 0 && coverQueue && !isStopped()) {
          coverQueue.enqueue(chunkCoverBooks, chunkCoverHints);
        }

        if (!isStopped()) {
          const stats = coverQueue ? coverQueue.getStats() : coverStats;
          emitProgress(
            'ai',
            stats.queued > 0
              ? `AI (${aiProcessedCount}/${aiTargetCount}) · Bìa (${stats.processed}/${stats.queued}, khớp ${stats.foundCount})`
              : `Đang hiệu chỉnh AI (${aiProcessedCount}/${aiTargetCount})...`,
          );
        }
      };

      try {
        const aiGroups = new Map<string, { fields: NormalizeFieldKey[]; books: BookRecord[] }>();
        const hasSummarySelected = activeFields.includes('summary');
        for (const book of aiPendingTargets) {
          const missing = getMissingAiFields(book, activeFields);
          if (missing.length === 0) continue;
          // Nếu tóm tắt đang là ngoại ngữ, mở rộng gửi kèm tất cả các trường chữ đang chọn
          // để chuẩn hóa đồng bộ giống hệt nút AI trong trang Giới thiệu sách
          const fields =
            hasSummarySelected && isForeignSummary(book.summary)
              ? activeFields.filter((f) => f !== 'cover_url' || missing.includes('cover_url'))
              : missing;
          const key = fields.join(',');
          const group = aiGroups.get(key) || { fields, books: [] };
          group.books.push(book);
          aiGroups.set(key, group);
        }

        for (const group of aiGroups.values()) {
          if (isStopped()) break;
          fieldsForCurrentGroup = group.fields;
          const groupResult = await batchNormalizeFn(group.books, {
            categories: categoriesList ? [...categoriesList] : undefined,
            normalizeFields: group.fields,
            stopSignal,
            abortSignal,
            withSources: true,
            onChunkComplete,
            onProgress: (status) => {
              if (!isStopped()) {
                const stats = coverQueue ? coverQueue.getStats() : coverStats;
                emitProgress(
                  'ai',
                  stats.queued > 0
                    ? `${status} · Bìa (${stats.foundCount}/${stats.queued})`
                    : status,
                );
              }
            },
          });

          for (const failedChunk of groupResult.failedChunks || []) {
            if (failedChunk.message) aiFailureMessages.push(failedChunk.message);
            for (const failedId of failedChunk.bookIds || []) {
              aiFailedBookIdSet.add(failedId);
              // Nếu AI chữ lỗi nhưng người dùng có chọn tìm bìa, vẫn tìm bìa qua thư mục mở cho sách đó!
              if (applyCover && coverQueue && !isStopped()) {
                const failedBook = latestBookById.get(failedId);
                if (failedBook && !hasUsableCoverUrl(failedBook.cover_url)) {
                  coverQueue.enqueue([failedBook], new Map([[failedId, { alreadyAnalyzedByAi: false }]]));
                }
              }
            }
          }
          if (groupResult.stopped || isStopped()) break;
        }
      } finally {
        await flushPhase1(true);
      }
    }
  }

  // Đánh dấu không còn sách mới đẩy vào hàng đợi bìa và chờ hoàn tất tìm bìa song song
  let coverResult = {
    queuedCount: 0,
    foundCount: 0,
    notFoundCount: 0,
    stopped: isStopped(),
  };
  if (coverQueue) {
    if (missingApiKey && aiPendingTargets.length > 0 && applyCover && !isStopped()) {
      // Nếu thiếu Gemini key khi chạy AI chữ, vẫn tìm bìa miễn phí cho nhóm sách thiếu bìa
      const remainingNeedCover = aiPendingTargets
        .map((b) => latestBookById.get(b.id) || b)
        .filter((b) => !hasUsableCoverUrl(b.cover_url));
      if (remainingNeedCover.length > 0) {
        coverQueue.enqueue(remainingNeedCover);
      }
    }
    coverQueue.markInputComplete();
    coverResult = await coverQueue.waitForIdle();
  }

  emitProgress(
    'done',
    isStopped()
      ? 'Đã dừng hiệu chỉnh an toàn.'
      : `Hoàn tất: Quy tắc cộng đồng (${rulesSolvedCount}), AI (${aiProcessedCount}), Bìa (${coverResult.foundCount})`,
  );

  return {
    candidateCount: candidates.length,
    rulesSolvedCount,
    rulesCleanedCount,
    aiTargetCount,
    aiProcessedCount,
    aiFailedBookIds: Array.from(aiFailedBookIdSet),
    aiFailureMessages: Array.from(new Set(aiFailureMessages)),
    coverQueuedCount: coverResult.queuedCount,
    coverFoundCount: coverResult.foundCount,
    coverNotFoundCount: coverResult.notFoundCount,
    proposalsAddedCount,
    updatedBookIds: Array.from(updatedBookIds),
    updatedCoverBookIds: Array.from(updatedCoverBookIds),
    missingApiKey,
    stopped: isStopped(),
  };
}
