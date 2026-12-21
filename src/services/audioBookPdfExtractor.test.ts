import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isRecitationBlockedError,
  mergeOverlappingOcrBands,
  runPdfOcrWithRecitationFallback,
} from './pdfOcrHelpers';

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
