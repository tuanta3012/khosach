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
  let targetPath = hrefPath;

  try {
    if (navigationPath) {
      const targetUrl = new URL(hrefPath, new URL(navigationPath, 'https://epub.local/'));
      if (targetUrl.origin !== 'https://epub.local') return href;
      targetPath = targetUrl.pathname;
    }
  } catch (error) {
    console.warn('[Reader] Không thể chuẩn hóa đường dẫn mục lục EPUB:', { href, error });
  }

  const normalizedTarget = normalizeEpubPath(targetPath);
  const section = spine.find(
    (item) => item.href && normalizeEpubPath(item.href) === normalizedTarget,
  );
  if (section?.href) return `${section.href}${fragment ? `#${fragment}` : ''}`;

  console.warn('[Reader] Không tìm thấy chương EPUB trong spine:', { href, targetPath });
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
      label: item.label,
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
  const root = document.body || document.documentElement;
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

class EpubReaderEngine implements BookReaderEngine {
  private book: Book | null = null;
  private rendition: Rendition | null = null;
  private contents: ReaderContentsItem[] = [];
  private fontSize = 18;
  private theme: ReaderTheme = 'light';
  private destroyed = false;
  private spineCount = 0;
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
    const spineItems: Array<{ href?: string }> = [];
    book.spine.each((item: { href?: string }) => spineItems.push(item));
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
      const contentDocument = view.contents?.document;
      if (!contentDocument || this.contentClickListeners.has(contentDocument)) return;
      const sectionIndex = section && typeof section === 'object' &&
        typeof (section as { index?: unknown }).index === 'number'
        ? (section as { index: number }).index
        : -1;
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
    await this.rendition?.next();
  }

  async previous(): Promise<void> {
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
    await this.rendition?.display(locator);
  }

  async goToProgress(progress: number): Promise<void> {
    const book = this.book;
    if (!book || !this.rendition) return;
    const normalized = Math.min(1, Math.max(0, progress));
    if (book.locations.length() > 0) {
      const locator = book.locations.cfiFromPercentage(normalized);
      if (locator) {
        await this.rendition.display(locator);
        return;
      }
    }
    const sectionIndex = Math.min(
      this.spineCount - 1,
      Math.floor(normalized * this.spineCount),
    );
    const section = book.spine.get(sectionIndex);
    if (section) await this.rendition.display(section.href);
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
    const location = await rendition.currentLocation();
    if (!location?.cfi) return null;
    const section = book.spine.get(location.index);
    if (!section) return null;
    const visibleRange = rendition.getRange(location.cfi);
    const range = visibleRange || await book.getRange(location.cfi);
    if (!visibleRange) {
      console.warn('[Reader] CFI không nằm trong view EPUB hiện tại; đã lấy Range trực tiếp từ sách.', {
        index: location.index,
        cfi: location.cfi,
      });
    }
    const document = range.startContainer.ownerDocument ||
      await section.load(book.load.bind(book));
    const contents = this.contentRanges.get(location.index);
    const cfiFromRange = contents?.document === document
      ? contents.cfiFromRange
      : (textRange: Range) => section.cfiFromRange(textRange);
    return this.createTextUnit(
      location.index,
      document,
      cfiFromRange,
      range,
      location.cfi,
    );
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
    const nextIndex = currentIndex + direction;
    if (nextIndex < 0 || nextIndex >= this.spineCount) return null;
    const section = book.spine.get(nextIndex);
    if (!section) return null;
    const document = await section.load(book.load.bind(book));
    const root = document.body || document.documentElement;
    if (!root) return null;
    const range = document.createRange();
    range.selectNodeContents(root);
    range.collapse(direction > 0);
    const locator = section.cfiFromRange(range);
    return this.createTextUnit(
      nextIndex,
      document,
      (textRange) => section.cfiFromRange(textRange),
      range,
      locator,
      0,
    );
  }

  getContents(): ReaderContentsItem[] {
    return this.contents;
  }

  private applyThemeToDocument(contentDocument: Document): void {
    const colors = this.theme === 'dark'
      ? { background: '#0f172a', color: '#e2e8f0' }
      : this.theme === 'sepia'
        ? { background: '#f4ecd8', color: '#433b2c' }
        : { background: '#ffffff', color: '#0f172a' };
    for (const element of [contentDocument.documentElement, contentDocument.body]) {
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
    if (forcedStartOffset !== undefined) startOffset = forcedStartOffset;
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
      await this.renderPage();
    }
  }

  async previous(): Promise<void> {
    if (this.currentPage > 1) {
      this.currentPage -= 1;
      await this.renderPage();
    }
  }

  async goTo(locator: string): Promise<void> {
    const page = Number(locator);
    if (!this.document || !Number.isFinite(page)) return;
    this.currentPage = Math.min(this.document.numPages, Math.max(1, Math.floor(page)));
    await this.renderPage();
  }

  async goToProgress(progress: number): Promise<void> {
    if (!this.document) return;
    this.currentPage = Math.min(
      this.document.numPages,
      Math.max(1, Math.round(Math.min(1, Math.max(0, progress)) * (this.document.numPages - 1)) + 1),
    );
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
            if (pageReference) {
              const pageIndex = await document.getPageIndex(pageReference);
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
