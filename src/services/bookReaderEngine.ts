import ePub, { type Book, type NavItem, type Rendition } from 'epubjs';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  pdfWorkerUrl,
  window.location.href
).toString();

export type ReaderFormat = 'epub' | 'pdf' | 'unsupported';
export type ReaderTheme = 'light' | 'sepia' | 'dark';
export type ReaderTapAction = 'previous' | 'next' | 'toggle-controls';

export interface ReaderContentsItem {
  label: string;
  locator: string;
  depth: number;
}

export interface ReaderLocation {
  locator: string;
  progress: number;
  current?: number;
  total?: number;
}

export interface ReaderTextUnit {
  id: string;
  locator: string;
  text: string;
  startOffset: number;
  positionAtOffset(offset: number): Promise<ReaderLocation>;
}

export interface BookReaderEngine {
  open(source: ArrayBuffer, savedLocator: string | null): Promise<void>;
  destroy(): void;
  resize?(): void;
  next(): Promise<void>;
  previous(): Promise<void>;
  goTo(locator: string): Promise<void>;
  goToProgress(progress: number): Promise<void>;
  syncTtsPosition?(locator: string, unitFraction?: number): Promise<void>;
  setFontSize(size: number): void;
  setTheme(theme: ReaderTheme): void;
  getCurrentText(): Promise<string>;
  getCurrentTextUnit(): Promise<ReaderTextUnit | null>;
  getAdjacentTextUnit(sourceId: string, direction: -1 | 1): Promise<ReaderTextUnit | null>;
  getContents(): ReaderContentsItem[];
}

export function getReaderFormat(filePath: string): ReaderFormat {
  const extension = filePath.split('.').pop()?.toLowerCase();
  if (extension === 'epub' || extension === 'pdf') {
    return extension;
  }
  return 'unsupported';
}

export function createBookReaderEngine(
  format: ReaderFormat,
  container: HTMLElement,
  canvas: HTMLCanvasElement,
  onLocationChange: (location: ReaderLocation) => void,
  onReaderTapAction: (action: ReaderTapAction) => void,
): BookReaderEngine {
  if (format === 'epub') {
    return new EpubReaderEngine(container, onLocationChange, onReaderTapAction);
  }
  if (format === 'pdf') {
    return new PdfReaderEngine(container, canvas, onLocationChange);
  }
  throw new Error('Định dạng ebook này chưa được hỗ trợ.');
}

function getReaderTapAction(contentDocument: Document, event: MouseEvent): ReaderTapAction | null {
  const ElementConstructor = contentDocument.defaultView?.Element;
  if (
    event.defaultPrevented ||
    !ElementConstructor ||
    !(event.target instanceof ElementConstructor)
  ) return null;
  if (event.target.closest('a, button, input, select, textarea, [contenteditable="true"]')) return null;
  const segment = Math.floor(
    (event.clientX / Math.max(contentDocument.documentElement.clientWidth, 1)) * 3,
  );
  return segment === 0 ? 'previous' : segment === 1 ? 'toggle-controls' : 'next';
}

function normalizeEpubPath(path: string): string {
  try {
    return decodeURIComponent(new URL(path, 'https://epub.local/').pathname).replace(/^\/+/, '');
  } catch {
    return path.split(/[?#]/, 1)[0].replace(/^\/+/, '');
  }
}

function resolveEpubTocTarget(
  href: string,
  navigationPath: string,
  spine: Array<{ href?: string }>,
): string {
  if (/^epubcfi\(/i.test(href)) return href;

  const suffixIndex = href.search(/[?#]/);
  const hrefPath = suffixIndex < 0 ? href : href.slice(0, suffixIndex);
  const fragmentIndex = href.indexOf('#');
  let fragment = fragmentIndex < 0 ? '' : href.slice(fragmentIndex + 1);
  if (fragment) {
    try {
      fragment = decodeURIComponent(fragment);
    } catch (error) {
      console.warn('[Reader] Không thể giải mã fragment mục lục EPUB:', { href, error });
    }
    if (/^epubcfi\(/i.test(fragment)) return fragment;
  }

  const normalizedHrefPath = normalizeEpubPath(hrefPath);
  const candidateTargets: string[] = [];

  try {
    if (navigationPath && hrefPath) {
      const targetUrl = new URL(hrefPath, new URL(navigationPath, 'https://epub.local/'));
      if (targetUrl.origin !== 'https://epub.local') return href;
      candidateTargets.push(normalizeEpubPath(targetUrl.pathname));
    }
  } catch (error) {
    console.warn('[Reader] Không thể chuẩn hóa đường dẫn mục lục EPUB:', { href, error });
  }

  if (normalizedHrefPath && !candidateTargets.includes(normalizedHrefPath)) {
    candidateTargets.push(normalizedHrefPath);
  }

  let section = candidateTargets.reduce<typeof spine[number] | undefined>((matched, candidate) => {
    if (matched) return matched;
    return spine.find((item) => item.href && normalizeEpubPath(item.href) === candidate);
  }, undefined);

  if (!section && normalizedHrefPath) {
    const strippedHrefPath = normalizedHrefPath.replace(/^(?:\.\.\/)+/, '');
    section = spine.find((item) => {
      if (!item.href) return false;
      const normalizedItemHref = normalizeEpubPath(item.href);
      return normalizedItemHref === strippedHrefPath ||
        normalizedItemHref.endsWith(`/${strippedHrefPath}`) ||
        strippedHrefPath.endsWith(`/${normalizedItemHref}`);
    });
  }

  if (!section && !hrefPath && fragment) {
    if (navigationPath) {
      const normalizedNav = normalizeEpubPath(navigationPath);
      section = spine.find((item) => item.href && normalizeEpubPath(item.href) === normalizedNav);
    }
    if (!section && spine.length === 1) {
      section = spine[0];
    }
  }

  if (section?.href) return `${section.href}${fragment ? `#${fragment}` : ''}`;

  console.warn('[Reader] Không tìm thấy chương EPUB trong spine:', { href, hrefPath });
  return href;
}

function flattenEpubToc(
  items: NavItem[],
  navigationPath: string,
  spine: Array<{ href?: string }>,
  depth = 0,
): ReaderContentsItem[] {
  return items.flatMap((item) => [
    {
      label: item.label.replace(/\s+/g, ' ').trim() || item.label,
      locator: resolveEpubTocTarget(item.href, navigationPath, spine),
      depth,
    },
    ...flattenEpubToc(item.subitems || [], navigationPath, spine, depth + 1),
  ]);
}

interface TextPoint {
  node: Text;
  offset: number;
}

interface IndexedDocumentText {
  text: string;
  points: Array<TextPoint | null>;
}

const READER_BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION',
  'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'LI', 'MAIN',
  'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TD', 'TH', 'TR', 'UL',
]);
const READER_IGNORED_TAGS = new Set([
  'AUDIO', 'BUTTON', 'CANVAS', 'HEAD', 'NAV', 'NOSCRIPT', 'SCRIPT', 'STYLE', 'SVG', 'VIDEO',
]);

function indexDocumentText(document: Document): IndexedDocumentText {
  let rawText = '';
  const rawPoints: Array<TextPoint | null> = [];
  const appendBoundary = () => {
    if (rawText && !/\s$/.test(rawText)) {
      rawText += '\n';
      rawPoints.push(null);
    }
  };
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      for (let offset = 0; offset < textNode.data.length; offset += 1) {
        rawText += textNode.data[offset];
        rawPoints.push({ node: textNode, offset });
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    const tagName = element.tagName.toUpperCase();
    if (
      READER_IGNORED_TAGS.has(tagName) ||
      element.hasAttribute('hidden') ||
      element.getAttribute('aria-hidden') === 'true'
    ) return;
    if (tagName === 'BR') {
      appendBoundary();
      return;
    }
    const isBlock = READER_BLOCK_TAGS.has(tagName);
    if (isBlock) appendBoundary();
    for (const child of Array.from(element.childNodes)) visit(child);
    if (isBlock) appendBoundary();
  };
  const root = document.body || document.querySelector('body') || document.documentElement;
  if (root) visit(root);

  let text = '';
  const points: Array<TextPoint | null> = [];
  let pendingWhitespace: TextPoint | null = null;
  for (let index = 0; index < rawText.length; index += 1) {
    const character = rawText[index];
    if (/\s/.test(character)) {
      if (text && !pendingWhitespace) pendingWhitespace = rawPoints[index];
      continue;
    }
    if (pendingWhitespace) {
      text += ' ';
      points.push(pendingWhitespace);
      pendingWhitespace = null;
    }
    text += character;
    points.push(rawPoints[index]);
  }
  return { text, points };
}

interface EpubInternalView {
  displayed?: boolean;
  element: HTMLElement;
  section?: { index: number; href?: string };
  contents?: {
    document?: Document;
    cfiFromRange?: (range: Range) => string;
    range?: (cfi: string) => Range | null;
  };
  expand?: () => void;
  width?: () => number;
}

interface EpubInternalManager {
  container?: HTMLElement;
  isPaginated?: boolean;
  settings?: { axis?: string };
  ignore?: boolean;
  scrollTop?: number;
  scrollLeft?: number;
  trimTimeout?: number;
  fill?: () => Promise<void>;
  visible?: () => EpubInternalView[];
  views?: {
    find?: (section: unknown) => EpubInternalView | undefined;
    displayed?: () => EpubInternalView[];
    all?: () => EpubInternalView[];
  };
  moveTo?: (offset: { left: number; top: number }, width: number) => void;
}

function nextAnimationFrameOrTick(): Promise<void> {
  if (typeof document !== 'undefined' && document.hidden) {
    return new Promise((resolve) => {
      window.setTimeout(resolve, 16);
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const fallbackTimer = window.setTimeout(finish, 40);
    window.requestAnimationFrame(() => {
      window.clearTimeout(fallbackTimer);
      finish();
    });
  });
}

function getViewTopInContainer(container: HTMLElement, view: EpubInternalView): number {
  const containerRect = container.getBoundingClientRect();
  const viewRect = view.element.getBoundingClientRect();
  if (containerRect.height > 0 && viewRect.height > 0) {
    return container.scrollTop + (viewRect.top - containerRect.top);
  }
  return view.element.offsetTop;
}

function escapeCssSelectorValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

class EpubReaderEngine implements BookReaderEngine {
  private book: Book | null = null;
  private rendition: Rendition | null = null;
  private contents: ReaderContentsItem[] = [];
  private fontSize = 18;
  private theme: ReaderTheme = 'light';
  private destroyed = false;
  private spineCount = 0;
  private spineItems: Array<{ href?: string; index?: number }> = [];
  private navigationGeneration = 0;
  private latestStartLocation: { cfi: string; index: number } | null = null;
  private readonly renderedWaiters = new Map<number, Array<() => void>>();
  private readonly contentClickListeners = new Map<Document, (event: MouseEvent) => void>();
  private readonly contentSectionIndexes = new Map<Document, number>();
  private readonly contentRanges = new Map<number, {
    document: Document;
    cfiFromRange: (range: Range) => string;
  }>();

  constructor(
    private readonly container: HTMLElement,
    private readonly onLocationChange: (location: ReaderLocation) => void,
    private readonly onTapNavigation: (action: ReaderTapAction) => void,
  ) {}

  async open(source: ArrayBuffer, savedLocator: string | null): Promise<void> {
    const book = ePub(source);
    this.book = book;
    await book.ready;
    if (this.destroyed) return;
    const [metadata, navigation] = await Promise.all([
      book.loaded.metadata,
      book.loaded.navigation,
    ]);
    if (this.destroyed) return;
    const spineItems: Array<{ href?: string; index?: number }> = [];
    book.spine.each((item: { href?: string; index?: number }) => spineItems.push(item));
    this.spineItems = spineItems;
    this.spineCount = spineItems.length;
    this.contents = flattenEpubToc(
      navigation.toc,
      book.packaging.navPath || book.packaging.ncxPath,
      spineItems,
    );
    const isFixedLayout = metadata.layout === 'pre-paginated';

    const rendition = book.renderTo(this.container, {
      width: '100%',
      height: '100%',
      manager: isFixedLayout ? 'default' : 'continuous',
      flow: isFixedLayout ? 'paginated' : 'scrolled-continuous',
      spread: 'none',
    });
    this.rendition = rendition;
    this.applyFontSize();
    rendition.on('relocated', (location: {
      start: {
        cfi: string;
        index: number;
        percentage?: number;
        displayed: { page: number; total: number };
      };
    }) => {
      this.latestStartLocation = {
        cfi: location.start.cfi,
        index: location.start.index,
      };
      const sectionCount = Math.max(this.spineCount, 1);
      const pageProgress = location.start.displayed.total > 0
        ? (location.start.displayed.page - 1) / location.start.displayed.total
        : 0;
      const progress = typeof location.start.percentage === 'number' &&
        Number.isFinite(location.start.percentage)
        ? location.start.percentage
        : (location.start.index + pageProgress) / sectionCount;
      this.onLocationChange({ locator: location.start.cfi, progress });
    });
    rendition.on('rendered', (section: unknown, view: { contents?: { document?: Document } }) => {
      const sectionIndex = section && typeof section === 'object' &&
        typeof (section as { index?: unknown }).index === 'number'
        ? (section as { index: number }).index
        : -1;
      const contentDocument = view.contents?.document;
      if (contentDocument && !this.contentClickListeners.has(contentDocument)) {
        this.contentSectionIndexes.set(contentDocument, sectionIndex);
        const cfiFromRange = view.contents && 'cfiFromRange' in view.contents
          ? (view.contents as { cfiFromRange?: (range: Range) => string }).cfiFromRange
          : undefined;
        if (sectionIndex >= 0 && cfiFromRange) {
          this.contentRanges.set(sectionIndex, {
            document: contentDocument,
            cfiFromRange: (range) => cfiFromRange.call(view.contents, range),
          });
        }
        this.applyThemeToDocument(contentDocument);
        const handleClick = (event: MouseEvent) => {
          const action = getReaderTapAction(contentDocument, event);
          if (action) this.onTapNavigation(action);
        };
        contentDocument.addEventListener('click', handleClick);
        this.contentClickListeners.set(contentDocument, handleClick);
      }
      if (sectionIndex >= 0) {
        const waiters = this.renderedWaiters.get(sectionIndex);
        if (waiters) {
          this.renderedWaiters.delete(sectionIndex);
          for (const resolve of waiters) resolve();
        }
      }
    });
    await rendition.display(savedLocator || undefined);
    if (this.destroyed) return;

    void book.locations.generate(1200)
      .then(() => {
        if (!this.destroyed) void rendition.reportLocation();
      })
      .catch((error: unknown) => {
        console.warn('[Reader] Không thể tạo chỉ mục tiến độ EPUB:', error);
      });
  }

  destroy(): void {
    this.destroyed = true;
    this.navigationGeneration += 1;
    for (const waiters of this.renderedWaiters.values()) {
      for (const resolve of waiters) resolve();
    }
    this.renderedWaiters.clear();
    for (const [contentDocument, listener] of this.contentClickListeners) {
      contentDocument.removeEventListener('click', listener);
    }
    this.contentClickListeners.clear();
    this.contentSectionIndexes.clear();
    this.contentRanges.clear();
    this.rendition?.destroy();
    this.book?.destroy();
    this.rendition = null;
    this.book = null;
    this.container.replaceChildren();
  }

  async next(): Promise<void> {
    this.navigationGeneration += 1;
    await this.rendition?.next();
  }

  async previous(): Promise<void> {
    this.navigationGeneration += 1;
    await this.rendition?.prev();
  }

  resize(): void {
    if (!this.rendition) return;
    const style = window.getComputedStyle(this.container);
    const horizontalPadding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const verticalPadding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    this.rendition.resize(
      Math.max(1, this.container.clientWidth - horizontalPadding),
      Math.max(1, this.container.clientHeight - verticalPadding),
    );
  }

  async goTo(locator: string): Promise<void> {
    const rendition = this.rendition;
    const book = this.book;
    if (!rendition || !book || this.destroyed) return;
    const trimmed = locator.trim();
    if (!trimmed) return;

    const generation = ++this.navigationGeneration;
    const isCfi = /^epubcfi\(/i.test(trimmed);
    let fragment = '';
    let targetSection: ReturnType<Book['spine']['get']> = null;

    if (isCfi) {
      targetSection = book.spine.get(trimmed);
    } else {
      const hashIndex = trimmed.indexOf('#');
      const pathPart = hashIndex < 0 ? trimmed : trimmed.slice(0, hashIndex);
      const rawFragment = hashIndex < 0 ? '' : trimmed.slice(hashIndex + 1);
      if (rawFragment) {
        try {
          fragment = decodeURIComponent(rawFragment);
        } catch {
          fragment = rawFragment;
        }
      }
      targetSection = this.findSpineSection(pathPart);
    }

    if (!targetSection) {
      await rendition.display(trimmed);
      return;
    }

    const manager = this.getViewManager();
    const isScrolledVertical = Boolean(
      manager &&
      !manager.isPaginated &&
      manager.settings?.axis !== 'horizontal',
    );
    const existingView = manager?.views?.find?.(targetSection);

    if (isScrolledVertical && existingView?.displayed && existingView.contents?.document) {
      await this.scrollViewToTarget(
        existingView,
        isCfi ? trimmed : '',
        fragment,
        generation,
      );
      return;
    }

    // Pass numeric section.index instead of href#fragment for non-CFI scrolled views
    // so epub.js spine.get() never trips on section index 0 falsiness or URI encoding,
    // and reset manager scrollTop before clear/fill so ContinuousViewManager never uses
    // the previous chapter's scroll offset while assembling surrounding views.
    if (manager) {
      if (typeof manager.trimTimeout === 'number') {
        window.clearTimeout(manager.trimTimeout);
      }
      manager.ignore = true;
      manager.scrollTop = 0;
      manager.scrollLeft = 0;
      if (manager.container) {
        manager.container.scrollTop = 0;
        manager.container.scrollLeft = 0;
      }
    }

    const displayArg = isScrolledVertical
      ? (isCfi ? trimmed : targetSection.index)
      : (isCfi
          ? trimmed
          : fragment && targetSection.index > 0
            ? `${targetSection.href}#${fragment}`
            : targetSection.index);

    await rendition.display(displayArg as unknown as string);
    if (this.destroyed || generation !== this.navigationGeneration) return;

    if (isScrolledVertical) {
      await this.waitForViewRendered(targetSection.index, generation);
      if (this.destroyed || generation !== this.navigationGeneration) return;
      const renderedView = this.getViewManager()?.views?.find?.(targetSection);
      if (renderedView) {
        await this.scrollViewToTarget(
          renderedView,
          isCfi ? trimmed : '',
          fragment,
          generation,
        );
      }
    } else if (fragment && targetSection.index === 0) {
      await this.waitForViewRendered(targetSection.index, generation);
      if (this.destroyed || generation !== this.navigationGeneration) return;
      const renderedView = this.getViewManager()?.views?.find?.(targetSection);
      const doc = renderedView?.contents?.document;
      if (renderedView && doc && manager?.moveTo) {
        const offset = this.findTargetOffsetInDocument(doc, '', fragment, renderedView.contents);
        manager.moveTo(offset, renderedView.width?.() || 0);
        await rendition.reportLocation();
      }
    }
  }

  async syncTtsPosition(locator: string): Promise<void> {
    if (this.destroyed || !this.rendition || !this.book) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const trimmed = locator.trim();
    if (!trimmed) return;

    const targetSection = this.book.spine.get(trimmed);
    if (!targetSection) return;

    const manager = this.getViewManager();
    const isScrolledVertical = Boolean(
      manager &&
      !manager.isPaginated &&
      manager.settings?.axis !== 'horizontal',
    );
    const view = manager?.views?.find?.(targetSection);
    const container = manager?.container;
    const doc = view?.contents?.document;

    if (!isScrolledVertical || !view?.displayed || !doc || !container) {
      await this.goTo(trimmed);
      return;
    }

    const offset = this.findTargetOffsetInDocument(doc, trimmed, '', view.contents);
    const targetY = Math.round(getViewTopInContainer(container, view) + offset.top);
    const viewTop = container.scrollTop;
    const viewHeight = Math.max(container.clientHeight, 1);

    if (targetY >= viewTop + 8 && targetY <= viewTop + viewHeight * 0.72) {
      return;
    }

    const nextTop = Math.max(0, Math.round(targetY - viewHeight * 0.14));
    const maxScroll = Math.max(0, container.scrollHeight - viewHeight);
    const clampedTop = maxScroll > 0 ? Math.min(nextTop, maxScroll) : nextTop;
    if (Math.abs(clampedTop - viewTop) < 12) return;

    manager.ignore = true;
    container.scrollTo({ top: clampedTop, behavior: 'smooth' });
    manager.scrollTop = clampedTop;
    void manager.fill?.();
    void this.rendition.reportLocation();
  }

  async goToProgress(progress: number): Promise<void> {
    const book = this.book;
    if (!book || !this.rendition) return;
    const normalized = Math.min(1, Math.max(0, progress));
    if (book.locations.length() > 0) {
      const locator = book.locations.cfiFromPercentage(normalized);
      if (locator) {
        await this.goTo(locator);
        return;
      }
    }
    const sectionIndex = Math.min(
      this.spineCount - 1,
      Math.floor(normalized * this.spineCount),
    );
    const section = book.spine.get(sectionIndex);
    if (section?.href) await this.goTo(section.href);
  }

  setFontSize(size: number): void {
    this.fontSize = size;
    this.applyFontSize();
  }

  setTheme(theme: ReaderTheme): void {
    this.theme = theme;
    for (const contentDocument of this.contentClickListeners.keys()) {
      this.applyThemeToDocument(contentDocument);
    }
  }

  async getCurrentText(): Promise<string> {
    const unit = await this.getCurrentTextUnit();
    return unit?.text.slice(unit.startOffset) || '';
  }

  async getCurrentTextUnit(): Promise<ReaderTextUnit | null> {
    const rendition = this.rendition;
    const book = this.book;
    if (!rendition || !book) return null;

    const rawLocation = await Promise.resolve(
      rendition.currentLocation() as unknown as {
        start?: { cfi?: string; index?: number };
        cfi?: string;
        index?: number;
      } | undefined,
    );
    const renditionLocation = (
      rendition as unknown as { location?: { start?: { cfi?: string; index?: number } } }
    ).location?.start;
    const fallbackStart = renditionLocation || this.latestStartLocation;

    let startCfi = rawLocation?.start?.cfi || rawLocation?.cfi || fallbackStart?.cfi || '';
    let startIndex = typeof rawLocation?.start?.index === 'number'
      ? rawLocation.start.index
      : typeof rawLocation?.index === 'number'
        ? rawLocation.index
        : typeof fallbackStart?.index === 'number'
          ? fallbackStart.index
          : -1;

    if (startIndex < 0 || !startCfi) {
      const manager = this.getViewManager();
      const visibleView = manager?.visible?.()?.[0] || manager?.views?.displayed?.()?.[0];
      if (visibleView?.section) {
        if (startIndex < 0) startIndex = visibleView.section.index;
        if (!startCfi && visibleView.contents?.document) {
          const doc = visibleView.contents.document;
          const root = doc.body || doc.querySelector('body') || doc.documentElement;
          const section = book.spine.get(visibleView.section.index);
          if (root && section) {
            const initialRange = doc.createRange();
            initialRange.selectNodeContents(root);
            initialRange.collapse(true);
            startCfi = section.cfiFromRange(initialRange);
          }
        }
      }
    }

    if (startIndex < 0) return null;

    for (let candidateIndex = startIndex; candidateIndex < this.spineCount; candidateIndex += 1) {
      const section = book.spine.get(candidateIndex);
      if (!section) continue;

      const isInitialSection = candidateIndex === startIndex && Boolean(startCfi);
      let range: Range | null = null;
      let doc: Document | null = null;

      if (isInitialSection) {
        try {
          range = rendition.getRange(startCfi) || null;
        } catch {
          range = null;
        }
        if (!range) {
          const activeView = this.getViewManager()?.views?.find?.(section);
          if (activeView?.contents?.range) {
            try {
              range = activeView.contents.range(startCfi) || null;
            } catch {
              range = null;
            }
          }
        }
        if (!range) {
          try {
            range = (await book.getRange(startCfi)) || null;
          } catch (error) {
            console.warn('[Reader] Không thể lấy Range từ CFI; dùng vị trí đầu chương.', {
              index: candidateIndex,
              cfi: startCfi,
              error,
            });
          }
        }
        doc = range?.startContainer?.ownerDocument || null;
      }

      if (!doc) {
        const rendered = this.contentRanges.get(candidateIndex);
        if (rendered?.document) {
          doc = rendered.document;
        } else {
          const loaded = await section.load(book.load.bind(book)) as unknown;
          doc = this.resolveSectionDocument(section, loaded);
        }
      }

      if (!doc) continue;
      const root = doc.body || doc.querySelector('body') || doc.documentElement;
      if (!root) continue;

      if (!range) {
        range = doc.createRange();
        range.selectNodeContents(root);
        range.collapse(true);
      }

      const activeContents = this.contentRanges.get(candidateIndex);
      const cfiFromRange = activeContents?.document === doc
        ? activeContents.cfiFromRange
        : (textRange: Range) => section.cfiFromRange(textRange);
      const fallbackLocator = isInitialSection ? startCfi : section.cfiFromRange(range);

      const unit = this.createTextUnit(
        candidateIndex,
        doc,
        cfiFromRange,
        range,
        fallbackLocator,
        isInitialSection ? undefined : 0,
      );
      if (unit.text.slice(unit.startOffset).trim().length > 0) {
        return unit;
      }
    }

    return null;
  }

  async getAdjacentTextUnit(
    sourceId: string,
    direction: -1 | 1,
  ): Promise<ReaderTextUnit | null> {
    const book = this.book;
    if (!book) return null;
    const prefix = 'epub:';
    const currentIndex = sourceId.startsWith(prefix)
      ? Number(sourceId.slice(prefix.length))
      : Number.NaN;
    if (!Number.isInteger(currentIndex)) return null;

    for (
      let candidateIndex = currentIndex + direction;
      candidateIndex >= 0 && candidateIndex < this.spineCount;
      candidateIndex += direction
    ) {
      const section = book.spine.get(candidateIndex);
      if (!section) continue;

      const rendered = this.contentRanges.get(candidateIndex);
      let doc: Document | null = rendered?.document || null;
      if (!doc) {
        const loaded = await section.load(book.load.bind(book)) as unknown;
        doc = this.resolveSectionDocument(section, loaded);
      }
      if (!doc) continue;

      const root = doc.body || doc.querySelector('body') || doc.documentElement;
      if (!root) continue;

      const range = doc.createRange();
      range.selectNodeContents(root);
      range.collapse(true);
      const cfiFromRange = rendered?.document === doc
        ? rendered.cfiFromRange
        : (textRange: Range) => section.cfiFromRange(textRange);
      const locator = cfiFromRange(range);
      const unit = this.createTextUnit(
        candidateIndex,
        doc,
        cfiFromRange,
        range,
        locator,
        0,
      );
      if (unit.text.trim().length > 0) {
        return unit;
      }
    }

    return null;
  }

  getContents(): ReaderContentsItem[] {
    return this.contents;
  }

  private getViewManager(): EpubInternalManager | undefined {
    return (this.rendition as unknown as { manager?: EpubInternalManager } | null)?.manager;
  }

  private resolveSectionDocument(
    section: { document?: Document },
    loaded: unknown,
  ): Document | null {
    if (section.document) return section.document;
    if (loaded && typeof loaded === 'object') {
      if ('createRange' in loaded) return loaded as Document;
      if ('ownerDocument' in loaded && (loaded as Element).ownerDocument) {
        return (loaded as Element).ownerDocument;
      }
    }
    return null;
  }

  private findSpineSection(pathPart: string): ReturnType<Book['spine']['get']> {
    const book = this.book;
    if (!book) return null;

    const normalizedTarget = normalizeEpubPath(pathPart);
    if (normalizedTarget) {
      const matched = this.spineItems.find(
        (item) => item.href && normalizeEpubPath(item.href) === normalizedTarget,
      );
      if (typeof matched?.index === 'number') {
        return book.spine.get(matched.index);
      }
    }

    if (pathPart) {
      const direct = book.spine.get(pathPart);
      if (direct) return direct;
    }

    if (normalizedTarget) {
      const strippedTarget = normalizedTarget.replace(/^(?:\.\.\/)+/, '');
      const fallback = this.spineItems.find((item) => {
        if (!item.href) return false;
        const normalizedHref = normalizeEpubPath(item.href);
        return normalizedHref === strippedTarget ||
          normalizedHref.endsWith(`/${strippedTarget}`) ||
          strippedTarget.endsWith(`/${normalizedHref}`);
      });
      if (typeof fallback?.index === 'number') {
        return book.spine.get(fallback.index);
      }
    }

    return null;
  }

  private async waitForViewRendered(sectionIndex: number, generation: number): Promise<void> {
    if (!this.contentRanges.has(sectionIndex)) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const list = this.renderedWaiters.get(sectionIndex) || [];
        list.push(finish);
        this.renderedWaiters.set(sectionIndex, list);
        window.setTimeout(finish, 400);
      });
    }
    if (this.destroyed || generation !== this.navigationGeneration) return;
    await nextAnimationFrameOrTick();
    if (this.destroyed || generation !== this.navigationGeneration) return;
    await nextAnimationFrameOrTick();
  }

  private findTargetOffsetInDocument(
    doc: Document,
    cfi: string,
    fragment: string,
    viewContents?: EpubInternalView['contents'],
  ): { left: number; top: number } {
    const win = doc.defaultView;
    const baseScrollY = win?.scrollY || 0;
    const baseScrollX = win?.scrollX || 0;

    if (cfi && viewContents?.range) {
      try {
        const range = viewContents.range(cfi);
        if (range) {
          let rect: DOMRect | null = null;
          if (range.collapsed) {
            const container = range.startContainer;
            if (container.nodeType === Node.ELEMENT_NODE) {
              const el = container as Element;
              const child = el.childNodes[range.startOffset];
              if (child && child.nodeType === Node.ELEMENT_NODE) {
                rect = (child as Element).getBoundingClientRect();
              } else {
                rect = el.getBoundingClientRect();
              }
            } else if (container.nodeType === Node.TEXT_NODE) {
              const textNode = container as Text;
              const expanded = doc.createRange();
              if (range.startOffset + 1 <= textNode.length) {
                expanded.setStart(textNode, range.startOffset);
                expanded.setEnd(textNode, Math.min(textNode.length, range.startOffset + 2));
                rect = expanded.getBoundingClientRect();
              } else if (range.startOffset > 0) {
                expanded.setStart(textNode, Math.max(0, range.startOffset - 2));
                expanded.setEnd(textNode, range.startOffset);
                rect = expanded.getBoundingClientRect();
              } else if (textNode.parentElement) {
                rect = textNode.parentElement.getBoundingClientRect();
              }
            }
          } else {
            rect = range.getBoundingClientRect();
          }
          if (rect && (rect.height > 0 || rect.width > 0 || rect.top !== 0 || rect.left !== 0)) {
            return { left: rect.left + baseScrollX, top: rect.top + baseScrollY };
          }
        }
      } catch (error) {
        console.warn('[Reader] Không thể tính vị trí CFI trong tài liệu EPUB:', error);
      }
    }

    if (fragment) {
      const candidates = Array.from(new Set([
        fragment,
        (() => {
          try {
            return decodeURIComponent(fragment);
          } catch {
            return fragment;
          }
        })(),
        encodeURIComponent(fragment),
      ].filter(Boolean)));

      let targetEl: Element | null = null;
      for (const candidate of candidates) {
        targetEl = doc.getElementById(candidate);
        if (targetEl) break;
        const escaped = escapeCssSelectorValue(candidate);
        targetEl = doc.querySelector(`[id="${escaped}"], a[name="${escaped}"]`);
        if (targetEl) break;
      }

      if (targetEl) {
        let rect = targetEl.getBoundingClientRect();
        if (rect.height === 0 && rect.width === 0 && rect.top === 0) {
          try {
            const r = doc.createRange();
            r.selectNode(targetEl);
            const rangeRect = r.getBoundingClientRect();
            if (rangeRect.top !== 0 || rangeRect.height > 0) {
              rect = rangeRect;
            }
          } catch {
            // ignore
          }
          let probe: Element | null = targetEl;
          for (let step = 0; step < 5 && probe && rect.height === 0 && rect.top === 0; step += 1) {
            probe = probe.firstElementChild || probe.nextElementSibling || probe.parentElement;
            if (probe) rect = probe.getBoundingClientRect();
          }
        }
        return { left: rect.left + baseScrollX, top: rect.top + baseScrollY };
      }
    }

    return { left: 0, top: 0 };
  }

  private expandDisplayedViews(manager: EpubInternalManager): void {
    const displayed = manager.views?.all?.() || manager.views?.displayed?.() || [];
    for (const item of displayed) {
      if (item.displayed && item.contents?.document) {
        this.applyThemeToDocument(item.contents.document);
        item.expand?.();
      }
    }
  }

  private async scrollViewToTarget(
    view: EpubInternalView,
    cfi: string,
    fragment: string,
    generation: number,
  ): Promise<void> {
    const manager = this.getViewManager();
    const doc = view.contents?.document;
    const container = manager?.container;
    if (!manager || !doc || !container) return;

    let lastSignature = '';
    for (let pass = 0; pass < 6; pass += 1) {
      this.expandDisplayedViews(manager);
      await nextAnimationFrameOrTick();
      if (this.destroyed || generation !== this.navigationGeneration) return;
      const probeOffset = this.findTargetOffsetInDocument(doc, cfi, fragment, view.contents);
      const signature = `${Math.round(getViewTopInContainer(container, view))}:${Math.round(view.element.offsetHeight)}:${Math.round(probeOffset.top)}`;
      if (pass > 0 && signature === lastSignature) break;
      lastSignature = signature;
    }

    const computeTargetTop = () => {
      const currentOffset = this.findTargetOffsetInDocument(doc, cfi, fragment, view.contents);
      const margin = currentOffset.top > 12 ? 8 : 0;
      const rawTargetTop = Math.max(0, Math.round(getViewTopInContainer(container, view) + currentOffset.top - margin));
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      return maxScroll > 0 ? Math.min(rawTargetTop, maxScroll) : rawTargetTop;
    };

    const applyScroll = () => {
      const targetTop = computeTargetTop();
      manager.ignore = true;
      container.scrollTop = targetTop;
      manager.scrollTop = targetTop;
      return targetTop;
    };

    applyScroll();

    if (typeof manager.fill === 'function') {
      await manager.fill();
      if (this.destroyed || generation !== this.navigationGeneration) return;
      this.expandDisplayedViews(manager);
      await nextAnimationFrameOrTick();
      if (this.destroyed || generation !== this.navigationGeneration) return;
      const expectedTop = computeTargetTop();
      if (Math.abs(container.scrollTop - expectedTop) > 2) {
        applyScroll();
      } else {
        manager.scrollTop = container.scrollTop;
      }
    }

    await nextAnimationFrameOrTick();
    if (this.destroyed || generation !== this.navigationGeneration) return;
    applyScroll();
    await this.rendition?.reportLocation();

    // Guard against epub.js delayed trimTimeout (250ms) and late iframe layout/image expansions
    // on newly prepended neighbor chapters shifting scrollTop right after goTo() finishes.
    let userScrolledManually = false;
    const cancelPin = () => {
      userScrolledManually = true;
    };
    container.addEventListener('pointerdown', cancelPin, { once: true, passive: true });
    container.addEventListener('touchstart', cancelPin, { once: true, passive: true });
    container.addEventListener('wheel', cancelPin, { once: true, passive: true });

    const verifyLater = (delayMs: number, cleanupListeners: boolean) => {
      window.setTimeout(() => {
        if (cleanupListeners) {
          container.removeEventListener('pointerdown', cancelPin);
          container.removeEventListener('touchstart', cancelPin);
          container.removeEventListener('wheel', cancelPin);
        }
        if (
          userScrolledManually ||
          this.destroyed ||
          generation !== this.navigationGeneration ||
          !view.element.isConnected ||
          !view.contents?.document
        ) return;

        this.expandDisplayedViews(manager);
        const expectedTop = computeTargetTop();
        if (Math.abs(container.scrollTop - expectedTop) > 3) {
          applyScroll();
          void this.rendition?.reportLocation();
        }
      }, delayMs);
    };

    verifyLater(140, false);
    verifyLater(320, true);
  }

  private applyThemeToDocument(contentDocument: Document): void {
    const colors = this.theme === 'dark'
      ? { background: '#0f172a', color: '#e2e8f0' }
      : this.theme === 'sepia'
        ? { background: '#f4ecd8', color: '#433b2c' }
        : { background: '#ffffff', color: '#0f172a' };
    for (const element of [contentDocument.documentElement, contentDocument.body]) {
      if (!element) continue;
      element.style.setProperty('background-color', colors.background, 'important');
      element.style.setProperty('color', colors.color, 'important');
    }
    if (contentDocument.body) {
      contentDocument.body.style.setProperty('box-sizing', 'border-box', 'important');
      contentDocument.body.style.setProperty('width', '100%', 'important');
      contentDocument.body.style.setProperty('max-width', '48rem', 'important');
      contentDocument.body.style.setProperty('margin', '0 auto', 'important');
      contentDocument.body.style.setProperty(
        'padding',
        '0.9em clamp(1rem, 5vw, 1.5rem)',
        'important',
      );
    }
  }

  private applyFontSize(): void {
    this.rendition?.themes.fontSize(`${this.fontSize}px`);
  }

  private createTextUnit(
    sectionIndex: number,
    document: Document,
    cfiFromRange: (range: Range) => string,
    startRange: Range,
    fallbackLocator: string,
    forcedStartOffset?: number,
  ): ReaderTextUnit {
    const indexed = indexDocumentText(document);
    const startNode = startRange.startContainer.nodeType === Node.TEXT_NODE
      ? startRange.startContainer as Text
      : null;
    let startOffset = startNode
      ? indexed.points.findIndex((point) =>
          point?.node === startNode && point.offset >= startRange.startOffset)
      : -1;
    if (startOffset < 0) {
      startOffset = indexed.points.findIndex((point) => {
        if (!point) return false;
        try {
          return startRange.comparePoint(point.node, point.offset) >= 0;
        } catch {
          return false;
        }
      });
    }
    if (startOffset < 0) startOffset = 0;
    while (startOffset < indexed.points.length && !indexed.points[startOffset]) startOffset += 1;
    if (forcedStartOffset !== undefined) {
      startOffset = forcedStartOffset;
    } else if (startOffset > 0 && startOffset < indexed.text.length) {
      if (/\S/.test(indexed.text[startOffset]) && /\S/.test(indexed.text[startOffset - 1])) {
        let wordStart = startOffset;
        while (wordStart > 0 && startOffset - wordStart < 24 && /\S/.test(indexed.text[wordStart - 1])) {
          wordStart -= 1;
        }
        if (wordStart === 0 || /\s/.test(indexed.text[wordStart - 1])) {
          startOffset = wordStart;
        }
      }
    }
    const text = indexed.text;
    const sourceLocator = fallbackLocator;
    const sourceId = `epub:${sectionIndex}`;

    return {
      id: sourceId,
      locator: sourceLocator,
      text,
      startOffset,
      positionAtOffset: async (offset) => {
        const pointIndex = Math.min(indexed.points.length - 1, Math.max(0, offset));
        let point: TextPoint | null = indexed.points[pointIndex] || null;
        for (let index = pointIndex; !point && index < indexed.points.length; index += 1) {
          point = indexed.points[index] || null;
        }
        let locator = sourceLocator;
        if (point) {
          const range = document.createRange();
          range.setStart(point.node, point.offset);
          range.collapse(true);
          locator = cfiFromRange(range);
        }
        let progress = (sectionIndex + Math.min(1, offset / Math.max(1, text.length))) /
          Math.max(1, this.spineCount);
        try {
          if (this.book?.locations.length()) {
            const percentage = this.book.locations.percentageFromCfi(locator);
            if (Number.isFinite(percentage)) progress = percentage;
          }
        } catch (error) {
          console.warn('[Reader] Không thể tính tiến độ CFI cho TTS:', error);
        }
        return { locator, progress: Math.min(1, Math.max(0, progress)) };
      },
    };
  }
}
class PdfReaderEngine implements BookReaderEngine {
  private document: PDFDocumentProxy | null = null;
  private loadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;
  private renderTask: RenderTask | null = null;
  private currentPage = 1;
  private zoom = 1;
  private theme: ReaderTheme = 'light';
  private destroyed = false;
  private renderGeneration = 0;
  private contents: ReaderContentsItem[] = [];

  constructor(
    private readonly container: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly onLocationChange: (location: ReaderLocation) => void,
  ) {}

  async open(source: ArrayBuffer, savedLocator: string | null): Promise<void> {
    this.loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(source) });
    const document = await this.loadingTask.promise;
    if (this.destroyed) {
      await this.loadingTask.destroy();
      return;
    }
    this.document = document;
    const savedPage = Number(savedLocator);
    this.currentPage = Number.isFinite(savedPage)
      ? Math.min(this.document.numPages, Math.max(1, Math.floor(savedPage)))
      : 1;
    this.contents = await this.loadOutline(this.document);
    await this.renderPage();
  }

  destroy(): void {
    this.destroyed = true;
    this.renderGeneration += 1;
    this.renderTask?.cancel();
    this.renderTask = null;
    void this.loadingTask?.destroy();
    this.document = null;
    this.canvas.width = 0;
    this.canvas.height = 0;
  }

  async next(): Promise<void> {
    if (this.document && this.currentPage < this.document.numPages) {
      this.currentPage += 1;
      this.container.scrollTop = 0;
      await this.renderPage();
    }
  }

  async previous(): Promise<void> {
    if (this.currentPage > 1) {
      this.currentPage -= 1;
      this.container.scrollTop = 0;
      await this.renderPage();
    }
  }

  async goTo(locator: string): Promise<void> {
    const page = Number(locator);
    if (!this.document || !Number.isFinite(page)) return;
    this.currentPage = Math.min(this.document.numPages, Math.max(1, Math.floor(page)));
    this.container.scrollTop = 0;
    await this.renderPage();
  }

  async syncTtsPosition(locator: string, unitFraction = 0): Promise<void> {
    if (this.destroyed || !this.document) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const page = Number(locator);
    if (!Number.isFinite(page)) return;
    const targetPage = Math.min(this.document.numPages, Math.max(1, Math.floor(page)));
    if (targetPage !== this.currentPage) {
      await this.goTo(String(targetPage));
      return;
    }
    const scrollable = this.container.scrollHeight - this.container.clientHeight;
    if (scrollable > 24) {
      const clampedFraction = Math.min(1, Math.max(0, unitFraction));
      const desiredTop = Math.round(scrollable * clampedFraction);
      if (Math.abs(desiredTop - this.container.scrollTop) > this.container.clientHeight * 0.35) {
        this.container.scrollTo({ top: desiredTop, behavior: 'smooth' });
      }
    }
  }

  async goToProgress(progress: number): Promise<void> {
    if (!this.document) return;
    this.currentPage = Math.min(
      this.document.numPages,
      Math.max(1, Math.round(Math.min(1, Math.max(0, progress)) * (this.document.numPages - 1)) + 1),
    );
    this.container.scrollTop = 0;
    await this.renderPage();
  }

  setFontSize(zoom: number): void {
    this.zoom = Math.min(2.2, Math.max(0.7, zoom));
    void this.renderPage().catch((error: unknown) => {
      if (!this.destroyed) console.error('[Reader] Không thể phóng to trang PDF:', error);
    });
  }

  resize(): void {
    void this.renderPage().catch((error: unknown) => {
      if (!this.destroyed) console.error('[Reader] Không thể đổi kích thước trang PDF:', error);
    });
  }

  setTheme(theme: ReaderTheme): void {
    this.theme = theme;
    void this.renderPage().catch((error: unknown) => {
      if (!this.destroyed) console.error('[Reader] Không thể đổi nền trang PDF:', error);
    });
  }

  getContents(): ReaderContentsItem[] {
    return this.contents;
  }

  async getCurrentText(): Promise<string> {
    const unit = await this.getCurrentTextUnit();
    return unit?.text.slice(unit.startOffset) || '';
  }

  async getCurrentTextUnit(): Promise<ReaderTextUnit | null> {
    const document = this.document;
    if (!document) return null;
    return this.getPageTextUnit(this.currentPage);
  }

  async getAdjacentTextUnit(
    sourceId: string,
    direction: -1 | 1,
  ): Promise<ReaderTextUnit | null> {
    const page = Number(sourceId.replace(/^pdf:/, ''));
    if (!Number.isInteger(page)) return null;
    return this.getPageTextUnit(page + direction);
  }

  private async getPageTextUnit(pageNumber: number): Promise<ReaderTextUnit | null> {
    const document = this.document;
    if (!document || pageNumber < 1 || pageNumber > document.numPages) return null;
    const page = await document.getPage(pageNumber);
    const textContent = await page.getTextContent();
    const text = textContent.items
      .map((item) => {
        if (!('str' in item)) return '';
        return `${item.str}${item.hasEOL ? '\n' : ' '}`;
      })
      .join('')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\s+/g, ' ')
      .trim();
    const progress = (pageNumber - 1) / Math.max(1, document.numPages - 1);
    return {
      id: `pdf:${pageNumber}`,
      locator: String(pageNumber),
      text,
      startOffset: 0,
      positionAtOffset: async () => ({
        locator: String(pageNumber),
        progress,
        current: pageNumber,
        total: document.numPages,
      }),
    };
  }

  private async renderPage(): Promise<void> {
    const document = this.document;
    if (!document || this.destroyed) return;
    const generation = ++this.renderGeneration;
    this.renderTask?.cancel();
    const page: PDFPageProxy = await document.getPage(this.currentPage);
    if (generation !== this.renderGeneration || this.destroyed) return;

    const baseViewport = page.getViewport({ scale: 1 });
    const availableWidth = Math.max(240, this.container.clientWidth - 32);
    const fitScale = availableWidth / baseViewport.width;
    const deviceScale = Math.min(window.devicePixelRatio || 1, 2);
    const viewport = page.getViewport({ scale: fitScale * this.zoom * deviceScale });
    const context = this.canvas.getContext('2d');
    if (!context) throw new Error('Không thể khởi tạo vùng hiển thị PDF.');

    this.canvas.width = Math.ceil(viewport.width);
    this.canvas.height = Math.ceil(viewport.height);
    this.canvas.style.width = `${viewport.width / deviceScale}px`;
    this.canvas.style.height = `${viewport.height / deviceScale}px`;

    const background = this.theme === 'dark'
      ? '#0f172a'
      : this.theme === 'sepia'
        ? '#f4ecd8'
        : '#ffffff';
    const renderTask = page.render({
      canvas: this.canvas,
      canvasContext: context,
      viewport,
      background,
    });
    this.renderTask = renderTask;
    try {
      await renderTask.promise;
      if (generation !== this.renderGeneration || this.destroyed) return;
      this.onLocationChange({
        locator: String(this.currentPage),
        progress: (this.currentPage - 1) / Math.max(1, document.numPages - 1),
        current: this.currentPage,
        total: document.numPages,
      });
    } finally {
      if (this.renderTask === renderTask) this.renderTask = null;
    }
  }

  private async loadOutline(document: PDFDocumentProxy): Promise<ReaderContentsItem[]> {
    const outline = await document.getOutline();
    const contents: ReaderContentsItem[] = [];
    const visit = async (
      items: NonNullable<typeof outline>,
      depth: number,
    ): Promise<void> => {
      for (const item of items) {
        if (item.dest) {
          try {
            const destination = typeof item.dest === 'string'
              ? await document.getDestination(item.dest)
              : item.dest;
            const pageReference = destination?.[0];
            if (pageReference !== undefined && pageReference !== null) {
              const pageIndex = typeof pageReference === 'number'
                ? pageReference
                : await document.getPageIndex(pageReference);
              contents.push({
                label: item.title,
                locator: String(pageIndex + 1),
                depth,
              });
            }
          } catch (error) {
            console.warn('[Reader] Bỏ qua mục lục PDF không hợp lệ:', error);
          }
        }
        if (item.items?.length) await visit(item.items, depth + 1);
      }
    };
    if (outline) await visit(outline, 0);
    return contents;
  }
}
