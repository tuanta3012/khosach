import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TTS_VOICE_PRESET, TTS_VOICE_PRESETS } from '../config/ttsVoicePresets';
import {
  buildCopyrightRewritePrompt,
  buildDialogueCopyrightRewriteSystemInstruction,
  buildEffectiveTtsStyle,
  buildReaderDialogueSystemInstruction,
  buildTtsStreamRequestSpec,
  computeChunkTextHash,
  COPYRIGHT_REWRITE_AUTO_TRIM_TARGET_RATIO,
  COPYRIGHT_REWRITE_DIALOGUE_MAX_WORD_RATIO,
  COPYRIGHT_REWRITE_MAX_SPLIT_DEPTH,
  COPYRIGHT_REWRITE_MAX_WORD_RATIO,
  COPYRIGHT_REWRITE_MIN_WORD_RATIO,
  COPYRIGHT_REWRITE_SINGLE_MAX_WORD_RATIO,
  COPYRIGHT_REWRITE_SYSTEM_INSTRUCTION,
  COPYRIGHT_REWRITE_TEMPERATURE,
  CopyrightRetryFailedError,
  createReaderTtsAudioCacheKey,
  ensureCompleteChunkEndingForSpeech,
  formatAudioBookChunkCacheKey,
  generateReaderTtsAudio,
  MAX_TTS_STYLE_LENGTH,
  READER_AUDIO_CACHE_BITRATE_KBPS,
  READER_AUDIO_CACHE_CODEC,
  READER_ONLINE_AUDIO_CACHE_TTL_MS,
  READER_TTS_VOICES,
  isReaderTtsAudioCacheExpired,
  loadReaderTtsSettings,
  prefetchReaderDialogueSegments,
  saveReaderTtsSettings,
  resolveDialogueGenderRouting,
  resolveReaderTtsDialogue,
  rewriteChunkForTtsCopyrightRetry,
  segmentReaderDialogue,
  splitTextIntoBalancedHalves,
  streamOnlineReaderTts,
  validateRewrittenChunkText,
  validateRewrittenDialogueSegments,
  type ReaderTtsSettings,
} from './readerTtsService';
import {
  decodePcm16LeBase64ToFloat32,
  extractSseAudioBase64AndError,
  type WebPcmStreamHandle,
} from './webPcmStreamPlayer';
import {
  DIALOGUE_MODEL,
  FALLBACK_TTS_MODEL,
  GEMINI_35_RPM_LIMIT,
  PRIMARY_TTS_MODEL,
  TtsApiCoordinator,
  classifyTtsApiError,
  type TtsCoordinatorStorage,
} from './readerTtsCoordinator';
import { clearStoredLogs, getStoredLogsText } from '../utils/logger';

const settings: ReaderTtsSettings = {
  mode: 'dialogue',
  region: 'north',
  presetId: 'literature',
  presetManuallySelected: true,
  stylePrompt: DEFAULT_TTS_VOICE_PRESET.stylePrompt,
  singleVoice: 'Achernar',
  characterVoice: 'Aoede',
  stylePreset: 'night-vov',
  narratorVoice: 'Charon',
  character1Voice: 'Aoede',
  character2Voice: 'Algieba',
  style: '',
};

test('dialogue system instruction includes each complete selected voice preset style prompt', () => {
  for (const preset of TTS_VOICE_PRESETS) {
    const instruction = buildReaderDialogueSystemInstruction({
      ...settings,
      presetId: preset.id,
      stylePrompt: preset.stylePrompt,
    });
    assert.ok(instruction.includes(preset.name));
    assert.ok(instruction.includes(preset.stylePrompt));
  }

  const fallbackInstruction = buildReaderDialogueSystemInstruction({
    ...settings,
    stylePrompt: '  ',
  });
  assert.ok(fallbackInstruction.includes(DEFAULT_TTS_VOICE_PRESET.stylePrompt));
});

test('online audio cache requests Opus at 24 kbps', () => {
  assert.equal(READER_AUDIO_CACHE_CODEC, 'opus');
  assert.equal(READER_AUDIO_CACHE_BITRATE_KBPS, 24);
});

test('online cache expires after 90 days while voice preview cache does not expire', () => {
  const now = 1_800_000_000_000;
  assert.equal(READER_ONLINE_AUDIO_CACHE_TTL_MS, 90 * 24 * 60 * 60 * 1000);
  assert.equal(isReaderTtsAudioCacheExpired(now - READER_ONLINE_AUDIO_CACHE_TTL_MS + 1, 'online', now), false);
  assert.equal(isReaderTtsAudioCacheExpired(now - READER_ONLINE_AUDIO_CACHE_TTL_MS, 'online', now), true);
  assert.equal(isReaderTtsAudioCacheExpired(0, 'voice-preview', now), false);
  assert.equal(isReaderTtsAudioCacheExpired(Number.NaN, 'voice-preview', now), true);
});

test('keeps character1 voice as a single speaker when a dialogue chunk contains only Character1 lines', () => {
  const resolved = resolveReaderTtsDialogue(
    [{ speaker: 'Character1', text: 'Xin chào.' }],
    settings,
    'Xin chào.',
  );
  assert.equal(resolved.settings.mode, 'single');
  assert.equal(resolved.settings.singleVoice, settings.character1Voice);
  assert.equal(resolved.segments.length, 1);
});

test('locks Hanoi Northern accent at start and end across all presets, voices, and roles within 500 chars', () => {
  const roles = ['single', 'narrator', 'character'] as const;
  for (const preset of TTS_VOICE_PRESETS) {
    for (const voice of READER_TTS_VOICES) {
      for (const role of roles) {
        const style = buildEffectiveTtsStyle({
          ...settings,
          presetId: preset.id,
          stylePrompt: preset.stylePrompt,
        }, voice.id, role);
        assert.ok(style.length <= MAX_TTS_STYLE_LENGTH, `${preset.id}/${voice.id}/${role} exceeded ${MAX_TTS_STYLE_LENGTH}: ${style.length}`);
        assert.ok(style.startsWith('Bắt buộc giọng Hà Nội miền Bắc chuẩn'), `missing start lock: ${style}`);
        assert.ok(style.endsWith('Giữ chuẩn giọng Hà Nội miền Bắc, cấm lẫn giọng miền Nam hay miền Trung.'), `missing end lock: ${style}`);
      }
    }
  }

  const legacyStyle = buildEffectiveTtsStyle({
    ...settings,
    stylePrompt: 'Đọc truyền cảm, ấm áp.',
  }, 'Vindemiatrix', 'narrator');
  assert.ok(legacyStyle.startsWith('Bắt buộc giọng Hà Nội miền Bắc chuẩn'));
  assert.ok(legacyStyle.includes('Đọc truyền cảm, ấm áp.'));
  assert.ok(legacyStyle.endsWith('cấm lẫn giọng miền Nam hay miền Trung.'));

  const characterStyle = buildEffectiveTtsStyle(settings, 'Vindemiatrix', 'character');
  const narratorStyle = buildEffectiveTtsStyle(settings, 'Enceladus', 'narrator');
  assert.ok(characterStyle.includes('thoại nhân vật tự nhiên'));
  assert.ok(characterStyle.includes('không đọc cứng như phát thanh viên'));
  assert.notEqual(characterStyle, narratorStyle);
});

test('splits dialogue speakers by gender when narrator and character1 have opposite genders', () => {
  const maleNarratorFemaleChar: ReaderTtsSettings = {
    ...settings,
    narratorVoice: 'Enceladus',
    character1Voice: 'Vindemiatrix',
  };
  const maleNarratorRouting = resolveDialogueGenderRouting(maleNarratorFemaleChar);
  assert.equal(maleNarratorRouting.isOppositeGenderSplit, true);
  assert.ok(maleNarratorRouting.systemRule.includes('nhân vật nam'));
  assert.ok(maleNarratorRouting.systemRule.includes('nhân vật nữ'));
  assert.ok(buildReaderDialogueSystemInstruction(maleNarratorFemaleChar).includes('tách giọng theo giới tính'));
  assert.ok(buildDialogueCopyrightRewriteSystemInstruction(maleNarratorFemaleChar).includes('tách giọng theo giới tính'));

  const femaleNarratorMaleChar: ReaderTtsSettings = {
    ...settings,
    narratorVoice: 'Vindemiatrix',
    character1Voice: 'Enceladus',
  };
  const femaleNarratorRouting = resolveDialogueGenderRouting(femaleNarratorMaleChar);
  assert.equal(femaleNarratorRouting.isOppositeGenderSplit, true);
  assert.ok(femaleNarratorRouting.systemRule.includes('người dẫn chuyện là giọng nữ'));
  assert.ok(femaleNarratorRouting.systemRule.includes('nhân vật chính là giọng nam'));

  const sameGenderRouting = resolveDialogueGenderRouting({
    ...settings,
    narratorVoice: 'Enceladus',
    character1Voice: 'Charon',
  });
  assert.equal(sameGenderRouting.isOppositeGenderSplit, false);
  assert.ok(!sameGenderRouting.systemRule.includes('tách giọng theo giới tính'));
});

test('drops punctuation-only dialogue segments and blocks TTS requests without letters or numbers', async () => {
  const resolved = resolveReaderTtsDialogue(
    [
      { speaker: 'Narrator', text: '*****' },
      { speaker: 'Character1', text: '—' },
      { speaker: 'Character2', text: 'Xin chào.' },
    ],
    settings,
    'Xin chào.',
  );
  assert.equal(resolved.segments.length, 1);
  assert.equal(resolved.segments[0].text, 'Xin chào.');

  let apiCalls = 0;
  await assert.rejects(
    generateReaderTtsAudio('!!!', settings, undefined, {
      deps: {
        postApi: async () => {
          apiCalls += 1;
          throw new Error('TTS API must not be called for punctuation-only input');
        },
      },
    }),
    /Không có nội dung chứa chữ hoặc số để đọc/,
  );
  assert.equal(apiCalls, 0);
});

test('falls back to single voice when dialogue roles would use duplicate voices', () => {
  const resolved = resolveReaderTtsDialogue(
    [
      { speaker: 'Narrator', text: 'Người dẫn chuyện.' },
      { speaker: 'Character1', text: 'Nhân vật trả lời.' },
    ],
    { ...settings, character1Voice: settings.narratorVoice },
    'Đoạn hội thoại.',
  );
  assert.equal(resolved.settings.mode, 'single');
  assert.equal(resolved.settings.singleVoice, settings.narratorVoice);
});

test('keeps dialogue mode when two or more distinct speakers and voices are present', () => {
  const resolved = resolveReaderTtsDialogue([
    { speaker: 'Narrator', text: 'Người dẫn chuyện.' },
    { speaker: 'Character1', text: 'Nhân vật thứ nhất.' },
    { speaker: 'Character2', text: 'Nhân vật thứ hai.' },
  ], settings);

  assert.equal(resolved.settings.mode, 'dialogue');
  assert.equal(resolved.segments.length, 3);
});

test('keeps cache identity distinct when preset, voice, mode, or style changes', async () => {
  const baseKey = await createReaderTtsAudioCacheKey('Xin chào', settings, 'model-a');
  const previewKey = await createReaderTtsAudioCacheKey('Xin chào', settings, 'model-a', 'voice-preview');
  const changedStyleKey = await createReaderTtsAudioCacheKey(
    'Xin chào',
    { ...settings, stylePrompt: `${settings.stylePrompt} Đọc chậm hơn.` },
    'model-a',
  );
  const changedPresetKey = await createReaderTtsAudioCacheKey(
    'Xin chào',
    { ...settings, presetId: 'kids_light' },
    'model-a',
  );
  const changedVoiceKey = await createReaderTtsAudioCacheKey(
    'Xin chào',
    { ...settings, narratorVoice: 'Rasalgethi' },
    'model-a',
  );
  const changedModeKey = await createReaderTtsAudioCacheKey(
    'Xin chào',
    { ...settings, mode: 'single' },
    'model-a',
  );

  assert.equal(new Set([baseKey, previewKey, changedStyleKey, changedPresetKey, changedVoiceKey, changedModeKey]).size, 6);
});

test('includes the literature preset female and male voice profiles and keeps cache styles distinct', async () => {
  const vindemiatrix = READER_TTS_VOICES.find((voice) => voice.id === 'Vindemiatrix');
  const enceladus = READER_TTS_VOICES.find((voice) => voice.id === 'Enceladus');
  assert.equal(vindemiatrix?.tone, 'Dịu êm, trầm ấm, thư thái');
  assert.equal(enceladus?.tone, 'Trầm nhẹ, nhiều hơi, thủ thỉ điềm đạm');

  const literaturePreset = settings;
  const femaleKey = await createReaderTtsAudioCacheKey('Tối nay.', {
    ...literaturePreset,
    presetId: 'literature',
    mode: 'single',
    singleVoice: 'Vindemiatrix',
    stylePrompt: 'Giọng phát thanh đêm khuya.',
  }, 'model-a');
  const maleKey = await createReaderTtsAudioCacheKey('Tối nay.', {
    ...literaturePreset,
    presetId: 'literature',
    mode: 'single',
    singleVoice: 'Enceladus',
    stylePrompt: 'Giọng phát thanh đêm khuya.',
  }, 'model-a');
  assert.notEqual(femaleKey, maleKey);
});

test('Literature cache key changes when the Hanoi style prompt is updated', async () => {
  const oldStyle = 'Giọng phát thanh kể chuyện đêm khuya miền Bắc (Hà Nội).';
  const newStyle = 'Giọng phát thanh viên Hà Nội (miền Bắc chuẩn), kể chuyện đêm khuya chương trình VOV: phát âm tròn vành rõ chữ theo chuẩn tiếng Hà Nội, giọng trầm ấm, điềm tĩnh, tiết tấu chậm rãi, ngắt nghỉ tự nhiên và sâu lắng, giữ nguyên chất giọng Hà Nội đồng nhất suốt các đoạn.';
  const oldKey = await createReaderTtsAudioCacheKey('Tối nay.', {
    ...settings,
    presetId: 'literature',
    mode: 'single',
    singleVoice: 'Vindemiatrix',
    stylePrompt: oldStyle,
  }, 'model-a');
  const newKey = await createReaderTtsAudioCacheKey('Tối nay.', {
    ...settings,
    presetId: 'literature',
    mode: 'single',
    singleVoice: 'Vindemiatrix',
    stylePrompt: newStyle,
  }, 'model-a');
  assert.notEqual(oldKey, newKey);
});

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

const singleSettings: ReaderTtsSettings = {
  ...settings,
  mode: 'single',
  singleVoice: 'Charon',
};

function makeSourceVietnameseChunk(wordCount = 30): string {
  const words: string[] = [];
  for (let i = 0; i < wordCount; i += 1) {
    words.push(`chữ${i + 1}`);
  }
  return `${words.join(' ')}.`;
}

test('validateRewrittenChunkText strips triple quotes and enforces 0.65..1.18 word ratio guardrail', () => {
  const source = makeSourceVietnameseChunk(20);
  const validWithQuotes = `"""\n${makeSourceVietnameseChunk(18)}\n"""`;
  const validResult = validateRewrittenChunkText(source, validWithQuotes);
  assert.equal(validResult.valid, true);
  assert.equal(validResult.text.includes('"""'), false);
  assert.equal(validResult.rewrittenWordCount, 18);

  const tooShort = makeSourceVietnameseChunk(10);
  const shortResult = validateRewrittenChunkText(source, tooShort);
  assert.equal(shortResult.valid, false);
  assert.equal(shortResult.reason, 'excessive_truncation');
  assert.ok(COPYRIGHT_REWRITE_MIN_WORD_RATIO === 0.65);
  assert.ok(COPYRIGHT_REWRITE_SINGLE_MAX_WORD_RATIO === 1.3);
  assert.ok(COPYRIGHT_REWRITE_DIALOGUE_MAX_WORD_RATIO === 1.35);
  assert.ok(COPYRIGHT_REWRITE_MAX_WORD_RATIO === 1.3);
  assert.ok(COPYRIGHT_REWRITE_MAX_SPLIT_DEPTH === 1);
  assert.equal(validateRewrittenChunkText(source, makeSourceVietnameseChunk(26)).valid, true);

  // Over-expanded output (> 1.18x source word count) must be rejected cleanly
  const bloated = makeSourceVietnameseChunk(28); // ratio = 1.40 > 1.18
  const bloatedResult = validateRewrittenChunkText(source, bloated);
  assert.equal(bloatedResult.valid, false);
  assert.equal(bloatedResult.reason, 'excessive_expansion');

  const emptyResult = validateRewrittenChunkText(source, '"""   """');
  assert.equal(emptyResult.valid, false);
  assert.equal(emptyResult.reason, 'empty_output');
});

test('Step B1: 3.8-flash-tts 400 copyright rewrites via 3.5 immediately, then synthesizes lite TTS', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryCoordinatorStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });
  const cacheStore = new Map<string, Blob>();
  const apiCalls: Array<{ path: string; model: string; key: string }> = [];
  let compressInvoked = 0;

  const opusBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/ogg; codecs=opus' });
  const rawWav = new Blob([new Uint8Array([9, 8, 7])], { type: 'audio/wav' });
  const sourceText = makeSourceVietnameseChunk(12);
  const rewrittenText = makeSourceVietnameseChunk(12);

  const first = await generateReaderTtsAudio(sourceText, singleSettings, undefined, {
    awaitCacheWrite: true,
    chunkIndex: 0,
    deps: {
      coordinator,
      getKeys: () => ['key-1', 'key-2'],
      readCache: async (key) => cacheStore.get(key) ?? null,
      writeCache: async (key, blob) => {
        cacheStore.set(key, blob);
        return true;
      },
      compressBlob: async (_blob) => {
        compressInvoked += 1;
        return { blob: opusBlob, compressionAttempted: true };
      },
      postApi: async (path, body, apiKey) => {
        apiCalls.push({ path, model: String(body.model), key: apiKey });
        if (path === '/api/gemini/tts' && body.model === PRIMARY_TTS_MODEL) {
          throw classifyTtsApiError(400, { error: 'Copyright material recitation', copyrightRecitation: true });
        }
        if (path === '/api/gemini/generate') {
          return { ok: true, status: 200, data: { text: rewrittenText } };
        }
        const contentArr = body.content as Array<{ text?: string }>;
        if (contentArr?.[0]?.text !== rewrittenText || body.model !== FALLBACK_TTS_MODEL) {
          throw classifyTtsApiError(400, { error: 'Copyright material recitation', copyrightRecitation: true });
        }
        return {
          ok: true,
          status: 200,
          data: { audioData: Buffer.from(await rawWav.arrayBuffer()).toString('base64'), audioMimeType: 'audio/wav' },
        };
      },
    },
  });

  assert.equal(first.model, FALLBACK_TTS_MODEL);
  assert.equal(first.cached, false);
  assert.equal(first.blob.type, 'audio/ogg; codecs=opus');
  assert.equal(compressInvoked, 1);
  assert.deepEqual(
    apiCalls.map((call) => call.model),
    [PRIMARY_TTS_MODEL, DIALOGUE_MODEL, FALLBACK_TTS_MODEL],
  );
  // Zero penalty on key after 400 copyright
  assert.equal(coordinator.getChannelState(apiCalls[0].key, PRIMARY_TTS_MODEL, now).cooldownUntil, 0);

  // Cache was saved for both fallback AND primary key so replay hits cache with 0 API calls
  const replay = await generateReaderTtsAudio(sourceText, singleSettings, undefined, {
    deps: {
      coordinator,
      getKeys: () => ['key-1', 'key-2'],
      readCache: async (key) => cacheStore.get(key) ?? null,
      writeCache: async () => true,
      postApi: async () => {
        throw new Error('Should not call network on cached replay');
      },
    },
  });
  assert.equal(replay.cached, true);
  assert.equal(replay.blob.type, 'audio/ogg; codecs=opus');
});

test('Step B2: 400 copyright rewrites via 3.5-flash-lite (temp 0.3), then synthesizes once via lite TTS', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryCoordinatorStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });
  const cacheStore = new Map<string, Blob>();
  const apiTrace: Array<{ path: string; model: string; body: Record<string, unknown> }> = [];
  const sourceText = makeSourceVietnameseChunk(20);
  const rewrittenText = makeSourceVietnameseChunk(19);
  const opusBlob = new Blob([new Uint8Array([10, 20, 30])], { type: 'audio/ogg; codecs=opus' });

  const result = await generateReaderTtsAudio(sourceText, singleSettings, undefined, {
    awaitCacheWrite: true,
    chunkIndex: 2,
    deps: {
      coordinator,
      getKeys: () => ['key-a', 'key-b'],
      readCache: async (key) => cacheStore.get(key) ?? null,
      writeCache: async (key, blob) => {
        cacheStore.set(key, blob);
        return true;
      },
      compressBlob: async () => ({ blob: opusBlob, compressionAttempted: true }),
      postApi: async (path, body) => {
        apiTrace.push({ path, model: String(body.model), body });
        if (path === '/api/gemini/generate') {
          return {
            ok: true,
            status: 200,
            data: { text: `"""\n${rewrittenText}\n"""` },
          };
        }
        // Reject original text on both primary and fallback, accept rewritten text on fallback
        const contentArr = body.content as Array<{ text?: string }>;
        if (contentArr?.[0]?.text === rewrittenText && body.model === FALLBACK_TTS_MODEL) {
          return {
            ok: true,
            status: 200,
            data: { audioData: Buffer.from('wav-bytes').toString('base64'), audioMimeType: 'audio/wav' },
          };
        }
        throw classifyTtsApiError(400, { error: 'Copyrighted content recitation blocked', copyrightRecitation: true });
      },
    },
  });

  assert.equal(result.model, FALLBACK_TTS_MODEL);
  assert.equal(result.blob.type, 'audio/ogg; codecs=opus');
  assert.deepEqual(
    apiTrace.map((entry) => ({ path: entry.path, model: entry.model })),
    [
      { path: '/api/gemini/tts', model: PRIMARY_TTS_MODEL },
      { path: '/api/gemini/generate', model: DIALOGUE_MODEL },
      { path: '/api/gemini/tts', model: FALLBACK_TTS_MODEL },
    ],
  );
  const rewriteCall = apiTrace[1].body as {
    contents: string;
    config: { systemInstruction: string; temperature: number; maxOutputTokens: number };
  };
  assert.equal(rewriteCall.contents, buildCopyrightRewritePrompt(sourceText, 20));
  assert.equal(rewriteCall.config.systemInstruction, COPYRIGHT_REWRITE_SYSTEM_INSTRUCTION);
  assert.equal(rewriteCall.config.temperature, COPYRIGHT_REWRITE_TEMPERATURE);
  assert.equal(COPYRIGHT_REWRITE_TEMPERATURE, 0.35);
  assert.ok(rewriteCall.config.maxOutputTokens > 0);
});

test('Step B2 skips redundant B1 retry when initial attempt already ran on 3.8-flash-lite-tts', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryCoordinatorStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });
  // Exhaust primary RPD across pool so coordinator starts directly on FALLBACK_TTS_MODEL
  coordinator.recordQuotaFailure(
    'only-key',
    PRIMARY_TTS_MODEL,
    classifyTtsApiError(429, { error: 'Quota exceeded for requests per day', failureKind: 'RPD' }),
    now,
  );

  const trace: string[] = [];
  const sourceText = makeSourceVietnameseChunk(20);
  const rewrittenText = makeSourceVietnameseChunk(18);
  const result = await generateReaderTtsAudio(sourceText, singleSettings, undefined, {
    deps: {
      coordinator,
      getKeys: () => ['only-key'],
      readCache: async () => null,
      writeCache: async () => true,
      compressBlob: async (blob) => ({ blob, compressionAttempted: true }),
      postApi: async (path, body) => {
        trace.push(`${path}:${String(body.model)}`);
        if (path === '/api/gemini/generate') {
          return { ok: true, status: 200, data: { text: rewrittenText } };
        }
        const contentArr = body.content as Array<{ text?: string }>;
        if (contentArr?.[0]?.text === rewrittenText) {
          return {
            ok: true,
            status: 200,
            data: { audioData: Buffer.from('ok').toString('base64'), audioMimeType: 'audio/wav' },
          };
        }
        throw classifyTtsApiError(400, { error: 'RECITATION block' });
      },
    },
  });

  assert.equal(result.model, FALLBACK_TTS_MODEL);
  assert.deepEqual(trace, [
    `/api/gemini/tts:${FALLBACK_TTS_MODEL}`,
    `/api/gemini/generate:${DIALOGUE_MODEL}`,
    `/api/gemini/tts:${FALLBACK_TTS_MODEL}`,
  ]);
});

test('Step C aborts immediately with zero extra retries on rewrite block, guardrail fail, or post-rewrite 400', async () => {
  const sourceText = makeSourceVietnameseChunk(20);

  // Case 1: 3.5-flash-lite returns RECITATION -> immediate CopyrightRetryFailedError
  {
    const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
    let calls = 0;
    await assert.rejects(
      rewriteChunkForTtsCopyrightRetry(sourceText, undefined, {
        deps: {
          coordinator,
          getKeys: () => ['k1', 'k2'],
          postApi: async () => {
            calls += 1;
            return {
              ok: true,
              status: 200,
              data: { candidates: [{ finishReason: 'RECITATION' }] },
            };
          },
        },
      }),
      (err: unknown) => err instanceof CopyrightRetryFailedError && err.reason === 'rewrite_copyright_blocked',
    );
    assert.equal(calls, 1);
  }

  // Case 2: 3.5-flash-lite output violates <65% word guardrail -> zero TTS retry calls
  {
    const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
    let ttsCallsAfterRewrite = 0;
    await assert.rejects(
      generateReaderTtsAudio(sourceText, singleSettings, undefined, {
        deps: {
          coordinator,
          getKeys: () => ['k1', 'k2'],
          readCache: async () => null,
          writeCache: async () => true,
          postApi: async (path) => {
            if (path === '/api/gemini/generate') {
              return { ok: true, status: 200, data: { text: 'Quá ngắn.' } };
            }
            if (ttsCallsAfterRewrite > 0) ttsCallsAfterRewrite += 1;
            throw classifyTtsApiError(400, { error: 'Copyrighted content blocked', copyrightRecitation: true });
          },
        },
      }),
      (err: unknown) => err instanceof CopyrightRetryFailedError && err.reason === 'rewrite_guardrail_failed',
    );
    assert.equal(ttsCallsAfterRewrite, 0);
  }

  // Case 3: Post-rewrite TTS hits 400 -> aborts immediately with exactly 1 post-rewrite call
  {
    const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
    const trace: string[] = [];
    const validRewrite = makeSourceVietnameseChunk(18);
    await assert.rejects(
      generateReaderTtsAudio(sourceText, singleSettings, undefined, {
        deps: {
          coordinator,
          getKeys: () => ['k1', 'k2'],
          readCache: async () => null,
          writeCache: async () => true,
          postApi: async (path, body) => {
            trace.push(`${path}:${String(body.model)}`);
            if (path === '/api/gemini/generate') {
              return { ok: true, status: 200, data: { text: validRewrite } };
            }
            throw classifyTtsApiError(400, { error: 'Still blocked by recitation policy', copyrightRecitation: true });
          },
        },
      }),
      (err: unknown) =>
        err instanceof CopyrightRetryFailedError && err.reason === 'post_rewrite_tts_copyright_blocked',
    );
    assert.deepEqual(trace, [
      `/api/gemini/tts:${PRIMARY_TTS_MODEL}`,
      `/api/gemini/generate:${DIALOGUE_MODEL}`,
      `/api/gemini/tts:${FALLBACK_TTS_MODEL}`,
    ]);
  }
});

test('rewriteChunkForTtsCopyrightRetry rotates across N keys respecting 15 RPM limit on gemini-3.5-flash-lite', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryCoordinatorStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });
  const keys = ['pool-k1', 'pool-k2'];
  const usedKeys: string[] = [];
  const sourceText = makeSourceVietnameseChunk(20);
  const rewritten = makeSourceVietnameseChunk(19);

  for (let i = 0; i < GEMINI_35_RPM_LIMIT + 1; i += 1) {
    await rewriteChunkForTtsCopyrightRetry(sourceText, undefined, {
      chunkIndex: i,
      deps: {
        coordinator,
        getKeys: () => keys,
        postApi: async (_path, _body, apiKey) => {
          usedKeys.push(apiKey);
          return { ok: true, status: 200, data: { text: rewritten } };
        },
      },
    });
    now += 100;
  }

  assert.equal(usedKeys.length, GEMINI_35_RPM_LIMIT + 1);
  assert.ok(usedKeys.includes('pool-k1') && usedKeys.includes('pool-k2'));
});

function makeValidPcmWavBytes(sampleCount = 400, sampleRate = 24_000): Buffer {
  const pcmLen = sampleCount * 2;
  const buf = Buffer.alloc(44 + pcmLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + pcmLen, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(pcmLen, 40);
  return buf;
}

test('forceRewriteOnStart runs 3.5-flash-lite before TTS without calling raw TTS first', async () => {
  const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
  const sourceText = makeSourceVietnameseChunk(16);
  const rewrittenText = makeSourceVietnameseChunk(15);
  const trace: string[] = [];

  const res = await generateReaderTtsAudio(sourceText, singleSettings, undefined, {
    forceRewriteOnStart: true,
    splitDepth: 1,
    subIndex: 0,
    parentChunkIndex: 3,
    deps: {
      coordinator,
      getKeys: () => ['k1', 'k2'],
      readCache: async () => null,
      writeCache: async () => true,
      compressBlob: async (blob) => ({ blob, compressionAttempted: true }),
      postApi: async (path, body) => {
        trace.push(`${path}:${String(body.model)}`);
        if (path === '/api/gemini/generate') {
          return { ok: true, status: 200, data: { text: rewrittenText } };
        }
        const sent = ((body.content as Array<{ text?: string }>)?.[0]?.text) || '';
        assert.equal(sent, rewrittenText);
        return {
          ok: true,
          status: 200,
          data: { audioData: makeValidPcmWavBytes(200).toString('base64'), audioMimeType: 'audio/wav' },
        };
      },
    },
  });

  assert.deepEqual(trace, [
    `/api/gemini/generate:${DIALOGUE_MODEL}`,
    `/api/gemini/tts:${FALLBACK_TTS_MODEL}`,
  ]);
  assert.equal(res.isCopyrightRewrite, true);
});

test('skipWholeChunkRewriteOn400 throws CopyrightRetryFailedError directly so offline pipeline can split->rewrite', async () => {
  clearStoredLogs();
  const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
  const sourceText = makeSourceVietnameseChunk(20);
  const trace: string[] = [];

  await assert.rejects(
    generateReaderTtsAudio(sourceText, singleSettings, undefined, {
      skipWholeChunkRewriteOn400: true,
      deps: {
        coordinator,
        getKeys: () => ['k1'],
        readCache: async () => null,
        writeCache: async () => true,
        postApi: async (path, body) => {
          trace.push(`${path}:${String(body.model)}`);
          throw classifyTtsApiError(400, { error: 'RECITATION', copyrightRecitation: true });
        },
      },
    }),
    (err: unknown) => err instanceof CopyrightRetryFailedError && err.reason === 'tts_copyright_blocked',
  );
  assert.deepEqual(trace, [`/api/gemini/tts:${PRIMARY_TTS_MODEL}`]);
  const logsText = getStoredLogsText();
  assert.match(logsText, /tts\.api\.http400/);
  assert.match(logsText, /"status":400/);
  assert.match(logsText, /"message":".*RECITATION/);
  clearStoredLogs();
});

test('online Split->Rewrite->TTS splits 400 chunk in half, rewrites each half without raw TTS, and concatenates WAV', async () => {
  const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
  const sentences = Array.from({ length: 12 }, (_, idx) => `Câu chuyện thứ ${idx + 1} diễn ra bên dòng sông cổ kính.`);
  const sourceText = sentences.join(' ');
  const halves = splitTextIntoBalancedHalves(sourceText);
  assert.ok(halves);
  const trace: Array<{ path: string; model: string; text: string }> = [];

  const result = await generateReaderTtsAudio(sourceText, singleSettings, undefined, {
    enableCopyrightSplitFallback: true,
    maxSplitDepth: 1,
    deps: {
      coordinator,
      getKeys: () => ['k1', 'k2', 'k3'],
      readCache: async () => null,
      writeCache: async () => true,
      compressBlob: async (blob) => ({ blob, compressionAttempted: true }),
      postApi: async (path, body) => {
        if (path === '/api/gemini/generate') {
          const prompt = String(body.contents || '');
          trace.push({ path, model: String(body.model), text: prompt });
          return {
            ok: true,
            status: 200,
            data: { text: prompt.includes(sentences[0]) ? halves[0] : halves[1] },
          };
        }
        const ttsText = ((body.content as Array<{ text?: string }>)?.[0]?.text) || '';
        trace.push({ path, model: String(body.model), text: ttsText });
        // Raw whole chunk fails with 400
        if (ttsText === sourceText) {
          throw classifyTtsApiError(400, { error: 'RECITATION', copyrightRecitation: true });
        }
        // Rewritten halves succeed on TTS
        return {
          ok: true,
          status: 200,
          data: { audioData: makeValidPcmWavBytes(300).toString('base64'), audioMimeType: 'audio/wav' },
        };
      },
    },
  });

  // 1 raw whole-chunk TTS -> 400 -> NO raw TTS on halves -> 2 rewrites + 2 TTS calls
  const rawTtsCalls = trace.filter((t) => t.path === '/api/gemini/tts' && t.text === sourceText);
  const rewriteCalls = trace.filter((t) => t.path === '/api/gemini/generate');
  const splitTtsCalls = trace.filter((t) => t.path === '/api/gemini/tts' && t.text !== sourceText);
  assert.equal(rawTtsCalls.length, 1);
  assert.equal(rewriteCalls.length, 2);
  assert.equal(splitTtsCalls.length, 2);
  assert.equal(result.isCopyrightRewrite, true);
  // Combined 2 * 300 mono PCM samples = 1200 bytes + 44 header = 1244 bytes
  assert.equal(result.blob.size, 44 + 1200);
});

test('cache keys isolate unitId, splitDepth, subIndex, rewriteVersion, and textHash strictly', async () => {
  const hashA = computeChunkTextHash('Đoạn văn thứ nhất.');
  const hashB = computeChunkTextHash('Đoạn văn thứ hai.');

  const keyBase = await createReaderTtsAudioCacheKey('Đoạn văn.', singleSettings, 'model-a', 'online', {
    bookId: 'book-1',
    unitId: 'ch-1',
    parentChunkIndex: 2,
    splitDepth: 0,
    subIndex: 0,
    rewriteVersion: 0,
    textHash: hashA,
  });
  const keyDiffUnit = await createReaderTtsAudioCacheKey('Đoạn văn.', singleSettings, 'model-a', 'online', {
    bookId: 'book-1',
    unitId: 'ch-2',
    parentChunkIndex: 2,
    splitDepth: 0,
    subIndex: 0,
    rewriteVersion: 0,
    textHash: hashA,
  });
  const keyDiffSplit = await createReaderTtsAudioCacheKey('Đoạn văn.', singleSettings, 'model-a', 'online', {
    bookId: 'book-1',
    unitId: 'ch-1',
    parentChunkIndex: 2,
    splitDepth: 1,
    subIndex: 1,
    rewriteVersion: 1,
    textHash: hashA,
  });
  const keyDiffHash = await createReaderTtsAudioCacheKey('Đoạn văn.', singleSettings, 'model-a', 'online', {
    bookId: 'book-1',
    unitId: 'ch-1',
    parentChunkIndex: 2,
    splitDepth: 0,
    subIndex: 0,
    rewriteVersion: 0,
    textHash: hashB,
  });

  assert.equal(new Set([keyBase, keyDiffUnit, keyDiffSplit, keyDiffHash]).size, 4);

  const abKey1 = formatAudioBookChunkCacheKey({
    bookId: 'b1',
    unitId: 'u1',
    chunkIndex: 0,
    parentChunkIndex: 0,
    splitDepth: 1,
    subIndex: 0,
    rewriteVersion: 1,
    textHash: hashA,
    singleVoice: 'Charon',
  });
  const abKey2 = formatAudioBookChunkCacheKey({
    bookId: 'b1',
    unitId: 'u1',
    chunkIndex: 0,
    parentChunkIndex: 0,
    splitDepth: 1,
    subIndex: 1,
    rewriteVersion: 1,
    textHash: hashA,
    singleVoice: 'Charon',
  });
  assert.notEqual(abKey1, abKey2);

  // Isolate presetId, stylePrompt, mode, and model strictly
  const abDiffPreset = formatAudioBookChunkCacheKey({
    bookId: 'b1',
    unitId: 'u1',
    chunkIndex: 0,
    parentChunkIndex: 0,
    splitDepth: 0,
    subIndex: 0,
    rewriteVersion: 0,
    textHash: hashA,
    singleVoice: 'Charon',
    presetId: 'detective',
    styleHash: 'aaa111',
    model: PRIMARY_TTS_MODEL,
  });
  const abDiffStyle = formatAudioBookChunkCacheKey({
    bookId: 'b1',
    unitId: 'u1',
    chunkIndex: 0,
    parentChunkIndex: 0,
    splitDepth: 0,
    subIndex: 0,
    rewriteVersion: 0,
    textHash: hashA,
    singleVoice: 'Charon',
    presetId: 'detective',
    styleHash: 'bbb222',
    model: PRIMARY_TTS_MODEL,
  });
  const abDiffModel = formatAudioBookChunkCacheKey({
    bookId: 'b1',
    unitId: 'u1',
    chunkIndex: 0,
    parentChunkIndex: 0,
    splitDepth: 0,
    subIndex: 0,
    rewriteVersion: 0,
    textHash: hashA,
    singleVoice: 'Charon',
    presetId: 'detective',
    styleHash: 'aaa111',
    model: FALLBACK_TTS_MODEL,
  });
  assert.equal(new Set([abDiffPreset, abDiffStyle, abDiffModel]).size, 3);
});

test('3-layer anti-expansion: excessive_expansion runs compress-rewrite then auto-trim before calling TTS', async () => {
  const sourceSentences = Array.from({ length: 10 }, (_, idx) => `Câu gốc số ${idx + 1} có độ dài vừa phải.`);
  const sourceText = sourceSentences.join(' ');
  const bloatedSentences = Array.from(
    { length: 16 },
    (_, idx) => `Đây là câu mở rộng hơi dài số ${idx + 1} làm tăng số từ lên quá ngưỡng.`,
  );
  const bloatedText = bloatedSentences.join(' ');
  const compressedOkText = Array.from({ length: 9 }, (_, idx) => `Câu rút gọn số ${idx + 1} vừa khít gốc.`).join(' ');

  // Layer 1: compress-rewrite succeeds (<= 1.0x) and proceeds straight to TTS
  {
    const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
    let generateCalls = 0;
    let ttsTextSent = '';
    const res = await generateReaderTtsAudio(sourceText, singleSettings, undefined, {
      forceRewriteOnStart: true,
      splitDepth: 1,
      subIndex: 0,
      deps: {
        coordinator,
        getKeys: () => ['k1', 'k2'],
        readCache: async () => null,
        writeCache: async () => true,
        compressBlob: async (blob) => ({ blob, compressionAttempted: true }),
        postApi: async (path, body) => {
          if (path === '/api/gemini/generate') {
            generateCalls += 1;
            return {
              ok: true,
              status: 200,
              data: { text: generateCalls === 1 ? bloatedText : compressedOkText },
            };
          }
          ttsTextSent = ((body.content as Array<{ text?: string }>)?.[0]?.text) || '';
          return {
            ok: true,
            status: 200,
            data: { audioData: makeValidPcmWavBytes(180).toString('base64'), audioMimeType: 'audio/wav' },
          };
        },
      },
    });
    assert.equal(generateCalls, 2);
    assert.equal(ttsTextSent, compressedOkText);
    assert.equal(res.isCopyrightRewrite, true);
  }

  // Layer 2: compress-rewrite STILL above threshold -> deterministic auto-trim cuts to <= 1.15x and calls TTS
  {
    const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
    let generateCalls = 0;
    let ttsTextSent = '';
    const res = await generateReaderTtsAudio(sourceText, singleSettings, undefined, {
      forceRewriteOnStart: true,
      splitDepth: 1,
      subIndex: 1,
      deps: {
        coordinator,
        getKeys: () => ['k1', 'k2'],
        readCache: async () => null,
        writeCache: async () => true,
        compressBlob: async (blob) => ({ blob, compressionAttempted: true }),
        postApi: async (path, body) => {
          if (path === '/api/gemini/generate') {
            generateCalls += 1;
            return {
              ok: true,
              status: 200,
              data: { text: bloatedText },
            };
          }
          ttsTextSent = ((body.content as Array<{ text?: string }>)?.[0]?.text) || '';
          return {
            ok: true,
            status: 200,
            data: { audioData: makeValidPcmWavBytes(180).toString('base64'), audioMimeType: 'audio/wav' },
          };
        },
      },
    });
    assert.equal(generateCalls, 2);
    const trimmedGuardrail = validateRewrittenChunkText(sourceText, ttsTextSent);
    assert.equal(trimmedGuardrail.valid, true);
    assert.ok(trimmedGuardrail.ratio <= COPYRIGHT_REWRITE_AUTO_TRIM_TARGET_RATIO + 0.02);
    assert.equal(res.isCopyrightRewrite, true);
  }
});

test('Reader TTS strips chapter headings before sending text to the synthesis API', async () => {
  const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
  let ttsTextSent = '';

  await generateReaderTtsAudio(
    'Chương 1\nTên chương\n- Anh đi đâu đấy?',
    singleSettings,
    undefined,
    {
      deps: {
        coordinator,
        getKeys: () => ['narration-key'],
        readCache: async () => null,
        writeCache: async () => true,
        compressBlob: async (blob) => ({ blob, compressionAttempted: true }),
        postApi: async (_path, body) => {
          ttsTextSent = ((body.content as Array<{ text?: string }>)?.[0]?.text) || '';
          return {
            ok: true,
            status: 200,
            data: { audioData: makeValidPcmWavBytes(180).toString('base64'), audioMimeType: 'audio/wav' },
          };
        },
      },
    },
  );

  assert.equal(ttsTextSent, '- Anh đi đâu đấy?');
});

test('dialogue anti-expansion strips JSON/speaker overhead and falls back once to single voice on persistent guardrail fail', async () => {
  const shortDialogueSource = 'Câu thoại thứ nhất diễn tả sự việc rõ ràng. Câu thoại thứ hai ngắn gọn.';
  const sourceText = Array.from({ length: 10 }, (_, idx) => `Câu thoại thứ ${idx + 1} diễn tả sự việc.`).join(' ');
  const singleRes = makeSourceVietnameseChunk(75);
  assert.equal(
    validateRewrittenDialogueSegments(shortDialogueSource, [
      { speaker: 'Narrator', text: '[Narrator]: Câu thoại thứ nhất diễn tả sự việc rõ ràng.' },
      { speaker: 'Character1', text: 'Character 1 - Câu thoại thứ hai ngắn gọn.' },
    ]).valid,
    true,
  );

  // Persistent empty/truncation in dialogue rewrite triggers 1-time single fallback -> TTS succeeds
  const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
  let ttsCalls = 0;
  let generateCalls = 0;
  const result = await generateReaderTtsAudio(sourceText, settings, undefined, {
    forceRewriteOnStart: true,
    splitDepth: 1,
    deps: {
      coordinator,
      getKeys: () => ['k1'],
      readCache: async () => null,
      writeCache: async () => true,
      compressBlob: async (blob) => ({ blob, compressionAttempted: true }),
      postApi: async (path, _body) => {
        if (path === '/api/gemini/generate') {
          generateCalls += 1;
          // Call 1 is dialogue JSON (truncated -> guardrail_failed); Call 2 is single fallback rewrite
          if (generateCalls === 1) {
            return { ok: true, status: 200, data: { segments: [{ speaker: 'Narrator', text: 'Quá ngắn.' }] } };
          }
          return { ok: true, status: 200, data: { text: singleRes } };
        }
        ttsCalls += 1;
        return {
          ok: true,
          status: 200,
          data: { audioData: makeValidPcmWavBytes(160).toString('base64'), audioMimeType: 'audio/wav' },
        };
      },
    },
  });
  assert.equal(generateCalls, 2);
  assert.equal(ttsCalls, 1);
  assert.equal(result.isCopyrightRewrite, true);
});

test('online mode enforces strict maxSplitDepth = 1 and never recurses to depth 2', async () => {
  const coordinator = new TtsApiCoordinator({ storage: new MemoryCoordinatorStorage(), sleep: async () => undefined });
  const sentences = Array.from({ length: 16 }, (_, idx) => `Câu truyện dài số ${idx + 1} có nội dung liên tục.`);
  const sourceText = sentences.join(' ');
  const halves = splitTextIntoBalancedHalves(sourceText);
  assert.ok(halves);
  let rewriteCount = 0;
  let splitTtsAttempts = 0;

  await assert.rejects(
    () =>
      generateReaderTtsAudio(sourceText, singleSettings, undefined, {
        enableCopyrightSplitFallback: true,
        maxSplitDepth: 5, // Must still clamp to COPYRIGHT_REWRITE_MAX_SPLIT_DEPTH = 1
        deps: {
          coordinator,
          getKeys: () => ['k1', 'k2'],
          readCache: async () => null,
          writeCache: async () => true,
          postApi: async (path, body) => {
            if (path === '/api/gemini/generate') {
              rewriteCount += 1;
              const prompt = String(body.contents || '');
              return {
                ok: true,
                status: 200,
                data: { text: prompt.includes(sentences[0]) ? halves[0] : halves[1] },
              };
            }
            const ttsText = ((body.content as Array<{ text?: string }>)?.[0]?.text) || '';
            if (ttsText !== sourceText) {
              splitTtsAttempts += 1;
              if (splitTtsAttempts === 1) {
                return {
                  ok: true,
                  status: 200,
                  data: { audioData: makeValidPcmWavBytes(160).toString('base64'), audioMimeType: 'audio/wav' },
                };
              }
            }
            throw classifyTtsApiError(400, { error: 'RECITATION', copyrightRecitation: true });
          },
        },
      }),
    (err: unknown) => err instanceof CopyrightRetryFailedError,
  );

  // Depth 1 produces 2 halves -> 2 rewrites + 2 split TTS attempts, never depth 2
  assert.equal(rewriteCount, 2);
  assert.equal(splitTtsAttempts, 2);
});

test('buildTtsStreamRequestSpec selects direct Gemini SSE on native APK and proxy SSE on Web', () => {
  const nativeSpec = buildTtsStreamRequestSpec({
    model: PRIMARY_TTS_MODEL,
    content: [{ type: 'text', text: 'Xin chào.' }],
    speechConfig: [{ voice: 'Charon' }],
    apiKey: 'AIza-user-key',
    isNative: true,
    apiBase: '',
  });
  assert.equal(nativeSpec.url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.equal(nativeSpec.headers['x-goog-api-key'], 'AIza-user-key');
  assert.equal(nativeSpec.headers.Accept, 'text/event-stream');
  const nativeBody = JSON.parse(nativeSpec.body) as { stream: boolean; store: boolean; model: string };
  assert.equal(nativeBody.stream, true);
  assert.equal(nativeBody.store, false);
  assert.equal(nativeBody.model, PRIMARY_TTS_MODEL);

  const webUserKeySpec = buildTtsStreamRequestSpec({
    model: PRIMARY_TTS_MODEL,
    content: [{ type: 'text', text: 'Xin chào.' }],
    speechConfig: [{ voice: 'Charon' }],
    apiKey: 'AIza-web-key',
    isNative: false,
    apiBase: '',
  });
  assert.equal(webUserKeySpec.url, '/api/gemini/tts/stream');
  assert.equal(webUserKeySpec.headers['x-gemini-api-key'], 'AIza-web-key');

  const webServerSlotSpec = buildTtsStreamRequestSpec({
    model: FALLBACK_TTS_MODEL,
    content: [{ type: 'text', text: 'Xin chào.' }],
    speechConfig: [{ voice: 'Charon' }],
    apiKey: '__SERVER_KEY_2__',
    isNative: false,
    apiBase: 'https://proxy.example.com',
  });
  assert.equal(webServerSlotSpec.url, 'https://proxy.example.com/api/gemini/tts/stream');
  assert.equal((JSON.parse(webServerSlotSpec.body) as { keySlotIndex: number }).keySlotIndex, 2);
});

test('extractSseAudioBase64AndError and decodePcm16LeBase64ToFloat32 parse stream events and strip WAV headers', () => {
  const deltaAudio = extractSseAudioBase64AndError(JSON.stringify({
    event_type: 'content.delta',
    delta: { type: 'audio', data: 'AAAA' },
  }));
  assert.equal(deltaAudio.audioBase64, 'AAAA');
  assert.equal(deltaAudio.done, undefined);

  const stepDeltaInline = extractSseAudioBase64AndError(JSON.stringify({
    event_type: 'step.delta',
    delta: { inline_data: { mime_type: 'audio/pcm', data: 'AQID' } },
  }));
  assert.equal(stepDeltaInline.audioBase64, 'AQID');

  const completed = extractSseAudioBase64AndError(JSON.stringify({
    event_type: 'interaction.completed',
  }));
  assert.equal(completed.done, true);
  assert.equal(extractSseAudioBase64AndError('[DONE]').done, true);

  const errEvent = extractSseAudioBase64AndError(JSON.stringify({
    event_type: 'error',
    status: 429,
    error: { code: 429, message: 'Rate limit exceeded' },
  }));
  assert.equal(errEvent.error?.status, 429);

  // Strip 44-byte RIFF/WAVE header on first frame, keep exact PCM samples afterward
  const wavBuf = makeValidPcmWavBytes(4);
  wavBuf.writeInt16LE(16384, 44);
  wavBuf.writeInt16LE(-16384, 46);
  const decoded = decodePcm16LeBase64ToFloat32(wavBuf.toString('base64'), { stripWavHeader: true });
  assert.equal(decoded.length, 4);
  assert.ok(Math.abs(decoded[0] - 0.5) < 1e-4);
  assert.ok(Math.abs(decoded[1] + 0.5) < 1e-4);
});

test('streamOnlineReaderTts skips cache/compression, rotates keys on 429, and recovers 400 copyright via fallback stream', async () => {
  let now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryCoordinatorStorage(),
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });
  let cacheTouched = 0;
  const nativeCalls: Array<{ method: string; playbackId: string; apiKey: string; model: string }> = [];
  const sourceText = makeSourceVietnameseChunk(20);
  const rewrittenText = makeSourceVietnameseChunk(19);

  const res = await streamOnlineReaderTts(sourceText, singleSettings, undefined, {
    playbackId: 'stream-1',
    title: 'Sách thử',
    subtitle: 'Đoạn 1/5',
    deps: {
      coordinator,
      getKeys: () => ['k1', 'k2'],
      isNativePlatform: true,
      readCache: async () => {
        cacheTouched += 1;
        return null;
      },
      writeCache: async () => {
        cacheTouched += 1;
        return true;
      },
      compressBlob: async (blob) => {
        cacheTouched += 1;
        return { blob, compressionAttempted: false };
      },
      postApi: async (path) => {
        if (path === '/api/gemini/generate') {
          return { ok: true, status: 200, data: { text: rewrittenText } };
        }
        throw new Error(`Unexpected postApi path ${path}`);
      },
      startNativeStream: async (opts) => {
        const body = JSON.parse(opts.body || '{}') as { model: string; input?: Array<{ content?: Array<{ text: string }> }> };
        const sentText = body.input?.[0]?.content?.[0]?.text || '';
        const apiKey = opts.headers?.['x-goog-api-key'] || '';
        const playbackId = opts.playbackId || 'stream-1';
        nativeCalls.push({ method: 'start', playbackId, apiKey, model: body.model });
        if (apiKey === 'k1' && body.model === PRIMARY_TTS_MODEL) {
          return {
            playbackId,
            started: false,
            aborted: false,
            status: 429,
            retryAfterHeader: '10',
            errorMessage: 'Rate limit exceeded',
          };
        }
        if (sentText === sourceText) {
          return {
            playbackId,
            started: false,
            aborted: false,
            status: 400,
            responseBody: JSON.stringify({ error: { message: 'Copyright material recitation' } }),
            errorMessage: 'RECITATION',
          };
        }
        return { playbackId, started: true, aborted: false };
      },
      queueNextNativeStream: async (opts) => ({ playbackId: opts.playbackId, started: false, aborted: true }),
      cancelNativeStream: async () => undefined,
    },
  });

  assert.equal(cacheTouched, 0);
  assert.equal(res.kind, 'native-stream');
  assert.equal(res.model, FALLBACK_TTS_MODEL);
  assert.equal(res.isCopyrightRewrite, true);
  assert.deepEqual(
    nativeCalls.map((c) => `${c.apiKey}:${c.model}`),
    [
      `k1:${PRIMARY_TTS_MODEL}`,
      `k2:${PRIMARY_TTS_MODEL}`,
      `k1:${FALLBACK_TTS_MODEL}`,
    ],
  );
  // 400 copyright must not penalize k2
  assert.equal(coordinator.getChannelState('k2', PRIMARY_TTS_MODEL, now).cooldownUntil, 0);
});

test('streamOnlineReaderTts returns targetNotActive without error or key penalty when queued chunk misses previous playback', async () => {
  const now = Date.parse('2026-12-10T10:00:00Z');
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryCoordinatorStorage(),
    now: () => now,
  });

  const queuedResult = await streamOnlineReaderTts('Đoạn văn thứ hai.', singleSettings, undefined, {
    priority: 'prefetch',
    playbackId: 'stream-next',
    afterPlaybackId: 'stream-finished',
    deps: {
      coordinator,
      getKeys: () => ['k-queue'],
      isNativePlatform: true,
      startNativeStream: async () => {
        throw new Error('Should call queueNextNativeStream when afterPlaybackId is provided');
      },
      queueNextNativeStream: async (opts) => ({
        playbackId: opts.playbackId,
        started: false,
        aborted: true,
      }),
      cancelNativeStream: async () => undefined,
    },
  });

  assert.equal(queuedResult.kind, 'native-stream');
  if (queuedResult.kind === 'native-stream') {
    assert.equal(queuedResult.queued, false);
    assert.equal(queuedResult.targetNotActive, true);
  }
  assert.equal(coordinator.getChannelState('k-queue', PRIMARY_TTS_MODEL, now).cooldownUntil, 0);
});

test('streamOnlineReaderTts opens progressive Web PCM stream on non-native runtime', async () => {
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryCoordinatorStorage(),
    sleep: async () => undefined,
  });
  let openedUrl = '';
  const fakeHandle: WebPcmStreamHandle = {
    waitForFirstAudio: async () => undefined,
    waitForNetworkComplete: async () => undefined,
    play: async () => undefined,
    pause: () => undefined,
    resume: async () => undefined,
    seek: () => undefined,
    abort: () => undefined,
    getCurrentTimeSec: () => 0,
    getDurationSec: () => 2,
    getStatus: () => 'loading',
  };

  const result = await streamOnlineReaderTts('Đọc trực tiếp trên trình duyệt.', singleSettings, undefined, {
    deps: {
      coordinator,
      getKeys: () => ['web-key'],
      isNativePlatform: false,
      openWebStream: (opts) => {
        openedUrl = opts.url;
        return fakeHandle;
      },
    },
  });

  assert.equal(openedUrl, '/api/gemini/tts/stream');
  assert.equal(result.kind, 'web-stream');
  if (result.kind === 'web-stream') {
    assert.equal(result.handle, fakeHandle);
  }
});

test('prefetchReaderDialogueSegments caches dialogue segmentation for subsequent reads and skips single mode', async () => {
  const coordinator = new TtsApiCoordinator({
    storage: new MemoryCoordinatorStorage(),
    sleep: async () => undefined,
  });
  let postApiCalls = 0;
  const sampleText = 'Trời bắt đầu mưa.\n- Anh mang ô chưa? - Cô hỏi khẽ.\n- Rồi em ạ. - Anh mỉm cười đáp.';
  const deps = {
    coordinator,
    getKeys: () => ['diag-key'],
    postApi: async () => {
      postApiCalls += 1;
      return {
        ok: true,
        status: 200,
        data: {
          segments: [
            { speaker: 'Narrator', text: 'Trời bắt đầu mưa.' },
            { speaker: 'Character1', text: 'Anh mang ô chưa?' },
            { speaker: 'Narrator', text: 'Cô hỏi khẽ.' },
            { speaker: 'Character2', text: 'Rồi em ạ.' },
            { speaker: 'Narrator', text: 'Anh mỉm cười đáp.' },
          ],
        },
      };
    },
  };

  // Single-voice mode must not call the LLM
  await prefetchReaderDialogueSegments(sampleText, singleSettings, undefined, 0, undefined, deps);
  assert.equal(postApiCalls, 0);

  // Dialogue mode prefetch populates cache once
  await prefetchReaderDialogueSegments(sampleText, settings, undefined, 0, undefined, deps);
  assert.equal(postApiCalls, 1);

  // Subsequent segmentation hits cache with zero extra API calls
  const cachedSegments = await segmentReaderDialogue(
    sampleText,
    settings,
    undefined,
    undefined,
    'playback',
    0,
    deps,
  );
  assert.equal(postApiCalls, 1);
  assert.equal(cachedSegments.length, 5);
  assert.equal(cachedSegments[1].speaker, 'Character1');
});

test('ensureCompleteChunkEndingForSpeech closes incomplete final clauses cleanly without altering existing terminal punctuation', () => {
  assert.equal(ensureCompleteChunkEndingForSpeech('Anh bước ra khỏi phòng.'), 'Anh bước ra khỏi phòng.');
  assert.equal(ensureCompleteChunkEndingForSpeech('Thật sao?!'), 'Thật sao?!');
  assert.equal(ensureCompleteChunkEndingForSpeech('Cô khẽ nói…'), 'Cô khẽ nói…');
  assert.equal(ensureCompleteChunkEndingForSpeech('Anh bước ra khỏi phòng'), 'Anh bước ra khỏi phòng.');
  assert.equal(ensureCompleteChunkEndingForSpeech('Sau đó,'), 'Sau đó.');
  assert.equal(ensureCompleteChunkEndingForSpeech('Cô thì thầm: "Em đi đây,"'), 'Cô thì thầm: "Em đi đây."');
  assert.equal(ensureCompleteChunkEndingForSpeech('Cô nói: "Đi thôi"'), 'Cô nói: "Đi thôi."');
  assert.equal(ensureCompleteChunkEndingForSpeech('我们继续前进'), '我们继续前进。');
  assert.equal(ensureCompleteChunkEndingForSpeech('   '), '');
});

test('loadReaderTtsSettings enables default app ambient music on fresh install while respecting explicit disablement', () => {
  const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mockStorage, configurable: true });
  try {
    const fresh = loadReaderTtsSettings();
    assert.equal(fresh.ambientBedEnabled, true);
    assert.equal(fresh.ambientMusicSource, 'synth');

    saveReaderTtsSettings({ ...fresh, ambientBedEnabled: false });
    const afterOptOut = loadReaderTtsSettings();
    assert.equal(afterOptOut.ambientBedEnabled, false);
    assert.equal(afterOptOut.ambientMusicSource, 'synth');

    // Legacy partial record omitting ambientBedEnabled also inherits default ON
    mockStorage.clear();
    mockStorage.setItem('khosach_reader_tts_settings_v1', JSON.stringify({ mode: 'single' }));
    const partial = loadReaderTtsSettings();
    assert.equal(partial.ambientBedEnabled, true);
  } finally {
    if (prevStorage) {
      Object.defineProperty(globalThis, 'localStorage', { value: prevStorage, configurable: true });
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  }
});


