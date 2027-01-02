import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const readWorkspaceFile = (relativePath: string) =>
  fs.readFileSync(path.resolve(process.cwd(), relativePath), 'utf8');

test('no interactive cards use content-visibility:auto', () => {
  const filesToCheck = [
    'src/index.css',
    'src/components/BookTableView.tsx',
    'src/components/ZLibrarySearchSection.tsx',
    'src/components/ZLibraryRecommendationsSection.tsx',
  ];

  for (const file of filesToCheck) {
    const content = readWorkspaceFile(file);
    assert.doesNotMatch(
      content,
      /content-visibility\s*:\s*auto|\[content-visibility:auto\]/,
      `${file} should not use content-visibility: auto on interactive cards`,
    );
  }
});

test('App eagerly imports core modals and keeps ReaderView in its own visible Suspense boundary', () => {
  const app = readWorkspaceFile('src/App.tsx');

  for (const modalName of [
    'AddEditBookModal',
    'DataSyncModal',
    'SettingsModal',
    'FamilyShareModal',
    'AppUpdateModal',
  ]) {
    assert.match(
      app,
      new RegExp(`import\\s*\\{\\s*${modalName}\\s*\\}\\s*from`),
      `${modalName} should be statically imported for instant tap response`,
    );
  }

  assert.doesNotMatch(app, /<Suspense\s+fallback=\{null\}>/);
  assert.match(app, /if\s*\(\s*!selection\.folderUri\s*\)/);
  assert.match(app, /Đang mở trình đọc sách\.\.\./);
});

test('BookTableView eagerly imports Z-Library sections without hidden Suspense boundaries', () => {
  const view = readWorkspaceFile('src/components/BookTableView.tsx');

  assert.match(view, /import\s*\{\s*ZLibrarySearchSection\s*\}\s*from/);
  assert.match(view, /import\s*\{\s*ZLibraryRecommendationsSection\s*\}\s*from/);
  assert.doesNotMatch(view, /<Suspense\s+fallback=\{null\}>/);
});

test('AI enrichment handlers validate success and never block or fake completion', () => {
  const modal = readWorkspaceFile('src/components/AddEditBookModal.tsx');
  assert.match(modal, /enrichRequestIdRef/);
  assert.match(modal, /data\?\.success/);
  assert.doesNotMatch(modal, /Promise\.all\(\[\s*enrichBook\(/);

  const scanner = readWorkspaceFile('src/components/BatchScanner.tsx');
  assert.match(scanner, /if\s*\(\s*!data\?\.success\s*\|\|\s*!enriched\s*\)/);
  assert.match(scanner, /showToast\(/);
});

test('lazyWithRetry never forces window.location.reload', () => {
  const helper = readWorkspaceFile('src/utils/lazyWithRetry.ts');
  assert.doesNotMatch(helper, /window\.location\.reload/);
});

test('remaining action handlers expose busy or error feedback and guard listener cleanup', () => {
  const syncModal = readWorkspaceFile('src/components/DataSyncModal.tsx');
  assert.match(syncModal, /const\s*\[isExporting,\s*setIsExporting\]\s*=\s*useState\(false\)/);
  assert.match(syncModal, /Đang xuất\.\.\./);

  const familyModal = readWorkspaceFile('src/components/FamilyShareModal.tsx');
  assert.match(familyModal, /Không tải được danh sách thành viên:/);

  const updateModal = readWorkspaceFile('src/components/AppUpdateModal.tsx');
  const removeCalls = updateModal.match(/filesystemListener\.remove\(\)/g) || [];
  const guardedCalls = updateModal.match(/filesystemListener\.remove\(\)\.catch\(/g) || [];
  assert.ok(removeCalls.length >= 2);
  assert.equal(guardedCalls.length, removeCalls.length);
});

test('AudioBookDownloadSheet keeps single-line status rows without fixed pixel height clipping', () => {
  const sheet = readWorkspaceFile('src/components/AudioBookDownloadSheet.tsx');
  assert.match(sheet, /w-full min-w-0 truncate whitespace-nowrap py-0\.5 text-\[11px\] leading-normal/);
  assert.match(sheet, /items-center justify-between gap-2 whitespace-nowrap text-\[11px\] leading-normal/);
  assert.doesNotMatch(sheet, /\bh-\[(15|16|18)px\]\b/);
  assert.doesNotMatch(sheet, /\bleading-\[(15|16|18)px\]\b/);

  const reader = readWorkspaceFile('src/components/ReaderView.tsx');
  assert.match(reader, /truncate whitespace-nowrap py-0\.5 text-\[10px\] font-semibold leading-normal/);
  assert.doesNotMatch(reader, /\bh-\[(15|16)px\] leading-\[(15|16)px\]/);
});

test('ReaderView renders controls as floating overlays and EPUB tap targets resolve Text nodes safely', () => {
  const reader = readWorkspaceFile('src/components/ReaderView.tsx');
  assert.match(reader, /pointer-events-none absolute inset-x-0 top-0 z-\[70\] flex flex-col/);
  assert.match(reader, /absolute inset-x-0 bottom-0 z-40 transition-all duration-200 ease-out/);
  assert.match(reader, /onClickCapture=\{handleControlOverlayClickCapture\}/);
  assert.match(reader, /isInteractiveReaderTarget\(target, window\)/);

  const engine = readWorkspaceFile('src/services/bookReaderEngine.ts');
  assert.match(engine, /isInteractiveReaderTarget\(event\.target, contentDocument\.defaultView\)/);
  assert.match(engine, /getEpubViewportTapGeometry/);
  assert.match(engine, /this\.onTapNavigation\(action, 'touch'\)/);
});

test('AudioBookDownloadSheet shows pre-download total and remaining chunk counts before download starts', () => {
  const sheet = readWorkspaceFile('src/components/AudioBookDownloadSheet.tsx');
  assert.match(sheet, /audioBookPreview\?: AudioBookDownloadPreview/);
  assert.match(sheet, /Đang tính số đoạn…/);
  assert.match(sheet, /Tổng \$\{previewPrefix\}\$\{previewTotalChunks\} đoạn cần tải/);
  assert.match(sheet, /Cần tải \$\{previewPrefix\}\$\{previewDownloadChunks\}\/\$\{previewPrefix\}\$\{previewTotalChunks\} đoạn/);
  assert.match(sheet, /Tải AudioBook \(\$\{previewPrefix\}\$\{previewDownloadChunks\} đoạn\)/);

  const reader = readWorkspaceFile('src/components/ReaderView.tsx');
  assert.match(reader, /audioBookPreview=\{audioBookPreview\}/);
  assert.match(reader, /precomputedBlueprint: precomputedEpubBlueprint/);
  assert.match(reader, /estimatePdfAudioBookChunks\(/);
});

test('Reader defaults to sepia theme across local preferences and both EPUB/PDF engines', () => {
  const syncService = readWorkspaceFile('src/services/firestoreStateSyncService.ts');
  assert.match(
    syncService,
    /export function loadLocalReaderPrefs\(\): SyncedReaderPrefs \{\s*const defaults: SyncedReaderPrefs = \{\s*theme: 'sepia',/,
  );

  const engine = readWorkspaceFile('src/services/bookReaderEngine.ts');
  const sepiaDefaults = engine.match(/private theme: ReaderTheme = 'sepia';/g) || [];
  assert.equal(sepiaDefaults.length, 2, 'Both EPUB and PDF engines should default to sepia theme');
  assert.doesNotMatch(engine, /private theme: ReaderTheme = 'light';/);
  assert.match(engine, /if \(options\?\.theme\) \{\s*this\.theme = options\.theme;/);
});





