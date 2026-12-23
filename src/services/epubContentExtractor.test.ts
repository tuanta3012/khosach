import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { DOMParser as XmlDomParser } from '@xmldom/xmldom';
import {
  EpubContentExtractor,
  cleanEpubChapterDom,
  countVietnameseWords,
  extractEpubFromBuffer,
} from './epubContentExtractor';
import {
  READER_CHUNK_MAX_LENGTH,
  READER_CHUNK_MAX_WORDS,
  READER_CHUNK_MIN_WORDS,
  TextChunker,
  chunkEpubChapters,
  chunkReaderText,
  chunkReaderTextForOnline,
} from './readerTextChunker';
import { normalizeHeadingCase } from './textSanitizer';

async function buildSampleEpubBuffer(): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="BookId">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Truyện Mẫu Kiểm Thử</dc:title>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="copyright" href="copyright.xhtml" media-type="application/xhtml+xml"/>
    <item id="toc" href="toc.xhtml" media-type="application/xhtml+xml"/>
    <item id="part1" href="part1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ads" href="ads.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="cover"/>
    <itemref idref="copyright"/>
    <itemref idref="toc"/>
    <itemref idref="part1"/>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="ads"/>
  </spine>
  <guide>
    <reference type="cover" title="Bìa sách" href="cover.xhtml"/>
    <reference type="copyright-page" title="Bản quyền" href="copyright.xhtml"/>
    <reference type="toc" title="Mục lục" href="toc.xhtml"/>
  </guide>
</package>`,
  );

  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Mục lục</title></head>
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="part1.xhtml">PHẦN I</a></li>
        <li><a href="chapter1.xhtml">Chương 1: Ngày trở về</a></li>
        <li><a href="chapter2.xhtml">Chương 2: Bến sông xưa</a></li>
      </ol>
    </nav>
    <nav epub:type="landmarks">
      <ol>
        <li><a epub:type="cover" href="cover.xhtml">Bìa sách</a></li>
        <li><a epub:type="bibliography" href="ads.xhtml">Sách cùng tác giả</a></li>
      </ol>
    </nav>
  </body>
</html>`,
  );

  zip.file(
    'OEBPS/cover.xhtml',
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
      <body epub:type="cover"><h1>TRUYỆN MẪU KIỂM THỬ</h1><p>Tác giả: Nguyễn Văn A</p></body>
    </html>`,
  );

  zip.file(
    'OEBPS/copyright.xhtml',
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
      <body epub:type="copyright-page">
        <h2>Thông tin bản quyền</h2>
        <p>© 2026 Nhà xuất bản Mẫu. Mọi hình thức sao chép đều bị nghiêm cấm. ISBN 978-604-0000-00-0.</p>
      </body>
    </html>`,
  );

  zip.file(
    'OEBPS/toc.xhtml',
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
      <body>
        <h1>Mục lục</h1>
        <ol>
          <li><a href="chapter1.xhtml">Chương 1: Ngày trở về</a></li>
          <li><a href="chapter2.xhtml">Chương 2: Bến sông xưa</a></li>
          <li><a href="ads.xhtml">Sách cùng tác giả</a></li>
          <li><a href="copyright.xhtml">Bản quyền</a></li>
        </ol>
      </body>
    </html>`,
  );

  zip.file(
    'OEBPS/part1.xhtml',
    `<html xmlns="http://www.w3.org/1999/xhtml">
      <body><h1>PHẦN I</h1></body>
    </html>`,
  );

  const chapter1BodyParagraph =
    'Chiều hôm ấy, gió từ triền đê thổi dọc theo con đường đất đỏ dẫn vào xóm nhỏ bên sông, làm rặng tre đầu ngõ xào xạc mãi không thôi.';
  zip.file(
    'OEBPS/chapter1.xhtml',
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
      <head><title>Chương 1</title></head>
      <body>
        <header class="running-header">Truyện Mẫu - Bản lưu hành nội bộ</header>
        <nav aria-label="breadcrumb"><a href="toc.xhtml">Về mục lục</a></nav>
        <h1>CHƯƠNG 1</h1>
        <h2>NGÀY TRỞ VỀ</h2>
        <figure>
          <img src="ch1.jpg" alt="Minh họa"/>
          <figcaption>Hình minh họa bến sông đầu làng</figcaption>
        </figure>
        <p>${chapter1BodyParagraph} Người đàn ông dừng bước trước cổng gỗ cũ kỹ[1], khẽ nhìn lại quãng đường dài vừa đi qua(2) với bao kỷ niệm¹².</p>
        <div class="watermark">Sưu tầm từ kho ebook miễn phí</div>
        <span epub:type="pagebreak" id="p12">12</span>
        <div class="source-link">Nguồn: https://example.com/tai-sach-mien-phi?id=99</div>
        <aside>Ghi chú biên tập không thuộc mạch truyện chính.</aside>
        <p>* * *</p>
        <p>“Bác Hai có ở nhà không ạ?” anh cất tiếng hỏi<sup>[3]</sup>, giọng vẫn còn hơi khàn sau chuyến đi dài.</p>
        <p>- Ai đấy? Đợi tôi một chút!</p>
        <p>Độc giả có thể xem thêm bản đồ tại https://example.org/ban-do trước khi bước sang trang mới.</p>
        <p>${Array.from({ length: 6 }, () => chapter1BodyParagraph).join(' ')}</p>
        <div class="credit">Thực hiện số hóa bởi Nhóm Biên Tập</div>
        <h3>Chú thích cuối chương</h3>
        <ol>
          <li>[1] Cổng gỗ xưa thường làm bằng gỗ lim hoặc gỗ mít.</li>
          <li>[3] Chú thích ngữ cảnh lịch sử địa phương.</li>
        </ol>
        <footer>Hết chương 1 - Bản quyền thuộc nhà xuất bản</footer>
      </body>
    </html>`,
  );

  const longSentence =
    'Những ngày nắng ấm nối tiếp nhau giúp cánh đồng lúa xanh mướt trải dài tới tận chân núi xa, mang lại niềm hy vọng mới cho cả xóm chài ven sông. ';
  zip.file(
    'OEBPS/chapter2.xhtml',
    `<html xmlns="http://www.w3.org/1999/xhtml">
      <body>
        <h1>CHƯƠNG 2: BẾN SÔNG XƯA</h1>
        <p>${Array.from({ length: 80 }, () => longSentence.trim()).join(' ')}</p>
        <p>– Mọi chuyện rồi sẽ ổn thôi, cậu đừng lo lắng quá.</p>
      </body>
    </html>`,
  );

  zip.file(
    'OEBPS/ads.xhtml',
    `<html xmlns="http://www.w3.org/1999/xhtml">
      <body>
        <h1>Sách cùng tác giả</h1>
        <p>Tìm đọc thêm các tác phẩm nổi bật khác và tải ebook mới nhất tại trang chủ.</p>
      </body>
    </html>`,
  );

  const uint8 = await zip.generateAsync({ type: 'uint8array' });
  return uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength);
}

test('normalizeHeadingCase converts ALL-CAPS headings to sentence case while keeping Roman numerals', () => {
  assert.equal(normalizeHeadingCase('PHẦN I'), 'Phần I');
  assert.equal(normalizeHeadingCase('CHƯƠNG IV: NGÀY TRỞ VỀ'), 'Chương IV: Ngày trở về');
  assert.equal(normalizeHeadingCase('Chương 2: Làng quê'), 'Chương 2: Làng quê');
});

test('cleanEpubChapterDom clones DOM, removes non-content nodes and trailing chapter footnotes', () => {
  const parser = new XmlDomParser();
  const doc = parser.parseFromString(
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
      <body>
        <aside>Ghi chú bên lề</aside>
        <figure><figcaption>Chú thích ảnh</figcaption></figure>
        <div class="watermark">Watermark ẩn</div>
        <h1>CHƯƠNG 1</h1>
        <p>Đây là câu truyện chính[1] có URL https://example.com/a và số mũ¹.</p>
        <h3>Ghi chú cuối chương</h3>
        <ol><li>[1] Giải thích thuật ngữ.</li></ol>
      </body>
    </html>`,
    'application/xhtml+xml',
  );

  const cleaned = cleanEpubChapterDom(doc as unknown as Document);
  const cleanedBodyText = cleaned.getElementsByTagName('body')[0].textContent || '';

  assert.equal(cleanedBodyText.includes('Ghi chú bên lề'), false);
  assert.equal(cleanedBodyText.includes('Chú thích ảnh'), false);
  assert.equal(cleanedBodyText.includes('Watermark ẩn'), false);
  assert.equal(cleanedBodyText.includes('[1]'), false);
  assert.equal(cleanedBodyText.includes('https://'), false);
  assert.equal(cleanedBodyText.includes('¹'), false);
  assert.equal(cleanedBodyText.includes('Ghi chú cuối chương'), false);
  assert.equal(cleanedBodyText.includes('Giải thích thuật ngữ'), false);
  assert.equal(cleanedBodyText.includes('Đây là câu truyện chính'), true);

  // Bản gốc không bị đột biến
  const originalBodyText = doc.getElementsByTagName('body')[0].textContent || '';
  assert.equal(originalBodyText.includes('Watermark ẩn'), true);
});

test('EpubContentExtractor skips front/back-matter, merges part dividers, cleans chapter DOM and detects true start chapter', async () => {
  const epubBuffer = await buildSampleEpubBuffer();

  for (const parser of [undefined, new XmlDomParser() as unknown as DOMParser]) {
    const extracted = await extractEpubFromBuffer(epubBuffer, parser ? { domParser: parser } : undefined);

    assert.equal(extracted.title, 'Truyện Mẫu Kiểm Thử');
    // Spine index: 0=cover, 1=copyright, 2=toc, 3=part1, 4=chapter1, 5=chapter2, 6=ads
    assert.equal(extracted.firstMainSpineIndex, 4, 'First main reading start must jump directly to chapter1.xhtml');
    assert.equal(extracted.chapters.length, 2, 'Only chapter1 and chapter2 should be emitted');

    const [ch1, ch2] = extracted.chapters;
    assert.equal(ch1.href, 'OEBPS/chapter1.xhtml');
    assert.equal(ch1.partLabel, 'Phần I');
    assert.match(ch1.text, /^Phần I, Chương 1: Ngày trở về\.\n\n/);

    // Kiểm tra đã loại bỏ toàn bộ rác DOM, chú thích chen ngang, URL và phần chú thích cuối chương
    for (const forbidden of [
      'TRUYỆN MẪU KIỂM THỬ',
      'Thông tin bản quyền',
      'Mục lục',
      'Sách cùng tác giả',
      'Bản lưu hành nội bộ',
      'Về mục lục',
      'Hình minh họa bến sông',
      'Sưu tầm từ kho ebook',
      'Thực hiện số hóa',
      'Ghi chú biên tập',
      'Chú thích cuối chương',
      'gỗ lim hoặc gỗ mít',
      'Hết chương 1',
      '[1]',
      '(2)',
      '[3]',
      '¹',
      'https://',
      '* * *',
    ]) {
      assert.equal(ch1.text.includes(forbidden), false, `Cleaned chapter1 must not include "${forbidden}"`);
    }

    // Giữ nguyên hội thoại & dấu gạch đầu dòng
    assert.equal(ch1.text.includes('"Bác Hai có ở nhà không ạ?" anh cất tiếng hỏi, giọng vẫn còn hơi khàn sau chuyến đi dài.'), true);
    assert.equal(ch1.text.includes('\n\n- Ai đấy? Đợi tôi một chút!'), true);

    // Chương 2 giữ nguyên tiêu đề chuẩn hóa & lời thoại gạch đầu dòng en-dash
    assert.match(ch2.text, /^Chương 2: Bến sông xưa\.\n\n/);
    assert.equal(ch2.text.includes('\n\n– Mọi chuyện rồi sẽ ổn thôi, cậu đừng lo lắng quá.'), true);

    assert.equal(
      EpubContentExtractor.normalizeEpubArchivePath('../chapter1.xhtml', 'OEBPS/sub/nav.xhtml'),
      'OEBPS/chapter1.xhtml',
    );
  }
});

test('EpubContentExtractor excludes publisher front matter, Vietnamese indexes, and notes files', () => {
  const parser = new XmlDomParser();
  const classify = (href: string, heading: string, body = 'Nội dung kiểm thử.') =>
    EpubContentExtractor.classifyEpubSpineItem({
      spineIndex: 0,
      href,
      doc: parser.parseFromString(
        `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>${heading}</h1><p>${body}</p></body></html>`,
        'application/xhtml+xml',
      ) as unknown as Document,
    });

  assert.equal(classify('EPUB/sec_001.xhtml', 'Phần đầu sách').reason, 'heading:Phần đầu sách');
  assert.equal(classify('EPUB/sec_024.xhtml', 'CHÚ MỤC').reason, 'heading:CHÚ MỤC');

  const notes = classify(
    'EPUB/notes.xhtml',
    'Ghi chú',
    Array.from({ length: 100 }, () => 'Đây là nội dung chú giải dài để kiểm tra phân loại.').join(' '),
  );
  assert.equal(notes.decision, 'skip');
  assert.equal(notes.reason, 'filename:notes');

  const mainContent = classify(
    'EPUB/chapter_001.xhtml',
    'Chương 1: Nội dung chính',
    Array.from({ length: 100 }, () => 'Đây là nội dung chính của chương để kiểm tra phân loại.').join(' '),
  );
  assert.equal(mainContent.decision, 'keep');
});

test('TextChunker combines EPUB chapters and keeps source spans for each chunk', async () => {
  const epubBuffer = await buildSampleEpubBuffer();
  const extracted = await extractEpubFromBuffer(epubBuffer);

  assert.equal(READER_CHUNK_MAX_LENGTH, 24000);
  assert.equal(READER_CHUNK_MAX_WORDS, 1300);
  assert.ok(extracted.chapters[0].text.length < READER_CHUNK_MAX_LENGTH, 'Chapter 1 should be short to verify chapter boundary flush');
  assert.ok(
    countVietnameseWords(extracted.chapters[1].text) > READER_CHUNK_MAX_WORDS,
    'Chapter 2 should span multiple chunks',
  );

  const chunks = chunkEpubChapters(extracted.chapters);
  assert.ok(chunks.length >= 2);
  assert.equal(chunks[0].chapterIndex, 0);
  assert.equal(chunks[0].sourceSpans.length, 2, 'The first chunk should cross the chapter boundary');
  assert.match(chunks[0].text, /Chương 2: Bến sông xưa\./);
  assert.equal(chunks[0].isChapterEnd, false);

  for (let i = 0; i < chunks.length - 1; i += 1) {
    const c = chunks[i];
    assert.ok(
      countVietnameseWords(c.text) >= READER_CHUNK_MIN_WORDS &&
        countVietnameseWords(c.text) <= READER_CHUNK_MAX_WORDS &&
        c.text.length <= READER_CHUNK_MAX_LENGTH,
      `Full chunks should stay within ${READER_CHUNK_MIN_WORDS}..${READER_CHUNK_MAX_WORDS} words`,
    );
    assert.match(c.text, /[.!?\u2026]["”’»\)\]]?$/);
  }
  assert.equal(chunks[chunks.length - 1].isChapterEnd, true);

  // Heading chương không tạo ranh giới chunk mặc định.
  const combined = `${extracted.chapters[0].text}\n\n${extracted.chapters[1].text}`;
  const combinedChunks = TextChunker.chunkReaderText(combined);
  assert.equal(combinedChunks[0].text.includes('Chương 2'), true);

  // Bảo toàn cấu trúc hội thoại trong ngoặc kép không bị cắt ngang khi có câu kết hợp lệ gần ranh giới
  const dialogueSentence = '"Chúng ta phải giữ bình tĩnh trong mọi hoàn cảnh." ';
  const multiDialogue = Array.from({ length: 260 }, () => dialogueSentence.trim()).join(' ');
  const dialogueChunks = chunkReaderText(multiDialogue);
  assert.ok(dialogueChunks.length >= 2);
  for (const chunk of dialogueChunks) {
    const quoteCount = (chunk.text.match(/"/g) || []).length;
    assert.equal(quoteCount % 2, 0, 'Dialogue quotes inside chunk should stay balanced');
  }
});

test('TextChunker keeps each request at or below 1300 Vietnamese words', () => {
  const text = Array.from({ length: 2500 }, () => 'từ').join(' ');
  const chunks = chunkReaderText(text);

  assert.ok(chunks.length > 1);
  assert.equal(chunks.reduce((total, chunk) => total + countVietnameseWords(chunk.text), 0), 2500);
  assert.ok(
    chunks.every((chunk) => countVietnameseWords(chunk.text) <= READER_CHUNK_MAX_WORDS),
    `Every chunk must stay at or below ${READER_CHUNK_MAX_WORDS} words`,
  );
  assert.ok(countVietnameseWords(chunks[0].text) >= READER_CHUNK_MIN_WORDS);
});

test('TextChunker caps the final partial chunk and maintains full chunk word bounds', () => {
  const text = Array.from({ length: 2800 }, () => 'từ').join(' ');
  const chunks = chunkEpubChapters([{ text }]);

  assert.ok(chunks.length >= 2);
  assert.ok(chunks.slice(0, -1).every((chunk) => {
    const words = countVietnameseWords(chunk.text);
    return words >= READER_CHUNK_MIN_WORDS && words <= READER_CHUNK_MAX_WORDS;
  }));
  assert.ok(chunks.every((chunk) => countVietnameseWords(chunk.text) <= READER_CHUNK_MAX_WORDS));
});

test('online listening uses standard chunk sizes without short first-chunk', () => {
  const text = Array.from({ length: 500 }, () => 'Một câu văn tiếng Việt hoàn chỉnh và rõ ràng.').join(' ');
  const chunks = chunkReaderTextForOnline(text);
  assert.ok(chunks.length >= 2);
  const firstChunkWords = countVietnameseWords(chunks[0].text);
  assert.ok(firstChunkWords >= READER_CHUNK_MIN_WORDS && firstChunkWords <= READER_CHUNK_MAX_WORDS);
  assert.ok(countVietnameseWords(chunks[1].text) <= READER_CHUNK_MAX_WORDS);
});

test('cleanEpubChapterDom and classifyEpubSpineItem handle null documents and missing body safely', () => {
  const parser = new XmlDomParser();
  const docWithoutBody = parser.parseFromString(
    '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Cover</title></head></html>',
    'application/xhtml+xml',
  ) as unknown as Document;

  const cleaned = cleanEpubChapterDom(docWithoutBody);
  assert.ok(cleaned);

  const emptyDocResult = EpubContentExtractor.classifyEpubSpineItem({
    spineIndex: 0,
    href: 'EPUB/cover.xhtml',
    doc: docWithoutBody,
  });
  assert.equal(emptyDocResult.decision, 'skip');

  const nullDocResult = EpubContentExtractor.classifyEpubSpineItem({
    spineIndex: 0,
    href: 'EPUB/missing.xhtml',
    doc: null as unknown as Document,
  });
  assert.equal(nullDocResult.decision, 'skip');
});
