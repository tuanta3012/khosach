import test from 'node:test';
import assert from 'node:assert/strict';
import {
  containsCjkFilenameCharacters,
  createSafeTranslationWorkingFile,
  detectTranslationFileFormat,
  sanitizeAsciiFilename,
} from './translationWorkingFile';

test('detects complex EPUB and PDF names by extension and accepts loose MIME', async () => {
  const epubName = '第七天 (余华) (z-library.sk, 1lib.sk, z-lib.sk).epub';
  const epub = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], epubName, {
    type: 'application/octet-stream',
  });
  assert.equal(await detectTranslationFileFormat(epub), 'epub');

  const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'book.name.pdf', {
    type: '',
  });
  assert.equal(await detectTranslationFileFormat(pdf), 'pdf');
});

test('detects supported files by EPUB/PDF magic when MIME is unusual', async () => {
  const epub = new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], {
    type: 'application/weird',
  });
  Object.defineProperty(epub, 'name', { value: 'no-extension-name', configurable: true });
  assert.equal(await detectTranslationFileFormat(epub as Blob & { name: string }), 'epub');
});

test('sanitizes generated and AI filenames to ASCII-safe working names', () => {
  assert.equal(
    sanitizeAsciiFilename('  Tiếng Việt / Ngày thứ bảy  ', 'epub'),
    'tieng_viet_ngay_thu_bay.epub',
  );
  assert.equal(containsCjkFilenameCharacters('第七天 (余华).epub'), true);
  assert.equal(containsCjkFilenameCharacters('Ngay thu bay.epub'), false);
});

test('CJK working-file normalization falls back and stays usable when AI fails', async () => {
  const originalName = '第七天 (余华) (z-library.sk, 1lib.sk, z-lib.sk).epub';
  const file = new File([new Uint8Array([1, 2, 3])], originalName, { type: 'application/octet-stream' });
  const working = await createSafeTranslationWorkingFile(
    file,
    'epub',
    async () => { throw new Error('timeout'); },
  );
  assert.equal(working.renamed, true);
  assert.match(working.workingName, /^book_[a-z0-9]+\.epub$/);
  assert.equal(/[\u3400-\u9fff]/.test(working.workingName), false);
});
