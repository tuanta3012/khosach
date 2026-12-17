import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateChunkProgressPercent } from './chunkProgress';

test('estimated chunk progress stays below completion until the chunk is actually ready', () => {
  assert.equal(estimateChunkProgressPercent(0, 10_000), 0);
  assert.equal(estimateChunkProgressPercent(5_000, 10_000), 50);
  assert.equal(estimateChunkProgressPercent(20_000, 10_000), 99);
  assert.equal(estimateChunkProgressPercent(1_000, 0), 0);
});
