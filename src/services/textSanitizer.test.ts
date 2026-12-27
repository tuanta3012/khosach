import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanEpubHtml,
  cleanPdfPages,
  cleanPdfPagesWithMap,
  findInlineMainChapterStartOffset,
  isFrontMatterSectionHeadingLine,
  isPdfMetadataOrCopyrightPage,
  isPdfTocPage,
  normalizeForSpeech,
  normalizeForSpeechWithMap,
  sanitizeForRadioNarration,
  selectPdfBodyPages,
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

test('decorative divider runs are removed before ellipses normalize without damaging prose or page maps', () => {
  const raw = [
    'Anh nói… rồi tiếp tục.',
    '.......................',
    '………',
    '-----',
    '*****',
    'Chuyện thứ nhất.',
    'Câu dùng dấu ba chấm... rồi nối tiếp.',
    'Câu giữa ----- vẫn đọc được.',
  ].join('\n');
  const sourcePoints = Array.from({ length: raw.length }, (_, index) => index);
  const normalized = normalizeForSpeechWithMap(raw, sourcePoints);

  assert.equal(normalized.points.length, normalized.text.length);
  assert.equal(normalized.text.includes('.......................'), false);
  assert.equal(normalized.text.includes('………'), false);
  assert.equal(normalized.text.includes('-----'), false);
  assert.equal(normalized.text.includes('*****'), false);
  assert.ok(normalized.text.includes('Anh nói… rồi tiếp tục.'));
  assert.ok(normalized.text.includes('Câu dùng dấu ba chấm… rồi nối tiếp.'));
  assert.ok(normalized.text.includes('Chuyện thứ nhất.'));
  assert.match(normalized.text, /Câu giữa\s+vẫn đọc được\./);
  const sectionHeadingOffset = normalized.text.indexOf('Chuyện thứ nhất.');
  assert.equal(normalized.points[sectionHeadingOffset], raw.indexOf('Chuyện thứ nhất.'));

  const pdfResult = cleanPdfPagesWithMap([{ pageNumber: 7, text: raw }]);
  assert.equal(pdfResult.pageMap.length, pdfResult.text.length);
  assert.ok(pdfResult.text.includes('Chuyện thứ nhất.'));
  assert.equal(pdfResult.pageMap[pdfResult.text.indexOf('Chuyện thứ nhất.')], 7);
});

test('radio narration removes leading EPUB titles and short intro lines while preserving default output and source points', () => {
  const raw = [
    'Chương 1',
    'Tên chương',
    'Lời giới thiệu',
    'Một dòng mào đầu ngắn',
    '- Anh đi đâu đấy?',
  ].join('\n');
  const sourcePoints = Array.from({ length: raw.length }, (_, index) => index);
  const defaultResult = normalizeForSpeechWithMap(raw, sourcePoints);
  const narrationResult = normalizeForSpeechWithMap(raw, sourcePoints, { stripChapterHeaders: true });

  assert.match(defaultResult.text, /^Chương 1: Tên chương\./);
  assert.equal(narrationResult.text, '- Anh đi đâu đấy?');
  assert.equal(narrationResult.points.length, narrationResult.text.length);
  assert.equal(
    narrationResult.points[0],
    raw.indexOf('-'),
    'The first spoken character must retain a source offset',
  );
  assert.equal(sanitizeForRadioNarration(raw), '- Anh đi đâu đấy?');
  assert.equal(
    normalizeForSpeech('Chương 1\n\nChương 1: Tên chương\n\nNội dung chính bắt đầu tại đây.', {
      stripChapterHeaders: true,
    }),
    'Nội dung chính bắt đầu tại đây.',
  );
});

test('radio narration removes PDF chapter heading and epigraph but keeps full opening prose', () => {
  const result = cleanPdfPagesWithMap(
    [['Hồi thứ nhất', 'Đề từ', 'Tôi trở về làng vào một buổi sáng đầu đông.'].join('\n')],
    { stripChapterHeaders: true },
  );

  assert.equal(result.text, 'Tôi trở về làng vào một buổi sáng đầu đông.');
  assert.equal(result.pageMap.length, result.text.length);
  assert.ok(result.pageMap.every((pageNumber) => pageNumber === 1));
});

test('radio narration removes EPUB headings before first paragraph and marked short front matter', () => {
  const html = `
    <body>
      <section>
        <h1>Chương 1</h1>
        <h2>Tên chương</h2>
        <p>Lời giới thiệu</p>
        <p>Một dòng mô tả ngắn</p>
        <p>Người đàn ông bước qua cánh cửa và nhìn quanh căn phòng vắng lặng.</p>
        <div class="chapter-header">Đây là đoạn truyện dài cần được giữ lại dù EPUB gắn nhầm class tiêu đề vì nội dung này là văn xuôi chính.</div>
        <div class="epigraph">Đề từ ngắn gắn class cần bỏ.</div>
      </section>
      <section epub:type="epigraph"><p>Đề từ cần bỏ qua.</p></section>
      <section role="doc-epigraph"><p>Đề từ role cần bỏ qua.</p></section>
    </body>
  `;

  const result = cleanEpubHtml(html, { stripChapterHeaders: true });

  assert.equal(result.includes('Chương 1'), false);
  assert.equal(result.includes('Tên chương'), false);
  assert.equal(result.includes('Lời giới thiệu'), false);
  assert.equal(result.includes('Một dòng mô tả ngắn'), false);
  assert.equal(result.includes('Đề từ cần bỏ qua'), false);
  assert.equal(result.includes('Đề từ role cần bỏ qua'), false);
  assert.equal(result.includes('Đề từ ngắn gắn class'), false);
  assert.equal(result.includes('Người đàn ông bước qua cánh cửa'), true);
  assert.equal(result.includes('dù EPUB gắn nhầm class tiêu đề'), true);
});

test('radio narration respects maxLeadingLinesToScan and does not strip ordinary opening sentences', () => {
  const text = [
    'Chương 2',
    'Phụ đề',
    'Dòng thứ hai',
    'Mở đầu câu chuyện, anh nhìn thấy ánh đèn bên kia sông.',
  ].join('\n');

  const limited = normalizeForSpeech(text, {
    stripChapterHeaders: true,
    maxLeadingLinesToScan: 1,
  });
  const narration = normalizeForSpeech(text, { stripChapterHeaders: true });

  assert.equal(limited.includes('Phụ đề'), true);
  assert.equal(limited.includes('Dòng thứ hai'), true);
  assert.equal(narration.includes('Mở đầu câu chuyện'), true);
  assert.match(
    normalizeForSpeech('Mở đầu.\nKết thúc.\nNgoại truyện.', { stripChapterHeaders: true }),
    /Mở đầu\.\s+Kết thúc\.\s+Ngoại truyện\./,
  );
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

test('selectPdfBodyPages skips cover, copyright, TOC, introduction, and preface pages before Chapter 1', () => {
  const pages = [
    { pageNumber: 1, text: 'DẾ MÈN PHIÊU LƯU KÝ\nTô Hoài' },
    { pageNumber: 2, text: '© Bản quyền thuộc về Nhà xuất bản Kim Đồng\nISBN: 978-604-2-12345-6\nIn tại Hà Nội.' },
    { pageNumber: 3, text: 'LỜI GIỚI THIỆU\nĐây là đoạn giới thiệu rất dài về tác phẩm và hoàn cảnh sáng tác. Cuốn sách đã được xuất bản nhiều lần và dịch ra nhiều thứ tiếng.' },
    { pageNumber: 4, text: 'LỜI MỞ ĐẦU\nXin gửi lời cảm ơn tới quý độc giả đã đồng hành cùng chúng tôi trong suốt nhiều năm qua.' },
    { pageNumber: 5, text: 'MỤC LỤC\nChương 1 ........ 6\nChương 2 ........ 20' },
    { pageNumber: 6, text: 'CHƯƠNG 1\nTôi sống độc lập từ thuở bé. Ấy là tục lệ lâu đời trong họ nhà dế chúng tôi.' },
    { pageNumber: 7, text: 'Bởi tôi ăn uống điều độ và làm việc có chừng mực nên tôi chóng lớn lắm.' },
  ];

  const { bodyPages, skippedPageNumbers } = selectPdfBodyPages(pages);
  assert.deepEqual(skippedPageNumbers, [2, 5, 1, 3, 4]);
  assert.deepEqual(bodyPages.map((p) => p.pageNumber), [6, 7]);

  const cleaned = cleanPdfPagesWithMap(bodyPages, { stripChapterHeaders: true }).text;
  assert.equal(cleaned.includes('LỜI GIỚI THIỆU'), false);
  assert.equal(cleaned.includes('LỜI MỞ ĐẦU'), false);
  assert.equal(cleaned.includes('CHƯƠNG 1'), false);
  assert.equal(cleaned.includes('Tôi sống độc lập từ thuở bé.'), true);
});

test('cleanPdfPagesWithMap strips copyright pages when stripChapterHeaders is true while preserving non-empty PDF fallback', () => {
  assert.equal(
    isPdfMetadataOrCopyrightPage('© Bản quyền 2025\nNhà xuất bản Trẻ\nISBN 978-604-1'),
    true,
  );
  const res = cleanPdfPagesWithMap(
    [
      { pageNumber: 1, text: '© Bản quyền 2025\nNhà xuất bản Trẻ\nISBN 978-604-1' },
      { pageNumber: 2, text: 'Lời giới thiệu\nNội dung chính bắt đầu ngay tại đây.' },
    ],
    { stripChapterHeaders: true },
  );
  assert.equal(res.text.includes('ISBN'), false);
  assert.equal(res.text, 'Nội dung chính bắt đầu ngay tại đây.');

  // Never empties a short book that has only frontmatter text and no chapters
  const onlyIntro = [{ pageNumber: 1, text: 'LỜI MỞ ĐẦU\nĐây là toàn bộ nội dung của một tài liệu ngắn.' }];
  assert.equal(selectPdfBodyPages(onlyIntro).bodyPages.length, 1);
});

test('isPdfTocPage and isPdfMetadataOrCopyrightPage do not falsely skip long OCR prose or statistics pages', () => {
  const ocrProseWithYearsAndHeading = [
    'Nội dung chính',
    'Từ năm 1901 -- 2000, số nhà khoa học đoạt giải tăng nhanh đáng kể. Nhiều nhà nghiên cứu đã ghi nhận sự đóng góp bền bỉ qua từng thập kỷ.',
    'Trong giai đoạn 1950 -- 1975, lĩnh vực vật lý và hóa học chứng kiến hàng loạt phát minh mang tính bước ngoặt trong lịch sử nhân loại.',
    'Đến giai đoạn 1976 -- 2005, nhiều học giả tiếp tục mở rộng hướng nghiên cứu mới với sự hợp tác quốc tế rộng khắp.',
    'Họ xây dựng niềm tin tại nhiều viện nghiên cứu hàng đầu và giữ vững bản quyền sáng chế cho các công trình ứng dụng.',
    'Nhiều nhà xuất bản uy tín đã phát hành bộ sách tổng hợp nhằm lưu giữ những bài học quý giá này cho thế hệ sau.',
  ].join('\n');

  assert.equal(isPdfTocPage(ocrProseWithYearsAndHeading), false);
  assert.equal(isPdfMetadataOrCopyrightPage(ocrProseWithYearsAndHeading), false);

  const proseMentioningPublishing = [
    'Nhiều nhà xuất bản lớn trên thế giới đều chú trọng bảo vệ bản quyền cho các tác giả trẻ.',
    'Nhờ vậy, giới viết lách giữ được niềm tin tại thị trường sách đầy cạnh tranh.',
    'Họ không còn lo lắng về việc sao chép trái phép hay mất quyền kiểm soát tác phẩm của mình.',
    'Các biên tập viên giàu kinh nghiệm luôn đồng hành để nâng cao chất lượng bản thảo.',
    'Những tác phẩm xuất sắc nhất sau đó được độc giả đón nhận nồng nhiệt tại nhiều quốc gia.',
    'Đây là nền tảng vững chắc giúp ngành xuất bản phát triển bền vững suốt nhiều thập kỷ qua.',
  ].join(' ');
  assert.equal(isPdfMetadataOrCopyrightPage(proseMentioningPublishing), false);
});

test('selectPdfBodyPages skips foreign-language front matter, praise, TOC, and multi-page introductions', () => {
  const englishBookPages = [
    { pageNumber: 1, text: 'Atomic Habits\nJames Clear' },
    { pageNumber: 2, text: 'First published in 2018\nPublished by Avery\nLibrary of Congress\nAll rights reserved.\nISBN 978-0-7352-1129-2' },
    { pageNumber: 3, text: 'PRAISE FOR ATOMIC HABITS\nA supremely practical and useful book.' },
    { pageNumber: 4, text: 'CONTENTS\nIntroduction ... 1\nChapter 1 ... 15\nChapter 2 ... 30' },
    { pageNumber: 5, text: 'FOREWORD BY JOHN DOE\nThis book changed my daily routine in remarkable ways.' },
    { pageNumber: 6, text: 'INTRODUCTION\nMy Story\nOn the final day of my sophomore year of high school, I was hit in the face with a baseball bat.' },
    { pageNumber: 7, text: 'CHAPTER 1\nThe Surprising Power of Atomic Habits\nThe fate of British Cycling changed one day in 2003.' },
    { pageNumber: 8, text: 'Small changes often appear to make no difference until you cross a critical threshold.' },
  ];

  const englishResult = selectPdfBodyPages(englishBookPages);
  assert.deepEqual(englishResult.bodyPages.map((p) => p.pageNumber), [7, 8]);

  const chineseBookPages = [
    { pageNumber: 1, text: '书名\n作者' },
    { pageNumber: 2, text: '版权所有\nISBN 978-7-000-00001-1' },
    { pageNumber: 3, text: '目录\n第一章 .......... 1\n第二章 .......... 20' },
    { pageNumber: 4, text: '前言\n这是写给每一位读者的开场介绍。' },
    { pageNumber: 5, text: '第1章 开始\n故事在一个安静的清晨拉开了序幕。' },
  ];

  const chineseResult = selectPdfBodyPages(chineseBookPages);
  assert.deepEqual(chineseResult.bodyPages.map((p) => p.pageNumber), [5]);

  const unanchoredMultiPageIntro = [
    { pageNumber: 1, text: 'Introduction\n' + 'This opening preface explains the origin of the book in detail. '.repeat(22) },
    { pageNumber: 2, text: 'Introduction\n' + 'Continuing the introductory overview and acknowledgments before the story. '.repeat(20) },
    { pageNumber: 3, text: 'The morning train pulled out of the station just as the rain began to fall.' + ' '.repeat(10) + 'A'.repeat(2500) },
  ];

  const unanchoredResult = selectPdfBodyPages(unanchoredMultiPageIntro);
  assert.deepEqual(unanchoredResult.bodyPages.map((p) => p.pageNumber), [3]);
});

test('findInlineMainChapterStartOffset strips reader letter, colophon, and LỜI GIỚI THIỆU before Chương 1', () => {
  const combinedText = [
    'Bạn đọc thân mến!',
    'Với lòng biết ơn sâu sắc, chúng tôi mong muốn bạn nêu lên những đề nghị và nhận xét về cuốn sách này.',
    'Địa chỉ của chúng tôi: СССР, 119859, Москва, Зубовский бульвар, 17, издательство “Радуга”',
    '© Bản dịch tiếng Việt, Nhà xuất bản Cầu vồng, 1984',
    'In tại Liên Xô',
    'LỜI GIỚI THIỆU',
    'Trong số những tác phẩm đánh dấu bước chuyển của văn học xô-viết trong những năm năm mươi, tác phẩm này là một thành công lớn.',
    'PHẦN I',
    'Chương 1: Ngày đầu tiên ở huyện',
    'Trời vừa hửng sáng, con đường đất đỏ còn đọng sương đêm lạnh buốt.',
  ].join('\n');

  const offset = findInlineMainChapterStartOffset(combinedText);
  assert.ok(offset > 0, 'Expected inline front-matter offset to be detected');
  const sliced = combinedText.slice(offset);
  assert.match(sliced, /^PHẦN I\nChương 1: Ngày đầu tiên ở huyện/);
  assert.equal(sliced.includes('Bạn đọc thân mến'), false);
  assert.equal(sliced.includes('LỜI GIỚI THIỆU'), false);
  assert.equal(sliced.includes('Nhà xuất bản Cầu vồng'), false);

  const regularBody = [
    'Chương 1: Buổi sáng yên bình',
    'Mặt trời lên cao chiếu rọi cả cánh đồng lúa xanh mướt.',
    'Người dân bắt đầu ra đồng làm việc từ sớm.',
  ].join('\n');
  assert.equal(findInlineMainChapterStartOffset(regularBody), 0);

  const pdfCombined = cleanPdfPagesWithMap(
    [
      {
        pageNumber: 1,
        text: [
          'Bạn đọc thân mến!',
          '© Bản dịch tiếng Việt, Nhà xuất bản Cầu vồng, 1984',
          'LỜI GIỚI THIỆU',
          'Đoạn giới thiệu mở đầu trước khi vào truyện chính.',
          'Chương 1: Khởi đầu',
          'Hôm ấy gió thổi mạnh qua triền đê dài.',
        ].join('\n'),
      },
      {
        pageNumber: 2,
        text: 'Những đám mây đen kéo về phủ kín cả chân trời phía tây.',
      },
    ],
    { stripChapterHeaders: true },
  );
  assert.match(pdfCombined.text, /^Hôm ấy gió thổi mạnh qua triền đê dài\./);
  assert.equal(pdfCombined.text.includes('Bạn đọc thân mến'), false);
  assert.equal(pdfCombined.text.includes('LỜI GIỚI THIỆU'), false);
  assert.equal(pdfCombined.text.includes('Nhà xuất bản Cầu vồng'), false);
  assert.equal(pdfCombined.text.length, pdfCombined.pageMap.length);
  assert.equal(pdfCombined.pageMap[0], 1);
  assert.equal(pdfCombined.pageMap[pdfCombined.pageMap.length - 1], 2);
});

test('selectPdfBodyPages skips Mở đầu, Tiền truyện, Prologue, and Lời giới thiệu to start at Chương 1', () => {
  for (const heading of [
    'LỜI TỰA',
    'LỜI GIỚI THIỆU',
    'LỜI NÓI ĐẦU',
    'LỜI MỞ ĐẦU',
    'MỞ ĐẦU',
    'TIỀN TRUYỆN',
    'PROLOGUE',
    'PREFACE',
    'INTRODUCTION',
    'Bạn đọc thân mến!',
  ]) {
    assert.equal(isFrontMatterSectionHeadingLine(heading), true, `Expected "${heading}" to match front matter`);
  }

  const vnBookPages = [
    { pageNumber: 1, text: 'Tên Sách\nTác Giả' },
    { pageNumber: 2, text: 'Bạn đọc thân mến!\nĐịa chỉ của chúng tôi: CCCP 119859\n© Bản dịch tiếng Việt, Nhà xuất bản Cầu vồng, 1984\nIn tại Liên Xô' },
    { pageNumber: 3, text: 'LỜI GIỚI THIỆU\nĐây là bài giới thiệu dài về bối cảnh lịch sử của tác phẩm trước khi vào truyện.' },
    { pageNumber: 4, text: 'MỞ ĐẦU\nTrước khi câu chuyện chính bắt đầu, xin kể đôi nét về nhân vật phụ.' },
    { pageNumber: 5, text: 'TIỀN TRUYỆN\nMười năm trước đêm định mệnh ấy, ngôi làng vẫn còn yên ả.' },
    { pageNumber: 6, text: 'Chương 1: Buổi sáng ở huyện\nTiếng kẻng vang lên giục giã khắp khu tập thể.' },
    { pageNumber: 7, text: 'Mọi người lục tục kéo nhau ra sân họp đầu tuần.' },
  ];

  const result = selectPdfBodyPages(vnBookPages);
  assert.deepEqual(result.bodyPages.map((p) => p.pageNumber), [6, 7]);
});

test('cleanPdfPagesWithMap preserves real OCR blank-line paragraphs and joins mid-sentence page wraps', () => {
  const pages = [
    {
      pageNumber: 1,
      text: [
        'Ông ta nói rất chậm rãi.',
        'Trong căn phòng nhỏ (có lẽ vì trời lạnh)',
        'mọi người đều lắng nghe:',
        'đó là lời dặn cuối cùng.',
        '',
        'Đoạn thứ hai bắt đầu tại đây và còn kéo dài',
      ].join('\n'),
    },
    {
      pageNumber: 2,
      text: [
        'sang đầu trang tiếp theo.',
        '',
        '— Cậu hiểu rồi chứ?',
      ].join('\n'),
    },
  ];

  const result = cleanPdfPagesWithMap(pages, { preserveBlankLineParagraphs: true });
  assert.equal(
    result.text,
    [
      'Ông ta nói rất chậm rãi. Trong căn phòng nhỏ (có lẽ vì trời lạnh) mọi người đều lắng nghe: đó là lời dặn cuối cùng.',
      'Đoạn thứ hai bắt đầu tại đây và còn kéo dài sang đầu trang tiếp theo.',
      '– Cậu hiểu rồi chứ?',
    ].join('\n\n'),
  );
  assert.equal(result.text.length, result.pageMap.length);
});
