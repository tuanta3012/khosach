import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeTitleForInputLanguage,
  normalizeTitleWithPublishedVietnameseEvidence,
  resolvePdfOcrTimeoutMs,
} from './geminiService';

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
    'War and Peace',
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

test('foreign titles only gain a published Vietnamese title verified by catalog evidence', () => {
  const source = {
    title: 'Gatsby vĩ đại',
    publisher: 'Nhà xuất bản Văn học',
    publishedDate: '2024',
  };
  assert.equal(
    normalizeTitleWithPublishedVietnameseEvidence(
      'The Great Gatsby (Gatsby vĩ đại)',
      'The Great Gatsby',
      [source],
    ),
    'The Great Gatsby (Gatsby vĩ đại)',
  );
  assert.equal(
    normalizeTitleWithPublishedVietnameseEvidence(
      'The Great Gatsby (Gatsby vĩ đại)',
      'The Great Gatsby',
    ),
    'The Great Gatsby',
  );
  assert.equal(
    normalizeTitleWithPublishedVietnameseEvidence(
      'The Great Gatsby (Đại gia Gatsby)',
      'The Great Gatsby',
      [source],
    ),
    'The Great Gatsby',
  );
  assert.equal(
    normalizeTitleWithPublishedVietnameseEvidence(
      'The Great Gatsby (Gatsby vi dai)',
      'The Great Gatsby',
      [source],
    ),
    'The Great Gatsby',
  );
  assert.equal(
    normalizeTitleWithPublishedVietnameseEvidence(
      'The Great Gatsby (Gatsby vĩ đại)',
      'The Great Gatsby',
      [{ title: 'Gatsby vĩ đại' }],
    ),
    'The Great Gatsby',
  );
  assert.equal(
    normalizeTitleWithPublishedVietnameseEvidence(
      'The Great Gatsby (Gatsby vĩ đại) (Đại gia Gatsby)',
      'The Great Gatsby',
      [source],
    ),
    'The Great Gatsby',
  );
});

test('foreign titles with an existing Vietnamese title never gain a second translation', () => {
  assert.equal(
    normalizeTitleWithPublishedVietnameseEvidence(
      'The Great Gatsby (Gatsby vĩ đại) (Đại gia Gatsby)',
      'The Great Gatsby (Gatsby vĩ đại)',
      [{ title: 'Đại gia Gatsby', publisher: 'Nhà xuất bản Văn học' }],
    ),
    'The Great Gatsby (Gatsby vĩ đại)',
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

test('resolvePdfOcrTimeoutMs balances dense playback half-page latency and fast prefetch failover', () => {
  assert.equal(resolvePdfOcrTimeoutMs({ priority: 'playback', attempt: 1, totalKeys: 8 }), 14_000);
  assert.equal(resolvePdfOcrTimeoutMs({ priority: 'playback', attempt: 2, totalKeys: 8 }), 16_000);
  assert.equal(resolvePdfOcrTimeoutMs({ priority: 'playback', attempt: 3, totalKeys: 8 }), 18_000);
  assert.equal(resolvePdfOcrTimeoutMs({ priority: 'playback', attempt: 1, totalKeys: 1 }), 20_000);
  assert.equal(resolvePdfOcrTimeoutMs({ priority: 'playback', attempt: 2, totalKeys: 1 }), 25_000);
  assert.equal(resolvePdfOcrTimeoutMs({ priority: 'prefetch', attempt: 1, totalKeys: 8 }), 16_000);
  assert.equal(resolvePdfOcrTimeoutMs({ priority: 'background', attempt: 1, totalKeys: 8 }), 16_000);
});
