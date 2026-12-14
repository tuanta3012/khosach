import test from 'node:test';
import assert from 'node:assert/strict';
import { getTtsVoicePreset, suggestTtsVoicePreset, TTS_VOICE_PRESETS } from './ttsVoicePresets';

test('defines all requested Vietnamese reading presets with separate dialogue voices', () => {
  assert.deepEqual(TTS_VOICE_PRESETS.map((preset) => preset.id), [
    'literature',
    'history_knowledge',
    'selfhelp_business',
    'mystery_action',
    'kids_light',
  ]);
  assert.deepEqual(TTS_VOICE_PRESETS.map((preset) => [
    preset.singleVoice,
    preset.narratorVoice,
    ...preset.characterVoices,
  ]), [
    ['Vindemiatrix', 'Enceladus', 'Vindemiatrix', 'Vindemiatrix'],
    ['Charon', 'Rasalgethi', 'Gacrux', 'Charon'],
    ['Sulafat', 'Sulafat', 'Callirrhoe', 'Achird'],
    ['Algenib', 'Algenib', 'Kore', 'Fenrir'],
    ['Leda', 'Autonoe', 'Leda', 'Puck'],
  ]);
  for (const preset of TTS_VOICE_PRESETS) {
    assert.ok(preset.stylePrompt.includes('miền Bắc'));
  }
  const literature = getTtsVoicePreset('literature');
  assert.equal(literature.singleVoice, 'Vindemiatrix');
  assert.equal(literature.femaleSingleVoice, 'Vindemiatrix');
  assert.equal(literature.maleSingleVoice, 'Enceladus');
  assert.equal(literature.narratorVoice, 'Enceladus');
  assert.ok(literature.characterVoices.includes('Vindemiatrix'));
  assert.equal(
    literature.stylePrompt,
    'Giọng phát thanh viên Hà Nội (miền Bắc chuẩn), kể chuyện đêm khuya chương trình VOV: phát âm tròn vành rõ chữ theo chuẩn tiếng Hà Nội, giọng trầm ấm, điềm tĩnh, tiết tấu chậm rãi, ngắt nghỉ tự nhiên và sâu lắng, không gồng kịch tính, giữ nguyên chất giọng Hà Nội đồng nhất suốt các đoạn.',
  );
  assert.equal(literature.singleVoiceProfiles?.female.label, 'Dịu êm, trầm ấm kiểu VOV đêm');
  assert.equal(literature.singleVoiceProfiles?.male.label, 'Trầm lắng, nhiều hơi, điềm đạm kiểu VOV đêm');
});

test('suggests a preset from Vietnamese book categories regardless of accent casing', () => {
  assert.equal(suggestTtsVoicePreset('LỊCH SỬ')?.id, 'history_knowledge');
  assert.equal(suggestTtsVoicePreset('Kỹ năng sống')?.id, 'selfhelp_business');
  assert.equal(suggestTtsVoicePreset('Thiếu nhi')?.id, 'kids_light');
  assert.equal(suggestTtsVoicePreset('Không phân loại'), undefined);
  assert.equal(getTtsVoicePreset('unknown').id, 'literature');
});
