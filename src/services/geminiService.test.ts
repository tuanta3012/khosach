import test from 'node:test';
import assert from 'node:assert/strict';
import { removeEnglishOriginalTitleForVietnameseInput } from './geminiService';

test('removes an appended English original title from an existing Vietnamese title', () => {
  assert.equal(
    removeEnglishOriginalTitleForVietnameseInput('Rừng Na Uy (Norwegian Wood)', 'Rừng Na Uy'),
    'Rừng Na Uy',
  );
  assert.equal(
    removeEnglishOriginalTitleForVietnameseInput('Đắc nhân tâm (How to Win Friends and Influence People)', 'Đắc nhân tâm (How to Win Friends and Influence People)'),
    'Đắc nhân tâm',
  );
});

test('preserves Vietnamese volume annotations and foreign-input title formatting', () => {
  assert.equal(
    removeEnglishOriginalTitleForVietnameseInput('Dế Mèn phiêu lưu ký (Tập 2)', 'Dế Mèn phiêu lưu ký'),
    'Dế Mèn phiêu lưu ký (Tập 2)',
  );
  assert.equal(
    removeEnglishOriginalTitleForVietnameseInput('War and Peace (Chiến tranh và hòa bình)', 'War and Peace'),
    'War and Peace (Chiến tranh và hòa bình)',
  );
});
