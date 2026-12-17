import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TTS_VOICE_PRESET, TTS_VOICE_PRESETS } from '../config/ttsVoicePresets';
import {
  buildReaderDialogueSystemInstruction,
  createReaderTtsAudioCacheKey,
  READER_AUDIO_CACHE_BITRATE_KBPS,
  READER_AUDIO_CACHE_CODEC,
  READER_ONLINE_AUDIO_CACHE_TTL_MS,
  READER_TTS_VOICES,
  isReaderTtsAudioCacheExpired,
  resolveReaderTtsDialogue,
  type ReaderTtsSettings,
} from './readerTtsService';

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

test('falls back to the narrator as a single speaker when dialogue has fewer than two speakers', () => {
  const resolved = resolveReaderTtsDialogue(
    [{ speaker: 'Character1', text: 'Xin chào.' }],
    settings,
    'Xin chào.',
  );
  assert.equal(resolved.settings.mode, 'single');
  assert.equal(resolved.settings.singleVoice, settings.narratorVoice);
  assert.equal(resolved.segments.length, 1);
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
