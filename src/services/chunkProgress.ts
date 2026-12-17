export function estimateChunkProgressPercent(elapsedMs: number, expectedDurationMs: number): number {
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(expectedDurationMs) || expectedDurationMs <= 0) {
    return 0;
  }
  return Math.min(99, Math.max(0, Math.floor((Math.max(0, elapsedMs) / expectedDurationMs) * 100)));
}
