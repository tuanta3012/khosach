import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildUnifiedDialogueRewriteInstruction,
  buildUnifiedDialogueRewritePrompt,
  buildUnifiedOcrParaphraseInstruction,
  buildUnifiedOcrParaphrasePrompt,
  buildUnifiedTranslationRecitationNote,
  buildUnifiedTtsRewriteInstruction,
  buildUnifiedTtsRewritePrompt,
  COPYRIGHT_DIRECT_REWRITE_ESCALATION_THRESHOLD,
  COPYRIGHT_DOWNGRADE_ORIGINAL_SUCCESS_THRESHOLD,
  createDefaultCopyrightPolicyState,
  DEFAULT_COPYRIGHT_PROBE_INTERVAL,
  getUnifiedParaphraseTemperature,
  hydrateCopyrightPolicyState,
  isRecitationBlockedReason,
  isUnifiedCopyrightRecitationError,
  MAX_COPYRIGHT_PROBE_INTERVAL,
  planCopyrightAttempt,
  recordCopyrightOriginalSuccess,
  recordCopyrightRecitationBlocked,
  recordCopyrightRewriteSuccess,
  resetCopyrightPolicyMemoryForTests,
  seedLegacyOcrFlagsIntoPolicy,
  splitTextBalancedForCopyright,
  updateCopyrightPolicyState,
} from './copyrightPolicy';
import {
  resetTtsTranslationInMemoryStateForTests,
  translateCleanChunkForTts,
  type TtsTranslationDeps,
} from './ttsTranslationService';
import {
  buildDefaultTranslationProfile,
} from './ttsTranslationService';
import {
  TtsApiCoordinator,
  classifyTtsApiError,
  type TtsCoordinatorStorage,
} from './readerTtsCoordinator';
import { runPdfOcrWithRecitationFallback } from './pdfOcrHelpers';

class MemoryCoordinatorStorage implements TtsCoordinatorStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

test('copyrightPolicy escalates original -> split_then_rewrite -> direct_rewrite and probes back to original', () => {
  let state = createDefaultCopyrightPolicyState('book-a', 'ocr', 1000);
  assert.equal(planCopyrightAttempt(state).mode, 'original');
  assert.equal(planCopyrightAttempt(state).preferDirectRewrite, false);
  assert.equal(planCopyrightAttempt(state).preferSplitFirst, false);

  // 1st recitation -> split_then_rewrite
  state = recordCopyrightRecitationBlocked(state, { now: 1001 });
  assert.equal(state.mode, 'split_then_rewrite');
  assert.equal(planCopyrightAttempt(state).preferSplitFirst, true);
  assert.equal(planCopyrightAttempt(state).preferDirectRewrite, false);

  // 2nd consecutive recitation -> direct_rewrite
  assert.equal(COPYRIGHT_DIRECT_REWRITE_ESCALATION_THRESHOLD, 2);
  state = recordCopyrightRecitationBlocked(state, { now: 1002 });
  assert.equal(state.mode, 'direct_rewrite');
  assert.equal(state.probeInterval, DEFAULT_COPYRIGHT_PROBE_INTERVAL);
  assert.equal(planCopyrightAttempt(state).preferDirectRewrite, true);
  assert.equal(planCopyrightAttempt(state).isProbe, false);

  // Advance rewrite successes up to DEFAULT_COPYRIGHT_PROBE_INTERVAL (12)
  for (let i = 0; i < DEFAULT_COPYRIGHT_PROBE_INTERVAL; i += 1) {
    assert.equal(planCopyrightAttempt(state).isProbe, false);
    state = recordCopyrightRewriteSuccess(state, { now: 1100 + i });
  }
  const probePlan = planCopyrightAttempt(state);
  assert.equal(probePlan.isProbe, true);
  assert.equal(probePlan.preferDirectRewrite, false);

  // Failed probe backs off probeInterval (12 -> 13 -> ... capped at 15)
  state = recordCopyrightRecitationBlocked(state, { isProbe: true, now: 1200 });
  assert.equal(state.mode, 'direct_rewrite');
  assert.equal(state.probeInterval, DEFAULT_COPYRIGHT_PROBE_INTERVAL + 1);
  assert.equal(state.unitsSinceLastProbe, 0);

  for (let step = 0; step < 10; step += 1) {
    state = recordCopyrightRecitationBlocked(state, { isProbe: true, now: 1300 + step });
  }
  assert.equal(state.probeInterval, MAX_COPYRIGHT_PROBE_INTERVAL);

  // Successful probe steps down to split_then_rewrite; next clean original returns to original
  state = recordCopyrightOriginalSuccess(state, { isProbe: true, now: 1400 });
  assert.equal(state.mode, 'split_then_rewrite');
  assert.equal(state.consecutiveOriginalSuccesses, 1);
  assert.equal(COPYRIGHT_DOWNGRADE_ORIGINAL_SUCCESS_THRESHOLD, 2);

  state = recordCopyrightOriginalSuccess(state, { now: 1401 });
  assert.equal(state.mode, 'original');
  assert.equal(state.probeInterval, DEFAULT_COPYRIGHT_PROBE_INTERVAL);
});

test('isUnifiedCopyrightRecitationError accurately detects recitation and ignores transient/network errors', () => {
  assert.equal(isUnifiedCopyrightRecitationError({ copyrightRecitation: true, status: 400 }), true);
  assert.equal(isUnifiedCopyrightRecitationError({ contentBlockedReason: 'RECITATION' }), true);
  assert.equal(isUnifiedCopyrightRecitationError({ contentBlockedReason: 'IMAGE_RECITATION' }), true);
  assert.equal(
    isUnifiedCopyrightRecitationError(new Error('Request blocked due to recitation filter')),
    true,
  );
  assert.equal(
    isUnifiedCopyrightRecitationError(new Error('400 trùng khớp tài liệu bản quyền')),
    true,
  );
  assert.equal(isUnifiedCopyrightRecitationError({ status: 429, message: 'Quota exceeded' }), false);
  assert.equal(isUnifiedCopyrightRecitationError({ status: 503, message: 'Service unavailable' }), false);
  assert.equal(isUnifiedCopyrightRecitationError('Request timeout after 16000ms'), false);
  assert.equal(isUnifiedCopyrightRecitationError('Failed to fetch network error'), false);
  assert.equal(isRecitationBlockedReason('RECITATION'), true);
  assert.equal(isRecitationBlockedReason('IMAGE_RECITATION'), true);
  assert.equal(isRecitationBlockedReason('SAFETY'), false);
});

test('unified paraphrase prompts preserve multi-language support and avoid hardcoded Hanoi region in dialogue', () => {
  assert.equal(getUnifiedParaphraseTemperature('natural'), 0.35);
  assert.equal(getUnifiedParaphraseTemperature('deep'), 0.5);

  const ocrNat = buildUnifiedOcrParaphraseInstruction('natural');
  const ocrDeep = buildUnifiedOcrParaphraseInstruction('deep');
  assert.notEqual(ocrNat, ocrDeep);
  assert.ok(buildUnifiedOcrParaphrasePrompt({ pageNumber: 3, totalPages: 10, depth: 'deep' }).includes('fresh sentence structures'));

  const viTts = buildUnifiedTtsRewriteInstruction({ languageCode: 'vi', depth: 'natural' });
  const enTts = buildUnifiedTtsRewriteInstruction({ languageCode: 'en', languageName: 'English', depth: 'deep' });
  assert.ok(viTts.includes('tiếng Việt'));
  assert.ok(enTts.includes('English'));
  assert.ok(buildUnifiedTtsRewritePrompt({ text: 'Hello world from book.', languageCode: 'en', languageName: 'English', depth: 'deep' }).includes('English'));

  const dlgSys = buildUnifiedDialogueRewriteInstruction({
    presetName: 'Ấm áp',
    stylePrompt: 'Giọng tự nhiên',
    routingSystemRule: 'tách giọng theo giới tính',
    depth: 'natural',
  });
  const dlgPrompt = buildUnifiedDialogueRewritePrompt({
    text: 'Xin chào anh.',
    presetName: 'Ấm áp',
    stylePrompt: 'Giọng tự nhiên',
    routingPromptRule: 'Giữ nguyên vai',
    depth: 'deep',
  });
  assert.equal(/Hà Nội/i.test(dlgSys), false);
  assert.equal(/Hà Nội/i.test(dlgPrompt), false);
  assert.ok(dlgSys.includes('tách giọng theo giới tính'));

  assert.notEqual(
    buildUnifiedTranslationRecitationNote('natural'),
    buildUnifiedTranslationRecitationNote('deep'),
  );
});

test('splitTextBalancedForCopyright splits cleanly near paragraph or sentence boundary', () => {
  assert.equal(splitTextBalancedForCopyright('short text'), null);
  const para = 'Đoạn văn đầu tiên khá dài để kiểm tra việc chia đôi văn bản cân bằng.\n\nĐoạn văn thứ hai cũng khá dài và chứa đầy đủ thông tin để tách chính xác.';
  const halves = splitTextBalancedForCopyright(para);
  assert.ok(halves);
  assert.ok(halves[0].includes('Đoạn văn đầu tiên'));
  assert.ok(halves[1].includes('Đoạn văn thứ hai'));
});

test('seedLegacyOcrFlagsIntoPolicy migrates old booleans once and respects per-book isolation', async () => {
  resetCopyrightPolicyMemoryForTests();
  const seeded = seedLegacyOcrFlagsIntoPolicy('legacy-book-1', {
    preferBandsFirst: true,
    preferParaphraseFirst: true,
  });
  assert.equal(seeded.mode, 'direct_rewrite');
  assert.equal(seeded.unitsSinceLastProbe, 0);

  // Other book remains independent
  const other = await hydrateCopyrightPolicyState('fresh-book-2', 'ocr');
  assert.equal(other.mode, 'original');

  // Re-seeding does not clobber progressed state
  updateCopyrightPolicyState('legacy-book-1', 'ocr', (s) =>
    recordCopyrightOriginalSuccess(s, { isProbe: true }),
  );
  const afterSeedAgain = seedLegacyOcrFlagsIntoPolicy('legacy-book-1', {
    preferBandsFirst: true,
    preferParaphraseFirst: true,
  });
  assert.equal(afterSeedAgain.mode, 'split_then_rewrite');
});

test('runPdfOcrWithRecitationFallback supports preferDirectParaphrase in 1 call and escalates natural -> deep in bands', async () => {
  const calls: Array<{ paraphraseMode?: boolean; paraphraseDepth?: string }> = [];
  const directRes = await runPdfOcrWithRecitationFallback({
    pageNumber: 5,
    totalPages: 20,
    preferDirectParaphrase: true,
    renderFullFn: async () => ({ base64: 'full', mimeType: 'image/jpeg' }),
    renderBandsFn: async () => {
      throw new Error('Should not render bands when direct paraphrase succeeds');
    },
    ocrPageFn: async (p) => {
      calls.push({ paraphraseMode: p.paraphraseMode, paraphraseDepth: p.paraphraseDepth });
      return { text: 'Paraphrased page body' };
    },
  });
  assert.equal(directRes.text, 'Paraphrased page body');
  assert.equal(directRes.usedParaphrase, true);
  assert.deepEqual(calls, [{ paraphraseMode: true, paraphraseDepth: 'natural' }]);

  const bandCalls: Array<{ paraphraseMode?: boolean; paraphraseDepth?: string }> = [];
  const bandRes = await runPdfOcrWithRecitationFallback({
    pageNumber: 6,
    totalPages: 20,
    preferBandsFirst: true,
    renderFullFn: async () => ({ base64: 'full', mimeType: 'image/jpeg' }),
    renderBandsFn: async (bands) => bands.map((_, i) => ({ base64: `b${i}`, mimeType: 'image/jpeg' })),
    ocrPageFn: async (p) => {
      bandCalls.push({ paraphraseMode: p.paraphraseMode, paraphraseDepth: p.paraphraseDepth });
      if (!p.paraphraseMode || p.paraphraseDepth !== 'deep') {
        throw Object.assign(new Error('RECITATION'), { copyrightRecitation: true, status: 400 });
      }
      return { text: 'Recovered deep band text' };
    },
  });
  assert.equal(bandRes.usedParaphrase, true);
  assert.ok(bandRes.text.includes('Recovered deep band text'));
  assert.ok(bandCalls.some((c) => c.paraphraseDepth === 'natural'));
  assert.ok(bandCalls.some((c) => c.paraphraseDepth === 'deep'));
});

test('translateCleanChunkForTts recovers from 400/RECITATION via natural -> deep -> balanced split with tail continuity', async () => {
  resetCopyrightPolicyMemoryForTests();
  resetTtsTranslationInMemoryStateForTests();
  const bookId = `tts-trans-copyright-${Date.now()}`;
  const profile = buildDefaultTranslationProfile({
    bookId,
    sourceLanguage: 'en',
  });
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryCoordinatorStorage(),
    sleep: async () => undefined,
  });
  const requests: Array<{ temp?: number; sys: string; content: string }> = [];
  const deps: TtsTranslationDeps = {
    coordinator,
    getKeys: () => ['test-key-1'],
    postApi: async (_path, body) => {
      const config = (body.config || {}) as { systemInstruction?: string; temperature?: number };
      const sys = config.systemInstruction || '';
      const content = String(body.contents || '');
      requests.push({ temp: config.temperature, sys, content });
      // Whole chunk blocked on original, natural, and deep; split halves succeed on natural!
      if (content.includes('First paragraph') && content.includes('Second paragraph')) {
        throw classifyTtsApiError(400, {
          error: 'RECITATION blocked',
          copyrightRecitation: true,
        });
      }
      if (content.includes('First paragraph')) {
        return {
          ok: true,
          status: 200,
          data: { text: 'Đoạn thứ nhất đã được dịch mượt mà sang tiếng Việt.' },
        };
      }
      return {
        ok: true,
        status: 200,
        data: { text: 'Đoạn thứ hai tiếp nối mạch văn liền lạc.' },
      };
    },
  };

  const sourceText =
    'First paragraph introduces the journey through a quiet valley at sunrise with rich detail.\n\nSecond paragraph describes the traveler arriving safely at the old wooden bridge before noon.';
  const result = await translateCleanChunkForTts({
    bookId,
    sourceText,
    sourceLanguage: 'en',
    profile,
    chunkIndex: 0,
    deps,
  });

  assert.ok(result.translatedText.includes('Đoạn thứ nhất'));
  assert.ok(result.translatedText.includes('Đoạn thứ hai'));
  // Attempt sequence: whole original -> whole natural -> whole deep -> left natural -> right natural (with left tail!)
  assert.equal(requests.length, 5);
  assert.equal(requests[1].temp, 0.35);
  assert.equal(requests[2].temp, 0.5);
  assert.ok(requests[4].content.includes('Đoạn thứ nhất đã được dịch mượt mà'));

  const stateAfter = await hydrateCopyrightPolicyState(bookId, 'tts_translate');
  assert.equal(stateAfter.mode, 'direct_rewrite');
});
