import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectLanguageFromText,
  getLanguageDisplayLabel,
  resolveEffectiveLanguageCode,
} from './languageDetection';

test('detectLanguageFromText detects Vietnamese with high diacritic presence', () => {
  const vnText = 'Sách là ngọn đèn sáng dẫn lối tri thức cho mọi thế hệ người Việt Nam.';
  const detected = detectLanguageFromText(vnText);
  assert.equal(detected, 'vi');
});

test('detectLanguageFromText detects English when ascii Latin with common English stop words', () => {
  const enText = 'This is an example text written in English about the history of art and literature.';
  const detected = detectLanguageFromText(enText);
  assert.equal(detected, 'en');
});

test('detectLanguageFromText detects Chinese ideographs', () => {
  const zhText = '生活就像一盒巧克力，你永远不知道下一块会是什么味道。';
  const detected = detectLanguageFromText(zhText);
  assert.equal(detected, 'zh');
});

test('detectLanguageFromText detects Japanese hiragana/katakana', () => {
  const jaText = '吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。';
  const detected = detectLanguageFromText(jaText);
  assert.equal(detected, 'ja');
});

test('resolveEffectiveLanguageCode respects user override mode', () => {
  // auto mode keeps detected language
  assert.equal(resolveEffectiveLanguageCode('en', 'auto'), 'en');
  assert.equal(resolveEffectiveLanguageCode('vi', 'auto'), 'vi');

  // force Vietnamese overrides foreign detected language
  assert.equal(resolveEffectiveLanguageCode('en', 'vi'), 'vi');
  assert.equal(resolveEffectiveLanguageCode('zh', 'vi'), 'vi');

  // force foreign overrides Vietnamese detected language to English default
  assert.equal(resolveEffectiveLanguageCode('vi', 'foreign'), 'en');
  assert.equal(resolveEffectiveLanguageCode('ja', 'foreign'), 'ja');
});

test('getLanguageDisplayLabel returns readable labels', () => {
  assert.equal(getLanguageDisplayLabel('vi'), 'Tiếng Việt');
  assert.equal(getLanguageDisplayLabel('en'), 'Tiếng Anh');
  assert.equal(getLanguageDisplayLabel('zh'), 'Tiếng Trung');
  assert.equal(getLanguageDisplayLabel('ja'), 'Tiếng Nhật');
});
