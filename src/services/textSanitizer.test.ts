import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanEpubHtml,
  cleanPdfPages,
  cleanPdfPagesWithMap,
  normalizeForSpeech,
  normalizeForSpeechWithMap,
} from './textSanitizer';
import {
  READER_CHUNK_MAX_WORDS,
  READER_CHUNK_MIN_WORDS,
  chunkReaderText,
} from './readerTextChunker';

test('cleanPdfPages removes repeated headers/footers, dehyphenates, unwraps lines, and keeps headings/dialogue', () => {
  const dirtyPdfPages = [
    [
      'Thời Xa Vắng - Lê Lựu',
      'Chương 2: Làng quê',
      'Dẫu sao chuyện vợ con thằng Sài cũng là chuyện nhỏ so với nạn đói',
      'đang có nguy cơ loang bùng khắp xã. Sự việc càng lúc càng nghi-',
      'êm trọng hơn khiến cả làng phải họp bàn từ sáng sớm , không ai',
      'Trang 10/350',
    ].join('\n'),
    [
      'Thời Xa Vắng - Lê Lựu',
      'còn bụng dạ đâu để bàn tán chuyện riêng tư nữa .',
      '- Anh định đi đâu đấy ?',
      '– Tôi ra đầu làng xem tình hình inter-',
      'national viện trợ thế nào ...',
      '- 11 -',
    ].join('\n'),
    [
      'Thời Xa Vắng - Lê Lựu',
      '* * *',
      '“Mọi người cứ yên tâm ,” ông trưởng thôn nói rõ ràng .',
      '12',
    ].join('\n'),
    [
      'Thời Xa Vắng - Lê Lựu',
      'Chúng ta sẽ vượt qua giai đoạn khó khăn này.',
      'Page 13',
    ].join('\n'),
  ];

  const cleaned = cleanPdfPages(dirtyPdfPages);

  assert.equal(cleaned.includes('Thời Xa Vắng'), false, 'Repeated running header must be stripped');
  assert.equal(cleaned.includes('Trang 10/350'), false, 'Vietnamese page footer must be stripped');
  assert.equal(cleaned.includes('- 11 -'), false, 'Dash page number must be stripped');
  assert.equal(cleaned.includes('Page 13'), false, 'Page footer must be stripped');
  assert.equal(/\b12\b/.test(cleaned), false, 'Standalone page number must be stripped');
  assert.equal(cleaned.includes('* * *'), false, 'Decorative scene divider must be replaced');

  assert.match(cleaned, /^Chương 2: Làng quê\.\n\n/);
  assert.equal(cleaned.includes('nghiêm trọng'), true, 'Vietnamese hyphenated split must be rejoined');
  assert.equal(cleaned.includes('international'), true, 'English hyphenated split must be rejoined');
  assert.equal(
    cleaned.includes('khắp xã. Sự việc càng lúc càng nghiêm trọng hơn khiến cả làng phải họp bàn từ sáng sớm, không ai còn bụng dạ đâu để bàn tán chuyện riêng tư nữa.'),
    true,
    'Mid-sentence wraps within a page and across page break must unwrap smoothly',
  );
  assert.equal(cleaned.includes('\n\n- Anh định đi đâu đấy?\n\n– Tôi ra đầu làng xem tình hình international viện trợ thế nào…'), true);
  assert.equal(cleaned.includes('"Mọi người cứ yên tâm," ông trưởng thôn nói rõ ràng.'), true);
});

test('cleanPdfPagesWithMap preserves page number offset mapping across cleaned multi-page units', () => {
  const pages = [
    { pageNumber: 5, text: 'Header Chung\nCâu đầu tiên ở trang năm\nvắt sang trang sáu.\n5' },
    { pageNumber: 6, text: 'Header Chung\nCâu trọn vẹn nằm ở trang sáu.\n6' },
    { pageNumber: 7, text: 'Header Chung\nĐoạn cuối nằm ở trang bảy.\n7' },
  ];

  const result = cleanPdfPagesWithMap(pages);
  const page6Index = result.text.indexOf('Câu trọn vẹn nằm ở trang sáu.');
  const page7Index = result.text.indexOf('Đoạn cuối nằm ở trang bảy.');

  assert.ok(page6Index >= 0);
  assert.ok(page7Index > page6Index);
  assert.equal(result.pageMap[0], 5);
  assert.equal(result.pageMap[page6Index], 6);
  assert.equal(result.pageMap[page7Index], 7);
});

test('cleanEpubHtml strips non-content DOM tags, citations, URLs, decorative dividers and normalizes Vietnamese prose', () => {
  const dirtyEpubHtml = `
    <html>
      <head><title>Test</title><style>.hidden{display:none}</style></head>
      <body>
        <nav epub:type="toc"><ol><li>Mục lục ẩn</li></ol></nav>
        <aside>Ghi chú bên lề cần bỏ qua</aside>
        <div hidden>Nội dung ẩn</div>
        <span epub:type="pagebreak" id="page42" />
        <span class="page-number">42</span>
        <h1>Chương 1: Khởi hành</h1>
        <p>Xin chào , đây là câu mở đầu[1] có chú thích chen ngang (2) và số mũ¹².</p>
        <p>Độc giả có thể xem thêm tại https://example.com/sach-hay/chuong-1?ref=epub và tiếp tục đọc...</p>
        <div>***</div>
        <p>“Cậu chuẩn bị xong chưa ?” anh hỏi nhỏ<sup>[12]</sup>.</p>
        <p>- Tôi đã sẵn sàng rồi !</p>
        <footer>Bản quyền nhà xuất bản</footer>
        <script>console.log('ignored');</script>
      </body>
    </html>
  `;

  const cleaned = cleanEpubHtml(dirtyEpubHtml);

  assert.equal(cleaned.includes('Mục lục ẩn'), false);
  assert.equal(cleaned.includes('Ghi chú bên lề'), false);
  assert.equal(cleaned.includes('Nội dung ẩn'), false);
  assert.equal(cleaned.includes('Bản quyền'), false);
  assert.equal(cleaned.includes('console.log'), false);
  assert.equal(cleaned.includes('42'), false);
  assert.equal(cleaned.includes('[1]'), false);
  assert.equal(cleaned.includes('(2)'), false);
  assert.equal(cleaned.includes('[12]'), false);
  assert.equal(cleaned.includes('¹'), false);
  assert.equal(cleaned.includes('https://'), false);
  assert.equal(cleaned.includes('***'), false);

  assert.match(cleaned, /^Chương 1: Khởi hành\.\n\n/);
  assert.equal(cleaned.includes('Xin chào, đây là câu mở đầu có chú thích chen ngang và số mũ.'), true);
  assert.equal(cleaned.includes('tại và tiếp tục đọc…'), true);
  assert.equal(cleaned.includes('"Cậu chuẩn bị xong chưa?" anh hỏi nhỏ.'), true);
  assert.equal(cleaned.includes('- Tôi đã sẵn sàng rồi!'), true);
});

test('normalizeForSpeechWithMap maintains source offset alignment for Unified Reading Position', () => {
  const raw = 'Đầu chương [1] có https://test.local/a và câu cuối , vẫn giữ đúng vị trí.';
  const sourceIndices = Array.from({ length: raw.length }, (_, idx) => idx);
  const normalized = normalizeForSpeechWithMap(raw, sourceIndices);

  const targetPhrase = 'vẫn giữ đúng vị trí.';
  const cleanedOffset = normalized.text.indexOf(targetPhrase);
  const originalOffset = raw.indexOf(targetPhrase);

  assert.ok(cleanedOffset > 0);
  assert.equal(normalized.points.length, normalized.text.length);
  assert.equal(normalized.points[cleanedOffset], originalOffset);
});

test('chunkReaderText splits sanitized text into 1100-1300 word chunks at complete sentence boundaries', () => {
  const sampleSentence =
    'Những buổi chiều cuối thu trên triền đê luôn mang lại cảm giác bình yên lạ thường cho người lữ khách phương xa. ';
  const dirtyText = [
    'Chương 1',
    '***',
    Array.from({ length: 120 }, (_, idx) => `${sampleSentence.trim()}[${(idx % 9) + 1}]`).join(' '),
  ].join('\n');

  const sanitized = normalizeForSpeech(dirtyText);
  const chunks = chunkReaderText(sanitized);

  assert.ok(chunks.length >= 2, 'Long sanitized text should split into multiple chunks');
  for (let i = 0; i < chunks.length - 1; i += 1) {
    const chunk = chunks[i];
    const wordCount = (chunk.text.match(/\S+/g) || []).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
    assert.ok(
      wordCount >= READER_CHUNK_MIN_WORDS && wordCount <= READER_CHUNK_MAX_WORDS,
      `Chunk ${i} word count ${wordCount} should stay within ${READER_CHUNK_MIN_WORDS}..${READER_CHUNK_MAX_WORDS}`,
    );
    assert.match(chunk.text, /[.!?\u2026]["”’»\)\]]?$/, 'Non-final chunk should break at complete sentence');
  }
});

test('cleanEpubHtml strips inline TOC blocks, author/title/publisher metadata and merges chapter headings', () => {
  const dirtyHtml = `
    <html>
      <body>
        <div class="toc">
          <h2>Mục lục</h2>
          <ol>
            <li><a href="c1.xhtml">Chương 1: Khởi đầu</a></li>
            <li><a href="c2.xhtml">Chương 2: Biến cố</a></li>
          </ol>
        </div>
        <div class="mucluc">
          <p>Mục lục phụ</p>
        </div>
        <div class="running-header">Thời xa vắng - Lê Lựu</div>
        <p class="author">Tác giả: Lê Lựu</p>
        <h2 class="book-title">Thời xa vắng</h2>
        <div class="publisher">Nhà xuất bản Hội Nhà Văn</div>
        <h1>Chương 1</h1>
        <h1>Chương 1: Khởi đầu</h1>
        <p>Mặt trời vừa ló rạng trên triền đê sông Đáy, sương sớm vẫn còn đọng trên những ngọn cỏ non.</p>
      </body>
    </html>
  `;

  const cleaned = cleanEpubHtml(dirtyHtml);

  assert.equal(cleaned.includes('Mục lục'), false, 'TOC heading and block must be completely stripped');
  assert.equal(cleaned.includes('Mục lục phụ'), false, 'mucluc block must be stripped');
  assert.equal(cleaned.includes('Chương 2: Biến cố'), false, 'TOC chapter link must not leak into audio text');
  assert.equal(cleaned.includes('Lê Lựu'), false, 'Author metadata must be stripped');
  assert.equal(cleaned.includes('Thời xa vắng'), false, 'Book title metadata must be stripped');
  assert.equal(cleaned.includes('Hội Nhà Văn'), false, 'Publisher metadata must be stripped');

  // Should deduplicate "Chương 1" and "Chương 1: Khởi đầu" into a single heading
  assert.match(cleaned, /^Chương 1: Khởi đầu\.\n\n/);
  assert.equal(
    cleaned.includes('Mặt trời vừa ló rạng trên triền đê sông Đáy'),
    true,
    'Story prose must be cleanly retained',
  );
});

test('cleanPdfPages strips entire TOC pages and standalone TOC dotted lines', () => {
  const pages = [
    [
      'MỤC LỤC',
      'Lời nói đầu .......................................... 5',
      'Chương 1: Tuổi thơ ................................... 15',
      'Chương 2: Đi học ..................................... 45',
      'Chương 3: Ra đi ...................................... 80',
    ].join('\n'),
    [
      'Chương 1',
      'Tuổi thơ',
      'Những ký ức đầu đời của tôi gắn liền với dòng sông quê hương.',
      'Dòng nước mát lành đã nuôi lớn biết bao thế hệ.',
      '15',
    ].join('\n'),
  ];

  const cleaned = cleanPdfPages(pages);

  assert.equal(cleaned.includes('MỤC LỤC'), false, 'PDF TOC page must not be read');
  assert.equal(cleaned.includes('Lời nói đầu'), false, 'TOC entries must not be read');
  assert.equal(cleaned.includes('Chương 2: Đi học'), false, 'TOC entries from page 1 must be excluded');
  assert.equal(cleaned.includes('15'), false, 'Page number must be stripped');

  // "Chương 1" followed by subtitle "Tuổi thơ" should merge into "Chương 1: Tuổi thơ."
  assert.match(cleaned, /^Chương 1: Tuổi thơ\.\n\n/);
  assert.equal(
    cleaned.includes('Những ký ức đầu đời của tôi gắn liền với dòng sông quê hương.'),
    true,
  );
});
