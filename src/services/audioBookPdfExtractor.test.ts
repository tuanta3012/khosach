import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bandHasVisibleInk,
  collectPdfTextUnitPages,
  computePdfChunkEstimateFromPageStats,
  DEFAULT_OCR_HALF_BANDS,
  findWhitespaceSplitBandsFromRowMetrics,
  isLikelyBlankEncodedPdfBand,
  isRecitationBlockedError,
  mergeOverlappingOcrBands,
  runPdfOcrWithRecitationFallback,
  splitTrailingPartialParagraph,
} from './pdfOcrHelpers';
import { selectScannedPdfCachedFrontMatterPages } from './textSanitizer';
import {
  buildPdfOcrCacheKey,
  isPdfOcrCacheRecordCompatible,
} from './pdfOcrLocalCache';

function makeRecitationError(): Error & { contentBlockedReason: string } {
  const err = new Error(
    'Google AI từ chối vì nội dung trùng khớp tài liệu bản quyền/trích dẫn (RECITATION).',
  ) as Error & { contentBlockedReason: string };
  err.contentBlockedReason = 'RECITATION';
  return err;
}

test('isRecitationBlockedError identifies RECITATION across shapes and ignores other errors', () => {
  assert.equal(isRecitationBlockedError(makeRecitationError()), true);
  assert.equal(isRecitationBlockedError(new Error('RECITATION finishReason')), true);
  assert.equal(isRecitationBlockedError({ cause: makeRecitationError() }), true);
  assert.equal(isRecitationBlockedError(new Error('HTTP 429 rate limit')), false);
  assert.equal(isRecitationBlockedError(null), false);
});

test('mergeOverlappingOcrBands deduplicates overlapping boundary lines cleanly', () => {
  const merged = mergeOverlappingOcrBands([
    'Đoạn một dòng đầu.\nDòng giao nhau số một.\nDòng giao nhau số hai.',
    'Dòng giao nhau số một.\nDòng giao nhau số hai.\nĐoạn hai tiếp tục nội dung.',
  ]);
  assert.equal(
    merged,
    'Đoạn một dòng đầu.\nDòng giao nhau số một.\nDòng giao nhau số hai.\n\nĐoạn hai tiếp tục nội dung.',
  );

  const truncatedOverlap = mergeOverlappingOcrBands([
    'Mở đầu đoạn văn.\nĐây là một câu dài nằm đúng ranh giới giữa hai nửa trang',
    'Đây là một câu dài nằm đúng ranh giới giữa hai nửa trang scan.\nCâu tiếp theo.',
  ]);
  assert.equal(
    truncatedOverlap,
    'Mở đầu đoạn văn.\nĐây là một câu dài nằm đúng ranh giới giữa hai nửa trang\n\nCâu tiếp theo.',
  );

  const withEmpty = mergeOverlappingOcrBands(['[EMPTY_PAGE]', 'Chỉ còn phần này.']);
  assert.equal(withEmpty, 'Chỉ còn phần này.');

  // Single-line paragraphs with mid-paragraph suffix-prefix overlap (mirrors real Gemini OCR output)
  const midParagraphOverlap = mergeOverlappingOcrBands([
    'Tôi bước vào căn phòng yên tĩnh bên cạnh cửa sổ lớn. Ngoài trời mưa rơi tầm tã suốt cả buổi chiều lạnh giá.',
    'Ngoài trời mưa rơi tầm tã suốt cả buổi chiều lạnh giá. Cô ấy quay lại nhìn tôi và khẽ mỉm cười.',
  ]);
  assert.equal(
    midParagraphOverlap,
    'Tôi bước vào căn phòng yên tĩnh bên cạnh cửa sổ lớn. Ngoài trời mưa rơi tầm tã suốt cả buổi chiều lạnh giá.\n\nCô ấy quay lại nhìn tôi và khẽ mỉm cười.',
  );

  // Mid-sentence overlap with a sliced edge token
  const edgeFragmentOverlap = mergeOverlappingOcrBands([
    'Ông ta mở cuốn sổ tay cũ kỹ rồi đọc to từng dòng ghi chép quan trọng',
    'cũ kỹ rồi đọc to từng dòng ghi chép quan trọng của ngày hôm trước để mọi người cùng nghe.',
  ]);
  assert.equal(
    edgeFragmentOverlap,
    'Ông ta mở cuốn sổ tay cũ kỹ rồi đọc to từng dòng ghi chép quan trọng của ngày hôm trước để mọi người cùng nghe.',
  );

  // Mixed paraphrase + verbatim bands where wording differs slightly in the overlap zone
  const mixedParaphrase = mergeOverlappingOcrBands(
    [
      'Người khách đi bộ suốt đêm trong rừng sâu lạnh giá và cuối cùng nhìn thấy ánh đèn nhỏ từ căn nhà gỗ bên bờ suối.',
      'Cuối cùng người khách cũng nhìn thấy ánh đèn nhỏ từ căn nhà gỗ bên bờ suối. Ông vội bước tới gõ cửa thật khẽ.',
    ],
    { hasMixedParaphrase: true },
  );
  assert.equal(
    mixedParaphrase,
    'Người khách đi bộ suốt đêm trong rừng sâu lạnh giá và cuối cùng nhìn thấy ánh đèn nhỏ từ căn nhà gỗ bên bờ suối.\n\nÔng vội bước tới gõ cửa thật khẽ.',
  );
});

test('runPdfOcrWithRecitationFallback splits blocked page into overlapping halves', async () => {
  const calls: string[] = [];
  const res = await runPdfOcrWithRecitationFallback({
    pageNumber: 3,
    totalPages: 10,
    renderFullFn: async () => ({ base64: 'FULL', mimeType: 'image/jpeg' }),
    renderBandsFn: async (bands) =>
      bands.map((b) => ({ base64: `BAND:${b.startRatio}-${b.endRatio}`, mimeType: 'image/jpeg' })),
    ocrPageFn: async (p) => {
      calls.push(p.imageBase64);
      if (p.imageBase64 === 'FULL') throw makeRecitationError();
      if (p.imageBase64.startsWith('BAND:0-')) {
        return { text: 'Dòng đầu tiên.\nDòng chồng lấn.' };
      }
      return { text: 'Dòng chồng lấn.\nDòng cuối cùng.' };
    },
  });

  assert.equal(res.usedFallback, 'bands');
  assert.equal(res.blockedReason, undefined);
  assert.equal(res.text, 'Dòng đầu tiên.\nDòng chồng lấn.\n\nDòng cuối cùng.');
  assert.equal(calls.length, 3);
});

test('runPdfOcrWithRecitationFallback splits blocked page once only and retries paraphrase on blocked half before skipping', async () => {
  let sawParaphrase = false;
  let renderBandsCount = 0;
  const recovered = await runPdfOcrWithRecitationFallback({
    pageNumber: 4,
    totalPages: 10,
    renderFullFn: async () => ({ base64: 'FULL', mimeType: 'image/jpeg' }),
    renderBandsFn: async (bands) => {
      renderBandsCount += 1;
      return bands.map((b) => ({ base64: `B:${b.startRatio.toFixed(2)}-${b.endRatio.toFixed(2)}`, mimeType: 'image/jpeg' }));
    },
    ocrPageFn: async (p) => {
      if (p.imageBase64 === 'FULL') throw makeRecitationError();
      if (p.imageBase64 === 'B:0.00-0.54' && !p.paraphraseMode) throw makeRecitationError();
      if (p.imageBase64 === 'B:0.00-0.54' && p.paraphraseMode) {
        sawParaphrase = true;
        return { text: 'Bản diễn đạt lại nửa đầu.' };
      }
      return { text: 'Nửa sau đọc bình thường.' };
    },
  });

  assert.equal(renderBandsCount, 1);
  assert.equal(sawParaphrase, true);
  assert.equal(recovered.usedFallback, 'paraphrase');
  assert.ok(recovered.text.includes('Bản diễn đạt lại nửa đầu.'));
  assert.ok(recovered.text.includes('Nửa sau đọc bình thường.'));

  let skippedRenderBandsCount = 0;
  const skipped = await runPdfOcrWithRecitationFallback({
    pageNumber: 5,
    totalPages: 10,
    renderFullFn: async () => ({ base64: 'FULL', mimeType: 'image/jpeg' }),
    renderBandsFn: async (bands) => {
      skippedRenderBandsCount += 1;
      return bands.map((b) => ({ base64: `B:${b.startRatio}-${b.endRatio}`, mimeType: 'image/jpeg' }));
    },
    ocrPageFn: async () => {
      throw makeRecitationError();
    },
  });

  assert.equal(skippedRenderBandsCount, 1);
  assert.equal(skipped.text, '');
  assert.equal(skipped.blockedReason, 'RECITATION');
  assert.equal(skipped.usedFallback, 'skipped');
});

test('runPdfOcrWithRecitationFallback propagates non-RECITATION errors immediately', async () => {
  await assert.rejects(
    () =>
      runPdfOcrWithRecitationFallback({
        pageNumber: 2,
        totalPages: 10,
        renderFullFn: async () => ({ base64: 'FULL', mimeType: 'image/jpeg' }),
        renderBandsFn: async () => [],
        ocrPageFn: async () => {
          throw new Error('Network disconnected');
        },
      }),
    /Network disconnected/,
  );
});

test('runPdfOcrWithRecitationFallback passes fullImage to renderBandsFn and runs halves concurrently while preserving order', async () => {
  let receivedFullBase64: string | undefined;
  let activeBandCalls = 0;
  let maxConcurrentBandCalls = 0;

  const res = await runPdfOcrWithRecitationFallback({
    pageNumber: 26,
    totalPages: 398,
    renderFullFn: async () => ({ base64: 'FULL_IMG_26', mimeType: 'image/jpeg' }),
    renderBandsFn: async (bands, fullImage) => {
      receivedFullBase64 = fullImage?.base64;
      return bands.map((_, idx) => ({ base64: `HALF_${idx}`, mimeType: 'image/jpeg' }));
    },
    ocrPageFn: async (p) => {
      if (p.imageBase64 === 'FULL_IMG_26') throw makeRecitationError();
      activeBandCalls += 1;
      maxConcurrentBandCalls = Math.max(maxConcurrentBandCalls, activeBandCalls);
      // Half 0 finishes slower than Half 1 to verify order is preserved regardless of completion timing
      await new Promise((resolve) => setTimeout(resolve, p.imageBase64 === 'HALF_0' ? 25 : 5));
      activeBandCalls -= 1;
      return {
        text: p.imageBase64 === 'HALF_0'
          ? 'Đoạn nửa trên.'
          : 'Đoạn nửa dưới.',
      };
    },
  });

  assert.equal(receivedFullBase64, 'FULL_IMG_26');
  assert.equal(maxConcurrentBandCalls, 2);
  assert.equal(res.text, 'Đoạn nửa trên.\n\nĐoạn nửa dưới.');
});

test('findWhitespaceSplitBandsFromRowMetrics prefers paragraph gaps with zero overlap and falls back when dense', () => {
  const height = 1000;
  const rows = new Float32Array(height).fill(0.18); // text lines everywhere by default
  // Inter-line gap right at exact center (5px)
  for (let y = 498; y <= 502; y += 1) rows[y] = 0;
  // Clear paragraph gap slightly above center (26px from y=410..435)
  for (let y = 410; y <= 435; y += 1) rows[y] = 0;

  const bands = findWhitespaceSplitBandsFromRowMetrics(rows, height);
  assert.equal(bands.length, 2);
  assert.equal(bands[0].startRatio, 0);
  assert.equal(bands[0].endRatio, bands[1].startRatio);
  assert.equal(bands[1].endRatio, 1);
  assert.ok(bands[0].endRatio > 0.41 && bands[0].endRatio < 0.44);

  // When only line gaps exist, picks cleanest line gap closest to center
  const lineOnlyRows = new Float32Array(height).fill(0.18);
  for (let y = 495; y <= 500; y += 1) lineOnlyRows[y] = 0;
  const lineBands = findWhitespaceSplitBandsFromRowMetrics(lineOnlyRows, height);
  assert.equal(lineBands[0].endRatio, lineBands[1].startRatio);
  assert.ok(Math.abs(lineBands[0].endRatio - 0.5) < 0.01);

  // When center has no clean whitespace gap (e.g. solid illustration/skew), falls back to default 8% overlap
  const denseRows = new Float32Array(height).fill(0.2);
  assert.deepEqual(findWhitespaceSplitBandsFromRowMetrics(denseRows, height), DEFAULT_OCR_HALF_BANDS);
});

test('runPdfOcrWithRecitationFallback skips renderFullFn when preferBandsFirst is true and skips blank bands', async () => {
  let renderFullCalls = 0;
  const ocrCalledBands: string[] = [];

  const res = await runPdfOcrWithRecitationFallback({
    pageNumber: 91,
    totalPages: 200,
    preferBandsFirst: true,
    renderFullFn: async () => {
      renderFullCalls += 1;
      return { base64: 'FULL_91', mimeType: 'image/jpeg' };
    },
    renderBandsFn: async () => [
      { base64: 'TOP_ONLY', mimeType: 'image/jpeg' },
      { base64: '', mimeType: 'image/jpeg', isBlank: true },
    ],
    ocrPageFn: async (p) => {
      ocrCalledBands.push(p.imageBase64);
      return { text: 'Đoạn kết cuối chương nằm ở nửa trên trang.' };
    },
  });

  assert.equal(renderFullCalls, 0);
  assert.deepEqual(ocrCalledBands, ['TOP_ONLY']);
  assert.equal(res.text, 'Đoạn kết cuối chương nằm ở nửa trên trang.');
  assert.equal(res.usedFallback, 'bands');
});

test('selectScannedPdfCachedFrontMatterPages only skips cached frontmatter and never skips un-OCR pages or body pages', () => {
  // Partial cache: only page 1 (cover) and page 2 (copyright) were OCR cached earlier; pages 3..25 not OCR'd yet
  const partialCache = [
    { pageNumber: 1, text: 'ERAN KATZ\nTRÍ TUỆ DO THÁI\nPhương Oanh dịch' },
    { pageNumber: 2, text: 'Bản quyền © 2020 Nhà xuất bản Thế Giới. ISBN 978-604-77-1234-5.' },
  ];
  assert.deepEqual(selectScannedPdfCachedFrontMatterPages(partialCache), [1, 2]);

  // Stops immediately when cached prefix hits real body prose
  const withBodyPage = [
    { pageNumber: 1, text: 'ERAN KATZ\nTRÍ TUỆ DO THÁI' },
    {
      pageNumber: 2,
      text: Array.from({ length: 75 }, () => 'Đây là đoạn văn nội dung chính của chương một rất dài và đầy đủ ý nghĩa.').join(' '),
    },
  ];
  assert.deepEqual(selectScannedPdfCachedFrontMatterPages(withBodyPage), [1]);

  // Empty cache -> never skips anything
  assert.deepEqual(selectScannedPdfCachedFrontMatterPages([]), []);
});

test('collectPdfTextUnitPages keeps playback fast without extra live OCR when page >= 600 chars, while appending cached pages', async () => {
  const cachedPages = new Map<number, string>([
    [10, 'A'.repeat(772)],
    [11, 'B'.repeat(1374)],
  ]);
  const liveOcrPages: number[] = [];

  const res = await collectPdfTextUnitPages({
    anchorPage: 10,
    direction: 1,
    totalPages: 50,
    ocrPriority: 'playback',
    extractPage: async (pageNumber, opts) => {
      if (cachedPages.has(pageNumber)) {
        return { text: cachedPages.get(pageNumber)!, usedLiveOcr: false, isScannedOcr: true };
      }
      if (opts.cachedOnly || !opts.allowOcr) {
        return { text: '', usedLiveOcr: false, isScannedOcr: false, cacheMiss: true };
      }
      liveOcrPages.push(pageNumber);
      return { text: 'C'.repeat(1400), usedLiveOcr: true, isScannedOcr: true };
    },
  });

  assert.ok(res);
  assert.deepEqual(res.collectedPages, [10, 11]);
  assert.deepEqual(liveOcrPages, []);
});

test('collectPdfTextUnitPages batches multiple scanned pages in parallel for prefetch continuous reading', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const pages = new Map<number, string>([
    [11, 'A'.repeat(1380)],
    [12, 'B'.repeat(1450)],
    [13, 'TOC_PAGE'],
    [14, 'C'.repeat(1420)],
    [15, 'D'.repeat(1500)],
  ]);

  const res = await collectPdfTextUnitPages({
    anchorPage: 11,
    direction: 1,
    totalPages: 50,
    ocrPriority: 'prefetch',
    isNonBodyPage: (text) => text === 'TOC_PAGE',
    extractPage: async (pageNumber) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, pageNumber === 12 ? 20 : 5));
      inFlight -= 1;
      return {
        text: pages.get(pageNumber) || 'Z'.repeat(1300),
        usedLiveOcr: true,
        isScannedOcr: true,
      };
    },
  });

  assert.ok(res);
  assert.ok(maxInFlight >= 2, `Expected concurrent OCR batching, got maxInFlight=${maxInFlight}`);
  assert.deepEqual(res.collectedPages, [11, 12, 14, 15, 16]);
  assert.equal(res.skippedPages.has(13), true);
});

test('runPdfOcrWithRecitationFallback notifies onFullPageRecitationBlocked and skips full page when preferBandsFirst is true', async () => {
  let blockedCallbackCount = 0;
  await runPdfOcrWithRecitationFallback({
    pageNumber: 55,
    totalPages: 100,
    renderFullFn: async () => ({ base64: 'FULL_55', mimeType: 'image/jpeg' }),
    renderBandsFn: async (bands) =>
      bands.map((_, idx) => ({ base64: `B_${idx}`, mimeType: 'image/jpeg' })),
    ocrPageFn: async (p) => {
      if (p.imageBase64 === 'FULL_55') throw makeRecitationError();
      return { text: `Đoạn ${p.imageBase64}` };
    },
    onFullPageRecitationBlocked: () => {
      blockedCallbackCount += 1;
    },
  });
  assert.equal(blockedCallbackCount, 1);

  const calls: string[] = [];
  const bandFirstRes = await runPdfOcrWithRecitationFallback({
    pageNumber: 56,
    totalPages: 100,
    preferBandsFirst: true,
    renderFullFn: async () => ({ base64: 'FULL_56', mimeType: 'image/jpeg' }),
    renderBandsFn: async (bands) =>
      bands.map((_, idx) => ({ base64: `BF_${idx}`, mimeType: 'image/jpeg' })),
    ocrPageFn: async (p) => {
      calls.push(p.imageBase64);
      return { text: p.imageBase64 === 'BF_0' ? 'Nửa đầu.' : 'Nửa sau.' };
    },
  });
  assert.deepEqual(calls.sort(), ['BF_0', 'BF_1']);
  assert.equal(bandFirstRes.usedFallback, 'bands');
  assert.equal(bandFirstRes.text, 'Nửa đầu.\n\nNửa sau.');
});

test('runPdfOcrWithRecitationFallback recovers with half bands when full page OCR times out', async () => {
  let timeoutNotified = 0;
  const res = await runPdfOcrWithRecitationFallback({
    pageNumber: 155,
    totalPages: 500,
    renderFullFn: async () => ({ base64: 'HEAVY_FULL_PAGE', mimeType: 'image/jpeg' }),
    renderBandsFn: async (bands) =>
      bands.map((_, idx) => ({ base64: `HB_${idx}`, mimeType: 'image/jpeg' })),
    ocrPageFn: async (p) => {
      if (p.imageBase64 === 'HEAVY_FULL_PAGE') {
        throw new Error('timeout');
      }
      return { text: p.imageBase64 === 'HB_0' ? 'Đoạn trên trang 155.' : 'Đoạn dưới trang 155.' };
    },
    onFullPageRecitationBlocked: () => {
      timeoutNotified += 1;
    },
  });

  assert.equal(timeoutNotified, 1);
  assert.equal(res.usedFallback, 'bands');
  assert.equal(res.text, 'Đoạn trên trang 155.\n\nĐoạn dưới trang 155.');
});

test('buildPdfOcrCacheKey and isPdfOcrCacheRecordCompatible validate folder, bookDir, totalPages, and fingerprint', () => {
  assert.equal(buildPdfOcrCacheKey('content://tree/1', 'books/a'), 'content://tree/1::books/a');
  assert.equal(buildPdfOcrCacheKey(undefined, 'books/a'), '__web__::books/a');

  const validRecord = {
    version: 1 as const,
    totalPages: 120,
    fingerprint: 'fp-abc',
    updatedAt: 1000,
    pages: { '1': { text: 'Xin chào', updatedAt: 1000 } },
  };
  assert.equal(isPdfOcrCacheRecordCompatible(validRecord, 120, 'fp-abc'), true);
  assert.equal(isPdfOcrCacheRecordCompatible(validRecord, 121, 'fp-abc'), false);
  assert.equal(isPdfOcrCacheRecordCompatible(validRecord, 120, 'fp-other'), false);
  assert.equal(isPdfOcrCacheRecordCompatible(null, 120, 'fp-abc'), false);
});

test('mergeOverlappingOcrBands joins mid-sentence lowercase, clause punctuation, and broken hyphens without breaking paragraphs', () => {
  assert.equal(
    mergeOverlappingOcrBands([
      'Anh ấy bước ra ngoài hiên rồi đứng lặng',
      'nhìn những hạt mưa rơi trên mái ngói.',
    ]),
    'Anh ấy bước ra ngoài hiên rồi đứng lặng nhìn những hạt mưa rơi trên mái ngói.',
  );

  assert.equal(
    mergeOverlappingOcrBands([
      'The narrator described a remark-',
      'able journey across the sea.',
    ]),
    'The narrator described a remarkable journey across the sea.',
  );

  assert.equal(
    mergeOverlappingOcrBands([
      'Buổi sáng hôm ấy trời trong,',
      'Gió nhẹ từ phía sông thổi lên.',
    ]),
    'Buổi sáng hôm ấy trời trong, Gió nhẹ từ phía sông thổi lên.',
  );
});

test('splitTrailingPartialParagraph holds back incomplete trailing paragraph cleanly and preserves complete or final segments', () => {
  const sample = 'Đoạn một đã hoàn chỉnh.\n\nĐoạn hai đang viết dở sang trang';
  const pageMap = Array.from({ length: sample.length }, (_, idx) => (idx < 25 ? 10 : 11));
  const split = splitTrailingPartialParagraph(sample, pageMap, {
    isLastSegment: false,
    fallbackPageNumber: 11,
  });
  assert.equal(split.headText, 'Đoạn một đã hoàn chỉnh.');
  assert.equal(split.headPageMap.length, split.headText.length);
  assert.deepEqual(split.carry, {
    pageNumber: 11,
    text: 'Đoạn hai đang viết dở sang trang',
  });

  const complete = 'Đoạn một đã hoàn chỉnh.\n\nĐoạn hai cũng đã kết thúc.';
  const completeMap = Array.from({ length: complete.length }, () => 12);
  const completeSplit = splitTrailingPartialParagraph(complete, completeMap, {
    isLastSegment: false,
    fallbackPageNumber: 12,
  });
  assert.equal(completeSplit.carry, null);
  assert.equal(completeSplit.headText, complete);

  const lastSplit = splitTrailingPartialParagraph(sample, pageMap, {
    isLastSegment: true,
    fallbackPageNumber: 11,
  });
  assert.equal(lastSplit.carry, null);
  assert.equal(lastSplit.headText, sample);

  const singlePara = 'Một đoạn duy nhất chưa kết thúc ở cuối trang';
  const singleMap = Array.from({ length: singlePara.length }, () => 15);
  const singleSplit = splitTrailingPartialParagraph(singlePara, singleMap, {
    isLastSegment: false,
    fallbackPageNumber: 15,
  });
  assert.equal(singleSplit.carry, null);
  assert.equal(singleSplit.headText, singlePara);
});

test('collectPdfTextUnitPages collects up to 6 scanned pages (~6800 chars) during prefetch for full-paragraph chunking', async () => {
  const res = await collectPdfTextUnitPages({
    anchorPage: 1,
    direction: 1,
    totalPages: 20,
    ocrPriority: 'prefetch',
    extractPage: async () => ({
      text: 'A'.repeat(1350),
      usedLiveOcr: true,
      isScannedOcr: true,
    }),
  });
  assert.ok(res);
  assert.deepEqual(res.collectedPages, [1, 2, 3, 4, 5, 6]);
});

test('bandHasVisibleInk skips outer-margin page-number-only bands while keeping body text', () => {
  const rows = new Float32Array(750).fill(0);
  // Real body text in top half (15%..35%)
  for (let y = 120; y <= 240; y += 1) rows[y] = 0.16;
  // Narrow page number "126" in bottom footer margin (~94%)
  for (let y = 700; y <= 715; y += 1) rows[y] = 0.04;

  assert.equal(bandHasVisibleInk(rows, 0, 0.5), true);
  assert.equal(bandHasVisibleInk(rows, 0.5, 1), false);

  // Actual prose ending near 85% stays visible
  const bodyBottomRows = new Float32Array(750).fill(0);
  for (let y = 480; y <= 490; y += 1) bodyBottomRows[y] = 0.12;
  assert.equal(bandHasVisibleInk(bodyBottomRows, 0.5, 1), true);
});

test('isLikelyBlankEncodedPdfBand skips 3KB noise/empty bands while preserving real text bands', () => {
  const rowsWithDust = new Float32Array(750).fill(0);
  for (let y = 420; y <= 423; y += 1) rowsWithDust[y] = 0.008;

  // 3 KB JPEG on large 1080x700 band with only minor specks -> blank
  assert.equal(
    isLikelyBlankEncodedPdfBand({
      base64: 'A'.repeat(4000), // ~3000 bytes
      pixelArea: 1080 * 700,
      rowInkFractions: rowsWithDust,
      startRatio: 0.5,
      endRatio: 1,
    }),
    true,
  );

  // Short real chapter ending (~29 KB JPEG) -> preserved
  assert.equal(
    isLikelyBlankEncodedPdfBand({
      base64: 'A'.repeat(39000), // ~29250 bytes
      pixelArea: 1080 * 700,
      rowInkFractions: rowsWithDust,
      startRatio: 0.5,
      endRatio: 1,
    }),
    false,
  );
});

test('runPdfOcrWithRecitationFallback skips non-paraphrase pass when preferParaphraseFirst is true and emits onParaphraseRequired', async () => {
  let paraphraseRequiredCalls = 0;
  const bandCalls: Array<{ base64: string; paraphrase: boolean }> = [];

  // First page discovers paraphrase is needed
  const firstRes = await runPdfOcrWithRecitationFallback({
    pageNumber: 202,
    totalPages: 400,
    preferBandsFirst: true,
    renderFullFn: async () => ({ base64: 'FULL_202', mimeType: 'image/jpeg' }),
    renderBandsFn: async (bands) =>
      bands.map((_, idx) => ({ base64: `P202_${idx}`, mimeType: 'image/jpeg' })),
    ocrPageFn: async (p) => {
      bandCalls.push({ base64: p.imageBase64, paraphrase: Boolean(p.paraphraseMode) });
      if (!p.paraphraseMode) throw makeRecitationError();
      return { text: `Diễn đạt ${p.imageBase64}` };
    },
    onParaphraseRequired: () => {
      paraphraseRequiredCalls += 1;
    },
  });
  assert.equal(paraphraseRequiredCalls, 1);
  assert.equal(firstRes.usedFallback, 'paraphrase');
  assert.equal(bandCalls.length, 4);

  // Subsequent page with preferParaphraseFirst=true goes straight to paraphraseMode=true (2 calls instead of 4)
  const nextCalls: Array<{ base64: string; paraphrase: boolean }> = [];
  const secondRes = await runPdfOcrWithRecitationFallback({
    pageNumber: 203,
    totalPages: 400,
    preferBandsFirst: true,
    preferParaphraseFirst: true,
    renderFullFn: async () => ({ base64: 'FULL_203', mimeType: 'image/jpeg' }),
    renderBandsFn: async (bands) =>
      bands.map((_, idx) => ({ base64: `P203_${idx}`, mimeType: 'image/jpeg' })),
    ocrPageFn: async (p) => {
      nextCalls.push({ base64: p.imageBase64, paraphrase: Boolean(p.paraphraseMode) });
      return { text: p.imageBase64 === 'P203_0' ? 'Nửa trên.' : 'Nửa dưới.' };
    },
  });
  assert.equal(nextCalls.length, 2);
  assert.ok(nextCalls.every((c) => c.paraphrase === true));
  assert.equal(secondRes.usedFallback, 'paraphrase');
  assert.equal(secondRes.text, 'Nửa trên.\n\nNửa dưới.');
});

test('runPdfOcrWithRecitationFallback reuses succeeded half-band from bandResultCache after retry and clears on completion', async () => {
  const bandResultCache = new Map<string, { text: string; usedParaphrase: boolean }>();
  const calledBands: string[] = [];
  let shouldFailTop = true;

  const runOnce = () =>
    runPdfOcrWithRecitationFallback({
      pageNumber: 279,
      totalPages: 1147,
      preferBandsFirst: true,
      preferParaphraseFirst: true,
      bandResultCache,
      renderFullFn: async () => ({ base64: 'FULL_279', mimeType: 'image/jpeg' }),
      renderBandsFn: async (bands) =>
        bands.map((_, idx) => ({ base64: `P279_${idx}`, mimeType: 'image/jpeg' })),
      ocrPageFn: async (p) => {
        calledBands.push(p.imageBase64);
        if (p.imageBase64 === 'P279_0' && shouldFailTop) {
          throw new Error('Lỗi mạng: Quá thời gian phản hồi (timeout).');
        }
        return {
          text: p.imageBase64 === 'P279_0' ? 'Nửa trên trang 279.' : 'Nửa dưới trang 279.',
        };
      },
    });

  await assert.rejects(runOnce, /timeout/i);
  assert.equal(bandResultCache.size, 1);

  shouldFailTop = false;
  const recovered = await runOnce();
  assert.equal(recovered.text, 'Nửa trên trang 279.\n\nNửa dưới trang 279.');
  assert.equal(recovered.usedFallback, 'paraphrase');
  assert.deepEqual(calledBands, ['P279_0', 'P279_1', 'P279_0']);
  assert.equal(bandResultCache.size, 0);
});

test('collectPdfTextUnitPages caps prefetch OCR concurrency at 2 pages simultaneously', async () => {
  let inFlight = 0;
  let maxInFlight = 0;

  const res = await collectPdfTextUnitPages({
    anchorPage: 232,
    direction: 1,
    totalPages: 500,
    ocrPriority: 'prefetch',
    extractPage: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return {
        text: 'A'.repeat(1200),
        usedLiveOcr: true,
        isScannedOcr: true,
      };
    },
  });

  assert.ok(res);
  assert.ok(maxInFlight <= 2, `Expected prefetch OCR concurrency <= 2, got ${maxInFlight}`);
});

test('computePdfChunkEstimateFromPageStats estimates digital, scanned, cached, and sampled PDFs accurately', () => {
  const empty = computePdfChunkEstimateFromPageStats({
    totalPages: 0,
    samples: [],
    currentPage: 1,
  });
  assert.equal(empty.totalChunks, 0);
  assert.equal(empty.isEstimate, true);

  // Digital PDF with all pages inspected and exact startChunkIndex by word sum
  const digitalSamples = [
    { pageNumber: 1, speakableChars: 40, wordCount: 10 }, // cover
    { pageNumber: 2, speakableChars: 1800, wordCount: 600 },
    { pageNumber: 3, speakableChars: 1800, wordCount: 600 },
    { pageNumber: 4, speakableChars: 1800, wordCount: 600 },
    { pageNumber: 5, speakableChars: 1800, wordCount: 600 },
    { pageNumber: 6, speakableChars: 1800, wordCount: 600 },
    { pageNumber: 7, speakableChars: 1800, wordCount: 600 },
  ];
  const digital = computePdfChunkEstimateFromPageStats({
    totalPages: 7,
    samples: digitalSamples,
    currentPage: 5,
    targetWordsPerChunk: 1200,
  });
  assert.equal(digital.totalChunks, 3);
  assert.equal(digital.scannedPagesEstimate, 0);
  assert.equal(digital.startChunkIndex, 1);
  assert.equal(digital.isEstimate, true);

  // Mostly scanned PDF with partial OCR cache
  const scannedSamples = [
    { pageNumber: 1, speakableChars: 0, wordCount: 0, cachedOcrWordCount: 400 },
    { pageNumber: 2, speakableChars: 0, wordCount: 0 },
    { pageNumber: 3, speakableChars: 0, wordCount: 0 },
    { pageNumber: 4, speakableChars: 0, wordCount: 0 },
  ];
  const scanned = computePdfChunkEstimateFromPageStats({
    totalPages: 4,
    samples: scannedSamples,
    currentPage: 1,
    targetWordsPerChunk: 1200,
  });
  assert.equal(scanned.totalChunks, 1);
  assert.equal(scanned.scannedPagesEstimate, 3);

  // Large sampled PDF (>100 pages) scales average words and uses page ratio for startChunkIndex
  const sampled = computePdfChunkEstimateFromPageStats({
    totalPages: 200,
    samples: Array.from({ length: 50 }, (_, idx) => ({
      pageNumber: idx * 4 + 1,
      speakableChars: 1500,
      wordCount: 300,
    })),
    currentPage: 101,
    targetWordsPerChunk: 1200,
  });
  assert.equal(sampled.totalChunks, 50);
  assert.equal(sampled.startChunkIndex, 25);
  assert.equal(sampled.isEstimate, true);
});


