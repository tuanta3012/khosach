import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDeviceLibraryFileName,
  getCachedDeviceIdSync,
  getCachedDeviceLibraryFileNameSync,
  getOrResolveDeviceIdentity,
  isValidDeviceLibraryFileName,
  normalizeShortDeviceId,
  resetCachedDeviceIdentityForTest,
  sanitizeDeviceNameForFile,
} from './deviceIdentity';

test('sanitizeDeviceNameForFile removes Vietnamese diacritics and unsafe characters safely', () => {
  assert.equal(sanitizeDeviceNameForFile('Điện Thoại Bố (S24)'), 'Dien_Thoai_Bo_S24');
  assert.equal(sanitizeDeviceNameForFile('Galaxy Tab S9 Ultra!!!'), 'Galaxy_Tab_S9_Ultra');
  assert.equal(sanitizeDeviceNameForFile('sync conflict copy'), 'Device');
  assert.equal(sanitizeDeviceNameForFile('   ___   '), 'Device');
});

test('normalizeShortDeviceId strips invalid characters and enforces minimum length', () => {
  assert.equal(normalizeShortDeviceId('AB-12:cd_34!'), 'ab12cd34');
  assert.equal(normalizeShortDeviceId('a1b2'), 'a1b2');
  assert.equal(normalizeShortDeviceId('abc'), '');
});

test('buildDeviceLibraryFileName and isValidDeviceLibraryFileName enforce conflict-safe pattern', () => {
  const fileName = buildDeviceLibraryFileName('Máy Tính Bảng', 'A1B2C3D4');
  assert.equal(fileName, 'ebook-library_May_Tinh_Bang_a1b2c3d4.json');
  assert.equal(isValidDeviceLibraryFileName(fileName), true);
  assert.equal(isValidDeviceLibraryFileName('ebook-library.json'), false);
  assert.equal(isValidDeviceLibraryFileName('ebook-library_Phone_sync-conflict.json'), false);
  assert.equal(isValidDeviceLibraryFileName('ebook-library_2506BPN68G_4b0b01ac.json.tmp.json'), false);
  assert.equal(isValidDeviceLibraryFileName('ebook-library_Phone_a1b2c3d4.tmp.json'), false);
});

test('getOrResolveDeviceIdentity persists deterministic filename in localStorage across calls', async () => {
  localStorage.clear();
  resetCachedDeviceIdentityForTest();

  const first = await getOrResolveDeviceIdentity();
  assert.ok(first.shortDeviceId.length >= 4);
  assert.equal(isValidDeviceLibraryFileName(first.libraryFileName), true);
  assert.equal(getCachedDeviceIdSync(), first.shortDeviceId);
  assert.equal(getCachedDeviceLibraryFileNameSync(), first.libraryFileName);

  resetCachedDeviceIdentityForTest();
  const second = await getOrResolveDeviceIdentity();
  assert.deepEqual(second, first);

  localStorage.clear();
  resetCachedDeviceIdentityForTest();
});
