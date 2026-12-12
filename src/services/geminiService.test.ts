import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTitleForInputLanguage } from './geminiService';

test('Vietnamese input stays Vietnamese when the model adds a foreign title', () => {
  assert.equal(
    normalizeTitleForInputLanguage('Rừng Na Uy (Norwegian Wood)', 'Rừng Na Uy'),
    'Rừng Na Uy',
  );
  assert.equal(
    normalizeTitleForInputLanguage(
      'Đắc nhân tâm (How to Win Friends and Influence People)',
      'Đắc nhân tâm (How to Win Friends and Influence People)',
    ),
    'Đắc nhân tâm',
  );
  assert.equal(
    normalizeTitleForInputLanguage(
      'Kürk Mantolu Madonna (Đức mẹ mặc áo choàng lông)',
      'Đức mẹ mặc áo choàng lông',
    ),
    'Đức mẹ mặc áo choàng lông',
  );
  assert.equal(
    normalizeTitleForInputLanguage(
      'The Other Side of Midnight (Kế hoạch hoàn hảo)',
      'Kế hoạch hoàn hảo',
    ),
    'Kế hoạch hoàn hảo',
  );
});

test('preserves Vietnamese volume annotations and foreign-input title formatting', () => {
  assert.equal(
    normalizeTitleForInputLanguage('Dế Mèn phiêu lưu ký (Tập 2)', 'Dế Mèn phiêu lưu ký'),
    'Dế Mèn phiêu lưu ký (Tập 2)',
  );
  assert.equal(
    normalizeTitleForInputLanguage('War and Peace (Chiến tranh và hòa bình)', 'War and Peace'),
    'War and Peace (Chiến tranh và hòa bình)',
  );
  assert.equal(
    normalizeTitleForInputLanguage('The Other Side of Midnight (Ke hoach hoan hao)', 'Ke hoach hoan hao'),
    'Ke hoach hoan hao',
  );
  assert.equal(
    normalizeTitleForInputLanguage('The Other Side of Midnight', 'The Other Side of Midnight'),
    'The Other Side of Midnight',
  );
});

test('plain and parenthesized foreign titles are never substituted for Vietnamese titles', () => {
  assert.equal(
    normalizeTitleForInputLanguage('The Great Gatsby', 'Mắt biếc'),
    'Mắt biếc',
  );
  assert.equal(
    normalizeTitleForInputLanguage('The Great Gatsby (Mắt biếc)', 'Mắt biếc'),
    'Mắt biếc',
  );
  assert.equal(
    normalizeTitleForInputLanguage('Mat Biec', 'Mat Biec'),
    'Mat Biec',
  );
  assert.equal(
    normalizeTitleForInputLanguage('The Great Gatsby', 'Mat Biec'),
    'Mat Biec',
  );
  assert.equal(
    normalizeTitleForInputLanguage('Kürk Mantolu Madonna', 'Đức mẹ mặc áo choàng lông'),
    'Đức mẹ mặc áo choàng lông',
  );
});
