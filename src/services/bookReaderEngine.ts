import ePub, { type Book, type NavItem, type Rendition } from 'epubjs';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  pdfWorkerUrl,
  window.location.href
).toString();

export type ReaderFormat = 'epub' | 'pdf' | 'mobi' | 'azw3' | 'prc' | 'azw' | 'unsupported';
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
  getContents(): ReaderContentsItem[];
}

export function getReaderFormat(filePath: string): ReaderFormat {
  const extension = filePath.split('.').pop()?.toLowerCase();
  if (extension === 'epub' || extension === 'pdf' || extension === 'mobi' ||
      extension === 'azw3' || extension === 'prc' || extension === 'azw') {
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
  if (format === 'mobi' || format === 'azw3' || format === 'prc' || format === 'azw') {
    return new KindleReaderEngine(container, onLocationChange, onReaderTapAction);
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

function resolveEpubTocTarget(book: Book, href: string, navigationPath: string): string {
  const candidates: Array<{ path: string; suffix: string }> = [];
  if (navigationPath) {
    try {
      const navigationUrl = new URL(navigationPath, 'https://epub.local/');
      const resolvedUrl = new URL(href, navigationUrl);
      if (resolvedUrl.origin === 'https://epub.local') {
        candidates.push({
          path: resolvedUrl.pathname.replace(/^\/+/, ''),
          suffix: `${resolvedUrl.search}${resolvedUrl.hash}`,
        });
      }
    } catch (error) {
      console.warn('[Reader] Không thể chuẩn hóa đường dẫn mục lục EPUB:', { href, error });
    }
  }
  const suffixIndex = href.search(/[?#]/);
  candidates.push({
    path: suffixIndex < 0 ? href : href.slice(0, suffixIndex),
    suffix: suffixIndex < 0 ? '' : href.slice(suffixIndex),
  });

  for (const candidate of candidates) {
    try {
      const section = book.spine.get(candidate.path);
      if (section) return `${section.href}${candidate.suffix}`;
    } catch (error) {
      console.warn('[Reader] Bỏ qua đường dẫn mục lục EPUB không hợp lệ:', { href, error });
    }
  }
  return href;
}

function flattenEpubToc(
  items: NavItem[],
  book: Book,
  navigationPath: string,
  depth = 0,
): ReaderContentsItem[] {
  return items.flatMap((item) => [
    { label: item.label, locator: resolveEpubTocTarget(book, item.href, navigationPath), depth },
    ...flattenEpubToc(item.subitems || [], book, navigationPath, depth + 1),
  ]);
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
    const [metadata, navigation, spine] = await Promise.all([
      book.loaded.metadata,
      book.loaded.navigation,
      book.loaded.spine,
    ]);
    if (this.destroyed) return;
    this.spineCount = spine.length;
    this.contents = flattenEpubToc(
      navigation.toc,
      book,
      book.packaging.navPath || book.packaging.ncxPath,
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
    rendition.themes.register('reader-light', {
      body: {
        color: '#0f172a !important',
        background: '#ffffff !important',
        margin: '0 !important',
        padding: '0.9em 1em !important',
      },
    });
    rendition.themes.register('reader-sepia', {
      body: {
        color: '#433b2c !important',
        background: '#f4ecd8 !important',
        margin: '0 !important',
        padding: '0.9em 1em !important',
      },
    });
    rendition.themes.register('reader-dark', {
      body: {
        color: '#e2e8f0 !important',
        background: '#0f172a !important',
        margin: '0 !important',
        padding: '0.9em 1em !important',
      },
    });
    this.applyTheme();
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
    rendition.on('rendered', (_section: unknown, view: { contents?: { document?: Document } }) => {
      const contentDocument = view.contents?.document;
      if (!contentDocument || this.contentClickListeners.has(contentDocument)) return;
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
    this.rendition?.resize(this.container.clientWidth, this.container.clientHeight);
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
    this.applyTheme();
  }

  getContents(): ReaderContentsItem[] {
    return this.contents;
  }

  private applyTheme(): void {
    if (!this.rendition) return;
    this.rendition.themes.select(`reader-${this.theme}`);
  }

  private applyFontSize(): void {
    this.rendition?.themes.fontSize(`${this.fontSize}px`);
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

interface FoliateTocItem {
  label?: string;
  href?: string;
  subitems?: FoliateTocItem[];
}

interface FoliateLocationDetail {
  cfi?: string;
  fraction?: number;
  tocItem?: { label?: string };
}

interface FoliateViewElement extends HTMLElement {
  book?: { toc?: FoliateTocItem[] };
  open(book: Blob): Promise<void>;
  close(): void;
  next(): Promise<void>;
  prev(): Promise<void>;
  goTo(target: string): Promise<void>;
  goToFraction(fraction: number): Promise<void>;
  goToTextStart(): Promise<void>;
}

function flattenFoliateToc(
  items: FoliateTocItem[],
  depth = 0,
): ReaderContentsItem[] {
  return items.flatMap((item) => [
    ...(item.href ? [{
      label: item.label || 'Mục lục',
      locator: item.href,
      depth,
    }] : []),
    ...flattenFoliateToc(item.subitems || [], depth + 1),
  ]);
}

class KindleReaderEngine implements BookReaderEngine {
  private view: FoliateViewElement | null = null;
  private contents: ReaderContentsItem[] = [];
  private contentDocuments = new Set<Document>();
  private readonly contentClickListeners = new Map<Document, (event: MouseEvent) => void>();
  private readonly closedViews = new WeakSet<FoliateViewElement>();
  private fontSize = 18;
  private theme: ReaderTheme = 'light';
  private onLocationChange: (location: ReaderLocation) => void;
  private destroyed = false;
  private hasRelocated = false;
  private firstRelocationTimer: number | null = null;
  private firstRelocationListener: (() => void) | null = null;
  private rejectFirstRelocation: ((error: Error) => void) | null = null;

  constructor(
    private readonly container: HTMLElement,
    onLocationChange: (location: ReaderLocation) => void,
    private readonly onTapAction: (action: ReaderTapAction) => void,
  ) {
    this.onLocationChange = onLocationChange;
  }

  async open(source: ArrayBuffer, savedLocator: string | null): Promise<void> {
    this.destroyed = false;
    this.hasRelocated = false;
    await import('foliate-js/view.js');
    if (this.destroyed) return;
    const view = document.createElement('foliate-view') as FoliateViewElement;
    this.view = view;
    this.container.replaceChildren(view);

    view.addEventListener('load', (event) => {
      if (this.destroyed) return;
      const detail = (event as CustomEvent<{ doc: Document }>).detail;
      if (detail?.doc) {
        this.contentDocuments.add(detail.doc);
        this.applyContentSettings(detail.doc);
        if (!this.contentClickListeners.has(detail.doc)) {
          const handleClick = (clickEvent: MouseEvent) => {
            const action = getReaderTapAction(detail.doc, clickEvent);
            if (action) this.onTapAction(action);
          };
          detail.doc.addEventListener('click', handleClick);
          this.contentClickListeners.set(detail.doc, handleClick);
        }
      }
    });
    view.addEventListener('relocate', (event) => {
      this.hasRelocated = true;
      if (this.destroyed) {
        this.disposeView(view, true);
        return;
      }
      const detail = (event as CustomEvent<FoliateLocationDetail>).detail;
      const progress = Math.min(1, Math.max(0, detail.fraction || 0));
      const locator = detail.cfi || `fraction:${progress}`;
      this.onLocationChange({ locator, progress });
    });

    const firstRelocation = new Promise<void>((resolve, reject) => {
      const onFirstRelocation = () => {
        if (this.firstRelocationTimer !== null) {
          window.clearTimeout(this.firstRelocationTimer);
          this.firstRelocationTimer = null;
        }
        this.firstRelocationListener = null;
        this.rejectFirstRelocation = null;
        resolve();
      };
      this.firstRelocationListener = onFirstRelocation;
      this.rejectFirstRelocation = reject;
      view.addEventListener('relocate', onFirstRelocation, { once: true });
      this.firstRelocationTimer = window.setTimeout(() => {
        view.removeEventListener('relocate', onFirstRelocation);
        this.firstRelocationListener = null;
        this.rejectFirstRelocation = null;
        this.firstRelocationTimer = null;
        reject(new Error('Tệp ebook không phản hồi hoặc không đúng định dạng.'));
      }, 30000);
    });

    try {
      await Promise.all([
        view.open(new File([source], 'book.mobi')),
        firstRelocation,
      ]);
    } catch (error) {
      if (this.firstRelocationTimer !== null) {
        window.clearTimeout(this.firstRelocationTimer);
        this.firstRelocationTimer = null;
      }
      if (this.firstRelocationListener) {
        view.removeEventListener('relocate', this.firstRelocationListener);
        this.firstRelocationListener = null;
      }
      this.rejectFirstRelocation = null;
      throw error;
    }
    if (this.destroyed || this.view !== view) return;
    this.contents = flattenFoliateToc(view.book?.toc || []);
    this.setTheme(this.theme);
    this.setFontSize(this.fontSize);

    if (savedLocator) {
      try {
        if (savedLocator.startsWith('fraction:')) {
          await view.goToFraction(Number(savedLocator.slice('fraction:'.length)));
        } else {
          await view.goTo(savedLocator);
        }
      } catch (error) {
        console.warn('[Reader] Không thể khôi phục vị trí Kindle đã lưu:', error);
        await view.goToTextStart();
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.firstRelocationTimer !== null) {
      window.clearTimeout(this.firstRelocationTimer);
      this.firstRelocationTimer = null;
    }
    const view = this.view;
    if (view && this.firstRelocationListener) {
      view.removeEventListener('relocate', this.firstRelocationListener);
      this.firstRelocationListener = null;
    }
    this.rejectFirstRelocation?.(new Error('Đã đóng trình đọc trước khi ebook sẵn sàng.'));
    this.rejectFirstRelocation = null;
    if (view) this.disposeView(view, this.hasRelocated);
    this.view = null;
    for (const [contentDocument, listener] of this.contentClickListeners) {
      contentDocument.removeEventListener('click', listener);
    }
    this.contentClickListeners.clear();
    this.contentDocuments.clear();
    this.container.replaceChildren();
  }

  async next(): Promise<void> {
    await this.view?.next();
  }

  async previous(): Promise<void> {
    await this.view?.prev();
  }

  async goTo(locator: string): Promise<void> {
    await this.view?.goTo(locator);
  }

  async goToProgress(progress: number): Promise<void> {
    await this.view?.goToFraction(Math.min(1, Math.max(0, progress)));
  }

  setFontSize(size: number): void {
    this.fontSize = size;
    for (const contentDocument of this.contentDocuments) {
      this.applyContentSettings(contentDocument);
    }
  }

  setTheme(theme: ReaderTheme): void {
    this.theme = theme;
    this.view?.setAttribute('data-theme', theme);
    for (const contentDocument of this.contentDocuments) {
      this.applyContentSettings(contentDocument);
    }
  }

  getContents(): ReaderContentsItem[] {
    return this.contents;
  }

  private disposeView(view: FoliateViewElement, close: boolean): void {
    if (close && !this.closedViews.has(view)) {
      this.closedViews.add(view);
      try {
        view.close();
      } catch (error) {
        console.error('[Reader] Không thể đóng hoàn chỉnh bộ giải mã Kindle:', error);
      }
    }
    view.remove();
  }

  private applyContentSettings(contentDocument: Document): void {
    const colors = this.theme === 'dark'
      ? { background: '#0f172a', color: '#e2e8f0' }
      : this.theme === 'sepia'
        ? { background: '#f4ecd8', color: '#433b2c' }
        : { background: '#ffffff', color: '#0f172a' };
    for (const element of [contentDocument.documentElement, contentDocument.body]) {
      if (!element) continue;
      element.style.setProperty('background-color', colors.background, 'important');
      element.style.setProperty('color', colors.color, 'important');
      element.style.setProperty('font-size', `${this.fontSize}px`, 'important');
    }
  }
}
