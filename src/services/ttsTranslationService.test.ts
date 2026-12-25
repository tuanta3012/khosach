import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeBookTranslationProfile,
  buildChunkTranslationPrompt,
  buildChunkTranslationSystemInstruction,
  cleanTranslatedTextForTts,
  deleteTtsTranslationsForBooks,
  extractTailExcerpt,
  getTranslationProfile,
  resetTtsTranslationInMemoryStateForTests,
  shouldTranslateForeignToVietnamese,
  stripRepeatedTailPrefix,
  translateCleanChunkForTts,
  updateTranslationProfile,
  type TtsTranslationDeps,
} from './ttsTranslationService';
import { resetTtsTranslationMemoryCacheForTests } from './ttsTranslationCache';
import { TtsApiCoordinator } from './readerTtsCoordinator';
import { runAudioBookDownload, type AudioBookManifest } from './audioBookService';
import type { AudioBookStorageBackend } from './audioBookStorage';
import type { AudioPackager } from './audioPackager';

function createMemoryDeps(handler: (body: Record<string, unknown>, callIndex: number) => string): {
  deps: TtsTranslationDeps;
  calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  const coordinator = new TtsApiCoordinator({ storage: null });
  const deps: TtsTranslationDeps = {
    coordinator,
    getKeys: () => ['test-key-1'],
    postApi: async (_path, body) => {
      const idx = calls.length;
      calls.push(body);
      return {
        ok: true,
        status: 200,
        data: { text: handler(body, idx) },
      };
    },
  };
  return { deps, calls };
}

test('shouldTranslateForeignToVietnamese chỉ bật khi sách ngoại ngữ chọn tiếng Việt', () => {
  assert.equal(shouldTranslateForeignToVietnamese('en', 'vi'), true);
  assert.equal(shouldTranslateForeignToVietnamese('ja', 'vi'), true);
  assert.equal(shouldTranslateForeignToVietnamese('zh', 'vi'), true);
  assert.equal(shouldTranslateForeignToVietnamese('en', 'auto'), false);
  assert.equal(shouldTranslateForeignToVietnamese('en', 'foreign'), false);
  assert.equal(shouldTranslateForeignToVietnamese('vi', 'vi'), false);
  assert.equal(shouldTranslateForeignToVietnamese('vi', 'auto'), false);
  assert.equal(shouldTranslateForeignToVietnamese(undefined, 'vi'), false);
});

test('extractTailExcerpt cắt đúng ranh giới câu tự nhiên', () => {
  const longText =
    'Mở đầu là một buổi sáng mùa đông lạnh giá. Ngoài sân tuyết rơi dày đặc phủ trắng cả hàng rào gỗ cũ kỹ. ' +
    'Bà cụ bước ra hiên nhà, khẽ thở dài nhìn về phía con đường vắng. Ánh đèn dầu vẫn còn hắt ra từ khung cửa sổ nhỏ. ' +
    'Ở bên kia ngọn đồi, tiếng chuông sớm ngân vang giữa không gian tĩnh mịch.';
  const tail = extractTailExcerpt(longText, 180);
  assert.ok(tail.length > 0 && tail.length <= 180);
  assert.ok(tail.endsWith('tĩnh mịch.'));
  assert.ok(!tail.startsWith(' '));
});

test('cleanTranslatedTextForTts và stripRepeatedTailPrefix loại bỏ rác và câu lặp', () => {
  const raw = '```text\nBản dịch tiếng Việt: Cô ấy mở cửa bước vào căn phòng ấm áp.\n\n\nCăn phòng rất yên tĩnh.\n```';
  assert.equal(
    cleanTranslatedTextForTts(raw),
    'Cô ấy mở cửa bước vào căn phòng ấm áp.\n\nCăn phòng rất yên tĩnh.',
  );

  const prevTail = 'Ngoài trời mưa vẫn rơi nặng hạt. Cô ấy khẽ khép cánh cửa gỗ lại phía sau.';
  const echoed = 'Cô ấy khẽ khép cánh cửa gỗ lại phía sau. Ánh nến lung linh chiếu sáng bức tranh cũ.';
  assert.equal(
    stripRepeatedTailPrefix(echoed, prevTail),
    'Ánh nến lung linh chiếu sáng bức tranh cũ.',
  );
});

test('translateCleanChunkForTts dùng Work Profile, cache dùng chung, nối đuôi và tăng revision', async () => {
  resetTtsTranslationMemoryCacheForTests();
  resetTtsTranslationInMemoryStateForTests();

  const { deps, calls } = createMemoryDeps((body, idx) => {
    const config = (body.config || {}) as Record<string, unknown>;
    if (config.responseMimeType === 'application/json') {
      return JSON.stringify({
        genreId: 'van-hoc',
        styleSummary: 'Văn phong nhẹ nhàng, giàu hình ảnh, câu văn mượt mà.',
        narrativeVoice: 'Ngôi thứ ba trầm lắng.',
        pronounRules: 'Kể chuyện khách quan; Alice gọi là cô bé.',
        glossary: [{ source: 'Wonderland', target: 'Xứ sở Thần tiên' }],
      });
    }
    if (idx === 1) {
      return 'Alice ngồi bên bờ sông cùng chị gái. Cô bé bắt đầu cảm thấy buồn ngủ giữa buổi chiều yên ả.';
    }
    if (idx === 2) {
      return 'Bỗng một chú Thỏ Trắng có đôi mắt hồng chạy ngang qua ngay sát bên cạnh cô bé.';
    }
    return 'Phiên bản dịch mới sau khi cập nhật ghi chú xưng hô.';
  });

  // Lần 1: tự tạo profile + dịch chunk 0
  const first = await translateCleanChunkForTts({
    bookId: 'book-en-1',
    sourceText: 'Alice was beginning to get very tired of sitting by her sister on the bank.',
    sourceLanguage: 'en',
    openingSample: 'Alice was beginning to get very tired of sitting by her sister on the bank. '.repeat(3),
    bookTitle: 'Alice in Wonderland',
    chunkIndex: 0,
    deps,
  });
  assert.equal(first.cached, false);
  assert.equal(first.profile.genreId, 'van-hoc');
  assert.equal(first.profile.glossary[0]?.target, 'Xứ sở Thần tiên');
  assert.equal(calls.length, 2); // 1 profile + 1 chunk
  assert.equal(calls[0].model, 'gemini-3.5-flash-lite');
  assert.equal(calls[1].model, 'gemini-3.5-flash-lite');

  // Lần 2: gọi lại đúng chunk 0 phải trúng cache (0 API call thêm)
  const hit = await translateCleanChunkForTts({
    bookId: 'book-en-1',
    sourceText: 'Alice was beginning to get very tired of sitting by her sister on the bank.',
    sourceLanguage: 'en',
    chunkIndex: 0,
    deps,
  });
  assert.equal(hit.cached, true);
  assert.equal(hit.translatedText, first.translatedText);
  assert.equal(calls.length, 2);

  // Lần 3: dịch chunk 1 không truyền tay previousTranslatedTail -> tự lấy đuôi từ cache chunk 0
  const second = await translateCleanChunkForTts({
    bookId: 'book-en-1',
    sourceText: 'Suddenly a White Rabbit with pink eyes ran close by her.',
    sourceLanguage: 'en',
    chunkIndex: 1,
    deps,
  });
  assert.equal(second.cached, false);
  assert.equal(calls.length, 3);
  assert.ok(String(calls[2].contents).includes('buổi chiều yên ả.'));
  assert.ok(String((calls[2].config as Record<string, unknown>).systemInstruction).includes('Xứ sở Thần tiên'));

  // Lần 4: người dùng sửa ghi chú -> tăng revision -> chunk 0 dịch lại theo hồ sơ mới
  const updatedProfile = await updateTranslationProfile('book-en-1', 'en', {
    userNotes: 'Dịch ngắn gọn, dùng giọng cổ tích ấm áp.',
  });
  assert.equal(updatedProfile.revision, first.profile.revision + 1);

  const retranslated = await translateCleanChunkForTts({
    bookId: 'book-en-1',
    sourceText: 'Alice was beginning to get very tired of sitting by her sister on the bank.',
    sourceLanguage: 'en',
    profile: updatedProfile,
    chunkIndex: 0,
    deps,
  });
  assert.equal(retranslated.cached, false);
  assert.equal(retranslated.translatedText, 'Phiên bản dịch mới sau khi cập nhật ghi chú xưng hô.');
  assert.ok(
    String((calls[3].config as Record<string, unknown>).systemInstruction).includes('giọng cổ tích ấm áp'),
  );

  // Xóa cache theo sách
  await deleteTtsTranslationsForBooks(['book-en-1']);
  assert.equal(await getTranslationProfile('book-en-1'), null);
});

test('analyzeBookTranslationProfile giữ nguyên userNotes khi phân tích lại', async () => {
  resetTtsTranslationMemoryCacheForTests();
  const { deps } = createMemoryDeps(() =>
    JSON.stringify({
      genreId: 'kinh-te',
      styleSummary: 'Súc tích, sắc bén.',
      narrativeVoice: 'Ngôi thứ nhất chuyên gia.',
      pronounRules: 'Tác giả xưng tôi, gọi độc giả là bạn.',
      glossary: [],
    }),
  );

  const existing = await updateTranslationProfile('book-biz-1', 'en', {
    userNotes: 'Giữ nguyên thuật ngữ ROI và KPI.',
  });
  const analyzed = await analyzeBookTranslationProfile({
    bookId: 'book-biz-1',
    sourceLanguage: 'en',
    openingSample: 'In modern business strategy, understanding your customer lifetime value is critical. '.repeat(2),
    existingProfile: existing,
    preserveUserNotes: true,
    deps,
  });
  assert.equal(analyzed.genreId, 'kinh-te');
  assert.equal(analyzed.userNotes, 'Giữ nguyên thuật ngữ ROI và KPI.');
  assert.ok(analyzed.revision > existing.revision);
});

test('buildChunkTranslationPrompt ưu tiên đuôi đã dịch trước hơn ngữ cảnh gốc', () => {
  const prompt = buildChunkTranslationPrompt({
    cleanSourceText: 'He closed the gate slowly.',
    previousTranslatedTail: 'Trời đã nhá nhem tối.',
    previousSourceExcerpt: 'Dusk had already fallen.',
  });
  assert.ok(prompt.includes('Trời đã nhá nhem tối.'));
  assert.ok(!prompt.includes('Dusk had already fallen.'));

  const system = buildChunkTranslationSystemInstruction({
    bookId: 'b1',
    sourceLanguage: 'en',
    genreId: 'van-hoc',
    styleSummary: 'Ấm áp',
    narrativeVoice: 'Ngôi thứ ba',
    pronounRules: 'Gọi anh ta là chàng',
    glossary: [{ source: 'London', target: 'Luân Đôn' }],
    userNotes: 'Ưu tiên từ thuần Việt',
    revision: 1,
    autoGenerated: true,
    updatedAt: Date.now(),
  });
  assert.ok(system.includes('Luân Đôn'));
  assert.ok(system.includes('Ưu tiên từ thuần Việt'));
});

function createMockStorageAndPackager() {
  const files = new Map<string, string>();
  const storage: AudioBookStorageBackend = {
    readTextFile: async (_folder, bookDir, fileName) => files.get(`${bookDir}/${fileName}`) ?? null,
    writeTextFile: async (_folder, bookDir, fileName, text) => {
      files.set(`${bookDir}/${fileName}`, text);
    },
    readBinaryFile: async () => null,
    writeBinaryFile: async (_folder, bookDir, fileName, base64) => {
      files.set(`${bookDir}/${fileName}`, base64);
    },
    scanPackages: async () => [],
    deleteFile: async (_folder, bookDir, fileName) => {
      files.delete(`${bookDir}/${fileName}`);
    },
    deletePackage: async () => undefined,
  };

  const packager: AudioPackager = {
    packageBlob: async () => ({
      blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/ogg' }),
      base64: 'AQIDBA==',
      extension: 'ogg',
      durationMs: 1200,
      audioFormat: {
        container: 'ogg',
        mimeType: 'audio/ogg; codecs=opus',
        codec: 'opus',
        channels: 1,
        sampleRate: 24000,
        bitrateKbps: 24,
      },
    }),
  } as unknown as AudioPackager;

  return { storage, packager, files };
}

test('runAudioBookDownload dịch tuần tự có nối đuôi khi sách ngoại ngữ chọn tiếng Việt và bỏ qua khi chọn auto', async () => {
  const makeManifest = (override: 'vi' | 'auto'): AudioBookManifest => ({
    version: 1,
    chunkingPlanVersion: 2,
    bookId: `en-book-${override}`,
    bookTitle: 'The Little Prince',
    sourceFilePath: '/books/prince.epub',
    bookDir: `prince_${override}`,
    sourceLanguage: 'en',
    voiceConfig: {
      mode: 'single',
      singleVoice: 'Kore',
      narratorVoice: 'Kore',
      characterVoice: 'Puck',
      stylePreset: 'night-vov',
      languageCode: override === 'vi' ? 'vi' : 'en',
      languageOverride: override,
    },
    totalChunks: 2,
    completedChunks: 0,
    avgChunkDurationMs: 0,
    audioFormat: {
      container: 'ogg',
      mimeType: 'audio/ogg; codecs=opus',
      codec: 'opus',
      channels: 1,
      sampleRate: 24000,
      bitrateKbps: 24,
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    chunks: [
      {
        index: 0,
        chapterIndex: 0,
        spineIndex: 0,
        cfiOrAnchor: 'c0',
        charStart: 0,
        charEnd: 30,
        chapterTextLength: 60,
        durationMs: 0,
        status: 'pending',
        filePath: '',
      },
      {
        index: 1,
        chapterIndex: 0,
        spineIndex: 0,
        cfiOrAnchor: 'c1',
        charStart: 30,
        charEnd: 60,
        chapterTextLength: 60,
        durationMs: 0,
        status: 'pending',
        filePath: '',
      },
    ],
  });

  // Case 1: override = 'vi' -> gọi translateChunk nối đuôi và đưa văn bản Việt vào synthesizeChunk
  const viEnv = createMockStorageAndPackager();
  const viManifest = makeManifest('vi');
  viEnv.files.set(
    `${viManifest.bookDir}/scripts.json`,
    JSON.stringify(['Once when I was six years old.', 'I saw a magnificent picture in a book.']),
  );
  const translateCalls: Array<{ idx?: number; prevTail?: string }> = [];
  const synthTexts: string[] = [];

  await runAudioBookDownload({
    folderUri: 'content://test',
    bookId: viManifest.bookId,
    bookTitle: viManifest.bookTitle,
    sourceFilePath: viManifest.sourceFilePath,
    bookDir: viManifest.bookDir,
    voiceConfig: viManifest.voiceConfig,
    existingManifest: viManifest,
    signal: new AbortController().signal,
    onProgress: () => undefined,
    storage: viEnv.storage,
    packager: viEnv.packager,
    maxConcurrency: 2,
    translateChunk: async (p) => {
      translateCalls.push({ idx: p.chunkIndex, prevTail: p.previousTranslatedTail });
      const text =
        p.chunkIndex === 0
          ? 'Hồi tôi lên sáu tuổi.'
          : 'Tôi thấy một bức tranh tuyệt đẹp trong cuốn sách.';
      return {
        translatedText: text,
        tailExcerpt: text,
        sourceTextHash: `h-${p.chunkIndex}`,
        profile: {
          bookId: p.bookId,
          sourceLanguage: 'en',
          genreId: 'van-hoc',
          styleSummary: 'Dịu dàng',
          narrativeVoice: 'Ngôi thứ nhất',
          pronounRules: 'Xưng tôi',
          glossary: [],
          userNotes: '',
          revision: 1,
          autoGenerated: true,
          updatedAt: Date.now(),
        },
        cached: false,
      };
    },
    synthesizeChunk: async (text) => {
      synthTexts.push(text);
      return {
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }),
        model: 'gemini-3.8-flash-tts',
        cached: false,
      };
    },
  });

  assert.equal(translateCalls.length, 2);
  assert.equal(translateCalls[0].idx, 0);
  assert.equal(translateCalls[0].prevTail, undefined);
  assert.equal(translateCalls[1].idx, 1);
  assert.equal(translateCalls[1].prevTail, 'Hồi tôi lên sáu tuổi.');
  assert.deepEqual(
    [...synthTexts].sort(),
    ['Hồi tôi lên sáu tuổi.', 'Tôi thấy một bức tranh tuyệt đẹp trong cuốn sách.'].sort(),
  );

  // Case 2: override = 'auto' -> KHÔNG gọi translateChunk
  const autoEnv = createMockStorageAndPackager();
  const autoManifest = makeManifest('auto');
  autoEnv.files.set(
    `${autoManifest.bookDir}/scripts.json`,
    JSON.stringify(['Once when I was six years old.', 'I saw a magnificent picture in a book.']),
  );
  let autoTranslateCount = 0;
  const autoSynthTexts: string[] = [];

  await runAudioBookDownload({
    folderUri: 'content://test',
    bookId: autoManifest.bookId,
    bookTitle: autoManifest.bookTitle,
    sourceFilePath: autoManifest.sourceFilePath,
    bookDir: autoManifest.bookDir,
    voiceConfig: autoManifest.voiceConfig,
    existingManifest: autoManifest,
    signal: new AbortController().signal,
    onProgress: () => undefined,
    storage: autoEnv.storage,
    packager: autoEnv.packager,
    maxConcurrency: 1,
    translateChunk: async () => {
      autoTranslateCount += 1;
      throw new Error('Should not translate when languageOverride is auto');
    },
    synthesizeChunk: async (text) => {
      autoSynthTexts.push(text);
      return {
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }),
        model: 'gemini-3.8-flash-tts',
        cached: false,
      };
    },
  });

  assert.equal(autoTranslateCount, 0);
  assert.equal(autoSynthTexts[0], 'Once when I was six years old.');
});

test('runAudioBookDownload xóa cờ dịch cũ khi chuyển từ tiếng Việt quay lại auto', async () => {
  const switchEnv = createMockStorageAndPackager();
  const staleTranslatedManifest: AudioBookManifest = {
    version: 1,
    chunkingPlanVersion: 2,
    bookId: 'en-book-switch-back',
    bookTitle: 'The Little Prince',
    sourceFilePath: '/books/prince.epub',
    bookDir: 'prince_switch_back',
    sourceLanguage: 'en',
    voiceConfig: {
      mode: 'single',
      singleVoice: 'Kore',
      narratorVoice: 'Kore',
      characterVoice: 'Puck',
      stylePreset: 'night-vov',
      languageCode: 'vi',
      languageOverride: 'vi',
    },
    totalChunks: 1,
    completedChunks: 1,
    avgChunkDurationMs: 1200,
    audioFormat: {
      container: 'ogg',
      mimeType: 'audio/ogg; codecs=opus',
      codec: 'opus',
      channels: 1,
      sampleRate: 24000,
      bitrateKbps: 24,
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    chunks: [
      {
        index: 0,
        chapterIndex: 0,
        spineIndex: 0,
        cfiOrAnchor: 'c0',
        charStart: 0,
        charEnd: 30,
        chapterTextLength: 30,
        durationMs: 1200,
        status: 'done',
        filePath: 'chunk_0000.ogg',
        translatedFromSource: true,
        modelUsed: 'gemini-3.8-flash-tts',
      },
    ],
  };

  switchEnv.files.set(
    `${staleTranslatedManifest.bookDir}/scripts.json`,
    JSON.stringify(['Once when I was six years old.']),
  );

  let translateCalled = false;
  const synthesized: string[] = [];
  const nextAutoVoiceConfig = {
    mode: 'single' as const,
    singleVoice: 'Kore',
    narratorVoice: 'Kore',
    characterVoice: 'Puck',
    stylePreset: 'night-vov' as const,
    languageCode: 'en' as const,
    languageOverride: 'auto' as const,
  };

  const resultManifest = await runAudioBookDownload({
    folderUri: 'content://test',
    bookId: staleTranslatedManifest.bookId,
    bookTitle: staleTranslatedManifest.bookTitle,
    sourceFilePath: staleTranslatedManifest.sourceFilePath,
    bookDir: staleTranslatedManifest.bookDir,
    voiceConfig: nextAutoVoiceConfig,
    existingManifest: staleTranslatedManifest,
    sourceLanguage: 'en',
    signal: new AbortController().signal,
    onProgress: () => undefined,
    storage: switchEnv.storage,
    packager: switchEnv.packager,
    maxConcurrency: 1,
    translateChunk: async () => {
      translateCalled = true;
      throw new Error('Must not translate after switching back to auto');
    },
    synthesizeChunk: async (text) => {
      synthesized.push(text);
      return {
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }),
        model: 'gemini-3.8-flash-tts',
        cached: false,
      };
    },
  });

  assert.equal(translateCalled, false);
  assert.deepEqual(synthesized, ['Once when I was six years old.']);
  assert.equal(resultManifest.voiceConfig.languageCode, 'en');
  assert.equal(resultManifest.voiceConfig.languageOverride, 'auto');
  assert.equal(resultManifest.chunks[0]?.translatedFromSource, undefined);
});
