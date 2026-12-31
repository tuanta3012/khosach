export interface ViewportRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface EpubViewLike {
  displayed?: boolean;
  element?: {
    isConnected?: boolean;
    style?: { visibility?: string };
    getBoundingClientRect?: () => ViewportRectLike;
  } | null;
  iframe?: {
    isConnected?: boolean;
    style?: { visibility?: string; transform?: string };
    getBoundingClientRect?: () => ViewportRectLike;
  } | null;
  contents?: {
    document?: unknown;
  } | null;
}

export function doRectsIntersectViewport(
  viewRect: ViewportRectLike,
  containerRect: ViewportRectLike,
  marginPx = 8,
): boolean {
  if (viewRect.width <= 0 || viewRect.height <= 0) return false;
  if (containerRect.width <= 0 || containerRect.height <= 0) return true;
  return (
    viewRect.bottom > containerRect.top - marginPx &&
    viewRect.top < containerRect.bottom + marginPx &&
    viewRect.right > containerRect.left - marginPx &&
    viewRect.left < containerRect.right + marginPx
  );
}

export function hasEpubViewVisibleRect(
  view: EpubViewLike | null | undefined,
  containerRect?: ViewportRectLike | null,
): boolean {
  if (!view || !view.displayed || !view.contents?.document) return false;
  if (view.element && view.element.isConnected === false) return false;
  if (view.iframe && view.iframe.isConnected === false) return false;
  if (view.element?.style?.visibility === 'hidden') return false;
  if (view.iframe?.style?.visibility === 'hidden') return false;

  const targetEl = view.iframe || view.element;
  const rect = targetEl?.getBoundingClientRect?.();
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;

  if (containerRect && containerRect.width > 0 && containerRect.height > 0) {
    return doRectsIntersectViewport(rect, containerRect);
  }
  return true;
}

export function resolveResizeFallbackLocator(
  explicitCfi?: string | null,
  latestStartCfi?: string | null,
  renditionLocationCfi?: string | null,
  initialLocator?: string | null,
): string | undefined {
  for (const candidate of [explicitCfi, latestStartCfi, renditionLocationCfi, initialLocator]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return undefined;
}

export function shouldRecoverAfterResize(params: {
  viewCount: number;
  hasRenditionLocationStart: boolean;
  hasVisibleViewportView: boolean;
}): boolean {
  if (params.viewCount === 0) return true;
  if (!params.hasRenditionLocationStart && !params.hasVisibleViewportView) return true;
  return !params.hasVisibleViewportView;
}

export function scheduleCompositorRepaintFrame(
  iframe: { isConnected?: boolean; style?: { transform: string } } | null | undefined,
): void {
  if (!iframe?.style) return;
  iframe.style.transform = 'translateZ(0)';
  const clearTransform = () => {
    if (iframe.isConnected !== false && iframe.style) {
      iframe.style.transform = '';
    }
  };
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(clearTransform);
  } else {
    clearTransform();
  }
}
