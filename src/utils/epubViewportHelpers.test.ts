import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  doRectsIntersectViewport,
  hasEpubViewVisibleRect,
  resolveResizeFallbackLocator,
  scheduleCompositorRepaintFrame,
  shouldRecoverAfterResize,
  type EpubViewLike,
  type ViewportRectLike,
} from './epubViewportHelpers.ts';

const makeRect = (top: number, height: number, left = 0, width = 360): ViewportRectLike => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
  width,
  height,
});

test('doRectsIntersectViewport detects on-screen vs off-screen views', () => {
  const container = makeRect(0, 700);
  assert.equal(doRectsIntersectViewport(makeRect(0, 1200), container), true);
  assert.equal(doRectsIntersectViewport(makeRect(-800, 780), container), false);
  assert.equal(doRectsIntersectViewport(makeRect(720, 900), container), false);
  assert.equal(doRectsIntersectViewport(makeRect(0, 0), container), false);
});

test('hasEpubViewVisibleRect rejects hidden, disconnected, zero-sized, and off-viewport views', () => {
  const container = makeRect(0, 640);
  const healthyView: EpubViewLike = {
    displayed: true,
    contents: { document: {} },
    element: { isConnected: true, style: { visibility: 'visible' } },
    iframe: {
      isConnected: true,
      style: { visibility: 'visible', transform: '' },
      getBoundingClientRect: () => makeRect(10, 900),
    },
  };

  assert.equal(hasEpubViewVisibleRect(healthyView, container), true);
  assert.equal(hasEpubViewVisibleRect({ ...healthyView, displayed: false }, container), false);
  assert.equal(hasEpubViewVisibleRect({ ...healthyView, contents: null }, container), false);
  assert.equal(
    hasEpubViewVisibleRect({
      ...healthyView,
      iframe: { ...healthyView.iframe!, isConnected: false },
    }, container),
    false,
  );
  assert.equal(
    hasEpubViewVisibleRect({
      ...healthyView,
      iframe: { ...healthyView.iframe!, style: { visibility: 'hidden' } },
    }, container),
    false,
  );
  assert.equal(
    hasEpubViewVisibleRect({
      ...healthyView,
      iframe: { ...healthyView.iframe!, getBoundingClientRect: () => makeRect(900, 500) },
    }, container),
    false,
  );
});

test('resolveResizeFallbackLocator prioritizes explicit, latestStart, renditionLocation, then initialLocator', () => {
  assert.equal(
    resolveResizeFallbackLocator('explicit', 'latest', 'location', 'initial'),
    'explicit',
  );
  assert.equal(
    resolveResizeFallbackLocator('   ', 'latest', 'location', 'initial'),
    'latest',
  );
  assert.equal(
    resolveResizeFallbackLocator(undefined, null, 'location', 'initial'),
    'location',
  );
  assert.equal(
    resolveResizeFallbackLocator(undefined, undefined, '', 'initial'),
    'initial',
  );
  assert.equal(resolveResizeFallbackLocator(undefined, undefined, null, ''), undefined);
});

test('shouldRecoverAfterResize recovers when resize empties views or leaves viewport blank', () => {
  assert.equal(
    shouldRecoverAfterResize({
      viewCount: 0,
      hasRenditionLocationStart: false,
      hasVisibleViewportView: false,
    }),
    true,
  );
  assert.equal(
    shouldRecoverAfterResize({
      viewCount: 1,
      hasRenditionLocationStart: true,
      hasVisibleViewportView: false,
    }),
    true,
  );
  assert.equal(
    shouldRecoverAfterResize({
      viewCount: 1,
      hasRenditionLocationStart: true,
      hasVisibleViewportView: true,
    }),
    false,
  );
});

test('scheduleCompositorRepaintFrame promotes translateZ(0) and clears it on next rAF', () => {
  const originalWindow = globalThis.window;
  const queuedCallbacks: Array<(time: number) => void> = [];
  (globalThis as Record<string, unknown>).window = {
    requestAnimationFrame: (cb: (time: number) => void) => {
      queuedCallbacks.push(cb);
      return queuedCallbacks.length;
    },
  };

  try {
    const iframe = { isConnected: true, style: { transform: '' } };
    scheduleCompositorRepaintFrame(iframe);
    assert.equal(iframe.style.transform, 'translateZ(0)');
    assert.equal(queuedCallbacks.length, 1);
    queuedCallbacks[0](16);
    assert.equal(iframe.style.transform, '');
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = originalWindow;
    }
  }
});

test('ReaderView and CSS avoid initial opacity-0 compositor trap and scroll anchoring drift', () => {
  const readerView = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/ReaderView.tsx'),
    'utf8',
  );
  const indexCss = fs.readFileSync(
    path.resolve(process.cwd(), 'src/index.css'),
    'utf8',
  );

  assert.doesNotMatch(readerView, /opacity-0\s+pointer-events-none/);
  assert.match(indexCss, /\.reader-content\s+\.epub-container[\s\S]*overflow-anchor:\s*none;/);
});
