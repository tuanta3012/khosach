import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord } from '../types';
import {
  getBookPairSignatures,
  groupDuplicateBooksAsync,
  levenshteinDistance,
} from './fuzzyMatcher';
import {
  createBookRuleNormalizer,
  createDistinctPairChecker,
  getActiveLearnedRules,
} from '../services/curationLearningService';

function makeBook(
  id: string,
  title: string,
  author: string,
  extra: Partial<BookRecord> = {},
): BookRecord {
  return {
    id,
    title,
    author,
    category: 'Văn học',
    publisher: '',
    created_at: 1000,
    updated_at: 1000,
    ...extra,
  };
}

test('levenshteinDistance handles exact, empty, and edit distance cases accurately', () => {
  assert.equal(levenshteinDistance('', ''), 0);
  assert.equal(levenshteinDistance('abc', ''), 3);
  assert.equal(levenshteinDistance('', 'abcd'), 4);
  assert.equal(levenshteinDistance('nha gia kim', 'nha gia kim'), 0);
  assert.equal(levenshteinDistance('kitten', 'sitting'), 3);
  assert.equal(levenshteinDistance('sitting', 'kitten'), 3);
});

test('groupDuplicateBooksAsync groups duplicates while respecting volumes, distinct rules, and ignored pairs', async () => {
  localStorage.clear();
  const activeRules = getActiveLearnedRules();
  const normalizeBook = createBookRuleNormalizer(activeRules);
  const shouldMarkDistinct = createDistinctPairChecker(activeRules);

  const b1 = makeBook('1', 'Nhà Giả Kim', 'Paulo Coelho');
  const b2 = makeBook('2', 'Nhà Giả Kim (Z-Library) [EPUB]', 'Paulo Coelho');
  const vol1 = makeBook('3', 'Dế Mèn Phiêu Lưu Ký Tập 1', 'Tô Hoài');
  const vol2 = makeBook('4', 'Dế Mèn Phiêu Lưu Ký Tập 2', 'Tô Hoài');
  const ignoredA = makeBook('5', 'Số Đỏ', 'Vũ Trọng Phụng');
  const ignoredB = makeBook('6', 'Số Đỏ (Bản In Mới)', 'Vũ Trọng Phụng');

  const ignoredPairs = getBookPairSignatures(ignoredA, ignoredB);

  const groups = await groupDuplicateBooksAsync(
    [b1, b2, vol1, vol2, ignoredA, ignoredB],
    undefined,
    ignoredPairs,
    undefined,
    [],
    { normalizeBook, shouldMarkDistinct },
  );

  assert.equal(groups.length, 1);
  assert.deepEqual(
    groups[0].books.map((b) => b.id).sort(),
    ['1', '2'],
  );
});

test('groupDuplicateBooksAsync handles 1,500 books swiftly using precomputed candidate pruning', async () => {
  localStorage.clear();
  const activeRules = getActiveLearnedRules();
  const normalizeBook = createBookRuleNormalizer(activeRules);
  const shouldMarkDistinct = createDistinctPairChecker(activeRules);

  const nouns = [
    'Mặt trời', 'Dòng sông', 'Cánh đồng', 'Ngọn núi', 'Bầu trời', 'Khu rừng',
    'Mảnh đất', 'Mùa xuân', 'Ánh trăng', 'Tiếng gọi', 'Con đường', 'Bến bờ',
    'Hạt cát', 'Giọt sương', 'Cơn mưa',
  ];
  const adjs = [
    'bất tận', 'xanh thẳm', 'yêu thương', 'bình yên', 'xa xôi', 'thầm lặng',
    'rực rỡ', 'hoang dã', 'huyền bí', 'bất tử', 'ngát hương', 'thao thức',
  ];
  const suffixes = [
    'miền cát trắng', 'vùng cao nguyên', 'chốn địa đầu', 'thời bão nổi',
    'thuở hàn vi', 'nơi góc phố', 'cuối chân trời', 'giữa ngàn hoa',
  ];
  const lastNames = ['Nguyễn', 'Trần', 'Lê', 'Phạm', 'Hoàng', 'Phan', 'Vũ', 'Đặng', 'Bùi', 'Đỗ', 'Hồ', 'Ngô', 'Dương', 'Lý', 'Đinh'];
  const midNames = ['Văn', 'Thị', 'Đức', 'Xuân', 'Hồng', 'Hữu', 'Ngọc', 'Quốc', 'Thanh'];
  const firstNames = ['An', 'Bình', 'Cường', 'Dũng', 'Giang', 'Hải', 'Khánh', 'Lan', 'Minh', 'Nam', 'Phong', 'Quang', 'Sơn', 'Tú', 'Việt'];

  const books: BookRecord[] = [];
  for (let i = 0; i < 1498; i += 1) {
    const noun = nouns[i % nouns.length];
    const adj = adjs[Math.floor(i / nouns.length) % adjs.length];
    const suffix = suffixes[Math.floor(i / (nouns.length * adjs.length)) % suffixes.length];
    const author = `${lastNames[i % lastNames.length]} ${midNames[Math.floor(i / lastNames.length) % midNames.length]} ${firstNames[Math.floor(i / (lastNames.length * midNames.length)) % firstNames.length]} ${String.fromCharCode(65 + (i % 26))}`;
    books.push(
      makeBook(
        `b_${i}`,
        `Tác phẩm ${noun} ${adj} ${suffix} quyển ${i}`,
        author,
      ),
    );
  }
  books.push(
    makeBook('dup_1', 'Rừng Na Uy', 'Haruki Murakami'),
    makeBook('dup_2', 'Rừng Na Uy (Tái bản)', 'Haruki Murakami'),
  );

  const startedAt = Date.now();
  const groups = await groupDuplicateBooksAsync(
    books,
    undefined,
    [],
    undefined,
    [],
    { normalizeBook, shouldMarkDistinct },
  );
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 3000, `Expected fast duplicate scan for 1,500 books, took ${elapsedMs}ms`);
  assert.equal(groups.length, 1);
  assert.deepEqual(
    groups[0].books.map((b) => b.id).sort(),
    ['dup_1', 'dup_2'],
  );
});
