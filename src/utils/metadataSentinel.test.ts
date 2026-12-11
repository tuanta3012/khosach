import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getCategoryDisplayValue,
  getMetadataDisplayValue,
  mergeMetadataText,
  resolveMetadataCategory,
  resolveMetadataText,
} from './metadataSentinel';

test('unavailable metadata is retained as a sentinel but hidden from display', () => {
  assert.equal(resolveMetadataText('', ''), 'NONE');
  assert.equal(resolveMetadataCategory('Chung'), 'NONE');
  assert.equal(getMetadataDisplayValue('NONE'), '');
  assert.equal(getCategoryDisplayValue('NONE'), 'Chung');
});

test('real existing metadata wins over a missing AI result and sentinel values', () => {
  assert.equal(resolveMetadataText('NONE', 'NXB Trẻ'), 'NXB Trẻ');
  assert.equal(resolveMetadataCategory('Chung', 'Văn học'), 'Văn học');
  assert.equal(mergeMetadataText('NONE', 'Tóm tắt có sẵn'), 'Tóm tắt có sẵn');
});
