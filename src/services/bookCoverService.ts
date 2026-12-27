import { log } from '../utils/logger';
import { BookRecord } from '../types';
import {
  BookCoverCandidate,
  findBookCoverCandidates,
  verifyCoverImageLoadable,
  fetchOgImageFromBookPage,
} from './bookLookupService';
import {
  ensureGeminiAccessAvailable,
  getEffectiveGeminiKeys,
  getSafeAiConcurrency,
  resolveBookCoverQueriesBatch,
  searchBookCoverWithGeminiGrounding,
} from './geminiService';
import { isMetadataNotFound } from '../utils/metadataSentinel';

export interface BatchCoverProgress {
  phase: 'catalog' | 'ai-hints' | 'ai-grounding' | 'done';
  processed: number;
  total: number;
  foundCount: number;
  statusMessage: string;
}

export interface PrecomputedCoverHint {
  originalTitle?: string;
  isbn?: string;
  searchQuery?: string;
  alreadyAnalyzedByAi?: boolean;
}

export interface BatchFindCoversOptions {
  overwriteExisting?: boolean;
  enrichSummary?: boolean;
  useAiFallback?: boolean;
  skipGrounding?: boolean;
  catalogWorkers?: number;
  perBookSearchTimeoutMs?: number;
  parallelProbes?: boolean;
  saveChunkSize?: number;
  precomputedHints?: Map<string, PrecomputedCoverHint>;
  stopSignal?: { current: boolean };
  onProgress?: (progress: BatchCoverProgress) => void;
  onChunkSave?: (updatedBooks: BookRecord[]) => Promise<void>;
}

export interface BatchFindCoversResult {
  updatedCount: number;
  processedCount: number;
  stopped: boolean;
}

export function createNotFoundCoverUpdate(book: BookRecord): BookRecord {
  const currentCover = (book.cover_url || '').trim();
  return {
    ...book,
    cover_url: currentCover && !isMetadataNotFound(currentCover) ? currentCover : 'NONE',
    updated_at: Date.now(),
  };
}

export function getBooksNeedingCoverSearch(
  books: BookRecord[],
  overwriteExisting: boolean,
  enrichSummary: boolean,
): BookRecord[] {
  if (overwriteExisting) return [...books];
  return books.filter((book) => {
    const cover = (book.cover_url || '').trim();
    const hasCover = Boolean(cover && !isMetadataNotFound(cover));
    const hasSummary = Boolean(book.summary && book.summary.trim());
    return enrichSummary ? !hasCover || !hasSummary : !hasCover;
  });
}

/**
 * Chọn ứng viên ảnh bìa đầu tiên thực sự tải được trên thiết bị.
 */
export async function pickFirstLoadableCover(
  candidates: BookCoverCandidate[],
  maxProbe = 4,
  timeoutMs = 2800,
  parallel = false,
): Promise<BookCoverCandidate | null> {
  const candidatesToProbe = candidates.slice(0, maxProbe);
  if (parallel) {
    const results = await Promise.all(
      candidatesToProbe.map((candidate) => verifyCoverImageLoadable(candidate.coverUrl, timeoutMs)),
    );
    return candidatesToProbe.find((_candidate, index) => results[index]) || null;
  }

  for (const cand of candidatesToProbe) {
    const ok = await verifyCoverImageLoadable(cand.coverUrl, timeoutMs);
    if (ok) return cand;
  }
  return null;
}

/**
 * Tìm đa nguồn ứng viên ảnh bìa cho 1 cuốn sách (dùng cho Modal thêm/sửa sách).
 * Kết hợp các nguồn mở trước, sau đó tự động bổ sung Gemini + Google Search Grounding nếu chưa đủ.
 */
export async function findBookCoverCandidatesFull(
  title: string,
  author = '',
  publisher = '',
  options?: { allowAi?: boolean; stopSignal?: { current: boolean } }
): Promise<BookCoverCandidate[]> {
  const cleanTitle = (title || '').trim();
  if (!cleanTitle) return [];

  let candidates = await findBookCoverCandidates(cleanTitle, author);

  const allowAi = options?.allowAi !== false;
  if (allowAi && !options?.stopSignal?.current && (candidates.length === 0 || candidates[0].score < 85)) {
    const hasAi = await ensureGeminiAccessAvailable();
    if (hasAi) {
      const emptyGrounding: {
        pageUrls: string[];
        directImageUrls: string[];
        isbn?: string;
        originalTitle?: string;
      } = { pageUrls: [], directImageUrls: [] };

      const [batchHints, grounding] = await Promise.all([
        resolveBookCoverQueriesBatch(
          [{ id: 'single', title: cleanTitle, author, publisher }],
          options?.stopSignal
        ).catch(() => []),
        candidates.length === 0
          ? searchBookCoverWithGeminiGrounding(cleanTitle, author, publisher, options?.stopSignal).catch(
              () => emptyGrounding
            )
          : Promise.resolve(emptyGrounding),
      ]);

      const hint = batchHints[0];
      const extraOrig = grounding.originalTitle || hint?.originalTitle || '';
      const extraIsbn = grounding.isbn || hint?.isbn || '';

      if (extraOrig || extraIsbn || hint?.searchQuery) {
        const aiCatalogResults = await findBookCoverCandidates(cleanTitle, author, {
          originalTitle: extraOrig,
          originalAuthor: hint?.originalAuthor,
          altSearchQuery: hint?.searchQuery,
          isbn: extraIsbn,
          skipCache: true,
        });
        candidates = [...candidates, ...aiCatalogResults];
      }

      for (const directUrl of grounding.directImageUrls || []) {
        candidates.push({
          coverUrl: directUrl,
          title: cleanTitle,
          author,
          provider: 'Web',
          score: 80,
        });
      }

      if ((grounding.pageUrls || []).length > 0 && candidates.length < 3) {
        const ogResults = await Promise.all(
          grounding.pageUrls.slice(0, 3).map(async (pageUrl) => {
            const img = await fetchOgImageFromBookPage(pageUrl);
            if (!img) return null;
            return {
              coverUrl: img,
              title: cleanTitle,
              author,
              provider: 'Web' as const,
              score: 78,
              sourceUrl: pageUrl,
            } as BookCoverCandidate;
          })
        );
        for (const item of ogResults) {
          if (item) candidates.push(item);
        }
      }
    }
  }

  // Khử trùng và xác thực nhanh các ứng viên hàng đầu
  const dedupedMap = new Map<string, BookCoverCandidate>();
  for (const cand of candidates) {
    if (!cand.coverUrl) continue;
    const prev = dedupedMap.get(cand.coverUrl);
    if (!prev || cand.score > prev.score) {
      dedupedMap.set(cand.coverUrl, cand);
    }
  }

  const sorted = Array.from(dedupedMap.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);

  const verified: BookCoverCandidate[] = [];
  await Promise.all(
    sorted.map(async (cand) => {
      const ok = await verifyCoverImageLoadable(cand.coverUrl, 4500);
      if (ok) verified.push(cand);
    })
  );

  return verified.sort((a, b) => b.score - a.score);
}

/**
 * Tìm 1 URL ảnh bìa hợp lệ tốt nhất cho 1 cuốn sách (kết hợp thư mục mở + AI fallback nếu cần).
 * Trả về 'NONE' nếu không tìm thấy ảnh bìa trực tuyến khả dụng.
 */
export async function resolveCoverUrlForBook(
  title: string,
  author = '',
  publisher = '',
  options?: { existingCoverUrl?: string; forceRefresh?: boolean; allowAi?: boolean; stopSignal?: { current: boolean } }
): Promise<string> {
  const existing = (options?.existingCoverUrl || '').trim();
  if (!options?.forceRefresh && existing && existing.toUpperCase() !== 'NONE') {
    return existing;
  }
  if (options?.stopSignal?.current) {
    return existing || '';
  }

  try {
    const candidates = await findBookCoverCandidatesFull(title, author, publisher, {
      allowAi: options?.allowAi !== false,
      stopSignal: options?.stopSignal,
    });
    if (candidates.length > 0 && candidates[0].coverUrl) {
      return candidates[0].coverUrl;
    }
  } catch (err) {
    log.warn('[CoverResolve] Không tìm được ảnh bìa:', title, err);
  }

  return options?.stopSignal?.current ? existing : 'NONE';
}

/**
 * Tìm & cập nhật ảnh bìa và tóm tắt hàng loạt cho kho sách:
 * - Vòng 1: Tra cứu miễn phí siêu tốc qua Goodreads, Apple Books, Open Library, Google Books, Wikipedia.
 * - Vòng 2 (cho sách còn thiếu bìa hoặc tóm tắt): Dùng Gemini giải mã tên gốc/ISBN + tạo tóm tắt nội dung 1-3 câu.
 * - Vòng 3 (cho sách Việt Nam đặc thù còn thiếu): Dùng Gemini Search Grounding + og:image.
 * - Đánh dấu 'NONE' ở cột H nếu không tìm thấy bìa để không bị quét lại các lần sau.
 */
export async function batchFindBookCovers(
  books: BookRecord[],
  options: BatchFindCoversOptions = {}
): Promise<BatchFindCoversResult> {
  const {
    overwriteExisting = false,
    enrichSummary = true,
    useAiFallback = true,
    skipGrounding = false,
    catalogWorkers = 12,
    perBookSearchTimeoutMs,
    parallelProbes = false,
    saveChunkSize = 24,
    precomputedHints,
    stopSignal,
    onProgress,
    onChunkSave,
  } = options;

  const targetBooks = getBooksNeedingCoverSearch(books, overwriteExisting, enrichSummary);

  if (targetBooks.length === 0) {
    onProgress?.({
      phase: 'done',
      processed: 0,
      total: 0,
      foundCount: 0,
      statusMessage: 'Tất cả sách đã có ảnh bìa và tóm tắt.',
    });
    return { updatedCount: 0, processedCount: 0, stopped: false };
  }

  const batchStartedAt = Date.now();
  let totalFound = 0;
  let totalProcessed = 0;
  const pendingSaveBuffer: BookRecord[] = [];
  const foundIds = new Set<string>();
  const notFoundSavedIds = new Set<string>();
  const summaryMap = new Map<string, string>();
  const effectiveSaveChunkSize = Math.max(1, saveChunkSize);

  log.info(
    `[CoverBatch] Bắt đầu tìm bìa: ${targetBooks.length} cuốn • workers=${catalogWorkers} • useAiFallback=${useAiFallback} • skipGrounding=${skipGrounding}`
  );

  const flushSaves = async (force = false) => {
    if (pendingSaveBuffer.length === 0) return;
    if (!force && pendingSaveBuffer.length < effectiveSaveChunkSize) return;
    const batch = pendingSaveBuffer.splice(0, pendingSaveBuffer.length);
    if (onChunkSave) {
      await onChunkSave(batch);
    }
  };

  const recordBookCover = async (book: BookRecord, coverUrl: string, summary?: string) => {
    foundIds.add(book.id);
    totalFound += 1;
    const finalSummary = (summary && summary.trim()) || summaryMap.get(book.id) || book.summary;
    pendingSaveBuffer.push({
      ...book,
      cover_url: coverUrl,
      ...(finalSummary ? { summary: finalSummary } : {}),
      updated_at: Date.now(),
    });
    await flushSaves(false);
  };

  const recordBookWithoutCover = async (book: BookRecord) => {
    notFoundSavedIds.add(book.id);
    pendingSaveBuffer.push(createNotFoundCoverUpdate(book));
    await flushSaves(false);
  };

  // === VÒNG 1: TRA CỨU THƯ MỤC MỞ MIỄN PHÍ SONG SONG ===
  const v1StartedAt = Date.now();
  let catalogIdx = 0;
  const CATALOG_WORKERS = Math.max(1, Math.min(catalogWorkers, targetBooks.length));

  const runCatalogWorker = async () => {
    while (catalogIdx < targetBooks.length) {
      if (stopSignal?.current) break;
      const idx = catalogIdx++;
      if (idx >= targetBooks.length) break;

      const book = targetBooks[idx];
      // Nếu đã có cover và chỉ cần tóm tắt thì bỏ qua Vòng 1 catalog cover
      if (book.cover_url && book.cover_url.trim() && book.cover_url.trim().toUpperCase() !== 'NONE' && !overwriteExisting) {
        totalProcessed += 1;
        continue;
      }

      let best: BookCoverCandidate | null = null;
      try {
        const preHint = precomputedHints?.get(book.id);
        const candidates = await findBookCoverCandidates(book.title, book.author || '', {
          ...(preHint?.originalTitle ? { originalTitle: preHint.originalTitle } : {}),
          ...(preHint?.isbn ? { isbn: preHint.isbn } : {}),
          ...(preHint?.searchQuery ? { altSearchQuery: preHint.searchQuery } : {}),
          ...(perBookSearchTimeoutMs !== undefined
            ? { maxWaitMs: perBookSearchTimeoutMs }
            : {}),
        });
        best = await pickFirstLoadableCover(candidates, 2, 2400, parallelProbes);
      } catch (err) {
        log.warn('[CoverBatch] Catalog lookup warning:', book.title, err);
      }
      if (stopSignal?.current) break;
      if (best) {
        await recordBookCover(book, best.coverUrl);
      } else if (perBookSearchTimeoutMs !== undefined && !useAiFallback && skipGrounding) {
        await recordBookWithoutCover(book);
      }

      totalProcessed += 1;
      onProgress?.({
        phase: 'catalog',
        processed: totalProcessed,
        total: targetBooks.length,
        foundCount: totalFound,
        statusMessage: `Đang tìm bìa (${totalProcessed}/${targetBooks.length}) • Đã khớp ${totalFound} bìa`,
      });
    }
  };

  await Promise.all(Array.from({ length: CATALOG_WORKERS }, () => runCatalogWorker()));
  await flushSaves(true);

  log.info(
    `[CoverBatch] Xong Vòng 1 (catalog) sau ${((Date.now() - v1StartedAt) / 1000).toFixed(1)}s: ` +
      `khớp ${totalFound}/${targetBooks.length} cuốn`
  );

  if (stopSignal?.current) {
    return {
      updatedCount: totalFound,
      processedCount: totalProcessed,
      stopped: true,
    };
  }

  // === VÒNG 2 & 3: BỔ SUNG BẰNG GEMINI AI CHO CÁC CUỐN CÒN THIẾU BÌA HOẶC TÓM TẮT ===
  const remainingBooks = targetBooks.filter((b) => {
    const missingCover = !foundIds.has(b.id);
    const missingSummary = enrichSummary && (!b.summary || !b.summary.trim());
    if (missingSummary) return true;
    if (!missingCover) return false;
    // Nếu Phase 1 (batchNormalize) đã phân tích cuốn này rồi hoặc đã có hint thì không gọi AI hint lặp lại
    const pre = precomputedHints?.get(b.id);
    if (pre?.alreadyAnalyzedByAi || pre?.originalTitle || pre?.isbn) {
      return false;
    }
    return true;
  });

  if (useAiFallback && (remainingBooks.length > 0 || (!skipGrounding && targetBooks.some((b) => !foundIds.has(b.id)))) && (await ensureGeminiAccessAvailable())) {
    const keys = getEffectiveGeminiKeys();
    const concurrency = getSafeAiConcurrency(keys.length, 12);

    // Vòng 2: Giải mã tên gốc quốc tế / từ khóa sạch / ISBN + Tóm tắt nội dung theo lô 10 cuốn
    const CHUNK_SIZE = 10;
    const chunks: BookRecord[][] = [];
    for (let i = 0; i < remainingBooks.length; i += CHUNK_SIZE) {
      chunks.push(remainingBooks.slice(i, i + CHUNK_SIZE));
    }

    let chunkCursor = 0;
    let aiProcessed = 0;
    const v2StartedAt = Date.now();
    if (chunks.length > 0) {
      log.info(
        `[CoverBatch] Vòng 2 (AI hints): ${remainingBooks.length} cuốn -> ${chunks.length} lô với ${Math.min(concurrency, chunks.length)} luồng`
      );
    }

    const runAiHintWorker = async (workerIdx: number) => {
      const pinnedKey = keys.length > 0 ? keys[workerIdx % keys.length] : undefined;
      const staggerMs = keys.length >= 4 ? 120 : 300;
      if (workerIdx > 0) {
        await new Promise((r) => setTimeout(r, workerIdx * staggerMs));
      }
      while (chunkCursor < chunks.length) {
        if (stopSignal?.current) break;
        const cIdx = chunkCursor++;
        if (cIdx >= chunks.length) break;

        const chunk = chunks[cIdx];
        const hints = await resolveBookCoverQueriesBatch(
          chunk.map((b) => ({ id: b.id, title: b.title, author: b.author, publisher: b.publisher })),
          stopSignal,
          pinnedKey
        );
        const hintMap = new Map(hints.map((h) => [h.id, h]));

        await Promise.all(
          chunk.map(async (book) => {
            if (stopSignal?.current) return;
            const hint = hintMap.get(book.id);
            if (hint?.summary) {
              summaryMap.set(book.id, hint.summary);
            }
            if (!foundIds.has(book.id) && hint && (hint.originalTitle || hint.searchQuery || hint.isbn)) {
              const candidates = await findBookCoverCandidates(book.title, book.author || '', {
                originalTitle: hint.originalTitle,
                originalAuthor: hint.originalAuthor,
                altSearchQuery: hint.searchQuery,
                isbn: hint.isbn,
                skipCache: true,
              });
              const best = await pickFirstLoadableCover(candidates, 2, 2400);
              if (best) {
                await recordBookCover(book, best.coverUrl, hint.summary);
              }
            }
            aiProcessed += 1;
            onProgress?.({
              phase: 'ai-hints',
              processed: aiProcessed,
              total: remainingBooks.length,
              foundCount: totalFound,
              statusMessage: `AI phân tích tên gốc/ISBN (${aiProcessed}/${remainingBooks.length}) • Tổng ${totalFound} bìa`,
            });
          })
        );
      }
    };

    if (chunks.length > 0) {
      await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, (_, i) => runAiHintWorker(i)));
      await flushSaves(true);
      log.info(
        `[CoverBatch] Xong Vòng 2 sau ${((Date.now() - v2StartedAt) / 1000).toFixed(1)}s • Tổng khớp=${totalFound} bìa`
      );
    }

    // Vòng 3: Google Search Grounding (chỉ chạy khi không skipGrounding)
    const stillMissing = targetBooks.filter((b) => !foundIds.has(b.id));
    if (!skipGrounding && !stopSignal?.current && stillMissing.length > 0) {
      const v3StartedAt = Date.now();
      let groundCursor = 0;
      let groundProcessed = 0;
      const groundWorkers = Math.max(1, Math.min(keys.length, 6, stillMissing.length));
      log.info(`[CoverBatch] Vòng 3 (AI Grounding): ${stillMissing.length} cuốn với ${groundWorkers} luồng`);

      const runGroundWorker = async (wIdx: number) => {
        const pinnedKey = keys.length > 0 ? keys[wIdx % keys.length] : undefined;
        if (wIdx > 0) await new Promise((r) => setTimeout(r, wIdx * 150));
        while (groundCursor < stillMissing.length) {
          if (stopSignal?.current) break;
          const gIdx = groundCursor++;
          if (gIdx >= stillMissing.length) break;

          const book = stillMissing[gIdx];
          try {
            const ground = await searchBookCoverWithGeminiGrounding(
              book.title,
              book.author || '',
              book.publisher || '',
              stopSignal,
              pinnedKey
            );

            const extraCandidates: BookCoverCandidate[] = [];
            for (const url of ground.directImageUrls || []) {
              extraCandidates.push({
                coverUrl: url,
                title: book.title,
                author: book.author || '',
                provider: 'Web',
                score: 82,
              });
            }

            if (ground.isbn || ground.originalTitle) {
              const catMore = await findBookCoverCandidates(book.title, book.author || '', {
                originalTitle: ground.originalTitle,
                isbn: ground.isbn,
                skipCache: true,
              });
              extraCandidates.push(...catMore);
            }

            if (extraCandidates.length === 0 && (ground.pageUrls || []).length > 0) {
              for (const pageUrl of ground.pageUrls.slice(0, 2)) {
                if (stopSignal?.current) break;
                const ogImg = await fetchOgImageFromBookPage(pageUrl);
                if (ogImg) {
                  extraCandidates.push({
                    coverUrl: ogImg,
                    title: book.title,
                    author: book.author || '',
                    provider: 'Web',
                    score: 76,
                    sourceUrl: pageUrl,
                  });
                }
              }
            }

            const verified = await pickFirstLoadableCover(extraCandidates, 3, 2600);
            if (verified) {
              await recordBookCover(book, verified.coverUrl, summaryMap.get(book.id));
            }
          } catch {}

          groundProcessed += 1;
          onProgress?.({
            phase: 'ai-grounding',
            processed: groundProcessed,
            total: stillMissing.length,
            foundCount: totalFound,
            statusMessage: `Tìm web cho sách Việt (${groundProcessed}/${stillMissing.length}) • Tổng ${totalFound} bìa`,
          });
        }
      };

      await Promise.all(Array.from({ length: groundWorkers }, (_, i) => runGroundWorker(i)));
      await flushSaves(true);
      log.info(
        `[CoverBatch] Xong Vòng 3 sau ${((Date.now() - v3StartedAt) / 1000).toFixed(1)}s • Tổng khớp=${totalFound} bìa`
      );
    }
  }

  // Đánh dấu 'NONE' ở cột H cho các sách không tìm thấy bìa để không quét lại lần sau
  if (!stopSignal?.current) {
    const notFoundBooks = targetBooks.filter((b) => !foundIds.has(b.id) && !notFoundSavedIds.has(b.id));
    for (const book of notFoundBooks) {
      const summaryToSave = summaryMap.get(book.id) || book.summary;
      const currentCover = (book.cover_url || '').trim();
      const finalCover = currentCover && !isMetadataNotFound(currentCover) ? currentCover : 'NONE';
      pendingSaveBuffer.push({
        ...book,
        cover_url: finalCover,
        ...(summaryToSave ? { summary: summaryToSave } : {}),
        updated_at: Date.now(),
      });
    }
    await flushSaves(true);
  }

  log.info(
    `[CoverBatch] Hoàn tất sau ${((Date.now() - batchStartedAt) / 1000).toFixed(1)}s: ` +
      `đã cập nhật ${totalFound}/${targetBooks.length} bìa (NONE=${targetBooks.length - totalFound})`
  );

  onProgress?.({
    phase: 'done',
    processed: targetBooks.length,
    total: targetBooks.length,
    foundCount: totalFound,
    statusMessage: `Hoàn tất: đã cập nhật ${totalFound} ảnh bìa.`,
  });

  return {
    updatedCount: totalFound,
    processedCount: targetBooks.length,
    stopped: Boolean(stopSignal?.current),
  };
}

export interface StreamingCoverProgress {
  queued: number;
  processed: number;
  foundCount: number;
  notFoundCount: number;
  activeGrounding: number;
  statusMessage: string;
}

export interface StreamingCoverQueueDeps {
  findBookCoverCandidates?: typeof findBookCoverCandidates;
  pickFirstLoadableCover?: typeof pickFirstLoadableCover;
  ensureGeminiAccessAvailable?: typeof ensureGeminiAccessAvailable;
  resolveBookCoverQueriesBatch?: typeof resolveBookCoverQueriesBatch;
  searchBookCoverWithGeminiGrounding?: typeof searchBookCoverWithGeminiGrounding;
  fetchOgImageFromBookPage?: typeof fetchOgImageFromBookPage;
  getEffectiveGeminiKeys?: typeof getEffectiveGeminiKeys;
}

export interface StreamingCoverQueueOptions {
  useAiFallback?: boolean;
  skipGrounding?: boolean;
  catalogWorkers?: number;
  groundingWorkers?: number;
  perBookSearchTimeoutMs?: number;
  parallelProbes?: boolean;
  saveChunkSize?: number;
  stopSignal?: { current: boolean };
  abortSignal?: AbortSignal;
  onProgress?: (progress: StreamingCoverProgress) => void;
  onChunkSave?: (updatedBooks: BookRecord[]) => Promise<void>;
  deps?: StreamingCoverQueueDeps;
}

export interface StreamingCoverQueueResult {
  queuedCount: number;
  processedCount: number;
  foundCount: number;
  notFoundCount: number;
  stopped: boolean;
}

export interface StreamingCoverQueue {
  enqueue: (books: readonly BookRecord[], hints?: ReadonlyMap<string, PrecomputedCoverHint>) => void;
  markInputComplete: () => void;
  waitForIdle: () => Promise<StreamingCoverQueueResult>;
  getStats: () => StreamingCoverProgress;
}

/**
 * Hàng đợi tìm ảnh bìa song song theo dòng (Streaming):
 * - Bắt đầu tìm ngay khi nhận các sách thiếu bìa đầu tiên hoặc ngay khi từng lô AI hoàn tất.
 * - Tầng 1: Tra cứu song song các nguồn mở + nguồn Việt miễn phí (Goodreads, Apple Books VN, Open Library, Google Books, Vi Wikipedia, Tiki).
 * - Tầng 2 (tùy chọn): Dùng Gemini gợi ý tên gốc/ISBN cho các cuốn chưa có gợi ý.
 * - Tầng 3 (tùy chọn): Dùng Gemini Search Grounding + og:image cho sách Việt đặc thù.
 * - Chỉ lưu sentinel 'NONE' sau khi toàn bộ các tầng kích hoạt đều không tìm thấy bìa khả dụng.
 */
export function createStreamingCoverQueue(
  options: StreamingCoverQueueOptions = {},
): StreamingCoverQueue {
  const {
    useAiFallback = true,
    skipGrounding = false,
    catalogWorkers = 12,
    groundingWorkers = 2,
    perBookSearchTimeoutMs = 4500,
    parallelProbes = true,
    saveChunkSize = 18,
    stopSignal,
    abortSignal,
    onProgress,
    onChunkSave,
    deps,
  } = options;

  const findCandidatesFn = deps?.findBookCoverCandidates || findBookCoverCandidates;
  const pickCoverFn = deps?.pickFirstLoadableCover || pickFirstLoadableCover;
  const ensureAiFn = deps?.ensureGeminiAccessAvailable || ensureGeminiAccessAvailable;
  const resolveQueriesBatchFn = deps?.resolveBookCoverQueriesBatch || resolveBookCoverQueriesBatch;
  const searchGroundingFn = deps?.searchBookCoverWithGeminiGrounding || searchBookCoverWithGeminiGrounding;
  const fetchOgImgFn = deps?.fetchOgImageFromBookPage || fetchOgImageFromBookPage;
  const getKeysFn = deps?.getEffectiveGeminiKeys || getEffectiveGeminiKeys;

  const isStopped = () => Boolean(stopSignal?.current || abortSignal?.aborted);
  const enqueuedIds = new Set<string>();
  const hintsMap = new Map<string, PrecomputedCoverHint>();

  const catalogQueue: BookRecord[] = [];
  const aiHintQueue: BookRecord[] = [];
  const groundingQueue: BookRecord[] = [];
  const pendingSaveBuffer: BookRecord[] = [];

  let inputCompleted = false;
  let totalQueued = 0;
  let totalProcessed = 0;
  let foundCount = 0;
  let notFoundCount = 0;
  let activeCatalogWorkers = 0;
  let activeAiHintWorkers = 0;
  let activeGroundingWorkers = 0;
  let activeDisabledDrainCount = 0;
  let aiFallbackDisabled = !useAiFallback;
  let groundingDisabled = !useAiFallback || skipGrounding;
  let aiAccessChecked = false;
  let aiAccessAvailable = false;
  let aiHintBatchSeq = 0;
  let groundingAttemptSeq = 0;
  let groundingCooldownUntil = 0;
  let consecutiveGroundingQuotaErrors = 0;

  let flushChain: Promise<void> = Promise.resolve();
  let idlePromise: Promise<StreamingCoverQueueResult> | null = null;
  let resolveIdle: ((res: StreamingCoverQueueResult) => void) | null = null;

  const waitAbortable = (ms: number): Promise<boolean> => {
    if (ms <= 0) return Promise.resolve(!isStopped());
    if (isStopped()) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        abortSignal?.removeEventListener('abort', onAbort);
        resolve(!isStopped());
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      abortSignal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  const emitProgress = (statusMessage?: string) => {
    const fallbackMessage =
      totalQueued === 0
        ? 'Chưa có sách cần tìm ảnh bìa.'
        : `Tìm bìa song song (${totalProcessed}/${totalQueued}) • Đã khớp ${foundCount} bìa`;
    onProgress?.({
      queued: totalQueued,
      processed: totalProcessed,
      foundCount,
      notFoundCount,
      activeGrounding: activeGroundingWorkers,
      statusMessage: statusMessage || fallbackMessage,
    });
  };

  const ensureAiChecked = async (): Promise<boolean> => {
    if (aiFallbackDisabled) return false;
    if (!aiAccessChecked) {
      aiAccessChecked = true;
      aiAccessAvailable = await ensureAiFn(abortSignal).catch(() => false);
      if (!aiAccessAvailable) {
        aiFallbackDisabled = true;
        groundingDisabled = true;
      }
    }
    return aiAccessAvailable;
  };

  const flushSaves = (force = false): Promise<void> => {
    const task = flushChain.then(async () => {
      if (pendingSaveBuffer.length === 0) return;
      if (!force && pendingSaveBuffer.length < Math.max(1, saveChunkSize)) return;
      const batch = pendingSaveBuffer.splice(0, pendingSaveBuffer.length);
      if (batch.length > 0 && onChunkSave) {
        await onChunkSave(batch);
      }
    });
    flushChain = task.catch((err) => {
      log.warn('[StreamingCover] Lỗi lưu lô ảnh bìa:', err);
    });
    return task;
  };

  const recordFoundCover = async (book: BookRecord, coverUrl: string, summary?: string) => {
    foundCount += 1;
    totalProcessed += 1;
    const finalSummary = (summary && summary.trim()) || book.summary;
    pendingSaveBuffer.push({
      ...book,
      cover_url: coverUrl,
      ...(finalSummary ? { summary: finalSummary } : {}),
      updated_at: Date.now(),
    });
    emitProgress();
    await flushSaves(false);
  };

  const finalizeNotFound = async (book: BookRecord) => {
    totalProcessed += 1;
    if (isStopped()) {
      emitProgress();
      return;
    }
    notFoundCount += 1;
    pendingSaveBuffer.push(createNotFoundCoverUpdate(book));
    emitProgress();
    await flushSaves(false);
  };

  const drainDisabledGroundingQueue = async () => {
    if (!groundingDisabled || groundingQueue.length === 0) return;
    activeDisabledDrainCount += 1;
    try {
      const leftover = groundingQueue.splice(0, groundingQueue.length);
      for (const book of leftover) {
        await finalizeNotFound(book);
      }
    } finally {
      activeDisabledDrainCount -= 1;
      void tryFinish();
    }
  };

  const handleCatalogMiss = async (book: BookRecord) => {
    if (isStopped()) {
      totalProcessed += 1;
      emitProgress();
      return;
    }
    const hint = hintsMap.get(book.id);
    const needsAiHint =
      !aiFallbackDisabled &&
      !hint?.alreadyAnalyzedByAi &&
      !hint?.originalTitle &&
      !hint?.isbn;
    if (needsAiHint && (await ensureAiChecked())) {
      aiHintQueue.push(book);
      pumpWorkers();
      return;
    }
    if (!groundingDisabled && (await ensureAiChecked())) {
      groundingQueue.push(book);
      pumpWorkers();
      return;
    }
    await finalizeNotFound(book);
  };

  const tryFinish = async () => {
    if (
      !inputCompleted ||
      catalogQueue.length > 0 ||
      aiHintQueue.length > 0 ||
      groundingQueue.length > 0 ||
      activeCatalogWorkers > 0 ||
      activeAiHintWorkers > 0 ||
      activeGroundingWorkers > 0 ||
      activeDisabledDrainCount > 0
    ) {
      return;
    }
    await flushSaves(true);
    if (resolveIdle) {
      const done = resolveIdle;
      resolveIdle = null;
      log.info(
        `[StreamingCover] Hoàn tất hàng đợi: tổng=${totalQueued}, khớp=${foundCount}, NONE=${notFoundCount}, dừng=${isStopped()}`,
      );
      done({
        queuedCount: totalQueued,
        processedCount: totalProcessed,
        foundCount,
        notFoundCount,
        stopped: isStopped(),
      });
    }
  };

  const runCatalogWorker = async () => {
    activeCatalogWorkers += 1;
    try {
      while (catalogQueue.length > 0 && !isStopped()) {
        const book = catalogQueue.shift();
        if (!book) break;
        const hint = hintsMap.get(book.id);
        let best: BookCoverCandidate | null = null;
        try {
          const candidates = await findCandidatesFn(book.title, book.author || '', {
            ...(hint?.originalTitle ? { originalTitle: hint.originalTitle } : {}),
            ...(hint?.isbn ? { isbn: hint.isbn } : {}),
            ...(hint?.searchQuery ? { altSearchQuery: hint.searchQuery } : {}),
            maxWaitMs: perBookSearchTimeoutMs,
          });
          if (!isStopped()) {
            best = await pickCoverFn(candidates, 3, 2400, parallelProbes);
          }
        } catch (err) {
          log.warn('[StreamingCover] Catalog lookup warning:', book.title, err);
        }
        if (best) {
          await recordFoundCover(book, best.coverUrl);
        } else {
          await handleCatalogMiss(book);
        }
      }
    } finally {
      activeCatalogWorkers -= 1;
      pumpWorkers();
      void tryFinish();
    }
  };

  const drainAiHintPool = async () => {
    activeAiHintWorkers += 1;
    try {
      while (
        !isStopped() &&
        !aiFallbackDisabled &&
        (aiHintQueue.length >= 10 || (inputCompleted && catalogQueue.length === 0 && activeCatalogWorkers === 0 && aiHintQueue.length > 0))
      ) {
        const batch = aiHintQueue.splice(0, 10);
        if (batch.length === 0) break;
        if (!(await ensureAiChecked())) {
          for (const b of batch) await finalizeNotFound(b);
          break;
        }
        const keys = getKeysFn();
        const batchSeq = aiHintBatchSeq++;
        const pinnedKey = keys.length > 0 ? keys[batchSeq % keys.length] : undefined;
        const batchNeedsSummary = batch.some(
          (b) => !b.summary || !b.summary.trim() || isMetadataNotFound(b.summary),
        );
        const hints = await resolveQueriesBatchFn(
          batch.map((b) => ({ id: b.id, title: b.title, author: b.author, publisher: b.publisher })),
          stopSignal,
          pinnedKey,
          {
            abortSignal,
            includeSummary: batchNeedsSummary,
            priority: 'normal',
          },
        ).catch(() => []);
        const hintById = new Map(hints.map((h) => [h.id, h]));

        let pushedToGrounding = false;
        await Promise.all(
          batch.map(async (book) => {
            if (isStopped()) {
              totalProcessed += 1;
              return;
            }
            const hint = hintById.get(book.id);
            if (hint) {
              hintsMap.set(book.id, {
                alreadyAnalyzedByAi: true,
                originalTitle: hint.originalTitle,
                isbn: hint.isbn,
                searchQuery: hint.searchQuery,
              });
            }
            let best: BookCoverCandidate | null = null;
            if (hint && (hint.originalTitle || hint.searchQuery || hint.isbn)) {
              const candidates = await findCandidatesFn(book.title, book.author || '', {
                originalTitle: hint.originalTitle,
                originalAuthor: hint.originalAuthor,
                altSearchQuery: hint.searchQuery,
                isbn: hint.isbn,
                skipCache: true,
                maxWaitMs: perBookSearchTimeoutMs,
              });
              best = await pickCoverFn(candidates, 3, 2400, parallelProbes);
            }
            if (best) {
              await recordFoundCover(book, best.coverUrl, hint?.summary);
            } else if (!groundingDisabled && !isStopped()) {
              groundingQueue.push(book);
              pushedToGrounding = true;
            } else {
              await finalizeNotFound(book);
            }
          }),
        );
        if (pushedToGrounding) {
          pumpWorkers();
        }
      }
    } finally {
      activeAiHintWorkers -= 1;
      pumpWorkers();
      void tryFinish();
    }
  };

  const runGroundingWorker = async (_workerIdx: number) => {
    activeGroundingWorkers += 1;
    try {
      while (groundingQueue.length > 0 && !isStopped() && !groundingDisabled) {
        const cooldownRemain = groundingCooldownUntil - Date.now();
        if (cooldownRemain > 0) {
          const ok = await waitAbortable(Math.min(cooldownRemain, 65_000));
          if (!ok || groundingDisabled) break;
        }
        const book = groundingQueue.shift();
        if (!book) break;
        if (!(await ensureAiChecked())) {
          await finalizeNotFound(book);
          continue;
        }
        const keys = getKeysFn();
        const rotatedKey = keys.length > 0 ? keys[(groundingAttemptSeq++) % keys.length] : undefined;
        let verified: BookCoverCandidate | null = null;
        try {
          const ground = await searchGroundingFn(
            book.title,
            book.author || '',
            book.publisher || '',
            stopSignal,
            rotatedKey,
            abortSignal,
          );
          if (isStopped()) {
            totalProcessed += 1;
            emitProgress();
            break;
          }
          if (ground.quotaLimited) {
            if (ground.quotaKind === 'NON_RETRYABLE') {
              await finalizeNotFound(book);
              continue;
            }
            consecutiveGroundingQuotaErrors += 1;
            const hardStop =
              ground.quotaKind === 'RPD' ||
              ground.quotaKind === 'AUTH' ||
              consecutiveGroundingQuotaErrors >= 3;
            if (hardStop) {
              groundingDisabled = true;
              log.warn(
                `[StreamingCover] Tạm tắt AI Grounding cho lô còn lại (${ground.quotaKind || 'QUOTA'}, lỗi liên tiếp=${consecutiveGroundingQuotaErrors}).`,
              );
              await finalizeNotFound(book);
              break;
            }
            groundingQueue.unshift(book);
            const waitMs =
              keys.length >= 4 && (ground.quotaKind === 'RPM' || ground.quotaKind === 'TPM')
                ? 4_000
                : Math.min(60_000, Math.max(12_000, ground.retryAfterMs || 22_000));
            groundingCooldownUntil = Math.max(groundingCooldownUntil, Date.now() + waitMs);
            continue;
          }
          consecutiveGroundingQuotaErrors = 0;

          const extraCandidates: BookCoverCandidate[] = [];
          for (const url of ground.directImageUrls || []) {
            extraCandidates.push({
              coverUrl: url,
              title: book.title,
              author: book.author || '',
              provider: 'Web',
              score: 82,
            });
          }
          if (ground.isbn || ground.originalTitle) {
            const catMore = await findCandidatesFn(book.title, book.author || '', {
              originalTitle: ground.originalTitle,
              isbn: ground.isbn,
              skipCache: true,
              maxWaitMs: perBookSearchTimeoutMs,
            });
            extraCandidates.push(...catMore);
          }
          if (extraCandidates.length === 0 && (ground.pageUrls || []).length > 0) {
            for (const pageUrl of ground.pageUrls.slice(0, 2)) {
              if (isStopped()) break;
              const ogImg = await fetchOgImgFn(pageUrl);
              if (ogImg) {
                extraCandidates.push({
                  coverUrl: ogImg,
                  title: book.title,
                  author: book.author || '',
                  provider: 'Web',
                  score: 76,
                  sourceUrl: pageUrl,
                });
              }
            }
          }
          verified = await pickCoverFn(extraCandidates, 3, 2600, parallelProbes);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/quota|rpd|auth|permission/i.test(msg)) {
            groundingDisabled = true;
          }
        }
        if (verified) {
          await recordFoundCover(book, verified.coverUrl);
        } else {
          await finalizeNotFound(book);
        }
      }
      // Nếu grounding bị tắt giữa chừng, giải phóng các sách còn lại trong hàng đợi grounding
      if (groundingDisabled && groundingQueue.length > 0) {
        await drainDisabledGroundingQueue();
      }
    } finally {
      activeGroundingWorkers -= 1;
      pumpWorkers();
      void tryFinish();
    }
  };

  const pumpWorkers = () => {
    if (isStopped()) {
      catalogQueue.length = 0;
      aiHintQueue.length = 0;
      groundingQueue.length = 0;
      void tryFinish();
      return;
    }

    const maxCatalog = Math.max(1, catalogWorkers);
    while (activeCatalogWorkers < maxCatalog && catalogQueue.length > 0) {
      void runCatalogWorker();
    }

    const keysCount = getKeysFn().length;
    const maxAiHint = aiFallbackDisabled ? 0 : Math.max(1, Math.min(4, Math.floor(Math.max(1, keysCount) / 2)));
    while (
      activeAiHintWorkers < maxAiHint &&
      !aiFallbackDisabled &&
      (aiHintQueue.length >= 10 || (inputCompleted && catalogQueue.length === 0 && activeCatalogWorkers === 0 && aiHintQueue.length > 0))
    ) {
      void drainAiHintPool();
    }

    if (groundingDisabled) {
      if (groundingQueue.length > 0) {
        void drainDisabledGroundingQueue();
      }
      return;
    }

    const maxGround = Math.max(1, Math.min(groundingWorkers, Math.max(1, keysCount)));
    while (activeGroundingWorkers < maxGround && groundingQueue.length > 0) {
      void runGroundingWorker(activeGroundingWorkers);
    }
  };

  return {
    enqueue(books, hints) {
      if (isStopped() || !books || books.length === 0) return;
      if (hints) {
        hints.forEach((hint, id) => hintsMap.set(id, hint));
      }
      let added = 0;
      const wasEmpty = totalQueued === 0;
      for (const book of books) {
        if (!book?.id || enqueuedIds.has(book.id)) continue;
        const cover = (book.cover_url || '').trim();
        if (cover && !isMetadataNotFound(cover)) continue;
        enqueuedIds.add(book.id);
        catalogQueue.push(book);
        totalQueued += 1;
        added += 1;
      }
      if (added > 0) {
        if (wasEmpty) {
          log.info(
            `[StreamingCover] Bắt đầu hàng đợi tìm bìa song song: nhận ${added} cuốn đầu tiên (catalogWorkers=${catalogWorkers}, groundingWorkers=${groundingWorkers}, skipGrounding=${skipGrounding})`,
          );
        }
        emitProgress();
        pumpWorkers();
      }
    },
    markInputComplete() {
      inputCompleted = true;
      pumpWorkers();
      void tryFinish();
    },
    waitForIdle() {
      if (!idlePromise) {
        idlePromise = new Promise<StreamingCoverQueueResult>((resolve) => {
          resolveIdle = resolve;
          pumpWorkers();
          void tryFinish();
        });
      }
      return idlePromise;
    },
    getStats() {
      return {
        queued: totalQueued,
        processed: totalProcessed,
        foundCount,
        notFoundCount,
        activeGrounding: activeGroundingWorkers,
        statusMessage: `Tìm bìa song song (${totalProcessed}/${totalQueued}) • Đã khớp ${foundCount} bìa`,
      };
    },
  };
}
