import { log } from '../utils/logger';
import ePub, { type Book, type NavItem, type Rendition } from 'epubjs';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import {
  cleanPdfPagesWithMap,
  findEpubFootnoteCutoffElements,
  findInlineMainChapterStartOffset,
  isEpubBlockTag,
  isPdfFrontMatterStartLine,
  isPdfMetadataOrCopyrightPage,
  isPdfTocPage,
  normalizeForSpeechWithMap,
  selectPdfBodyPages,
  selectScannedPdfCachedFrontMatterPages,
  shouldIgnoreEpubElement,
} from './textSanitizer';
import {
  classifyEpubSpineItem,
  findEpubFirstMainSpineIndex,
  mergePartLabelIntoChapterText,
  normalizeEpubArchivePath,
  parseOpfXml,
  type EpubSpineEvaluationResult,
} from './epubContentExtractor';
import { findNormalizedExcerptMatchOffset } from './audioBookService';
import {
  READER_TAP_JITTER_THRESHOLD_PX,
  capturePdfPageViewportAlignment,
  classifyReaderTapSegment,
  computeEpubScrolledPageTurn,
  hasExceededDragThreshold,
  isInteractiveReaderTarget,
  resolvePdfPageScrollPosition,
  type PdfPageViewportAlignment,
} from '../utils/readerViewHelpers';
import {
  hasEpubViewVisibleRect,
  resolveResizeFallbackLocator,
  scheduleCompositorRepaintFrame,
  shouldRecoverAfterResize,
} from '../utils/epubViewportHelpers';
import { getPdfjsDocumentAssetOptions } from '../utils/pdfjsConfig';
import { isTrailingAppendixSection } from '../utils/bookSort';
import {
  computePdfBufferFingerprint,
  detectPdfPageNeedsOcr,
  extractRawTextFromPdfPage,
  ocrScannedPdfPageWithFallback,
  readPdfOcrCache,
  writePdfOcrCache,
  type PdfOcrCacheRecord,
} from './audioBookPdfExtractor';
import {
  collectPdfTextUnitPages,
  splitTrailingPartialParagraph,
  type PdfOcrBandMemoEntry,
  type TrailingParagraphCarry,
} from './pdfOcrHelpers';
import {
  readLocalPdfOcrCache,
  writeLocalPdfOcrCache,
} from './pdfOcrLocalCache';
import { defaultAudioBookStorage } from './audioBookStorage';
import {
  hydrateCopyrightPolicyState,
  planCopyrightAttempt,
  recordCopyrightOriginalSuccess,
  recordCopyrightRecitationBlocked,
  recordCopyrightRewriteSuccess,
  seedLegacyOcrFlagsIntoPolicy,
  updateCopyrightPolicyState,
} from './copyrightPolicy';
import { getEffectiveGeminiKeys } from './geminiService';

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
  resumeOffset?: number;
  locatorProgress?: number;
  isLastContentPage?: boolean;
}

export interface ReaderTextUnit {
  id: string;
  locator: string;
  text: string;
  startOffset: number;
  usesOcr?: boolean;
  jumpedFromFrontMatter?: boolean;
  pageSpans?: Array<{
    pageNumber: number;
    startOffset: number;
    endOffset: number;
  }>;
  positionAtOffset(offset: number): Promise<ReaderLocation>;
}

export interface ReaderAnchorPosition {
  spineIndex: number;
  href: string;
  locator: string;
  charOffset: number;
  textLength: number;
  visibleExcerpt?: string;
}

export interface ReaderPdfOcrContext {
  folderUri?: string;
  bookDir?: string;
  onStatus?: (message: string) => void;
}

export interface ReaderTextUnitOptions {
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
}

export interface ReaderZoomAnchor {
  pageNumber: number;
  ratioX: number;
  ratioY: number;
  viewportX: number;
  viewportY: number;
}

export interface BookOpenOptions {
  cachedLocations?: string | null;
  onLocationsGenerated?: (locationsJson: string) => void;
  pdfOcrContext?: ReaderPdfOcrContext;
  preserveSourceBuffer?: boolean;
  theme?: ReaderTheme;
  fontSize?: number;
}

export interface BookReaderEngine {
  open(source: ArrayBuffer, savedLocator: string | null, options?: BookOpenOptions): Promise<void>;
  destroy(): void;
  resize?(): void;
  refreshViewport?(): void;
  next(): Promise<void>;
  previous(): Promise<void>;
  goTo(locator: string, options?: { preserveAlignment?: boolean }): Promise<void>;
  goToProgress(progress: number): Promise<void>;
  syncTtsPosition?(locator: string, unitFraction?: number): Promise<void>;
  getCurrentAnchorPosition?(): Promise<ReaderAnchorPosition | null>;
  resolveSectionOffsetLocation?(
    spineIndex: number,
    charOffset: number,
    textHint?: string,
    chapterLengthHint?: number,
  ): Promise<ReaderLocation | null>;
  goToSectionOffset?(
    spineIndex: number,
    charOffset: number,
    smooth?: boolean,
    options?: {
      textHint?: string;
      chapterLengthHint?: number;
      onlyIfOutOfView?: boolean;
    },
  ): Promise<{ location: ReaderLocation; scrolled: boolean } | null>;
  setFontSize(size: number): void;
  setZoomAtPoint?(zoom: number, anchor?: ReaderZoomAnchor): void;
  getVisiblePageAnchor?(viewportX: number, viewportY: number): {
    pageNumber: number;
    ratioX: number;
    ratioY: number;
  } | null;
  setTheme(theme: ReaderTheme): void;
  getCurrentText(): Promise<string>;
  getCurrentTextUnit(options?: ReaderTextUnitOptions): Promise<ReaderTextUnit | null>;
  getAdjacentTextUnit(
    sourceId: string,
    direction: -1 | 1,
    options?: ReaderTextUnitOptions,
  ): Promise<ReaderTextUnit | null>;
  getSampleText?(): Promise<string>;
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
  onReaderTapAction: (action: ReaderTapAction, tapSource?: 'touch' | 'click') => void,
  onUserActivity?: (source?: 'gesture' | 'scroll' | 'touch') => void,
): BookReaderEngine {
  if (format === 'epub') {
    return new EpubReaderEngine(container, onLocationChange, onReaderTapAction, onUserActivity);
  }
  if (format === 'pdf') {
    return new PdfReaderEngine(container, canvas, onLocationChange);
  }
  throw new Error('Định dạng ebook này chưa được hỗ trợ.');
}

function hasNonCollapsedSelection(contentDocument: Document): boolean {
  try {
    const selection = contentDocument.defaultView?.getSelection?.() ?? contentDocument.getSelection?.();
    return Boolean(selection && !selection.isCollapsed && String(selection).trim().length > 0);
  } catch {
    return false;
  }
}

function getEpubViewportTapGeometry(
  contentDocument: Document,
  clientX: number,
  clientY: number,
): {
  outerPoint: { x: number; y: number };
  viewportLeft: number;
  viewportWidth: number;
  tapX: number;
} {
  const frameRect = contentDocument.defaultView?.frameElement?.getBoundingClientRect?.();
  const viewportWidth = Math.max(
    1,
    contentDocument.defaultView?.innerWidth ||
      contentDocument.documentElement?.clientWidth ||
      frameRect?.width ||
      1,
  );
  if (frameRect) {
    return {
      outerPoint: { x: frameRect.left + clientX, y: frameRect.top + clientY },
      viewportLeft: 0,
      viewportWidth,
      tapX: clientX,
    };
  }
  return {
    outerPoint: { x: clientX, y: clientY },
    viewportLeft: 0,
    viewportWidth,
    tapX: clientX,
  };
}

function getReaderTapAction(contentDocument: Document, event: MouseEvent): ReaderTapAction | null {
  if (event.defaultPrevented) return null;
  if (isInteractiveReaderTarget(event.target, contentDocument.defaultView)) return null;
  if (hasNonCollapsedSelection(contentDocument)) return null;
  const geom = getEpubViewportTapGeometry(contentDocument, event.clientX, event.clientY);
  return classifyReaderTapSegment(geom.tapX, geom.viewportLeft, geom.viewportWidth);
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
      log.warn('[Reader] Không thể giải mã fragment mục lục EPUB:', { href, error });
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
    log.warn('[Reader] Không thể chuẩn hóa đường dẫn mục lục EPUB:', { href, error });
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

    if (!section) {
      const pathWithoutExt = strippedHrefPath.replace(/\.[^/.]+$/, '');
      const baseName = pathWithoutExt.split('/').pop() || '';
      if (baseName) {
        const escapedBase = baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const splitPrefixRegex = new RegExp(`(^|/)${escapedBase}(?:_split|_part|\\.)[0-9a-z_-]*\\.[^/.]+$`, 'i');
        section = spine.find((item) => {
          if (!item.href) return false;
          const normalizedItemHref = normalizeEpubPath(item.href);
          return splitPrefixRegex.test(normalizedItemHref);
        });
      }
    }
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

  const isCoverOrFrontMatter = /(?:^|\/)(?:cvi|cover|titlepage|title_page|halftitle)[^/]*\.[^/.]+$/i.test(
    normalizedHrefPath || href,
  );
  if (isCoverOrFrontMatter && spine.length > 0 && spine[0]?.href) {
    log.debug('[Reader] Mục bìa/trang đầu EPUB không có trong spine, ánh xạ tới đầu sách:', {
      href,
      fallbackHref: spine[0].href,
    });
    return spine[0].href;
  }

  log.warn('[Reader] Không tìm thấy chương EPUB trong spine:', { href, hrefPath });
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

function indexDocumentText(document: Document | null | undefined, partLabelPrefix?: string | null): IndexedDocumentText {
  if (!document) {
    return { text: '', points: [] };
  }
  let rawText = '';
  const rawPoints: Array<TextPoint | null> = [];
  const root = document?.body || document?.querySelector?.('body') || document?.documentElement;
  const cutoffElements = root ? findEpubFootnoteCutoffElements(root) : new Set<Element>();

  const appendLineBreaks = (count: number) => {
    if (!rawText) return;
    let trailing = 0;
    for (let i = rawText.length - 1; i >= 0 && rawText[i] === '\n'; i -= 1) {
      trailing += 1;
    }
    for (let i = trailing; i < count; i += 1) {
      rawText += '\n';
      rawPoints.push(null);
    }
  };
  const visit = (node: Node, insidePre = false): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const data = textNode.data;
      if (insidePre) {
        for (let offset = 0; offset < data.length; offset += 1) {
          rawText += data[offset];
          rawPoints.push({ node: textNode, offset });
        }
        return;
      }
      // Trong HTML/XHTML inline, chuỗi khoảng trắng/xuống dòng của source code tương đương một dấu cách đơn
      let inSpaceRun = false;
      for (let offset = 0; offset < data.length; offset += 1) {
        const ch = data[offset];
        if (/[ \t\r\n\f\v]/.test(ch)) {
          if (!inSpaceRun) {
            if (rawText && !/[ \n]$/.test(rawText)) {
              rawText += ' ';
              rawPoints.push({ node: textNode, offset });
            }
            inSpaceRun = true;
          }
          continue;
        }
        inSpaceRun = false;
        rawText += ch;
        rawPoints.push({ node: textNode, offset });
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    if (shouldIgnoreEpubElement(element) || cutoffElements.has(element)) return;

    const tagName = element.tagName.toUpperCase();
    if (tagName === 'BR') {
      appendLineBreaks(1);
      return;
    }
    const isBlock = isEpubBlockTag(tagName);
    if (isBlock) appendLineBreaks(2);
    const nextPre = insidePre || tagName === 'PRE';
    for (const child of Array.from(element.childNodes)) visit(child, nextPre);
    if (isBlock) appendLineBreaks(2);
  };
  if (root) visit(root, false);

  const normalized = normalizeForSpeechWithMap(rawText, rawPoints);
  if (!partLabelPrefix || !normalized.text.trim()) {
    return normalized;
  }

  const mergedText = mergePartLabelIntoChapterText(partLabelPrefix, normalized.text);
  if (mergedText === normalized.text) {
    return normalized;
  }

  const insertLen = mergedText.length - normalized.text.length;
  if (insertLen > 0 && mergedText.endsWith(normalized.text)) {
    const anchor = normalized.points.find((point) => point !== null) ?? null;
    const prefixPoints = Array.from({ length: insertLen }, () => anchor);
    return {
      text: mergedText,
      points: [...prefixPoints, ...normalized.points],
    };
  }

  return normalized;
}

interface EpubInternalView {
  displayed?: boolean;
  element: HTMLElement;
  iframe?: HTMLIFrameElement;
  elementBounds?: { width: number; height: number };
  section?: { index: number; href?: string };
  contents?: {
    document?: Document;
    cfiFromRange?: (range: Range) => string;
    range?: (cfi: string) => Range | null;
    size?: (width?: number | null, height?: number | null) => void;
    __khosachPatchedSize?: boolean;
  };
  expand?: () => void;
  show?: () => void;
  locationOf?: (target: string) => { left: number; top: number };
  emit?: (event: string, ...args: unknown[]) => void;
  width?: () => number;
  __khosachPatchedView?: boolean;
}

interface EpubInternalManager {
  container?: HTMLElement;
  isPaginated?: boolean;
  settings?: { axis?: string; fullsize?: boolean };
  ignore?: boolean;
  scrollTop?: number;
  scrollLeft?: number;
  trimTimeout?: number;
  afterScrolled?: number;
  scrollTimeout?: number;
  _bounds?: unknown;
  _stageSize?: { width: number; height: number };
  viewSettings?: { width?: number; height?: number };
  layout?: { height?: number; width?: number; calculate?: (w: number, h: number, gap?: number) => void };
  mapping?: unknown;
  q?: { clear?: () => void };
  stage?: { size?: (width?: number, height?: number) => { width: number; height: number } };
  fill?: () => Promise<void>;
  update?: (offset?: number) => Promise<void> | void;
  visible?: () => EpubInternalView[];
  views?: {
    find?: (section: unknown) => EpubInternalView | undefined;
    displayed?: () => EpubInternalView[];
    all?: () => EpubInternalView[];
    first?: () => EpubInternalView | undefined;
  };
  createView?: (section: unknown, forceRight?: boolean) => EpubInternalView;
  erase?: (view: EpubInternalView, above?: unknown) => void;
  scrollTo?: (x: number, y: number, silent?: boolean) => void;
  scrollBy?: (x: number, y: number, silent?: boolean) => void;
  onScroll?: () => void;
  _onScroll?: () => void;
  counter?: (bounds: { widthDelta?: number; heightDelta?: number }) => void;
  resize?: (width?: number, height?: number, epubcfi?: string) => void;
  currentLocation?: () => unknown;
  scrolledLocation?: () => unknown;
  bounds?: () => unknown;
  moveTo?: (offset: { left: number; top: number }, width: number) => void;
  __patchedByKhoSach?: boolean;
  __khosachProgrammaticGuard?: { top: number; left: number; expiresAt: number; targetTop?: number } | null;
  __khosachSetProgrammaticScroll?: (top: number, left: number, durationMs?: number, targetTop?: number) => void;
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
  private theme: ReaderTheme = 'sepia';
  private destroyed = false;
  private spineCount = 0;
  private lastContentSpineIndex = 0;
  private lastContentSpineResolved = false;
  private spineItems: Array<{ href?: string; index?: number }> = [];
  private opfPath = '';
  private guideTypesByHref = new Map<string, string[]>();
  private landmarksByHref = new Map<string, string[]>();
  private tocLabelsByHref = new Map<string, string>();
  private readonly sectionEvaluations = new Map<number, EpubSpineEvaluationResult>();
  private navigationGeneration = 0;
  private navigatingSuppressionDepth = 0;
  private lastLayoutWidth = 0;
  private cancelActivePin: (() => void) | null = null;
  private maskedContainer: HTMLElement | null = null;
  private maskedContainerTimer: ReturnType<typeof setTimeout> | null = null;
  private initialLocator: string | null = null;
  private viewportRecoveryInFlight: Promise<void> | null = null;
  private latestStartLocation: {
    cfi: string;
    index: number;
    displayedPage: number;
    displayedTotal: number;
    endIndex: number;
    atEnd: boolean;
  } | null = null;
  private locationsGenerationTimer: ReturnType<typeof setTimeout> | null = null;
  private firstMainSpineIndex: number | null = null;
  private readonly appliedDocumentThemes = new WeakMap<Document, ReaderTheme>();
  private readonly indexedDocumentCache = new WeakMap<Document, {
    partLabel: string | null;
    indexed: IndexedDocumentText;
    validPointIndices: number[];
  }>();
  private lastTouchTapAt = 0;
  private readonly renderedWaiters = new Map<number, Array<() => void>>();
  private readonly contentClickListeners = new Map<Document, (event: MouseEvent) => void>();
  private readonly contentActivityCleanups = new Map<Document, () => void>();
  private readonly contentSectionIndexes = new Map<Document, number>();
  private readonly contentRanges = new Map<number, {
    document: Document;
    cfiFromRange: (range: Range) => string;
  }>();

  constructor(
    private readonly container: HTMLElement,
    private readonly onLocationChange: (location: ReaderLocation) => void,
    private readonly onTapNavigation: (action: ReaderTapAction, tapSource?: 'touch' | 'click') => void,
    private readonly onUserActivity?: (source?: 'gesture' | 'scroll' | 'touch') => void,
  ) {}

  private getGeneratedProgress(locator: string): number | null {
    const locations = this.book?.locations;
    if (!locations || locations.length() === 0) return null;
    const progress = locations.percentageFromCfi(locator);
    return Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : null;
  }

  async open(source: ArrayBuffer, savedLocator: string | null, options?: BookOpenOptions): Promise<void> {
    if (options?.theme) {
      this.theme = options.theme;
    }
    if (typeof options?.fontSize === 'number' && Number.isFinite(options.fontSize) && options.fontSize > 0) {
      this.fontSize = options.fontSize;
    }
    this.initialLocator = savedLocator?.trim() || null;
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
    this.lastContentSpineIndex = Math.max(0, spineItems.length - 1);
    this.lastContentSpineResolved = false;
    this.sectionEvaluations.clear();

    const containerPackagePath =
      (book.container as unknown as { packagePath?: string } | undefined)?.packagePath || '';
    this.opfPath = normalizeEpubArchivePath(containerPackagePath);
    const navOrNcxPath = book.packaging.navPath || book.packaging.ncxPath || '';

    this.contents = flattenEpubToc(
      navigation.toc,
      navOrNcxPath,
      spineItems,
    );

    this.tocLabelsByHref = new Map();
    for (const item of this.contents) {
      const locatorPath = item.locator.split(/[?#]/, 1)[0];
      if (!locatorPath || /^epubcfi\(/i.test(locatorPath)) continue;
      const normalized = this.resolveArchivePathForSection(locatorPath);
      if (normalized && item.label && !this.tocLabelsByHref.has(normalized)) {
        this.tocLabelsByHref.set(normalized, item.label);
      }
    }

    this.landmarksByHref = new Map();
    const landmarks = Array.isArray(navigation.landmarks) ? navigation.landmarks : [];
    const navBase = normalizeEpubArchivePath(book.packaging.navPath || this.opfPath, this.opfPath);
    for (const landmark of landmarks) {
      if (!landmark?.href || !landmark?.type) continue;
      const resolvedHref = normalizeEpubArchivePath(landmark.href, navBase);
      if (!resolvedHref) continue;
      const list = this.landmarksByHref.get(resolvedHref) || [];
      for (const token of landmark.type.toLowerCase().split(/\s+/).filter(Boolean)) {
        if (!list.includes(token)) list.push(token);
      }
      this.landmarksByHref.set(resolvedHref, list);
    }

    this.guideTypesByHref = new Map();
    if (book.archived && this.opfPath && typeof book.archive?.getText === 'function') {
      try {
        const opfXml = await Promise.resolve(book.archive.getText(`/${this.opfPath}`));
        if (typeof opfXml === 'string' && opfXml.trim()) {
          const parsedOpf = parseOpfXml(opfXml, this.opfPath);
          this.guideTypesByHref = parsedOpf.guideTypesByHref;
        }
      } catch (error) {
        log.warn('[Reader] Không thể đọc thẻ <guide> từ OPF:', error);
      }
    }
    const isFixedLayout = metadata.layout === 'pre-paginated';

    const containerStyle = window.getComputedStyle(this.container);
    const horizontalPadding = parseFloat(containerStyle.paddingLeft) + parseFloat(containerStyle.paddingRight);
    this.lastLayoutWidth = Math.max(1, this.container.clientWidth - horizontalPadding);

    if (this.container && !(this.container as any).__khosachRemoveChildPatched) {
      const origRemoveChild = this.container.removeChild.bind(this.container);
      this.container.removeChild = function <T extends Node>(child: T): T {
        try {
          if (child && child.parentNode === this) {
            return origRemoveChild(child);
          }
        } catch {
          // Bỏ qua lỗi DOM NotFoundError khi node đã được gỡ hoặc dọn dẹp trước đó
        }
        return child;
      };
      (this.container as any).__khosachRemoveChildPatched = true;
    }

    const rendition = book.renderTo(this.container, {
      width: '100%',
      height: '100%',
      manager: isFixedLayout ? 'default' : 'continuous',
      flow: isFixedLayout ? 'paginated' : 'scrolled-continuous',
      spread: 'none',
      ...(!isFixedLayout
        ? { offset: Math.max(900, Math.round((this.container.clientHeight || 800) * 1.15)) }
        : {}),
    });
    this.rendition = rendition;
    const attachedPromise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      rendition.on('attached', () => {
        this.patchContinuousManager();
        finish();
      });
      const maybeStarted = (rendition as unknown as { started?: Promise<void> }).started;
      if (maybeStarted && typeof maybeStarted.then === 'function') {
        void maybeStarted.then(() => {
          this.patchContinuousManager();
          if (this.getViewManager()?.container) {
            finish();
          }
        });
      }
      window.setTimeout(finish, 400);
    });
    rendition.themes.default({
      body: {
        'box-sizing': 'border-box !important',
        width: '100% !important',
        'max-width': '48rem !important',
        margin: '0 auto !important',
        padding: '0.9em clamp(1rem, 5vw, 1.5rem) !important',
      },
    });
    this.applyFontSize();
    rendition.on('started', () => {
      this.patchContinuousManager();
    });
    rendition.on('resized', () => {
      window.requestAnimationFrame(() => {
        if (this.destroyed) return;
        const manager = this.getViewManager();
        const viewCount = manager?.views?.all?.()?.length ?? 0;
        const hasLocationStart = Boolean(
          (this.rendition as { location?: { start?: unknown } } | null)?.location?.start,
        );
        if (
          shouldRecoverAfterResize({
            viewCount,
            hasRenditionLocationStart: hasLocationStart,
            hasVisibleViewportView: this.hasVisibleViewportView(),
          })
        ) {
          void this.recoverViewportIfEmpty(
            resolveResizeFallbackLocator(
              undefined,
              this.latestStartLocation?.cfi,
              (this.rendition as { location?: { start?: { cfi?: string } } } | null)?.location?.start?.cfi,
              this.initialLocator,
            ),
          );
        } else {
          this.ensureDisplayedViewsVisible();
        }
      });
    });
    await attachedPromise;
    if (this.destroyed) return;
    this.patchContinuousManager();
    rendition.on('relocated', (location: {
      atEnd?: boolean;
      start: {
        cfi: string;
        index: number;
        percentage?: number;
        displayed: { page: number; total: number };
      };
      end?: {
        index: number;
        displayed?: { page: number; total: number };
      };
    }) => {
      const startIndex = location.start.index;
      const displayedPage = location.start.displayed?.page ?? 1;
      const displayedTotal = location.start.displayed?.total ?? 1;
      const endIndex = location.end?.index ?? startIndex;
      const endDisplayedPage = location.end?.displayed?.page ?? displayedPage;
      const endDisplayedTotal = location.end?.displayed?.total ?? displayedTotal;
      const atEnd = Boolean(location.atEnd);
      this.latestStartLocation = {
        cfi: location.start.cfi,
        index: startIndex,
        displayedPage,
        displayedTotal,
        endIndex,
        atEnd,
      };
      const sectionCount = Math.max(this.spineCount, 1);
      const pageProgress = displayedTotal > 0
        ? (displayedPage - 1) / displayedTotal
        : 0;
      const progress = this.getGeneratedProgress(location.start.cfi) ??
        (typeof location.start.percentage === 'number' &&
        Number.isFinite(location.start.percentage)
        ? location.start.percentage
        : (startIndex + pageProgress) / sectionCount);
      const isLastContentPage = this.computeIsLastContentPage({
        startIndex,
        displayedPage,
        displayedTotal,
        endIndex,
        endDisplayedPage,
        endDisplayedTotal,
        atEnd,
      });
      if (this.navigatingSuppressionDepth === 0) {
        this.onLocationChange({ locator: location.start.cfi, progress, isLastContentPage });
      }
    });
    rendition.on('removed', (section: unknown, view: { contents?: { document?: Document } }) => {
      const sectionIndex = section && typeof section === 'object' &&
        typeof (section as { index?: unknown }).index === 'number'
        ? (section as { index: number }).index
        : -1;
      const doc = view?.contents?.document;
      if (doc) {
        const listener = this.contentClickListeners.get(doc);
        if (listener) {
          doc.removeEventListener('click', listener);
          this.contentClickListeners.delete(doc);
        }
        const activityCleanup = this.contentActivityCleanups.get(doc);
        if (activityCleanup) {
          activityCleanup();
          this.contentActivityCleanups.delete(doc);
        }
        this.contentSectionIndexes.delete(doc);
      }
      if (sectionIndex >= 0 && (!doc || this.contentRanges.get(sectionIndex)?.document === doc)) {
        this.contentRanges.delete(sectionIndex);
      }
    });
    rendition.on('rendered', (section: unknown, view: EpubInternalView) => {
      this.patchContinuousManager();
      this.patchView(view, this.getViewManager());
      const sectionIndex = section && typeof section === 'object' &&
        typeof (section as { index?: unknown }).index === 'number'
        ? (section as { index: number }).index
        : -1;
      const contentDocument = view.contents?.document;
      if (contentDocument) {
        if (sectionIndex >= 0) {
          const previousEntry = this.contentRanges.get(sectionIndex);
          if (previousEntry && previousEntry.document !== contentDocument) {
            const oldListener = this.contentClickListeners.get(previousEntry.document);
            if (oldListener) {
              previousEntry.document.removeEventListener('click', oldListener);
              this.contentClickListeners.delete(previousEntry.document);
            }
            const oldActivityCleanup = this.contentActivityCleanups.get(previousEntry.document);
            if (oldActivityCleanup) {
              oldActivityCleanup();
              this.contentActivityCleanups.delete(previousEntry.document);
            }
            this.contentSectionIndexes.delete(previousEntry.document);
          }
          const cfiFromRange = view.contents && 'cfiFromRange' in view.contents
            ? (view.contents as { cfiFromRange?: (range: Range) => string }).cfiFromRange
            : undefined;
          if (cfiFromRange) {
            this.contentRanges.set(sectionIndex, {
              document: contentDocument,
              cfiFromRange: (range) =>
                this.safeCfiFromRange(
                  this.book?.spine?.get?.(sectionIndex),
                  view.contents as { cfiBase?: string; cfiFromRange?: (range: Range) => string },
                  range,
                ),
            });
          }
        }
        this.applyThemeToDocument(contentDocument);
        if (!this.contentClickListeners.has(contentDocument)) {
          this.contentSectionIndexes.set(contentDocument, sectionIndex);
          const handleClick = (event: MouseEvent) => {
            if (this.lastTouchTapAt > 0 && Date.now() - this.lastTouchTapAt < 650) {
              return;
            }
            const action = getReaderTapAction(contentDocument, event);
            if (action) this.onTapNavigation(action, 'click');
          };
          contentDocument.addEventListener('click', handleClick);
          this.contentClickListeners.set(contentDocument, handleClick);
        }
        if (!this.contentActivityCleanups.has(contentDocument)) {
          let touchStart: { x: number; y: number } | null = null;
          let tapStart: {
            x: number;
            y: number;
            at: number;
            target: EventTarget | null;
            moved: boolean;
          } | null = null;
          let pointerStart: { x: number; y: number; pointerId: number } | null = null;

          const markGestureActivity = () => {
            const manager = this.getViewManager();
            if (manager) {
              manager.__khosachProgrammaticGuard = null;
              manager.ignore = false;
            }
            this.onUserActivity?.('gesture');
          };

          const onTouchStart = (event: TouchEvent) => {
            if (event.touches.length === 1) {
              const touch = event.touches[0];
              if (touch) {
                const { outerPoint } = getEpubViewportTapGeometry(
                  contentDocument,
                  touch.clientX,
                  touch.clientY,
                );
                touchStart = outerPoint;
                tapStart = {
                  x: outerPoint.x,
                  y: outerPoint.y,
                  at: Date.now(),
                  target: event.target,
                  moved: false,
                };
              } else {
                touchStart = null;
                tapStart = null;
              }
            } else {
              touchStart = null;
              tapStart = null;
            }
            this.onUserActivity?.('touch');
          };
          const onTouchMove = (event: TouchEvent) => {
            if (event.touches.length >= 2) {
              touchStart = null;
              tapStart = null;
              return;
            }
            const touch = event.touches[0];
            if (!touch) return;
            const { outerPoint: current } = getEpubViewportTapGeometry(
              contentDocument,
              touch.clientX,
              touch.clientY,
            );
            if (
              tapStart &&
              hasExceededDragThreshold(tapStart, current, READER_TAP_JITTER_THRESHOLD_PX)
            ) {
              tapStart.moved = true;
            }
            if (touchStart && hasExceededDragThreshold(touchStart, current)) {
              touchStart = current;
              markGestureActivity();
            }
          };
          const onTouchEnd = (event: TouchEvent) => {
            const pendingTap = tapStart;
            if (event.touches.length === 0) {
              touchStart = null;
              tapStart = null;
            }
            if (
              pendingTap &&
              !pendingTap.moved &&
              event.touches.length === 0 &&
              event.changedTouches.length === 1 &&
              Date.now() - pendingTap.at <= 650
            ) {
              const changed = event.changedTouches[0];
              if (changed) {
                const geom = getEpubViewportTapGeometry(
                  contentDocument,
                  changed.clientX,
                  changed.clientY,
                );
                if (
                  !hasExceededDragThreshold(
                    pendingTap,
                    geom.outerPoint,
                    READER_TAP_JITTER_THRESHOLD_PX,
                  ) &&
                  !isInteractiveReaderTarget(
                    pendingTap.target ?? event.target,
                    contentDocument.defaultView,
                  ) &&
                  !hasNonCollapsedSelection(contentDocument)
                ) {
                  this.lastTouchTapAt = Date.now();
                  const action = classifyReaderTapSegment(
                    geom.tapX,
                    geom.viewportLeft,
                    geom.viewportWidth,
                  );
                  this.onTapNavigation(action, 'touch');
                }
              }
            }
          };
          const onTouchCancel = () => {
            touchStart = null;
            tapStart = null;
          };
          const onPointerDown = (event: PointerEvent) => {
            pointerStart = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
            this.onUserActivity?.('touch');
          };
          const onPointerMove = (event: PointerEvent) => {
            if (!pointerStart || event.pointerId !== pointerStart.pointerId) return;
            const current = { x: event.clientX, y: event.clientY };
            if (hasExceededDragThreshold(pointerStart, current)) {
              pointerStart = { ...current, pointerId: event.pointerId };
              markGestureActivity();
            }
          };
          const onPointerEnd = (event: PointerEvent) => {
            if (pointerStart && event.pointerId === pointerStart.pointerId) {
              pointerStart = null;
            }
          };
          const onWheel = () => {
            markGestureActivity();
          };
          const onKeyDown = () => {
            this.onUserActivity?.('touch');
          };

          contentDocument.addEventListener('touchstart', onTouchStart, { passive: true });
          contentDocument.addEventListener('touchmove', onTouchMove, { passive: true });
          contentDocument.addEventListener('touchend', onTouchEnd, { passive: true });
          contentDocument.addEventListener('touchcancel', onTouchCancel, { passive: true });
          contentDocument.addEventListener('pointerdown', onPointerDown, { passive: true });
          contentDocument.addEventListener('pointermove', onPointerMove, { passive: true });
          contentDocument.addEventListener('pointerup', onPointerEnd, { passive: true });
          contentDocument.addEventListener('pointercancel', onPointerEnd, { passive: true });
          contentDocument.addEventListener('wheel', onWheel, { passive: true });
          contentDocument.addEventListener('keydown', onKeyDown, { passive: true });

          this.contentActivityCleanups.set(contentDocument, () => {
            contentDocument.removeEventListener('touchstart', onTouchStart);
            contentDocument.removeEventListener('touchmove', onTouchMove);
            contentDocument.removeEventListener('touchend', onTouchEnd);
            contentDocument.removeEventListener('touchcancel', onTouchCancel);
            contentDocument.removeEventListener('pointerdown', onPointerDown);
            contentDocument.removeEventListener('pointermove', onPointerMove);
            contentDocument.removeEventListener('pointerup', onPointerEnd);
            contentDocument.removeEventListener('pointercancel', onPointerEnd);
            contentDocument.removeEventListener('wheel', onWheel);
            contentDocument.removeEventListener('keydown', onKeyDown);
          });
        }
      }
      if (sectionIndex >= 0) {
        const waiters = this.renderedWaiters.get(sectionIndex);
        if (waiters) {
          this.renderedWaiters.delete(sectionIndex);
          for (const resolve of waiters) resolve();
        }
      }
    });
    let loadedCachedLocations = false;
    if (options?.cachedLocations) {
      try {
        const loaded = book.locations.load(options.cachedLocations);
        if (Array.isArray(loaded) && loaded.length > 0) {
          loadedCachedLocations = true;
          log.info(`[Reader] Đã nạp tức thì ${loaded.length} điểm chỉ mục phân trang từ cache.`);
        }
      } catch (error) {
        log.warn('[Reader] Cache chỉ mục phân trang không hợp lệ; sẽ tạo lại ở nền:', error);
      }
    }

    const normalizedSavedLocator = this.initialLocator;
    if (normalizedSavedLocator) {
      try {
        await this.goToInternal(normalizedSavedLocator);
      } catch (error) {
        if (this.destroyed) throw error;
        log.warn('[Reader] Không thể mở thẳng vị trí cũ; lùi về đầu sách:', error);
        await this.displayInitialFallback(rendition);
      }
    } else {
      await this.displayInitialFallback(rendition);
    }
    if (this.destroyed) return;
    this.patchContinuousManager();
    this.clearTransitionMask();
    this.ensureDisplayedViewsVisible();
    await nextAnimationFrameOrTick();
    if (this.destroyed) return;
    this.ensureDisplayedViewsVisible();
    if (!this.hasVisibleViewportView()) {
      if (normalizedSavedLocator) {
        log.warn('[Reader] Vị trí cũ không hiển thị được nội dung trong khung nhìn; lùi về đầu sách.');
        await this.displayInitialFallback(rendition);
        if (this.destroyed) return;
        this.patchContinuousManager();
        this.ensureDisplayedViewsVisible();
        await nextAnimationFrameOrTick();
        if (this.destroyed) return;
      }
      if (!this.hasVisibleViewportView()) {
        log.warn('[Reader] Không có khung hình EPUB hợp lệ sau khi mở sách; thử khôi phục lần cuối.');
        await this.recoverViewportIfEmpty(undefined);
      }
    }

    if (!loadedCachedLocations) {
      this.locationsGenerationTimer = setTimeout(() => {
        this.locationsGenerationTimer = null;
        if (this.destroyed || this.book !== book) return;
        void book.locations.generate(1200)
          .then(() => {
            if (this.destroyed || this.book !== book) return;
            try {
              const serialized = book.locations.save();
              if (serialized) {
                options?.onLocationsGenerated?.(serialized);
              }
            } catch (error) {
              log.warn('[Reader] Không thể lưu cache chỉ mục phân trang EPUB:', error);
            }
            const latestLocation = this.latestStartLocation;
            const progress = latestLocation
              ? this.getGeneratedProgress(latestLocation.cfi)
              : null;
            if (latestLocation && progress !== null) {
              this.onLocationChange({
                locator: latestLocation.cfi,
                progress,
                isLastContentPage: this.computeIsLastContentPage({
                  startIndex: latestLocation.index,
                  displayedPage: latestLocation.displayedPage,
                  displayedTotal: latestLocation.displayedTotal,
                  endIndex: latestLocation.endIndex,
                  atEnd: latestLocation.atEnd,
                }),
              });
            }
            void rendition.reportLocation();
          })
          .catch((error: unknown) => {
            log.warn('[Reader] Không thể tạo chỉ mục tiến độ EPUB:', error);
          });
      }, 250);
    }

    // Resolve the last main-content spine section (excluding trailing appendix/back-matter)
    // in the background so opening stays instant.
    void this.resolveLastContentSpineIndex();
  }

  private computeIsLastContentPage(params: {
    startIndex: number;
    displayedPage: number;
    displayedTotal: number;
    endIndex: number;
    endDisplayedPage?: number;
    endDisplayedTotal?: number;
    atEnd: boolean;
  }): boolean {
    if (this.spineCount <= 0) return false;
    const lastIdx = this.lastContentSpineIndex;
    if (params.startIndex > lastIdx) return true;
    if (params.endIndex > lastIdx) return true;
    if (params.atEnd) return true;
    if (params.startIndex === lastIdx && params.displayedTotal > 0 && params.displayedPage >= params.displayedTotal) {
      return true;
    }
    if (
      params.endIndex === lastIdx &&
      typeof params.endDisplayedTotal === 'number' &&
      params.endDisplayedTotal > 0 &&
      typeof params.endDisplayedPage === 'number' &&
      params.endDisplayedPage >= params.endDisplayedTotal
    ) {
      return true;
    }
    return false;
  }

  private async resolveLastContentSpineIndex(): Promise<void> {
    if (this.lastContentSpineResolved || this.destroyed || !this.book || this.spineCount <= 0) {
      return;
    }
    let resolved = Math.max(0, this.spineCount - 1);
    try {
      for (let i = this.spineCount - 1; i >= 0; i -= 1) {
        if (this.destroyed) return;
        const section = this.spineItems[i];
        const archiveHref = this.resolveArchivePathForSection(section?.href);
        const tocLabel = archiveHref ? this.tocLabelsByHref.get(archiveHref) : undefined;
        const guideTokens = archiveHref ? (this.guideTypesByHref.get(archiveHref) || []) : [];
        const landmarkTokens = archiveHref ? (this.landmarksByHref.get(archiveHref) || []) : [];
        const semanticTokens = [...guideTokens, ...landmarkTokens];

        if (isTrailingAppendixSection({ href: archiveHref || section?.href, title: tocLabel, semanticTokens })) {
          continue;
        }
        const evaluation = await this.evaluateSpineSection(i);
        if (
          !evaluation ||
          evaluation.decision === 'skip' ||
          evaluation.decision === 'part-divider' ||
          isTrailingAppendixSection({
            href: archiveHref || section?.href,
            title: evaluation.title || tocLabel,
            semanticTokens,
          })
        ) {
          continue;
        }
        resolved = i;
        break;
      }
    } catch (error) {
      log.warn('[Reader] Không thể xác định chương nội dung chính cuối cùng:', error);
    }
    if (this.destroyed) return;
    this.lastContentSpineIndex = resolved;
    this.lastContentSpineResolved = true;
    const latest = this.latestStartLocation;
    if (latest && this.navigatingSuppressionDepth === 0) {
      const progress = this.getGeneratedProgress(latest.cfi);
      const isLastContentPage = this.computeIsLastContentPage({
        startIndex: latest.index,
        displayedPage: latest.displayedPage,
        displayedTotal: latest.displayedTotal,
        endIndex: latest.endIndex,
        atEnd: latest.atEnd,
      });
      if (isLastContentPage && progress !== null) {
        this.onLocationChange({ locator: latest.cfi, progress, isLastContentPage });
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.navigationGeneration += 1;
    this.initialLocator = null;
    this.viewportRecoveryInFlight = null;
    if (this.locationsGenerationTimer !== null) {
      clearTimeout(this.locationsGenerationTimer);
      this.locationsGenerationTimer = null;
    }
    this.cancelActivePin?.();
    this.cancelActivePin = null;
    this.clearTransitionMask();
    for (const waiters of this.renderedWaiters.values()) {
      for (const resolve of waiters) resolve();
    }
    this.renderedWaiters.clear();
    for (const [contentDocument, listener] of this.contentClickListeners) {
      contentDocument.removeEventListener('click', listener);
    }
    this.contentClickListeners.clear();
    for (const cleanup of this.contentActivityCleanups.values()) {
      cleanup();
    }
    this.contentActivityCleanups.clear();
    this.contentSectionIndexes.clear();
    this.contentRanges.clear();
    this.sectionEvaluations.clear();
    this.firstMainSpineIndex = null;
    this.guideTypesByHref.clear();
    this.landmarksByHref.clear();
    this.tocLabelsByHref.clear();
    try {
      this.rendition?.destroy();
    } catch (err) {
      log.warn('[Reader] Ignored rendition.destroy error:', err);
    }
    try {
      this.book?.destroy();
    } catch (err) {
      log.warn('[Reader] Ignored book.destroy error:', err);
    }
    this.rendition = null;
    this.book = null;
    try {
      this.container.replaceChildren();
    } catch {
      while (this.container.firstChild) {
        try {
          this.container.removeChild(this.container.firstChild);
        } catch {
          break;
        }
      }
    }
  }

  async next(): Promise<void> {
    await this.turnScrolledOrPaginatedPage('next');
  }

  async previous(): Promise<void> {
    await this.turnScrolledOrPaginatedPage('previous');
  }

  private async turnScrolledOrPaginatedPage(direction: 'next' | 'previous'): Promise<void> {
    if (this.destroyed || !this.rendition) return;
    this.cancelActivePin?.();
    const generation = ++this.navigationGeneration;
    this.clearTransitionMask();

    const manager = this.getViewManager();
    const container = manager?.container;
    const isScrolledVertical = Boolean(
      manager &&
      !manager.isPaginated &&
      manager.settings?.axis !== 'horizontal' &&
      container,
    );

    if (!isScrolledVertical || !manager || !container) {
      await (direction === 'next' ? this.rendition.next() : this.rendition.prev());
      return;
    }

    // Hủy cuộn mượt đang chạy (nếu TTS follow-scroll đang chạy) trước khi nhảy trang
    container.scrollTo({
      top: container.scrollTop,
      left: container.scrollLeft,
      behavior: 'auto',
    });

    const stepSize = Math.max(120, Math.round(Math.max(120, container.clientHeight) * 0.9));
    manager.scrollTop = container.scrollTop;
    manager.scrollLeft = container.scrollLeft;
    manager._bounds = manager.bounds?.() ?? manager._bounds;

    const remainingBottom = container.scrollHeight - (container.scrollTop + container.clientHeight);
    if (
      typeof manager.fill === 'function' &&
      ((direction === 'previous' && container.scrollTop <= stepSize + 48) ||
        (direction === 'next' && remainingBottom <= stepSize + 48))
    ) {
      await manager.fill();
      if (this.destroyed || generation !== this.navigationGeneration) return;
      manager.scrollTop = container.scrollTop;
      manager.scrollLeft = container.scrollLeft;
      manager._bounds = manager.bounds?.() ?? manager._bounds;
    }

    const turn = computeEpubScrolledPageTurn({
      direction,
      scrollTop: container.scrollTop,
      clientHeight: container.clientHeight,
      scrollHeight: container.scrollHeight,
    });

    const views = (manager.views?.all?.() || manager.views?.displayed?.() || [])
      .filter((view) => typeof view?.section?.index === 'number');
    const canAdvanceSection =
      direction === 'next' &&
      this.book &&
      this.spineCount > 0 &&
      views.reduce(
        (max, view) => Math.max(max, view.section?.index ?? 0),
        this.latestStartLocation?.endIndex ?? this.latestStartLocation?.index ?? 0,
      ) + 1 < this.spineCount;
    const canRetreatSection =
      direction === 'previous' &&
      this.book &&
      this.spineCount > 0 &&
      views.reduce(
        (min, view) => Math.min(min, view.section?.index ?? min),
        this.latestStartLocation?.index ?? 0,
      ) > 0;
    const movedDistance = Math.abs(turn.targetTop - container.scrollTop);
    const shouldCrossBoundaryInsteadOfMicroNudge =
      turn.moved &&
      movedDistance < 28 &&
      ((direction === 'next' && canAdvanceSection) || (direction === 'previous' && canRetreatSection));

    if (turn.moved && !shouldCrossBoundaryInsteadOfMicroNudge) {
      if (typeof manager.trimTimeout === 'number') {
        window.clearTimeout(manager.trimTimeout);
        manager.trimTimeout = undefined;
      }
      manager.ignore = true;
      container.scrollTop = turn.targetTop;
      manager.scrollTop = container.scrollTop;
      manager.__khosachSetProgrammaticScroll?.(
        container.scrollTop,
        container.scrollLeft,
        280,
        container.scrollTop,
      );
      void manager.fill?.();
      void this.rendition.reportLocation();
      return;
    }

    if ((turn.boundaryReached || shouldCrossBoundaryInsteadOfMicroNudge) && this.book && this.spineCount > 0) {
      if (direction === 'next') {
        const currentMaxIndex = views.reduce(
          (max, view) => Math.max(max, view.section?.index ?? 0),
          this.latestStartLocation?.endIndex ?? this.latestStartLocation?.index ?? 0,
        );
        const nextIndex = currentMaxIndex + 1;
        if (nextIndex < this.spineCount) {
          const nextSection = this.book.spine.get(nextIndex);
          if (nextSection) {
            await this.goToInternal(nextSection.href || String(nextIndex));
          }
        }
      } else {
        const currentMinIndex = views.reduce(
          (min, view) => Math.min(min, view.section?.index ?? min),
          this.latestStartLocation?.index ?? 0,
        );
        const prevIndex = currentMinIndex - 1;
        if (prevIndex >= 0) {
          const prevSection = this.book.spine.get(prevIndex);
          if (prevSection) {
            await this.goToInternal(prevSection.href || String(prevIndex));
            if (this.destroyed || generation + 1 < this.navigationGeneration) return;
            const prevView = this.getViewManager()?.views?.find?.(prevSection);
            const mgr = this.getViewManager();
            if (mgr?.container && prevView?.element) {
              const viewTop = getViewTopInContainer(mgr.container, prevView);
              const viewHeight =
                prevView.element.getBoundingClientRect().height || prevView.element.offsetHeight || 0;
              const targetBottomTop = Math.max(
                0,
                Math.round(viewTop + viewHeight - mgr.container.clientHeight * 0.9),
              );
              const maxScroll = Math.max(0, mgr.container.scrollHeight - mgr.container.clientHeight);
              const clampedBottom = maxScroll > 0 ? Math.min(maxScroll, targetBottomTop) : targetBottomTop;
              mgr.ignore = true;
              mgr.container.scrollTop = clampedBottom;
              mgr.scrollTop = mgr.container.scrollTop;
              mgr.__khosachSetProgrammaticScroll?.(mgr.container.scrollTop, mgr.container.scrollLeft, 280);
              await this.rendition?.reportLocation();
            }
          }
        }
      }
    }
  }

  resize(): void {
    if (!this.rendition || this.destroyed) return;
    const style = window.getComputedStyle(this.container);
    const horizontalPadding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const verticalPadding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const rawWidth = Math.floor(this.container.clientWidth - horizontalPadding);
    const rawHeight = Math.floor(this.container.clientHeight - verticalPadding);
    if (rawWidth < 10 || rawHeight < 10) return;
    const nextWidth = rawWidth;
    const nextHeight = rawHeight;

    const manager = this.getViewManager();
    const isScrolledVertical = Boolean(
      manager &&
      !manager.isPaginated &&
      manager.settings?.axis !== 'horizontal',
    );

    const currentWidth = (this.lastLayoutWidth > 1 ? this.lastLayoutWidth : 0) ||
      manager?._stageSize?.width ||
      nextWidth;

    // Trong chế độ cuộn dọc EPUB, thay đổi chiều cao container (ẩn/hiện thanh công cụ, đổi dòng thông báo TTS)
    // không làm đổi cách ngắt dòng văn bản; tránh gọi rendition.resize() vì epub.js sẽ xóa sạch và nạp lại trang gây nhảy dòng.
    if (
      isScrolledVertical &&
      manager &&
      currentWidth > 0 &&
      Math.abs(nextWidth - currentWidth) < 4
    ) {
      this.lastLayoutWidth = nextWidth;
      const prevTop = manager.container?.scrollTop ?? 0;
      const prevLeft = manager.container?.scrollLeft ?? 0;
      if (manager.container) {
        manager.container.style.height = `${nextHeight}px`;
        manager._bounds = manager.bounds?.() ?? manager._bounds;
      }
      if (manager._stageSize) manager._stageSize.height = nextHeight;
      if (manager.viewSettings) manager.viewSettings.height = nextHeight;
      if (manager.layout) manager.layout.height = nextHeight;
      if (manager.container && !manager.settings?.fullsize) {
        const nextTop = manager.container.scrollTop;
        const nextLeft = manager.container.scrollLeft;
        if (Math.abs(nextTop - prevTop) >= 1 || Math.abs(nextLeft - prevLeft) >= 1) {
          manager.ignore = true;
          manager.scrollTop = nextTop;
          manager.scrollLeft = nextLeft;
          manager.__khosachSetProgrammaticScroll?.(
            Math.min(prevTop, nextTop),
            nextLeft,
            400,
            Math.max(prevTop, nextTop),
          );
        }
      }
      return;
    }

    this.lastLayoutWidth = nextWidth;
    this.cancelActivePin?.();
    const fallbackLocator = resolveResizeFallbackLocator(
      undefined,
      this.latestStartLocation?.cfi,
      (this.rendition as { location?: { start?: { cfi?: string } } } | null)?.location?.start?.cfi,
      this.initialLocator,
    );
    (
      this.rendition as unknown as {
        resize: (width: number, height: number, epubcfi?: string) => void;
      }
    ).resize(nextWidth, nextHeight, fallbackLocator);
  }

  async goTo(locator: string): Promise<void> {
    try {
      await this.goToInternal(locator);
    } catch (error) {
      log.warn('[ReaderEngine] Điều hướng EPUB không thành công:', error);
      const fallback = locator.trim();
      if (!fallback) return;
      try {
        await this.rendition?.display(fallback);
        this.ensureDisplayedViewsVisible();
      } catch (fallbackError) {
        log.warn('[ReaderEngine] Không thể dùng locator dự phòng:', fallbackError);
      } finally {
        this.clearTransitionMask();
      }
    }
  }

  private async goToInternal(locator: string): Promise<void> {
    const rendition = this.rendition;
    const book = this.book;
    if (!rendition || !book || this.destroyed) return;
    const trimmed = locator.trim();
    if (!trimmed) return;

    this.cancelActivePin?.();
    const generation = ++this.navigationGeneration;
    this.navigatingSuppressionDepth += 1;
    try {
      const isCfi = /^epubcfi\(/i.test(trimmed);
      let fragment = '';
      let targetSection: ReturnType<Book['spine']['get']> | null = null;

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

      this.patchContinuousManager();
      const manager = this.getViewManager();
    const isScrolledVertical = Boolean(
      manager &&
      !manager.isPaginated &&
      manager.settings?.axis !== 'horizontal',
    );
    const existingView = manager?.views?.find?.(targetSection);

    if (manager) {
      if (typeof manager.trimTimeout === 'number') {
        window.clearTimeout(manager.trimTimeout);
        manager.trimTimeout = undefined;
      }
      if (typeof manager.afterScrolled === 'number') {
        window.clearTimeout(manager.afterScrolled);
        manager.afterScrolled = undefined;
      }
      if (typeof manager.scrollTimeout === 'number') {
        window.clearTimeout(manager.scrollTimeout);
        manager.scrollTimeout = undefined;
      }
    }

    if (isScrolledVertical && this.isViewLive(existingView)) {
      this.clearTransitionMask(generation);
      await this.scrollViewToTarget(
        existingView!,
        isCfi ? trimmed : '',
        fragment,
        generation,
        false,
      );
      return;
    }

    // Dọn entry cache cũ nếu document iframe đã bị detach sau khi trim/clear trước đó
    const cachedRange = this.contentRanges.get(targetSection.index);
    if (cachedRange && !cachedRange.document.defaultView?.frameElement?.isConnected) {
      const oldListener = this.contentClickListeners.get(cachedRange.document);
      if (oldListener) {
        cachedRange.document.removeEventListener('click', oldListener);
        this.contentClickListeners.delete(cachedRange.document);
      }
      const oldActivityCleanup = this.contentActivityCleanups.get(cachedRange.document);
      if (oldActivityCleanup) {
        oldActivityCleanup();
        this.contentActivityCleanups.delete(cachedRange.document);
      }
      this.contentSectionIndexes.delete(cachedRange.document);
      this.contentRanges.delete(targetSection.index);
    }

    // Pass numeric section.index instead of href#fragment for non-CFI scrolled views
    // so epub.js spine.get() never trips on section index 0 falsiness or URI encoding,
    // and reset manager scrollTop silently before clear/fill so ContinuousViewManager never
    // reads a stale offset from the previous chapter while assembling surrounding views.
    if (manager) {
      if (manager.container && !manager.settings?.fullsize) {
        const hadScroll = manager.container.scrollTop !== 0 || manager.container.scrollLeft !== 0;
        manager.ignore = hadScroll;
        manager.container.scrollTop = 0;
        manager.container.scrollLeft = 0;
        manager.scrollTop = manager.container.scrollTop;
        manager.scrollLeft = manager.container.scrollLeft;
        if (hadScroll) {
          manager.__khosachSetProgrammaticScroll?.(manager.container.scrollTop, manager.container.scrollLeft);
        }
      } else {
        manager.ignore = false;
        manager.scrollTop = 0;
        manager.scrollLeft = 0;
      }
    }

    const displayArg = isScrolledVertical
      ? targetSection.index
      : (isCfi
          ? trimmed
          : fragment && targetSection.index > 0
            ? `${targetSection.href}#${fragment}`
            : targetSection.index);

    // Ẩn tạm container bằng opacity=0 khi nạp chương mới ở chế độ cuộn dọc
    // để người dùng không thấy các khung hình trung gian (đầu chương -> chèn chương trước -> nhảy tới fragment).
      const maskContainer = isScrolledVertical ? manager?.container || null : null;
      if (maskContainer) {
        if (this.maskedContainerTimer !== null) {
          clearTimeout(this.maskedContainerTimer);
          this.maskedContainerTimer = null;
        }
        this.maskedContainer = maskContainer;
        maskContainer.style.opacity = '0';
        this.maskedContainerTimer = setTimeout(() => {
          this.maskedContainerTimer = null;
          this.clearTransitionMask();
        }, 1200);
      }

      await rendition.display(displayArg as unknown as string);
      if (this.destroyed || generation !== this.navigationGeneration) return;

      if (isScrolledVertical) {
        await this.waitForViewRendered(targetSection.index, generation);
        if (this.destroyed || generation !== this.navigationGeneration) return;
        await this.waitForSurroundingViewsSettled(targetSection.index, generation);
        if (this.destroyed || generation !== this.navigationGeneration) return;

        let renderedView = this.getViewManager()?.views?.find?.(targetSection);
        for (let attempt = 0; attempt < 8 && !this.isViewLive(renderedView); attempt += 1) {
          await nextAnimationFrameOrTick();
          if (this.destroyed || generation !== this.navigationGeneration) return;
          renderedView = this.getViewManager()?.views?.find?.(targetSection);
        }
        if (this.isViewLive(renderedView)) {
          await this.scrollViewToTarget(
            renderedView!,
            isCfi ? trimmed : '',
            fragment,
            generation,
            true,
          );
        } else {
          log.warn('[ReaderEngine] Không tìm thấy view đang hiển thị sau rendition.display; buộc hiện lại các view hiện có.', {
            sectionIndex: targetSection.index,
            locator: trimmed,
          });
          this.ensureDisplayedViewsVisible();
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
    } finally {
      this.clearTransitionMask(generation);
      if (!this.destroyed && generation === this.navigationGeneration) {
        this.ensureDisplayedViewsVisible();
      }
      this.navigatingSuppressionDepth = Math.max(0, this.navigatingSuppressionDepth - 1);
      if (this.navigatingSuppressionDepth === 0 && !this.destroyed && generation === this.navigationGeneration) {
        await this.rendition?.reportLocation();
      }
    }
  }

  async syncTtsPosition(locator: string): Promise<void> {
    await this.syncTtsPositionInternal(locator);
  }

  private async syncTtsPositionInternal(locator: string): Promise<boolean> {
    if (this.destroyed || !this.rendition || !this.book) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    const trimmed = locator.trim();
    if (!trimmed) return false;
    const callGeneration = this.navigationGeneration;

    const targetSection = this.book.spine.get(trimmed);
    if (!targetSection) return false;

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
      if (callGeneration !== this.navigationGeneration) return false;
      await this.goTo(trimmed);
      return true;
    }

    const offset = this.findTargetOffsetInDocument(doc, trimmed, '', view.contents);
    if (this.destroyed || callGeneration !== this.navigationGeneration) return false;
    const targetY = Math.round(getViewTopInContainer(container, view) + offset.top);
    const viewTop = container.scrollTop;
    const viewHeight = Math.max(container.clientHeight, 1);

    if (targetY >= viewTop + 8 && targetY <= viewTop + viewHeight * 0.72) {
      return false;
    }

    const nextTop = Math.max(0, Math.round(targetY - viewHeight * 0.14));
    const maxScroll = Math.max(0, container.scrollHeight - viewHeight);
    const clampedTop = maxScroll > 0 ? Math.min(nextTop, maxScroll) : nextTop;
    if (Math.abs(clampedTop - viewTop) < 12) return false;

    manager.ignore = true;
    manager.__khosachSetProgrammaticScroll?.(viewTop, container.scrollLeft, 1000, clampedTop);
    container.scrollTo({ top: clampedTop, behavior: 'smooth' });
    manager.scrollTop = clampedTop;
    void manager.fill?.();
    void this.rendition.reportLocation();
    return true;
  }

  async goToProgress(progress: number): Promise<void> {
    const book = this.book;
    if (!book || !this.rendition) return;
    const normalized = Math.min(1, Math.max(0, progress));
    if (book.locations.length() > 0) {
      const locator = book.locations.cfiFromPercentage(normalized);
      if (typeof locator === 'string' && locator.startsWith('epubcfi(')) {
        await this.goTo(locator);
        return;
      }
    }
    if (this.spineCount <= 0) return;
    const scaled = normalized * this.spineCount;
    const sectionIndex = Math.min(
      this.spineCount - 1,
      Math.max(0, Math.floor(scaled)),
    );
    const intraSectionFraction = Math.min(0.95, Math.max(0, scaled - sectionIndex));
    const section = book.spine.get(sectionIndex);
    if (!section) return;

    await this.goTo(section.href || String(sectionIndex));
    if (this.destroyed || intraSectionFraction <= 0.02) return;

    const manager = this.getViewManager();
    const isScrolledVertical = Boolean(
      manager &&
      !manager.isPaginated &&
      manager.settings?.axis !== 'horizontal' &&
      manager.container,
    );
    const view = manager?.views?.find?.(section);
    const container = manager?.container;
    if (isScrolledVertical && container && view?.element) {
      const viewHeight = view.element.getBoundingClientRect().height || view.element.offsetHeight || 0;
      if (viewHeight > container.clientHeight) {
        const viewTop = getViewTopInContainer(container, view);
        const rawTargetTop = Math.round(viewTop + (viewHeight - container.clientHeight) * intraSectionFraction);
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        const targetTop = maxScroll > 0 ? Math.min(maxScroll, Math.max(0, rawTargetTop)) : Math.max(0, rawTargetTop);
        manager.ignore = true;
        container.scrollTop = targetTop;
        manager.scrollTop = container.scrollTop;
        manager.__khosachSetProgrammaticScroll?.(container.scrollTop, container.scrollLeft);
        await this.rendition?.reportLocation();
      }
    }
  }

  setFontSize(size: number): void {
    if (this.fontSize === size) return;
    this.fontSize = size;
    this.applyFontSize();
  }

  setTheme(theme: ReaderTheme): void {
    if (this.theme === theme) return;
    this.theme = theme;
    for (const contentDocument of this.contentClickListeners.keys()) {
      this.applyThemeToDocument(contentDocument);
    }
  }

  async getCurrentText(): Promise<string> {
    const unit = await this.getCurrentTextUnit();
    return unit?.text.slice(unit.startOffset) || '';
  }

  private safeCfiFromRange(
    section: { cfiBase?: string; href?: string; cfiFromRange?: (range: Range) => string } | null | undefined,
    contents: { cfiBase?: string; cfiFromRange?: (range: Range) => string } | null | undefined,
    range: Range | null | undefined,
    fallbackLocator = '',
  ): string {
    const fallback = fallbackLocator || section?.href || '';
    if (!range || !range.startContainer || !range.startContainer.ownerDocument) {
      return fallback;
    }
    if (contents && typeof contents.cfiFromRange === 'function') {
      const hasContentsCfiBase = Boolean(contents.cfiBase || section?.cfiBase);
      if (hasContentsCfiBase) {
        try {
          const cfi = contents.cfiFromRange(range);
          if (typeof cfi === 'string' && cfi.trim()) return cfi;
        } catch {
          // Fallback to section.cfiFromRange or href
        }
      }
    }
    if (section && typeof section.cfiFromRange === 'function' && section.cfiBase) {
      try {
        const cfi = section.cfiFromRange(range);
        if (typeof cfi === 'string' && cfi.trim()) return cfi;
      } catch {
        // Fallback to href
      }
    }
    return fallback;
  }

  private async resolveFirstMainSpineIndex(): Promise<number> {
    if (this.firstMainSpineIndex !== null) return this.firstMainSpineIndex;
    const book = this.book;
    if (!book || this.spineCount <= 0) return -1;
    const scanLimit = Math.min(
      this.spineCount,
      Math.min(30, Math.max(10, Math.ceil(this.spineCount * 0.35))),
    );
    const entries: Array<{ spineIndex: number; evaluation: EpubSpineEvaluationResult }> = [];
    for (let idx = 0; idx < scanLimit; idx += 1) {
      if (this.destroyed) return -1;
      const evaluation = await this.evaluateSpineSection(idx);
      if (!evaluation) continue;
      entries.push({ spineIndex: idx, evaluation });
    }
    const resolved = findEpubFirstMainSpineIndex(entries);
    this.firstMainSpineIndex = resolved;
    return resolved;
  }

  private snapOffsetBackwardToWordStart(text: string, offset: number): number {
    if (offset <= 0 || offset >= text.length) return Math.max(0, offset);
    if (/\S/.test(text[offset]) && /\S/.test(text[offset - 1])) {
      let wordStart = offset;
      while (wordStart > 0 && offset - wordStart < 24 && /\S/.test(text[wordStart - 1])) {
        wordStart -= 1;
      }
      if (wordStart === 0 || /\s/.test(text[wordStart - 1])) {
        return wordStart;
      }
    }
    return offset;
  }

  private async findLiveVisibleViewportAnchor(callGeneration: number): Promise<
    | {
        kind: 'body';
        spineIndex: number;
        href: string;
        doc: Document;
        contents: { cfiBase?: string; cfiFromRange?: (range: Range) => string };
        partLabel: string | null;
        indexed: IndexedDocumentText;
        charOffset: number;
        locator: string;
      }
    | {
        kind: 'skipped';
        spineIndex: number;
        href: string;
        locator: string;
      }
    | null
  > {
    const manager = this.getViewManager();
    const isScrolledVertical = Boolean(
      manager &&
      !manager.isPaginated &&
      manager.settings?.axis !== 'horizontal' &&
      manager.container,
    );

    if (!isScrolledVertical || !manager?.container || !this.book) return null;

    const containerRect = manager.container.getBoundingClientRect();
    const views = (manager.views?.all?.() || manager.views?.displayed?.() || [])
      .filter((view) => Boolean(view?.displayed && view.contents?.document && typeof view.section?.index === 'number'));

    const visibleViews = views
      .map((view) => ({
        view,
        rect: (view.iframe || view.element).getBoundingClientRect(),
      }))
      .filter(({ rect }) => rect.height > 0 && rect.bottom > containerRect.top + 6 && rect.top < containerRect.bottom - 6)
      .sort((a, b) => a.rect.top - b.rect.top);

    const readingViewportY = containerRect.top + 14;
    let firstVisibleSkippedView: {
      spineIndex: number;
      href: string;
      locator: string;
    } | null = null;

    for (const { view, rect: viewRect } of visibleViews) {
      if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
      try {
        const spineIndex = view.section?.index ?? -1;
        const doc = view.contents?.document;
        if (spineIndex < 0 || !doc || (!doc.body && !doc.documentElement)) continue;

        const evaluation = await this.evaluateSpineSection(spineIndex, doc);
        if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
        if (evaluation && (evaluation.decision === 'skip' || evaluation.decision === 'part-divider')) {
          if (!firstVisibleSkippedView) {
            const skippedSection = this.book.spine.get(spineIndex);
            const skippedLocator =
              this.latestStartLocation?.index === spineIndex && this.latestStartLocation.cfi
                ? this.latestStartLocation.cfi
                : skippedSection?.href || '';
            firstVisibleSkippedView = {
              spineIndex,
              href: skippedSection?.href || '',
              locator: skippedLocator,
            };
          }
          continue;
        }

        const partLabel = await this.resolvePrecedingPartLabel(spineIndex);
        if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
        const { indexed, validPointIndices } = this.getCachedIndexedDocument(doc, partLabel);
        if (!indexed.text.trim() || validPointIndices.length === 0) continue;

        const docTargetY = Math.max(0, readingViewportY - viewRect.top);
        let chosenCharOffset = 0;

        if (docTargetY > 6) {
          let low = 0;
          let high = validPointIndices.length - 1;
          let bestIdx = validPointIndices[high];
          while (low <= high) {
            const mid = (low + high) >> 1;
            const candidateOffset = validPointIndices[mid];
            const point = indexed.points[candidateOffset];
            const pointRect = point ? this.getPointRectInIframe(doc, point) : null;
            if (!pointRect) {
              low = mid + 1;
              continue;
            }
            if (pointRect.bottom >= docTargetY) {
              bestIdx = candidateOffset;
              high = mid - 1;
            } else {
              low = mid + 1;
            }
          }
          chosenCharOffset = bestIdx;
        }

        const section = this.book.spine.get(spineIndex);
        const chosenPoint = indexed.points[chosenCharOffset] || indexed.points[validPointIndices[0]];
        const contentsObj = view.contents as { cfiBase?: string; cfiFromRange?: (range: Range) => string };
        let locator = section?.href || '';
        if (chosenPoint) {
          try {
            const range = doc.createRange();
            range.setStart(chosenPoint.node, chosenPoint.offset);
            range.collapse(true);
            const cfi = this.safeCfiFromRange(
              section,
              contentsObj,
              range,
              section?.href || '',
            );
            if (cfi) locator = cfi;
          } catch {
            // Keep href fallback
          }
        }

        return {
          kind: 'body',
          spineIndex,
          href: section?.href || '',
          doc,
          contents: contentsObj,
          partLabel,
          indexed,
          charOffset: chosenCharOffset,
          locator,
        };
      } catch (error) {
        if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
        log.warn('[Reader] Bỏ qua view EPUB lỗi khi lấy vị trí neo:', error);
        continue;
      }
    }

    if (firstVisibleSkippedView) {
      return {
        kind: 'skipped',
        spineIndex: firstVisibleSkippedView.spineIndex,
        href: firstVisibleSkippedView.href,
        locator: firstVisibleSkippedView.locator,
      };
    }

    return null;
  }

  async getCurrentTextUnit(): Promise<ReaderTextUnit | null> {
    const rendition = this.rendition;
    const book = this.book;
    if (!rendition || !book) return null;
    const callGeneration = this.navigationGeneration;

    let jumpedFromFrontMatter = false;
    let startCfi = '';
    let startIndex = -1;

    // Ưu tiên đo trực tiếp DOM iframe đang hiển thị (chế độ cuộn dọc) để bắt đúng dòng đầu màn hình.
    const liveAnchor = await this.findLiveVisibleViewportAnchor(callGeneration);
    if (this.destroyed || callGeneration !== this.navigationGeneration) return null;

    if (liveAnchor?.kind === 'body') {
      const firstMainIdx = liveAnchor.spineIndex <= 25
        ? await this.resolveFirstMainSpineIndex()
        : -1;
      if (this.destroyed || callGeneration !== this.navigationGeneration) return null;

      if (firstMainIdx > liveAnchor.spineIndex) {
        startIndex = firstMainIdx;
        startCfi = '';
        jumpedFromFrontMatter = true;
      } else {
        const inlineOffset = liveAnchor.spineIndex <= 25
          ? findInlineMainChapterStartOffset(liveAnchor.indexed.text)
          : 0;
        const jumpedInline = inlineOffset > 0 && liveAnchor.charOffset < inlineOffset;
        const chosenOffset = jumpedInline
          ? inlineOffset
          : this.snapOffsetBackwardToWordStart(liveAnchor.indexed.text, liveAnchor.charOffset);
        const section = book.spine.get(liveAnchor.spineIndex);
        if (section) {
          const activeContents = this.contentRanges.get(liveAnchor.spineIndex);
          const cfiFromRange = (textRange: Range) =>
            activeContents?.document === liveAnchor.doc
              ? activeContents.cfiFromRange(textRange)
              : this.safeCfiFromRange(section, liveAnchor.contents, textRange, section.href || '');
          const root = liveAnchor.doc.body || liveAnchor.doc.querySelector?.('body') || liveAnchor.doc.documentElement;
          const dummyRange = liveAnchor.doc.createRange();
          if (root) {
            dummyRange.selectNodeContents(root);
            dummyRange.collapse(true);
          }
          const unit = this.createTextUnit(
            liveAnchor.spineIndex,
            liveAnchor.doc,
            cfiFromRange,
            dummyRange,
            liveAnchor.locator || section.href || '',
            chosenOffset,
            liveAnchor.partLabel,
            liveAnchor.indexed,
          );
          if (unit.text.slice(unit.startOffset).trim().length > 0) {
            if (jumpedInline) {
              unit.jumpedFromFrontMatter = true;
              const startPos = await unit.positionAtOffset(unit.startOffset);
              unit.locator = startPos.locator || unit.locator;
            }
            return unit;
          }
        }
      }
    } else if (liveAnchor?.kind === 'skipped') {
      startIndex = liveAnchor.spineIndex;
      jumpedFromFrontMatter = true;
      if (startIndex <= 25) {
        const firstMainIdx = await this.resolveFirstMainSpineIndex();
        if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
        if (firstMainIdx > startIndex) {
          startIndex = firstMainIdx;
        }
      }
    }

    if (startIndex < 0) {
      let rawLocation: {
        start?: { cfi?: string; index?: number };
        cfi?: string;
        index?: number;
      } | undefined;
      try {
        rawLocation = await Promise.resolve(
          rendition.currentLocation() as unknown as {
            start?: { cfi?: string; index?: number };
            cfi?: string;
            index?: number;
          } | undefined,
        );
      } catch (error) {
        log.warn('[Reader] Không thể đọc vị trí hiện tại từ rendition:', error);
        rawLocation = undefined;
      }
      if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
      const renditionLocation = (
        rendition as unknown as { location?: { start?: { cfi?: string; index?: number } } }
      ).location?.start;
      const fallbackStart = renditionLocation || this.latestStartLocation;

      startCfi = rawLocation?.start?.cfi || rawLocation?.cfi || fallbackStart?.cfi || '';
      startIndex = typeof rawLocation?.start?.index === 'number'
        ? rawLocation.start.index
        : typeof rawLocation?.index === 'number'
          ? rawLocation.index
          : typeof fallbackStart?.index === 'number'
            ? fallbackStart.index
            : -1;

      if (startIndex < 0 || !startCfi) {
        try {
          const manager = this.getViewManager();
          const visibleView = manager?.visible?.()?.[0] || manager?.views?.displayed?.()?.[0];
          if (visibleView?.section) {
            if (startIndex < 0) startIndex = visibleView.section.index;
            if (!startCfi && visibleView.contents?.document) {
              const doc = visibleView.contents.document;
              const root = doc?.body || doc?.querySelector?.('body') || doc?.documentElement;
              const section = book.spine.get(visibleView.section.index);
              if (root && section && doc) {
                const initialRange = doc.createRange();
                initialRange.selectNodeContents(root);
                initialRange.collapse(true);
                startCfi = this.safeCfiFromRange(
                  section,
                  visibleView.contents as { cfiBase?: string; cfiFromRange?: (range: Range) => string },
                  initialRange,
                  section.href || '',
                );
              }
            }
          }
        } catch (error) {
          log.warn('[Reader] Không thể lấy section hiển thị hiện tại:', error);
        }
      }

      if (startIndex >= 0 && startIndex <= 25) {
        const firstMainIdx = await this.resolveFirstMainSpineIndex();
        if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
        if (firstMainIdx > startIndex) {
          startIndex = firstMainIdx;
          startCfi = '';
          jumpedFromFrontMatter = true;
        }
      }
    }

    if (startIndex < 0) return null;

    let pendingPartLabel: string | null = null;
    const maxScanSteps = Math.min(this.spineCount, 60);
    let scannedSteps = 0;

    for (
      let candidateIndex = startIndex;
      candidateIndex < this.spineCount && scannedSteps < maxScanSteps;
      candidateIndex += 1
    ) {
      if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
      scannedSteps += 1;
      const section = book.spine.get(candidateIndex);
      if (!section) continue;

      const isInitialSection = candidateIndex === startIndex && Boolean(startCfi);
      let range: Range | null = null;
      let doc: Document | null = null;

      if (isInitialSection) {
        // Ưu tiên lấy Range từ view iframe đang hiển thị để ownerDocument khớp với DOM được đánh chỉ mục.
        const activeView = this.getViewManager()?.views?.find?.(section);
        if (activeView?.contents?.range) {
          try {
            range = activeView.contents.range(startCfi) || null;
          } catch {
            range = null;
          }
        }
        if (!range) {
          try {
            range = rendition.getRange(startCfi) || null;
          } catch {
            range = null;
          }
        }
        if (!range) {
          try {
            range = (await book.getRange(startCfi)) || null;
          } catch (error) {
            log.warn('[Reader] Không thể lấy Range từ CFI; dùng vị trí đầu chương.', {
              index: candidateIndex,
              cfi: startCfi,
              error,
            });
          }
        }
        doc = range?.startContainer?.ownerDocument || activeView?.contents?.document || null;
      }

      if (!doc || (!doc.body && !doc.documentElement)) {
        doc = await this.loadSectionDocument(candidateIndex);
      }
      if (!doc || (!doc.body && !doc.documentElement)) {
        range = null;
        continue;
      }

      const evaluation = await this.evaluateSpineSection(candidateIndex, doc);
      if (!evaluation || evaluation.decision === 'skip') {
        if (evaluation && evaluation.reason !== 'empty') {
          pendingPartLabel = null;
        }
        if (candidateIndex === startIndex) {
          jumpedFromFrontMatter = true;
        }
        continue;
      }
      if (evaluation.decision === 'part-divider') {
        pendingPartLabel = evaluation.partLabel || evaluation.title || pendingPartLabel;
        if (candidateIndex === startIndex) {
          jumpedFromFrontMatter = true;
        }
        continue;
      }

      const partLabel = pendingPartLabel ?? await this.resolvePrecedingPartLabel(candidateIndex);
      pendingPartLabel = null;

      const root = doc?.body || doc?.querySelector?.('body') || doc?.documentElement;
      if (!root) continue;

      try {
        if (!range || !range.startContainer?.ownerDocument) {
          range = doc.createRange();
          range.selectNodeContents(root);
          range.collapse(true);
        }

        if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
        const activeContents = this.contentRanges.get(candidateIndex);
        const cfiFromRange = (textRange: Range) =>
          activeContents?.document === doc
            ? activeContents.cfiFromRange(textRange)
            : this.safeCfiFromRange(section, null, textRange, section.href || '');
        const fallbackLocator = isInitialSection
          ? startCfi
          : cfiFromRange(range) || section.href || '';

        const unit = this.createTextUnit(
          candidateIndex,
          doc,
          cfiFromRange,
          range,
          fallbackLocator,
          isInitialSection ? undefined : 0,
          partLabel,
        );
        if (unit.text.slice(unit.startOffset).trim().length > 0) {
          const inlineOffset = candidateIndex <= 25
            ? findInlineMainChapterStartOffset(unit.text)
            : 0;
          const jumpedInline = inlineOffset > 0 && unit.startOffset < inlineOffset;
          if (jumpedInline) {
            unit.startOffset = inlineOffset;
            jumpedFromFrontMatter = true;
          }
          if (jumpedFromFrontMatter) {
            unit.jumpedFromFrontMatter = true;
          }
          if (!isInitialSection || jumpedFromFrontMatter) {
            const startPos = await unit.positionAtOffset(unit.startOffset);
            unit.locator = startPos.locator || unit.locator;
          }
          return unit;
        }
      } catch (error) {
        if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
        log.warn('[Reader] Bỏ qua spine section lỗi khi tạo unit đọc:', {
          sectionIndex: candidateIndex,
          error,
        });
        continue;
      }
    }

    return null;
  }

  async getAdjacentTextUnit(
    sourceId: string,
    direction: -1 | 1,
    options?: ReaderTextUnitOptions,
  ): Promise<ReaderTextUnit | null> {
    const book = this.book;
    if (!book) return null;
    const prefix = 'epub:';
    const currentIndex = sourceId.startsWith(prefix)
      ? Number(sourceId.slice(prefix.length))
      : Number.NaN;
    if (!Number.isInteger(currentIndex)) return null;

    let pendingPartLabel: string | null = null;
    const maxScanSteps = this.spineCount;
    let scannedSteps = 0;

    for (
      let candidateIndex = currentIndex + direction;
      candidateIndex >= 0 && candidateIndex < this.spineCount && scannedSteps < maxScanSteps;
      candidateIndex += direction
    ) {
      if (this.destroyed || options?.signal?.aborted) return null;
      scannedSteps += 1;
      const section = book.spine.get(candidateIndex);
      if (!section) continue;

      const doc = await this.loadSectionDocument(candidateIndex);
      if (!doc || (!doc.body && !doc.documentElement)) continue;

      const evaluation = await this.evaluateSpineSection(candidateIndex, doc);
      if (!evaluation || evaluation.decision === 'skip') {
        if (direction > 0 && evaluation && evaluation.reason !== 'empty') {
          pendingPartLabel = null;
        }
        continue;
      }
      if (evaluation.decision === 'part-divider') {
        if (direction > 0) {
          pendingPartLabel = evaluation.partLabel || evaluation.title || pendingPartLabel;
        }
        continue;
      }

      const partLabel = direction > 0
        ? (pendingPartLabel ?? await this.resolvePrecedingPartLabel(candidateIndex))
        : await this.resolvePrecedingPartLabel(candidateIndex);
      pendingPartLabel = null;

      const root = doc?.body || doc?.querySelector?.('body') || doc?.documentElement;
      if (!root) continue;

      try {
        if (this.destroyed || options?.signal?.aborted) return null;
        const range = doc.createRange();
        range.selectNodeContents(root);
        range.collapse(true);
        const rendered = this.contentRanges.get(candidateIndex);
        const cfiFromRange = (textRange: Range) =>
          rendered?.document === doc
            ? rendered.cfiFromRange(textRange)
            : this.safeCfiFromRange(section, null, textRange, section.href || '');
        const locator = cfiFromRange(range) || section.href || '';
        const unit = this.createTextUnit(
          candidateIndex,
          doc,
          cfiFromRange,
          range,
          locator,
          0,
          partLabel,
        );
        if (unit.text.trim().length > 0) {
          const startPos = await unit.positionAtOffset(unit.startOffset);
          unit.locator = startPos.locator || unit.locator;
          return unit;
        }
      } catch (error) {
        if (this.destroyed || options?.signal?.aborted) return null;
        log.warn('[Reader] Bỏ qua spine section lỗi khi chuyển chương đọc:', {
          sectionIndex: candidateIndex,
          error,
        });
        continue;
      }
    }

    return null;
  }

  getContents(): ReaderContentsItem[] {
    return this.contents;
  }

  async getSampleText(): Promise<string> {
    if (!this.book || this.destroyed) return '';
    const chunks: string[] = [];
    let totalLength = 0;
    const maxSectionsToScan = Math.min(this.spineCount, 24);
    for (let i = 0; i < maxSectionsToScan && totalLength < 2400; i += 1) {
      if (this.destroyed) break;
      const evaluation = await this.evaluateSpineSection(i);
      if (!evaluation || evaluation.decision !== 'keep') continue;
      const cleaned = evaluation.cleanedText.trim();
      if (!cleaned) continue;
      const slice = cleaned.slice(0, 2400 - totalLength);
      chunks.push(slice);
      totalLength += slice.length;
    }
    return chunks.join('\n').slice(0, 2600);
  }

  private getCachedIndexedDocument(
    doc: Document,
    partLabel: string | null,
  ): {
    partLabel: string | null;
    indexed: IndexedDocumentText;
    validPointIndices: number[];
  } {
    const cached = this.indexedDocumentCache.get(doc);
    if (cached && cached.partLabel === partLabel) {
      return cached;
    }
    const indexed = indexDocumentText(doc, partLabel);
    const validPointIndices: number[] = [];
    for (let i = 0; i < indexed.points.length; i += 1) {
      if (indexed.points[i]) {
        validPointIndices.push(i);
      }
    }
    const entry = { partLabel, indexed, validPointIndices };
    this.indexedDocumentCache.set(doc, entry);
    return entry;
  }

  private getPointRectInIframe(doc: Document, point: TextPoint): DOMRect | null {
    try {
      const range = doc.createRange();
      range.setStart(point.node, point.offset);
      range.setEnd(point.node, Math.min(point.node.data.length, point.offset + 1));
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0) {
        const rects = range.getClientRects();
        return rects.length > 0 ? rects[0] : null;
      }
      return rect;
    } catch {
      return null;
    }
  }

  async getCurrentAnchorPosition(): Promise<ReaderAnchorPosition | null> {
    const callGeneration = this.navigationGeneration;
    const liveAnchor = await this.findLiveVisibleViewportAnchor(callGeneration);
    if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
    if (liveAnchor?.kind === 'body') {
      const visibleExcerpt = liveAnchor.indexed.text
        .slice(liveAnchor.charOffset, liveAnchor.charOffset + 240)
        .trim();
      return {
        spineIndex: liveAnchor.spineIndex,
        href: liveAnchor.href,
        locator: liveAnchor.locator,
        charOffset: liveAnchor.charOffset,
        textLength: liveAnchor.indexed.text.length,
        ...(visibleExcerpt ? { visibleExcerpt } : {}),
      };
    }
    if (liveAnchor?.kind === 'skipped') {
      return {
        spineIndex: liveAnchor.spineIndex,
        href: liveAnchor.href,
        locator: liveAnchor.locator,
        charOffset: 0,
        textLength: 0,
      };
    }

    if (this.destroyed || callGeneration !== this.navigationGeneration) return null;
    const unit = await this.getCurrentTextUnit().catch(() => null);
    if (!unit || this.destroyed || callGeneration !== this.navigationGeneration) return null;
    const prefix = 'epub:';
    const spineIndex = unit.id.startsWith(prefix)
      ? Number(unit.id.slice(prefix.length))
      : -1;
    if (!Number.isInteger(spineIndex) || spineIndex < 0) return null;
    const section = this.book?.spine.get(spineIndex);
    const visibleExcerpt = unit.text.slice(unit.startOffset, unit.startOffset + 240).trim();
    return {
      spineIndex,
      href: section?.href || '',
      locator: unit.locator,
      charOffset: unit.startOffset,
      textLength: unit.text.length,
      ...(visibleExcerpt ? { visibleExcerpt } : {}),
    };
  }

  async resolveSectionOffsetLocation(
    spineIndex: number,
    charOffset: number,
    textHint?: string,
    chapterLengthHint?: number,
  ): Promise<ReaderLocation | null> {
    const book = this.book;
    if (!book || this.destroyed) return null;
    const section = book.spine.get(spineIndex);
    if (!section) return null;

    const doc = await this.loadSectionDocument(spineIndex);
    if (!doc) {
      const progress = Math.min(1, Math.max(0, spineIndex / Math.max(1, this.spineCount)));
      return {
        locator: section.href || '',
        progress,
        resumeOffset: Math.max(0, charOffset),
        locatorProgress: 0,
      };
    }

    const partLabel = await this.resolvePrecedingPartLabel(spineIndex);
    const { indexed } = this.getCachedIndexedDocument(doc, partLabel);
    const activeContents = this.contentRanges.get(spineIndex);
    const cfiFromRange = (textRange: Range) =>
      activeContents?.document === doc
        ? activeContents.cfiFromRange(textRange)
        : this.safeCfiFromRange(section, null, textRange, section.href || '');

    const scaledOffset =
      chapterLengthHint && chapterLengthHint > 0 && indexed.text.length > 0
        ? Math.round((charOffset / chapterLengthHint) * indexed.text.length)
        : charOffset;
    const excerptOffset = textHint && textHint.trim().length >= 8
      ? findNormalizedExcerptMatchOffset(indexed.text, textHint, scaledOffset)
      : null;

    const safeOffset = excerptOffset !== null
      ? Math.max(0, Math.min(indexed.text.length, excerptOffset))
      : Math.max(0, Math.min(indexed.text.length, Math.round(scaledOffset)));
    const pointIndex = Math.min(Math.max(0, indexed.points.length - 1), safeOffset);
    let point: TextPoint | null = indexed.points[pointIndex] || null;
    for (let idx = pointIndex; !point && idx < indexed.points.length; idx += 1) {
      point = indexed.points[idx] || null;
    }
    for (let idx = pointIndex; !point && idx >= 0; idx -= 1) {
      point = indexed.points[idx] || null;
    }

    let locator = section.href || '';
    if (point) {
      try {
        const range = doc.createRange();
        range.setStart(point.node, point.offset);
        range.collapse(true);
        locator = cfiFromRange(range);
      } catch {
        locator = section.href || '';
      }
    }

    let progress = (spineIndex + Math.min(1, safeOffset / Math.max(1, indexed.text.length))) /
      Math.max(1, this.spineCount);
    try {
      if (locator.startsWith('epubcfi(') && this.book?.locations.length()) {
        const percentage = this.book.locations.percentageFromCfi(locator);
        if (Number.isFinite(percentage)) progress = percentage;
      }
    } catch {
      // Keep fallback progress
    }

    const isLastContentPage =
      this.spineCount > 0 &&
      (spineIndex > this.lastContentSpineIndex ||
        (spineIndex === this.lastContentSpineIndex && safeOffset >= Math.max(0, indexed.text.length - 1)));
    return {
      locator,
      progress: Math.min(1, Math.max(0, progress)),
      resumeOffset: safeOffset,
      locatorProgress: Math.min(1, Math.max(0, safeOffset / Math.max(1, indexed.text.length))),
      isLastContentPage,
    };
  }

  async goToSectionOffset(
    spineIndex: number,
    charOffset: number,
    smooth = false,
    options?: {
      textHint?: string;
      chapterLengthHint?: number;
      onlyIfOutOfView?: boolean;
    },
  ): Promise<{ location: ReaderLocation; scrolled: boolean } | null> {
    const callGeneration = this.navigationGeneration;
    const resolved = await this.resolveSectionOffsetLocation(
      spineIndex,
      charOffset,
      options?.textHint,
      options?.chapterLengthHint,
    );
    if (!resolved || !resolved.locator || this.destroyed || callGeneration !== this.navigationGeneration) {
      return null;
    }
    if (smooth) {
      const scrolled = await this.syncTtsPositionInternal(resolved.locator);
      return { location: resolved, scrolled };
    }
    if (options?.onlyIfOutOfView) {
      const manager = this.getViewManager();
      const targetSection = this.book?.spine.get(spineIndex);
      const isScrolledVertical = Boolean(
        manager &&
        !manager.isPaginated &&
        manager.settings?.axis !== 'horizontal',
      );
      const view = targetSection ? manager?.views?.find?.(targetSection) : undefined;
      const container = manager?.container;
      const doc = view?.contents?.document;
      if (isScrolledVertical && view?.displayed && doc && container) {
        const offset = this.findTargetOffsetInDocument(doc, resolved.locator, '', view.contents);
        const targetY = Math.round(getViewTopInContainer(container, view) + offset.top);
        const viewTop = container.scrollTop;
        const viewHeight = Math.max(container.clientHeight, 1);
        if (targetY >= viewTop + 8 && targetY <= viewTop + viewHeight * 0.72) {
          return { location: resolved, scrolled: false };
        }
      }
    }
    await this.goTo(resolved.locator);
    return { location: resolved, scrolled: true };
  }

  private resolveArchivePathForSection(href?: string): string {
    if (!href) return '';
    return normalizeEpubArchivePath(href, this.opfPath);
  }

  private async loadSectionDocument(sectionIndex: number): Promise<Document | null> {
    const rendered = this.contentRanges.get(sectionIndex);
    if (rendered?.document) return rendered.document;
    const section = this.book?.spine.get(sectionIndex);
    if (!section || !this.book) return null;
    try {
      const loaded = await section.load(this.book.load.bind(this.book)) as unknown;
      return this.resolveSectionDocument(section, loaded);
    } catch (error) {
      log.warn('[Reader] Không thể nạp tài liệu spine EPUB:', { sectionIndex, error });
      return null;
    }
  }

  private async evaluateSpineSection(
    sectionIndex: number,
    providedDoc?: Document | null,
  ): Promise<EpubSpineEvaluationResult | null> {
    const cached = this.sectionEvaluations.get(sectionIndex);
    if (cached) return cached;

    try {
      const section = this.book?.spine?.get?.(sectionIndex);
      if (!section) return null;
      const doc = providedDoc ?? await this.loadSectionDocument(sectionIndex);
      if (!doc || (!doc.body && !doc.documentElement)) {
        const emptyEval: EpubSpineEvaluationResult = {
          decision: 'skip',
          reason: 'empty',
          cleanedText: '',
          wordCount: 0,
          title: '',
        };
        this.sectionEvaluations.set(sectionIndex, emptyEval);
        return emptyEval;
      }

      const archiveHref = this.resolveArchivePathForSection(section.href);
      const navPath = normalizeEpubArchivePath(this.book?.packaging?.navPath || '', this.opfPath);
      const ncxPath = normalizeEpubArchivePath(this.book?.packaging?.ncxPath || '', this.opfPath);

      const evaluation = classifyEpubSpineItem({
        spineIndex: sectionIndex,
        href: archiveHref || section.href || '',
        linear: (section as unknown as { linear?: boolean | string }).linear,
        properties: (section as unknown as { properties?: string[] | string }).properties,
        guideTypes: archiveHref ? this.guideTypesByHref.get(archiveHref) : undefined,
        landmarkTypes: archiveHref ? this.landmarksByHref.get(archiveHref) : undefined,
        tocLabel: archiveHref ? this.tocLabelsByHref.get(archiveHref) : undefined,
        navPath,
        ncxPath,
        doc,
      });

      this.sectionEvaluations.set(sectionIndex, evaluation);
      return evaluation;
    } catch (error) {
      log.warn('[Reader] Bỏ qua lỗi đánh giá spine section EPUB:', { sectionIndex, error });
      return {
        decision: 'skip',
        reason: 'empty',
        cleanedText: '',
        wordCount: 0,
        title: '',
      };
    }
  }

  private async resolvePrecedingPartLabel(sectionIndex: number): Promise<string | null> {
    try {
      if (this.destroyed || !this.book || !this.book.spine) return null;
      for (let idx = sectionIndex - 1; idx >= Math.max(0, sectionIndex - 3); idx -= 1) {
        const prevEval = await this.evaluateSpineSection(idx);
        if (!prevEval) break;
        if (prevEval.decision === 'part-divider') {
          return prevEval.partLabel || prevEval.title || null;
        }
        if (prevEval.decision === 'skip' && prevEval.reason === 'empty') {
          continue;
        }
        break;
      }
    } catch (error) {
      log.warn('[Reader] Bỏ qua lỗi giải quyết nhãn phần trước:', error);
      return null;
    }
    return null;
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

  private findSpineSection(pathPart: string): ReturnType<Book['spine']['get']> | null {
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

  private isViewLive(view: EpubInternalView | undefined | null): view is EpubInternalView {
    return Boolean(
      view &&
      view.displayed &&
      view.element?.isConnected &&
      view.contents?.document?.defaultView?.frameElement?.isConnected,
    );
  }

  private clearTransitionMask(generation?: number): void {
    if (!this.maskedContainer) return;
    if (
      generation !== undefined &&
      !this.destroyed &&
      generation !== this.navigationGeneration
    ) {
      return;
    }
    if (this.maskedContainerTimer !== null) {
      clearTimeout(this.maskedContainerTimer);
      this.maskedContainerTimer = null;
    }
    this.maskedContainer.style.opacity = '';
    this.maskedContainer = null;
  }

  private isViewVisiblyRendered(view: EpubInternalView, containerRect?: DOMRect | null): boolean {
    return hasEpubViewVisibleRect(view, containerRect);
  }

  private hasVisibleViewportView(): boolean {
    const manager = this.getViewManager();
    const views = manager?.views?.all?.() || [];
    if (views.length === 0) return false;
    const containerRect = manager?.container?.getBoundingClientRect?.() ?? null;
    return views.some((view) => this.isViewVisiblyRendered(view, containerRect));
  }

  private async displayInitialFallback(rendition: Rendition): Promise<void> {
    if (this.destroyed) return;
    const manager = this.getViewManager();
    if (manager?.container && !manager.settings?.fullsize) {
      manager.ignore = manager.container.scrollTop !== 0 || manager.container.scrollLeft !== 0;
      manager.container.scrollTop = 0;
      manager.container.scrollLeft = 0;
      manager.scrollTop = 0;
      manager.scrollLeft = 0;
    }
    const generation = this.navigationGeneration;
    await rendition.display(undefined);
    if (this.destroyed || generation !== this.navigationGeneration) return;
    const firstViewIndex = this.getViewManager()?.views?.all?.()?.[0]?.section?.index ?? 0;
    await this.waitForViewRendered(firstViewIndex, generation);
    if (this.destroyed || generation !== this.navigationGeneration) return;
    await this.waitForSurroundingViewsSettled(firstViewIndex, generation);
    if (this.destroyed || generation !== this.navigationGeneration) return;
    this.ensureDisplayedViewsVisible();
    await rendition.reportLocation();
  }

  private async recoverViewportIfEmpty(preferredLocator?: string): Promise<void> {
    if (this.destroyed || !this.rendition || !this.book) return;
    if (this.viewportRecoveryInFlight) {
      return this.viewportRecoveryInFlight;
    }
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        await nextAnimationFrameOrTick();
        if (this.destroyed || !this.rendition || !this.book) return;
        this.ensureDisplayedViewsVisible();
        if (this.hasVisibleViewportView()) return;

        const targetLocator = preferredLocator?.trim();
        if (targetLocator) {
          try {
            await this.goToInternal(targetLocator);
            this.ensureDisplayedViewsVisible();
            if (this.hasVisibleViewportView()) return;
          } catch (error) {
            log.warn('[Reader] Khôi phục viewport tại vị trí đang đọc thất bại:', error);
          }
        }
        if (this.destroyed || !this.rendition) return;
        await this.displayInitialFallback(this.rendition);
      } finally {
        if (this.viewportRecoveryInFlight === task) {
          this.viewportRecoveryInFlight = null;
        }
      }
    })();
    this.viewportRecoveryInFlight = task;
    return task;
  }

  private ensureDisplayedViewsVisible(): void {
    const manager = this.getViewManager();
    const views = manager?.views?.all?.() || [];
    for (const view of views) {
      if (!view.displayed) continue;
      if (view.contents?.document) {
        this.applyThemeToDocument(view.contents.document);
      }
      view.expand?.();
      view.show?.();
    }
    if (manager?.container?.style.opacity === '0' && !this.maskedContainer) {
      manager.container.style.opacity = '';
    }
  }

  refreshViewport(): void {
    if (this.destroyed) return;
    this.ensureDisplayedViewsVisible();
    if (!this.hasVisibleViewportView()) {
      void this.recoverViewportIfEmpty(
        resolveResizeFallbackLocator(
          undefined,
          this.latestStartLocation?.cfi,
          (this.rendition as { location?: { start?: { cfi?: string } } } | null)?.location?.start?.cfi,
          this.initialLocator,
        ),
      );
      return;
    }
    const views = this.getViewManager()?.views?.all?.() || [];
    for (const view of views) {
      if (view.displayed && view.iframe) {
        scheduleCompositorRepaintFrame(view.iframe);
      }
    }
  }

  private patchView(view: EpubInternalView | undefined | null, manager?: EpubInternalManager): void {
    if (!view) return;
    const isScrolledVertical = Boolean(
      manager &&
      !manager.isPaginated &&
      manager.settings?.axis !== 'horizontal',
    );

    if (!view.__khosachPatchedView) {
      view.__khosachPatchedView = true;
      view.show = () => {
        const alreadyVisible =
          view.element?.style?.visibility === 'visible' &&
          (!view.iframe || view.iframe.style.visibility === 'visible');
        if (alreadyVisible) return;
        if (view.element) view.element.style.visibility = 'visible';
        if (view.iframe) {
          view.iframe.style.visibility = 'visible';
          scheduleCompositorRepaintFrame(view.iframe);
        }
        view.emit?.('shown', view);
      };

      if (typeof view.locationOf === 'function') {
        const originalLocationOf = view.locationOf.bind(view);
        view.locationOf = (target: string) => {
          try {
            return originalLocationOf(target);
          } catch (err) {
            log.warn('[ReaderEngine] Ignored error in view.locationOf:', { target, err });
            return { left: 0, top: 0 };
          }
        };
      }

      if ((view as any).destroy) {
        const originalDestroy = (view as any).destroy.bind(view);
        (view as any).destroy = () => {
          try {
            if (view.element && !(view.element as any).__khosachRemoveChildPatched) {
              const origElRemove = view.element.removeChild.bind(view.element);
              view.element.removeChild = function <T extends Node>(child: T): T {
                try {
                  if (child && child.parentNode === this) {
                    return origElRemove(child);
                  }
                } catch {}
                return child;
              };
              (view.element as any).__khosachRemoveChildPatched = true;
            }
            return originalDestroy();
          } catch (err) {
            log.warn('[ReaderView] Ignored error during view.destroy():', err);
          }
        };
      }
    }

    const contents = view.contents;
    if (isScrolledVertical && contents?.size && !contents.__khosachPatchedSize) {
      contents.__khosachPatchedSize = true;
      const originalSize = contents.size.bind(contents);
      let lastVerticalWidth: number | null = null;
      contents.size = (width?: number | null, height?: number | null) => {
        if (
          lastVerticalWidth !== null &&
          (height === null || height === undefined) &&
          typeof width === 'number' &&
          Math.abs(width - lastVerticalWidth) < 0.5
        ) {
          const win = contents.document?.defaultView;
          if (win && (win.scrollY !== 0 || win.scrollX !== 0)) {
            win.scrollTo(0, 0);
          }
          return;
        }
        if ((height === null || height === undefined) && typeof width === 'number') {
          lastVerticalWidth = width;
        }
        originalSize(width, height);
      };
    }
  }

  private patchContinuousManager(): void {
    const manager = this.getViewManager();
    if (!manager || manager.__patchedByKhoSach) return;
    manager.__patchedByKhoSach = true;

    if (manager.container) {
      manager.container.style.overflowAnchor = 'none';
      if (!(manager.container as any).__khosachRemoveChildPatched) {
        const origRemoveChild = manager.container.removeChild.bind(manager.container);
        manager.container.removeChild = function <T extends Node>(child: T): T {
          try {
            if (child && child.parentNode === this) {
              return origRemoveChild(child);
            }
          } catch {
            // Bỏ qua lỗi NotFoundError nếu node đã bị gỡ hoặc view bị hủy trước đó
          }
          return child;
        };
        (manager.container as any).__khosachRemoveChildPatched = true;
      }
    }

    if (manager.views && !(manager.views as any).__khosachPatched) {
      (manager.views as any).__khosachPatched = true;
      const origViewsDestroy = (manager.views as any).destroy?.bind(manager.views);
      if (origViewsDestroy) {
        (manager.views as any).destroy = (v: any) => {
          try {
            return origViewsDestroy(v);
          } catch (err) {
            log.warn('[ReaderView] Ignored error during views.destroy:', err);
          }
        };
      }
      const origViewsClear = (manager.views as any).clear?.bind(manager.views);
      if (origViewsClear) {
        (manager.views as any).clear = () => {
          try {
            return origViewsClear();
          } catch (err) {
            log.warn('[ReaderView] Ignored error during views.clear:', err);
          }
        };
      }
    }

    const existingViews = manager.views?.all?.() || [];
    for (const view of existingViews) {
      this.patchView(view, manager);
    }

    const originalCreateView = manager.createView?.bind(manager);
    if (originalCreateView) {
      manager.createView = (section: unknown, forceRight?: boolean) => {
        const view = originalCreateView(section, forceRight);
        this.patchView(view, manager);
        return view;
      };
    }

    const originalResize = manager.resize?.bind(manager);
    if (originalResize) {
      manager.resize = (width?: number, height?: number, epubcfi?: string) => {
        const isScrolledVertical = !manager.isPaginated && manager.settings?.axis !== 'horizontal';
        const stageSize = manager.stage?.size?.();
        const currentStageWidth = manager._stageSize?.width ?? stageSize?.width ?? 0;
        const currentStageHeight = manager._stageSize?.height ?? stageSize?.height ?? 0;
        const targetWidth = typeof width === 'number' && width > 0
          ? width
          : stageSize?.width ?? currentStageWidth;
        const targetHeight = typeof height === 'number' && height > 0
          ? height
          : stageSize?.height ?? currentStageHeight;
        const activeViewCount = manager.views?.all?.()?.length ?? 0;

        if (isScrolledVertical && activeViewCount > 0) {
          if (currentStageWidth > 0 && targetWidth > 0 && Math.abs(targetWidth - currentStageWidth) < 4) {
            if (manager._stageSize) {
              manager._stageSize.height = targetHeight;
            }
            if (manager.container) {
              manager.container.style.height = `${targetHeight}px`;
              manager._bounds = manager.bounds?.() ?? manager._bounds;
            }
            if (manager.viewSettings) manager.viewSettings.height = targetHeight;
            if (manager.layout) manager.layout.height = targetHeight;
            return;
          }
        } else if (
          activeViewCount > 0 &&
          currentStageWidth > 0 &&
          currentStageHeight > 0 &&
          Math.abs(targetWidth - currentStageWidth) < 2 &&
          Math.abs(targetHeight - currentStageHeight) < 2
        ) {
          return;
        }

        const fallbackCfi = resolveResizeFallbackLocator(
          epubcfi,
          this.latestStartLocation?.cfi,
          (this.rendition as { location?: { start?: { cfi?: string } } } | null)?.location?.start?.cfi,
          this.initialLocator,
        );
        originalResize(width, height, fallbackCfi);
        const postResizeViewCount = manager.views?.all?.()?.length ?? 0;
        const hasLocationStart = Boolean(
          (this.rendition as { location?: { start?: unknown } } | null)?.location?.start,
        );
        if (!hasLocationStart && postResizeViewCount === 0) {
          void this.recoverViewportIfEmpty(fallbackCfi);
        }
      };
    }

    if (manager.isPaginated) return;

    manager.__khosachSetProgrammaticScroll = (
      top: number,
      left: number,
      durationMs = 140,
      targetTop?: number,
    ) => {
      manager.__khosachProgrammaticGuard = {
        top,
        left,
        expiresAt: Date.now() + durationMs,
        targetTop: targetTop ?? top,
      };
    };

    const originalOnScroll = manager.onScroll?.bind(manager);
    if (originalOnScroll) {
      const wrappedOnScroll = () => {
        const guard = manager.__khosachProgrammaticGuard;
        let isGuardedProgrammatic = false;
        if (guard && manager.container && !manager.settings?.fullsize) {
          const currentTop = manager.container.scrollTop;
          const currentLeft = manager.container.scrollLeft;
          const minTop = Math.min(guard.top, guard.targetTop ?? guard.top) - 6;
          const maxTop = Math.max(guard.top, guard.targetTop ?? guard.top) + 6;
          if (
            Date.now() <= guard.expiresAt &&
            currentTop >= minTop &&
            currentTop <= maxTop &&
            Math.abs(currentLeft - guard.left) <= 6
          ) {
            manager.ignore = true;
            isGuardedProgrammatic = true;
          } else {
            manager.__khosachProgrammaticGuard = null;
            if (this.navigatingSuppressionDepth === 0) {
              manager.ignore = false;
            }
          }
        }
        if (!isGuardedProgrammatic && !manager.ignore) {
          this.onUserActivity?.('scroll');
        }
        originalOnScroll();
      };
      manager.onScroll = wrappedOnScroll;
      const scroller: EventTarget | undefined = manager.settings?.fullsize
        ? window
        : manager.container;
      if (scroller && manager._onScroll) {
        scroller.removeEventListener('scroll', manager._onScroll);
        manager._onScroll = wrappedOnScroll;
        scroller.addEventListener('scroll', manager._onScroll);
      }
    }

    const originalErase = manager.erase?.bind(manager);
    if (originalErase) {
      manager.erase = (view: EpubInternalView, above?: unknown) => {
        try {
          if (view?.element?.isConnected) {
            const rect = view.element.getBoundingClientRect();
            const liveHeight = rect.height > 0 ? rect.height : view.element.offsetHeight || 0;
            const liveWidth = rect.width > 0 ? rect.width : view.element.offsetWidth || 0;
            if (liveHeight > 0 || liveWidth > 0) {
              view.elementBounds = { width: liveWidth, height: liveHeight };
            }
          }
          originalErase(view, above);
        } catch (err) {
          log.warn('[ReaderView] Ignored error during manager.erase:', err);
        }
        if (manager.container && !manager.settings?.fullsize) {
          manager.scrollTop = manager.container.scrollTop;
          manager.scrollLeft = manager.container.scrollLeft;
          manager.__khosachSetProgrammaticScroll?.(manager.container.scrollTop, manager.container.scrollLeft);
        }
      };
    }

    const originalScrollTo = manager.scrollTo?.bind(manager);
    if (originalScrollTo) {
      manager.scrollTo = (x: number, y: number, silent?: boolean) => {
        const container = manager.container;
        const prevTop = container?.scrollTop ?? 0;
        const prevLeft = container?.scrollLeft ?? 0;
        originalScrollTo(x, y, silent);
        if (container && !manager.settings?.fullsize) {
          // Đồng bộ ngay scrollTop/scrollLeft để ContinuousViewManager.check() trong microtask
          // không đọc nhầm offset cũ trước khi sự kiện DOM 'scroll' kịp phát sinh.
          manager.scrollTop = container.scrollTop;
          manager.scrollLeft = container.scrollLeft;
          if (silent) {
            if (
              Math.abs(container.scrollTop - prevTop) < 1 &&
              Math.abs(container.scrollLeft - prevLeft) < 1
            ) {
              manager.ignore = false;
            } else {
              manager.__khosachSetProgrammaticScroll?.(container.scrollTop, container.scrollLeft);
            }
          }
        }
      };
    }

    const originalScrollBy = manager.scrollBy?.bind(manager);
    if (originalScrollBy) {
      manager.scrollBy = (x: number, y: number, silent?: boolean) => {
        const container = manager.container;
        const prevTop = container?.scrollTop ?? 0;
        const prevLeft = container?.scrollLeft ?? 0;
        originalScrollBy(x, y, silent);
        if (container && !manager.settings?.fullsize) {
          manager.scrollTop = container.scrollTop;
          manager.scrollLeft = container.scrollLeft;
          if (silent) {
            if (
              Math.abs(container.scrollTop - prevTop) < 1 &&
              Math.abs(container.scrollLeft - prevLeft) < 1
            ) {
              manager.ignore = false;
            } else {
              manager.__khosachSetProgrammaticScroll?.(container.scrollTop, container.scrollLeft);
            }
          }
        }
      };
    }

    const originalUpdate = manager.update?.bind(manager);
    if (originalUpdate) {
      manager.update = async (offset?: number) => {
        const result = await originalUpdate(offset);
        if (!this.destroyed && this.navigatingSuppressionDepth === 0) {
          this.ensureDisplayedViewsVisible();
        }
        return result;
      };
    }

    const originalCurrentLocation = manager.currentLocation?.bind(manager);
    if (originalCurrentLocation && manager.scrolledLocation) {
      manager.currentLocation = () => {
        const isScrolledVertical = !manager.isPaginated && manager.settings?.axis !== 'horizontal';
        if (
          isScrolledVertical &&
          manager.mapping &&
          manager.layout &&
          manager._stageSize?.width &&
          manager._stageSize.width > 0 &&
          manager.container &&
          Math.abs(manager.container.clientWidth - manager._stageSize.width) < 2
        ) {
          return manager.scrolledLocation!();
        }
        return originalCurrentLocation();
      };
    }

    const originalMoveTo = manager.moveTo?.bind(manager);
    if (originalMoveTo) {
      manager.moveTo = (offset: { left: number; top: number }, width: number) => {
        if (!manager.isPaginated && manager.settings?.axis !== 'horizontal' && manager.container) {
          const currentView = manager.views?.first?.();
          const viewTop = currentView ? getViewTopInContainer(manager.container, currentView) : 0;
          const targetTop = Math.max(0, Math.round(viewTop + (offset?.top ?? 0)));
          manager.scrollTo?.(0, targetTop, true);
          return;
        }
        originalMoveTo(offset, width);
      };
    }
  }

  private async waitForViewRendered(sectionIndex: number, generation: number): Promise<void> {
    const existing = this.contentRanges.get(sectionIndex);
    const hasLiveDocument = Boolean(existing?.document?.defaultView?.frameElement?.isConnected);
    if (!hasLiveDocument) {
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
        window.setTimeout(finish, 450);
      });
    }
    if (this.destroyed || generation !== this.navigationGeneration) return;
    await nextAnimationFrameOrTick();
  }

  private async waitForSurroundingViewsSettled(sectionIndex: number, generation: number): Promise<void> {
    const manager = this.getViewManager();
    if (!manager) return;
    if (typeof manager.fill === 'function') {
      await manager.fill();
      if (this.destroyed || generation !== this.navigationGeneration) return;
    }
    const views = manager.views?.all?.() || [];
    const precedingView = views.find((item) => item.section?.index === sectionIndex - 1);
    const precedingReady = Boolean(
      this.contentRanges.get(sectionIndex - 1)?.document?.defaultView?.frameElement?.isConnected,
    );
    if (precedingView && !precedingReady) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const list = this.renderedWaiters.get(sectionIndex - 1) || [];
        list.push(finish);
        this.renderedWaiters.set(sectionIndex - 1, list);
        window.setTimeout(finish, 350);
      });
    }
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
              } else if (child && child.nodeType === Node.TEXT_NODE) {
                const textChild = child as Text;
                const expanded = doc.createRange();
                expanded.setStart(textChild, 0);
                expanded.setEnd(textChild, Math.min(textChild.length, 2));
                rect = expanded.getBoundingClientRect();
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
        log.warn('[Reader] Không thể tính vị trí CFI trong tài liệu EPUB:', error);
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
        if (rect.height === 0 && rect.width === 0) {
          try {
            const r = doc.createRange();
            r.selectNode(targetEl);
            const rangeRect = r.getBoundingClientRect();
            if (rangeRect.height > 0 || rangeRect.width > 0 || rangeRect.top !== 0) {
              rect = rangeRect;
            }
          } catch {
            // ignore
          }
          let probe: Element | null = targetEl;
          for (let step = 0; step < 6 && probe && rect.height === 0 && rect.width === 0; step += 1) {
            probe = probe.firstElementChild || probe.nextElementSibling || probe.parentElement;
            if (probe) {
              const probeRect = probe.getBoundingClientRect();
              if (probeRect.height > 0 || probeRect.width > 0) {
                rect = probeRect;
                break;
              }
            }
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
    isMasked: boolean,
  ): Promise<void> {
    const manager = this.getViewManager();
    const doc = view.contents?.document;
    const container = manager?.container;
    if (!manager || !doc || !container) return;

    this.cancelActivePin?.();

    const computeTargetTop = () => {
      const currentOffset = this.findTargetOffsetInDocument(doc, cfi, fragment, view.contents);
      const margin = currentOffset.top > 12 ? 8 : 0;
      const rawTargetTop = Math.max(0, Math.round(getViewTopInContainer(container, view) + currentOffset.top - margin));
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      return maxScroll > 0 ? Math.min(rawTargetTop, maxScroll) : rawTargetTop;
    };

    const applyScroll = () => {
      if (typeof manager.trimTimeout === 'number') {
        window.clearTimeout(manager.trimTimeout);
        manager.trimTimeout = undefined;
      }
      const targetTop = computeTargetTop();
      const prevTop = container.scrollTop;
      if (Math.abs(targetTop - prevTop) >= 1) {
        manager.ignore = true;
        container.scrollTop = targetTop;
        if (Math.abs(container.scrollTop - prevTop) < 1) {
          manager.ignore = false;
        } else {
          manager.__khosachSetProgrammaticScroll?.(container.scrollTop, container.scrollLeft);
        }
      }
      manager.scrollTop = container.scrollTop;
      return targetTop;
    };

    this.expandDisplayedViews(manager);
    applyScroll();

    if (typeof manager.fill === 'function') {
      await manager.fill();
      if (this.destroyed || generation !== this.navigationGeneration) {
        return;
      }
      this.expandDisplayedViews(manager);
      await nextAnimationFrameOrTick();
      if (this.destroyed || generation !== this.navigationGeneration) {
        return;
      }
      const expectedTop = computeTargetTop();
      if (Math.abs(container.scrollTop - expectedTop) > 2) {
        applyScroll();
      } else {
        manager.scrollTop = container.scrollTop;
      }
    }

    if (isMasked) {
      this.clearTransitionMask(generation);
    }
    await this.rendition?.reportLocation();

    // Chỉ cần theo dõi dịch chuyển của chính view đích (khi có ảnh phía trên #fragment/CFI tải muộn).
    // KHÔNG quan sát các view kề bên vì ContinuousViewManager.counter() đã tự bù cuộn đồng bộ.
    const hasSubSectionTarget = Boolean(fragment || cfi);
    const hasPendingImages = Array.from(doc.images || []).some((img) => !img.complete);
    if (!hasSubSectionTarget || (!hasPendingImages && typeof ResizeObserver === 'undefined')) {
      return;
    }

    let active = true;
    let timeoutId = 0;
    let resizeObserver: ResizeObserver | null = null;
    let repinRaf = 0;
    let observerRaf = 0;

    const cleanupPin = () => {
      if (!active) return;
      active = false;
      if (this.cancelActivePin === cleanupPin) {
        this.cancelActivePin = null;
      }
      if (repinRaf) window.cancelAnimationFrame(repinRaf);
      if (observerRaf) window.cancelAnimationFrame(observerRaf);
      if (timeoutId) window.clearTimeout(timeoutId);
      resizeObserver?.disconnect();
      resizeObserver = null;
      container.removeEventListener('pointerdown', onUserInteract);
      container.removeEventListener('touchstart', onUserInteract);
      container.removeEventListener('wheel', onUserInteract);
      doc.removeEventListener('pointerdown', onUserInteract);
      doc.removeEventListener('touchstart', onUserInteract);
      doc.removeEventListener('wheel', onUserInteract);
      doc.removeEventListener('keydown', onUserInteract);
    };

    const onUserInteract = () => {
      cleanupPin();
    };

    const scheduleRepin = () => {
      if (!active || repinRaf) return;
      repinRaf = window.requestAnimationFrame(() => {
        repinRaf = 0;
        if (
          !active ||
          this.destroyed ||
          generation !== this.navigationGeneration ||
          !view.element.isConnected ||
          !view.contents?.document
        ) {
          cleanupPin();
          return;
        }
        view.expand?.();
        const expectedTop = computeTargetTop();
        if (Math.abs(container.scrollTop - expectedTop) > 4) {
          applyScroll();
          void this.rendition?.reportLocation();
        }
      });
    };

    this.cancelActivePin = cleanupPin;
    container.addEventListener('pointerdown', onUserInteract, { once: true, passive: true });
    container.addEventListener('touchstart', onUserInteract, { once: true, passive: true });
    container.addEventListener('wheel', onUserInteract, { once: true, passive: true });
    doc.addEventListener('pointerdown', onUserInteract, { once: true, passive: true });
    doc.addEventListener('touchstart', onUserInteract, { once: true, passive: true });
    doc.addEventListener('wheel', onUserInteract, { once: true, passive: true });
    doc.addEventListener('keydown', onUserInteract, { once: true, passive: true });

    if (typeof ResizeObserver !== 'undefined' && view.element?.isConnected) {
      let lastWidth = Math.round(view.element.clientWidth);
      let lastHeight = Math.round(view.element.clientHeight);
      resizeObserver = new ResizeObserver((entries) => {
        if (observerRaf) window.cancelAnimationFrame(observerRaf);
        observerRaf = window.requestAnimationFrame(() => {
          observerRaf = 0;
          if (!active || !view.element?.isConnected) return;
          const entry = entries[entries.length - 1];
          const nextWidth = Math.round(entry?.contentRect?.width ?? view.element.clientWidth);
          const nextHeight = Math.round(entry?.contentRect?.height ?? view.element.clientHeight);
          if (Math.abs(nextWidth - lastWidth) <= 1 && Math.abs(nextHeight - lastHeight) <= 1) {
            return;
          }
          lastWidth = nextWidth;
          lastHeight = nextHeight;
          scheduleRepin();
        });
      });
      resizeObserver.observe(view.element);
    }

    timeoutId = window.setTimeout(cleanupPin, 500);
  }

  private applyThemeToDocument(contentDocument: Document): void {
    if (!contentDocument || this.appliedDocumentThemes.get(contentDocument) === this.theme) {
      return;
    }
    this.appliedDocumentThemes.set(contentDocument, this.theme);
    const colors = this.theme === 'dark'
      ? { background: '#0f172a', color: '#e2e8f0', scheme: 'dark' }
      : this.theme === 'sepia'
        ? { background: '#f4ecd8', color: '#433b2c', scheme: 'light' }
        : { background: '#ffffff', color: '#0f172a', scheme: 'light' };
    const docRoot = contentDocument.documentElement;
    const docBody = contentDocument.body;
    for (const element of [docRoot, docBody]) {
      if (!element) continue;
      element.style.setProperty('color-scheme', colors.scheme, 'important');
      element.style.setProperty('background-color', colors.background, 'important');
      element.style.setProperty('color', colors.color, 'important');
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
    partLabelPrefix?: string | null,
    preIndexed?: IndexedDocumentText,
  ): ReaderTextUnit {
    const indexed = preIndexed ?? indexDocumentText(document, partLabelPrefix);
    const sameDocument = startRange.startContainer?.ownerDocument === document;
    const startNode = sameDocument && startRange.startContainer.nodeType === Node.TEXT_NODE
      ? startRange.startContainer as Text
      : null;
    let startOffset = startNode
      ? indexed.points.findIndex((point) =>
          point?.node === startNode && point.offset >= startRange.startOffset)
      : -1;
    if (startOffset < 0 && sameDocument) {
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
      startOffset = this.snapOffsetBackwardToWordStart(indexed.text, startOffset);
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
        for (let index = pointIndex; !point && index >= 0; index -= 1) {
          point = indexed.points[index] || null;
        }
        let locator = sourceLocator;
        let resolvedCfi = false;
        const tryBuildCfi = (candidate: TextPoint | null): string | null => {
          if (!candidate) return null;
          try {
            const range = document.createRange();
            range.setStart(candidate.node, candidate.offset);
            range.collapse(true);
            return cfiFromRange(range) || null;
          } catch {
            return null;
          }
        };
        const directCfi = tryBuildCfi(point);
        if (directCfi) {
          locator = directCfi;
          resolvedCfi = true;
        } else {
          for (let delta = 1; delta <= 64; delta += 1) {
            const forward = pointIndex + delta < indexed.points.length
              ? tryBuildCfi(indexed.points[pointIndex + delta] || null)
              : null;
            if (forward) {
              locator = forward;
              resolvedCfi = true;
              break;
            }
            const backward = pointIndex - delta >= 0
              ? tryBuildCfi(indexed.points[pointIndex - delta] || null)
              : null;
            if (backward) {
              locator = backward;
              resolvedCfi = true;
              break;
            }
          }
        }
        let progress = (sectionIndex + Math.min(1, offset / Math.max(1, text.length))) /
          Math.max(1, this.spineCount);
        if (resolvedCfi) {
          try {
            if (this.book?.locations.length()) {
              const percentage = this.book.locations.percentageFromCfi(locator);
              if (Number.isFinite(percentage)) progress = percentage;
            }
          } catch (error) {
            log.warn('[Reader] Không thể tính tiến độ CFI cho TTS:', error);
          }
        }
        return {
          locator,
          progress: Math.min(1, Math.max(0, progress)),
          resumeOffset: offset,
          locatorProgress: Math.min(1, Math.max(0, offset / Math.max(1, text.length))),
        };
      },
    };
  }
}
class PdfReaderEngine implements BookReaderEngine {
  private static readonly PAGE_GAP_PX = 16;
  private static readonly PAGE_PADDING_PX = 16;
  private static readonly RENDER_BUFFER_PAGES = 1;
  private static readonly EVICT_BUFFER_PAGES = 3;
  private static readonly MAX_CANVAS_PIXELS = 4_500_000;

  private document: PDFDocumentProxy | null = null;
  private loadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;
  private currentPage = 1;
  private zoom = 1;
  private theme: ReaderTheme = 'sepia';
  private destroyed = false;
  private renderGeneration = 0;
  private navigationGeneration = 0;
  private lastRenderedWidth = 0;
  private contents: ReaderContentsItem[] = [];
  private readonly rawPageTextCache = new Map<number, string>();
  private readonly scannedOcrPages = new Set<number>();
  private frontMatterSkippedPagesCache: Set<number> | null = null;
  private frontMatterCachedPrefixCount = -1;
  private pdfOcrContext: ReaderPdfOcrContext | null = null;
  private pdfFingerprint: string | undefined = undefined;
  private ocrCache: PdfOcrCacheRecord | null = null;
  private ocrCacheLoadPromise: Promise<PdfOcrCacheRecord> | null = null;
  private ocrCacheWritePromise: Promise<void> | null = null;
  private ocrCacheWriteDirty = false;
  private fullPageRecitationCount = 0;
  private paraphraseRequiredCount = 0;
  private readonly ocrBandMemo = new Map<string, PdfOcrBandMemoEntry>();
  private readonly pendingUnitCarry = new Map<number, TrailingParagraphCarry>();

  private pagesRoot: HTMLDivElement | null = null;
  private readonly pageSlots = new Map<number, HTMLDivElement>();
  private pageHeights: number[] = [];
  private pageHeightTree: number[] = [];
  private totalPageWidth = 0;
  private defaultPageSize: { width: number; height: number } = { width: 595, height: 842 };
  private readonly pageMetrics = new Map<number, { width: number; height: number }>();
  private readonly renderedPages = new Map<number, { canvas: HTMLCanvasElement; renderKey: string }>();
  private readonly activeRenderTasks = new Map<number, { task: RenderTask; renderKey: string }>();
  private scrollRafId: number | null = null;
  private suppressScrollTrackingUntil = 0;
  private lastEmittedPage = 0;
  private pendingPageAlignment: {
    pageNumber: number;
    alignment: PdfPageViewportAlignment;
    appliedLeft: number;
    appliedTop: number;
  } | null = null;
  private readonly handleScroll = () => {
    if (this.destroyed || !this.document) return;
    if (
      this.pendingPageAlignment &&
      Date.now() >= this.suppressScrollTrackingUntil &&
      (Math.abs(this.container.scrollLeft - this.pendingPageAlignment.appliedLeft) > 6 ||
        Math.abs(this.container.scrollTop - this.pendingPageAlignment.appliedTop) > 6)
    ) {
      this.pendingPageAlignment = null;
    }
    if (this.scrollRafId !== null) return;
    this.scrollRafId = window.requestAnimationFrame(() => {
      this.scrollRafId = null;
      this.updateVisiblePageFromScroll();
    });
  };

  constructor(
    private readonly container: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly onLocationChange: (location: ReaderLocation) => void,
  ) {}

  async open(
    source: ArrayBuffer,
    savedLocator: string | null,
    options?: BookOpenOptions,
  ): Promise<void> {
    if (options?.theme) {
      this.theme = options.theme;
    }
    this.pdfOcrContext = options?.pdfOcrContext ?? null;
    this.pdfFingerprint = computePdfBufferFingerprint(source);
    this.loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(options?.preserveSourceBuffer ? source.slice(0) : source),
      ...getPdfjsDocumentAssetOptions(),
    });
    let document: PDFDocumentProxy;
    try {
      document = await this.loadingTask.promise;
    } catch (error) {
      const errName = error && typeof error === 'object' && 'name' in error
        ? String((error as { name?: unknown }).name)
        : '';
      if (errName === 'PasswordException') {
        throw new Error('Tệp PDF này được bảo vệ bằng mật khẩu nên không thể mở trực tiếp.');
      }
      if (errName === 'InvalidPDFException') {
        throw new Error('Tệp PDF bị hỏng hoặc không đúng định dạng.');
      }
      throw error;
    }
    if (this.destroyed) {
      await this.loadingTask.destroy();
      return;
    }
    this.document = document;
    if (this.pdfOcrContext?.bookDir) {
      void this.loadOcrCache();
    }
    const savedPage = Number(savedLocator);
    this.currentPage = Number.isFinite(savedPage)
      ? Math.min(this.document.numPages, Math.max(1, Math.floor(savedPage)))
      : 1;
    this.contents = await this.loadOutline(this.document);

    // Đọc kích thước trang đầu để tạo khung cuộn liên tục tức thì
    let firstPage: PDFPageProxy | null = null;
    try {
      firstPage = await this.document.getPage(1);
      if (this.destroyed) return;
      const vp = firstPage.getViewport({ scale: 1 });
      if (vp.width > 0 && vp.height > 0) {
        this.defaultPageSize = { width: vp.width, height: vp.height };
        this.pageMetrics.set(1, { width: vp.width, height: vp.height });
      }
    } catch (error) {
      log.warn('[Reader] Không thể đọc kích thước trang 1 PDF:', error);
    } finally {
      firstPage?.cleanup?.();
    }

    // Thử đọc trước kích thước của trang đích nếu khác trang 1
    if (this.currentPage !== 1) {
      let targetPage: PDFPageProxy | null = null;
      try {
        targetPage = await this.document.getPage(this.currentPage);
        if (this.destroyed) return;
        const vp = targetPage.getViewport({ scale: 1 });
        if (vp.width > 0 && vp.height > 0) {
          this.pageMetrics.set(this.currentPage, { width: vp.width, height: vp.height });
        }
      } catch {
        // Dùng kích thước mặc định từ trang 1
      } finally {
        targetPage?.cleanup?.();
      }
    }

    this.mountPageSlots();
    this.applySlotSizes(false);
    this.container.addEventListener('scroll', this.handleScroll, { passive: true });
    this.scrollToPageSlot(this.currentPage, 0, 'auto');
    this.lastEmittedPage = this.currentPage;
    this.scheduleRenderWindow(this.currentPage);
    this.onLocationChange({
      locator: String(this.currentPage),
      progress: (this.currentPage - 1) / Math.max(1, document.numPages - 1),
      current: this.currentPage,
      total: document.numPages,
      isLastContentPage: document.numPages > 0 && this.currentPage >= document.numPages,
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.renderGeneration += 1;
    this.navigationGeneration += 1;
    if (this.scrollRafId !== null) {
      window.cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = null;
    }
    this.container.removeEventListener('scroll', this.handleScroll);
    this.cancelAllRenderTasks();
    this.evictAllRenderedCanvases();
    this.pagesRoot?.remove();
    this.pagesRoot = null;
    this.pageSlots.clear();
    this.pageHeights = [];
    this.pageHeightTree = [];
    this.pageMetrics.clear();
    void this.loadingTask?.destroy();
    this.document = null;
    this.rawPageTextCache.clear();
    this.ocrCache = null;
    this.ocrCacheLoadPromise = null;
    this.ocrBandMemo.clear();
    this.pendingUnitCarry.clear();
    this.frontMatterSkippedPagesCache = null;
    this.canvas.width = 0;
    this.canvas.height = 0;
  }

  async next(): Promise<void> {
    this.navigationGeneration += 1;
    if (this.document && this.currentPage < this.document.numPages) {
      const alignment = this.captureCurrentPageAlignment(this.currentPage);
      await this.goToPageWithAlignment(this.currentPage + 1, alignment);
    }
  }

  async previous(): Promise<void> {
    this.navigationGeneration += 1;
    if (this.currentPage > 1) {
      const alignment = this.captureCurrentPageAlignment(this.currentPage);
      await this.goToPageWithAlignment(this.currentPage - 1, alignment);
    }
  }

  async goTo(locator: string, options?: { preserveAlignment?: boolean }): Promise<void> {
    this.navigationGeneration += 1;
    const page = Number(locator);
    if (!this.document || !Number.isFinite(page)) return;
    const targetPage = Math.min(this.document.numPages, Math.max(1, Math.floor(page)));
    if (options?.preserveAlignment && this.zoom > 1.005) {
      if (targetPage === this.currentPage) {
        return;
      }
      const alignment = this.captureCurrentPageAlignment(this.currentPage);
      await this.goToPageWithAlignment(targetPage, alignment);
      return;
    }
    this.pendingPageAlignment = null;
    this.currentPage = targetPage;
    this.scrollToPageSlot(targetPage, 0, 'auto', this.zoom > 1.005);
    this.scheduleRenderWindow(targetPage);
    this.emitCurrentLocation();
  }

  private async goToPageWithAlignment(
    page: number,
    alignment: PdfPageViewportAlignment,
  ): Promise<void> {
    if (!this.document || !Number.isFinite(page)) return;
    const targetPage = Math.min(this.document.numPages, Math.max(1, Math.floor(page)));
    this.currentPage = targetPage;
    this.applyPageAlignmentScroll(targetPage, alignment, 'auto');
    this.scheduleRenderWindow(targetPage);
    this.emitCurrentLocation();
  }

  async syncTtsPosition(locator: string, unitFraction = 0): Promise<void> {
    if (this.destroyed || !this.document) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const callGeneration = this.navigationGeneration;
    const page = Number(locator);
    if (!Number.isFinite(page)) return;
    const targetPage = Math.min(this.document.numPages, Math.max(1, Math.floor(page)));
    if (this.destroyed || callGeneration !== this.navigationGeneration) return;

    const clampedFraction = Math.min(1, Math.max(0, unitFraction));
    const isZoomed = this.zoom > 1.005;
    if (targetPage !== this.currentPage) {
      if (isZoomed) {
        const alignment = this.captureCurrentPageAlignment(this.currentPage);
        this.currentPage = targetPage;
        this.applyPageAlignmentScroll(targetPage, alignment, 'auto');
        this.scheduleRenderWindow(targetPage);
        this.emitCurrentLocation();
        return;
      }
      this.currentPage = targetPage;
      this.scrollToPageSlot(targetPage, clampedFraction, 'auto');
      this.scheduleRenderWindow(targetPage);
      this.emitCurrentLocation();
      return;
    }

    if (isZoomed) {
      return;
    }

    const targetY = Math.max(
      0,
      this.getPageTop(targetPage) - PdfReaderEngine.PAGE_PADDING_PX +
        Math.round((this.pageHeights[targetPage - 1] || 0) * clampedFraction),
    );
    const viewTop = this.container.scrollTop;
    const viewHeight = Math.max(this.container.clientHeight, 1);
    if (targetY >= viewTop + 8 && targetY <= viewTop + viewHeight * 0.72) {
      return;
    }
    const maxScroll = Math.max(0, this.container.scrollHeight - viewHeight);
    const desiredTop = maxScroll > 0
      ? Math.min(maxScroll, Math.max(0, Math.round(targetY - viewHeight * 0.14)))
      : Math.max(0, Math.round(targetY - viewHeight * 0.14));
    if (Math.abs(desiredTop - viewTop) >= 12) {
      this.suppressScrollTrackingUntil = Date.now() + 450;
      this.container.scrollTo({ top: desiredTop, behavior: 'smooth' });
    }
  }

  async goToProgress(progress: number): Promise<void> {
    if (!this.document) return;
    this.navigationGeneration += 1;
    const targetPage = Math.min(
      this.document.numPages,
      Math.max(1, Math.round(Math.min(1, Math.max(0, progress)) * (this.document.numPages - 1)) + 1),
    );
    await this.goTo(String(targetPage));
  }

  getVisiblePageAnchor(viewportX: number, viewportY: number): {
    pageNumber: number;
    ratioX: number;
    ratioY: number;
  } | null {
    if (!this.document || this.document.numPages <= 0) return null;
    const containerRect = this.container.getBoundingClientRect();
    const clientX = containerRect.left + viewportX;
    const clientY = containerRect.top + viewportY;
    const targetContentY = this.container.scrollTop + viewportY;
    const idx = this.findClosestSlotIndex(targetContentY);
    const slot = this.mountPageSlot(idx + 1);
    if (!slot) return null;
    const rect = slot.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    return {
      pageNumber: idx + 1,
      ratioX: (clientX - rect.left) / width,
      ratioY: (clientY - rect.top) / height,
    };
  }

  setZoomAtPoint(zoom: number, anchor?: ReaderZoomAnchor): void {
    if (!this.document || this.destroyed) return;
    const nextZoom = Math.min(3, Math.max(1, Number(zoom.toFixed(2))));
    const resolvedAnchor: ReaderZoomAnchor = anchor ?? {
      ...(this.getVisiblePageAnchor(
        this.container.clientWidth / 2,
        this.container.clientHeight / 2,
      ) ?? {
        pageNumber: this.currentPage,
        ratioX: 0.5,
        ratioY: 0.5,
      }),
      viewportX: this.container.clientWidth / 2,
      viewportY: this.container.clientHeight / 2,
    };

    if (Math.abs(nextZoom - this.zoom) < 0.005) return;
    this.zoom = nextZoom;
    this.suppressScrollTrackingUntil = Date.now() + 250;
    this.applySlotSizes(true);

    const anchorPage = Math.min(this.document.numPages, Math.max(1, resolvedAnchor.pageNumber));
    const slot = this.mountPageSlot(anchorPage);
    if (slot) {
      const nextScrollLeft = Math.max(
        0,
        slot.offsetLeft + slot.offsetWidth * resolvedAnchor.ratioX - resolvedAnchor.viewportX,
      );
      const nextScrollTop = Math.max(
        0,
        slot.offsetTop + slot.offsetHeight * resolvedAnchor.ratioY - resolvedAnchor.viewportY,
      );
      this.container.scrollLeft = nextScrollLeft;
      this.container.scrollTop = nextScrollTop;
    }

    const activePage = Math.min(this.document.numPages, Math.max(1, resolvedAnchor.pageNumber));
    this.currentPage = activePage;
    this.scheduleRenderWindow(activePage);
  }

  setFontSize(zoom: number): void {
    this.setZoomAtPoint(zoom);
  }

  resize(): void {
    if (!this.document || this.destroyed) return;
    const availableWidth = Math.max(240, this.container.clientWidth - PdfReaderEngine.PAGE_PADDING_PX * 2);
    if (this.lastRenderedWidth > 0 && Math.abs(availableWidth - this.lastRenderedWidth) < 2) {
      return;
    }
    const anchor = this.getVisiblePageAnchor(
      this.container.clientWidth / 2,
      this.container.clientHeight / 2,
    );
    this.suppressScrollTrackingUntil = Date.now() + 250;
    this.applySlotSizes(true);
    if (anchor) {
      const slot = this.mountPageSlot(anchor.pageNumber);
      if (slot) {
        this.container.scrollLeft = Math.max(
          0,
          slot.offsetLeft + slot.offsetWidth * anchor.ratioX - this.container.clientWidth / 2,
        );
        this.container.scrollTop = Math.max(
          0,
          slot.offsetTop + slot.offsetHeight * anchor.ratioY - this.container.clientHeight / 2,
        );
      }
    }
    this.scheduleRenderWindow(this.currentPage);
  }

  setTheme(theme: ReaderTheme): void {
    if (this.theme === theme) return;
    this.theme = theme;
    this.updateSlotThemeStyles();
    this.scheduleRenderWindow(this.currentPage);
  }

  getContents(): ReaderContentsItem[] {
    return this.contents;
  }

  async getSampleText(): Promise<string> {
    const document = this.document;
    if (!document || this.destroyed) return '';
    await this.loadOcrCache();
    const collectedPages: Array<{ pageNumber: number; text: string }> = [];
    const seen = new Set<number>();
    const maxLeadPages = Math.min(document.numPages, 15);
    for (let page = 1; page <= maxLeadPages; page += 1) {
      if (this.destroyed) break;
      seen.add(page);
      const raw = await this.extractPdfPageRawText(page, { allowOcr: false });
      const trimmed = raw.trim();
      if (!trimmed || isPdfTocPage(trimmed) || isPdfMetadataOrCopyrightPage(trimmed)) continue;
      collectedPages.push({ pageNumber: page, text: trimmed });
    }

    const { bodyPages } = selectPdfBodyPages(collectedPages);
    const preferredPages = bodyPages.length > 0 ? bodyPages : collectedPages;
    const snippets: string[] = [];
    let totalLength = 0;
    for (const entry of preferredPages) {
      if (totalLength >= 2000) break;
      const slice = entry.text.slice(0, 2000 - totalLength);
      snippets.push(slice);
      totalLength += slice.length;
    }

    // Nếu các trang đầu là bìa/ảnh/chưa OCR (PDF scan) hoặc rỗng, thử đọc vùng quanh trang đang mở (không gọi OCR mạng)
    if (totalLength < 120 && !this.destroyed) {
      const startPage = Math.max(1, this.currentPage);
      const endPage = Math.min(document.numPages, startPage + 6);
      for (let page = startPage; page <= endPage && totalLength < 2000; page += 1) {
        if (this.destroyed || seen.has(page)) continue;
        seen.add(page);
        const raw = await this.extractPdfPageRawText(page, { allowOcr: false });
        const trimmed = raw.trim();
        if (!trimmed || isPdfTocPage(trimmed) || isPdfMetadataOrCopyrightPage(trimmed)) continue;
        const slice = trimmed.slice(0, 2000 - totalLength);
        snippets.push(slice);
        totalLength += slice.length;
      }
    }

    return snippets.join('\n').slice(0, 2400);
  }

  private async loadOcrCache(): Promise<PdfOcrCacheRecord> {
    if (this.ocrCache) return this.ocrCache;
    if (this.ocrCacheLoadPromise) return this.ocrCacheLoadPromise;
    const document = this.document;
    const totalPages = document?.numPages || 0;
    const folderUri = this.pdfOcrContext?.folderUri;
    const bookDir = this.pdfOcrContext?.bookDir;
    const loadStartedAt = Date.now();
    this.ocrCacheLoadPromise = (async (): Promise<PdfOcrCacheRecord> => {
      const local = await readLocalPdfOcrCache(
        folderUri,
        bookDir,
        totalPages,
        this.pdfFingerprint,
      );
      const policyBookKey = bookDir || this.pdfFingerprint;
      if (local) {
        this.ocrCache = local;
        await hydrateCopyrightPolicyState(policyBookKey, 'ocr');
        if (local.preferBandsFirst || local.preferParaphraseFirst) {
          seedLegacyOcrFlagsIntoPolicy(policyBookKey, {
            preferBandsFirst: local.preferBandsFirst,
            preferParaphraseFirst: local.preferParaphraseFirst,
          });
        }
        if (local.preferBandsFirst) {
          this.fullPageRecitationCount = Math.max(this.fullPageRecitationCount, 1);
        }
        if (local.preferParaphraseFirst) {
          this.paraphraseRequiredCount = Math.max(this.paraphraseRequiredCount, 1);
        }
        const durationMs = Math.max(0, Date.now() - loadStartedAt);
        if (durationMs >= 200) {
          log.tts('pdf.ocr-cache.load', {
            source: 'local',
            durationMs,
            cachedPages: Object.keys(local.pages).length,
            totalPages,
          });
        }
        return local;
      }

      const loaded = await readPdfOcrCache(
        defaultAudioBookStorage,
        folderUri,
        bookDir,
        totalPages,
        this.pdfFingerprint,
      );
      this.ocrCache = loaded;
      await hydrateCopyrightPolicyState(policyBookKey, 'ocr');
      if (loaded.preferBandsFirst || loaded.preferParaphraseFirst) {
        seedLegacyOcrFlagsIntoPolicy(policyBookKey, {
          preferBandsFirst: loaded.preferBandsFirst,
          preferParaphraseFirst: loaded.preferParaphraseFirst,
        });
      }
      if (loaded.preferBandsFirst) {
        this.fullPageRecitationCount = Math.max(this.fullPageRecitationCount, 1);
      }
      if (loaded.preferParaphraseFirst) {
        this.paraphraseRequiredCount = Math.max(this.paraphraseRequiredCount, 1);
      }
      if (Object.keys(loaded.pages).length > 0) {
        void writeLocalPdfOcrCache(folderUri, bookDir, loaded);
      }
      const durationMs = Math.max(0, Date.now() - loadStartedAt);
      if (durationMs >= 200) {
        log.tts('pdf.ocr-cache.load', {
          source: 'saf',
          durationMs,
          cachedPages: Object.keys(loaded.pages).length,
          totalPages,
        });
      }
      return loaded;
    })().catch(() => {
      const empty: PdfOcrCacheRecord = {
        version: 1,
        totalPages,
        ...(this.pdfFingerprint ? { fingerprint: this.pdfFingerprint } : {}),
        updatedAt: Date.now(),
        pages: {},
      };
      this.ocrCache = empty;
      return empty;
    });
    return this.ocrCacheLoadPromise;
  }

  private scheduleOcrCachePersist(): void {
    const bookDir = this.pdfOcrContext?.bookDir;
    const folderUri = this.pdfOcrContext?.folderUri;
    if (!bookDir || !this.ocrCache) return;
    const snapshot = this.ocrCache;
    void writeLocalPdfOcrCache(folderUri, bookDir, snapshot);
    if (this.ocrCacheWritePromise) {
      this.ocrCacheWriteDirty = true;
      return;
    }
    this.ocrCacheWritePromise = writePdfOcrCache(
      defaultAudioBookStorage,
      folderUri,
      bookDir,
      snapshot,
    ).finally(() => {
      this.ocrCacheWritePromise = null;
      if (this.ocrCacheWriteDirty && !this.destroyed) {
        this.ocrCacheWriteDirty = false;
        this.scheduleOcrCachePersist();
      }
    });
  }

  private async extractRawDigitalPdfPageText(pageNumber: number): Promise<string> {
    const document = this.document;
    if (!document || pageNumber < 1 || pageNumber > document.numPages) return '';
    const page = await document.getPage(pageNumber);
    try {
      return await extractRawTextFromPdfPage(page);
    } finally {
      page.cleanup?.();
    }
  }

  private async getLeadingFrontMatterSkippedPages(): Promise<Set<number>> {
    if (this.frontMatterSkippedPagesCache && this.frontMatterCachedPrefixCount === -1) {
      return this.frontMatterSkippedPagesCache;
    }
    const document = this.document;
    if (!document) return new Set();
    const startedAt = Date.now();
    const ocrCache = await this.loadOcrCache();

    const scanCount = Math.min(document.numPages, 25);
    if (this.frontMatterSkippedPagesCache && this.frontMatterCachedPrefixCount >= 0) {
      let currentPrefixCount = 0;
      for (let pageNumber = 1; pageNumber <= scanCount; pageNumber += 1) {
        const cachedEntry = ocrCache.pages[String(pageNumber)];
        if (!cachedEntry || typeof cachedEntry.text !== 'string') break;
        currentPrefixCount += 1;
      }
      if (currentPrefixCount === this.frontMatterCachedPrefixCount) {
        return this.frontMatterSkippedPagesCache;
      }
    }

    const probeCount = Math.min(scanCount, 3);
    const digitalTexts = new Map<number, string>();

    await Promise.all(
      Array.from({ length: probeCount }, (_, idx) => idx + 1).map(async (pageNumber) => {
        const rawDigital = await this.extractRawDigitalPdfPageText(pageNumber);
        digitalTexts.set(pageNumber, rawDigital);
      }),
    );

    const hasSpeakableDigital = (text: string): boolean =>
      text.replace(/[^\p{L}\p{N}]/gu, '').length >= 40;

    let hasDigitalTextLayer = Array.from(digitalTexts.values()).some(hasSpeakableDigital);
    if (!hasDigitalTextLayer && scanCount >= 6) {
      const midProbe = await this.extractRawDigitalPdfPageText(6);
      digitalTexts.set(6, midProbe);
      hasDigitalTextLayer = hasSpeakableDigital(midProbe);
    }

    if (!hasDigitalTextLayer) {
      // PDF scan: dừng quét getTextContent() 25 trang (tránh khựng 18s), chỉ xét dải trang đầu đã OCR liên tiếp từ trang 1
      const cachedPrefix: Array<{ pageNumber: number; text: string }> = [];
      for (let pageNumber = 1; pageNumber <= scanCount; pageNumber += 1) {
        const cachedEntry = ocrCache.pages[String(pageNumber)];
        if (!cachedEntry || typeof cachedEntry.text !== 'string') break;
        cachedPrefix.push({ pageNumber, text: cachedEntry.text });
      }
      const skipped = new Set(selectScannedPdfCachedFrontMatterPages(cachedPrefix));
      this.frontMatterSkippedPagesCache = skipped;
      this.frontMatterCachedPrefixCount = cachedPrefix.length;
      log.tts('pdf.frontmatter.scan', {
        mode: 'scanned',
        cachedPrefixPages: cachedPrefix.length,
        skippedCount: skipped.size,
        skippedPages: Array.from(skipped),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
      return skipped;
    }

    const remainingPages: number[] = [];
    for (let pageNumber = 1; pageNumber <= scanCount; pageNumber += 1) {
      if (!digitalTexts.has(pageNumber)) {
        remainingPages.push(pageNumber);
      }
    }
    for (let i = 0; i < remainingPages.length; i += 5) {
      const batch = remainingPages.slice(i, i + 5);
      await Promise.all(
        batch.map(async (pageNumber) => {
          const rawDigital = await this.extractRawDigitalPdfPageText(pageNumber);
          digitalTexts.set(pageNumber, rawDigital);
        }),
      );
    }

    const pages: Array<{ pageNumber: number; text: string }> = [];
    for (let pageNumber = 1; pageNumber <= scanCount; pageNumber += 1) {
      const rawDigital = digitalTexts.get(pageNumber) || '';
      const cachedOcr = !rawDigital.trim() ? ocrCache.pages[String(pageNumber)]?.text : '';
      const combined = rawDigital.trim() ? rawDigital : (cachedOcr || '');
      if (combined) {
        this.rawPageTextCache.set(pageNumber, combined);
      }
      pages.push({ pageNumber, text: combined });
    }

    const { skippedPageNumbers } = selectPdfBodyPages(pages);
    const skipped = new Set(skippedPageNumbers);
    this.frontMatterSkippedPagesCache = skipped;
    log.tts('pdf.frontmatter.scan', {
      mode: 'digital',
      scannedPages: scanCount,
      skippedCount: skipped.size,
      skippedPages: Array.from(skipped),
      durationMs: Math.max(0, Date.now() - startedAt),
    });
    return skipped;
  }

  private async getCleanedPageText(pageNumber: number): Promise<string> {
    const document = this.document;
    if (!document || pageNumber < 1 || pageNumber > document.numPages) return '';
    await this.loadOcrCache();
    if (pageNumber <= 25) {
      const skippedFrontMatter = await this.getLeadingFrontMatterSkippedPages();
      if (skippedFrontMatter.has(pageNumber)) return '';
    }
    const contextStart = Math.max(1, pageNumber - 2);
    const contextEnd = Math.min(document.numPages, pageNumber + 2);
    const contextPages: Array<{ pageNumber: number; text: string }> = [];
    for (let p = contextStart; p <= contextEnd; p += 1) {
      contextPages.push({
        pageNumber: p,
        text: await this.extractPdfPageRawText(p, { allowOcr: false }),
      });
    }
    const sanitized = cleanPdfPagesWithMap(contextPages, {
      stripChapterHeaders: true,
      emitPageRange: {
        startIndex: pageNumber - contextStart,
        endIndex: pageNumber - contextStart,
      },
    });
    return sanitized.text;
  }

  private getPageIntraScrollFraction(pageNumber: number): number {
    const slotHeight = Math.max(1, this.pageHeights[pageNumber - 1] || 0);
    const offsetInside = this.container.scrollTop -
      (this.getPageTop(pageNumber) - PdfReaderEngine.PAGE_PADDING_PX);
    if (offsetInside <= 12) return 0;
    return Math.min(0.95, Math.max(0, offsetInside / slotHeight));
  }

  async getCurrentAnchorPosition(): Promise<ReaderAnchorPosition | null> {
    const document = this.document;
    if (!document || this.destroyed) return null;
    const page = this.currentPage;
    const cleanText = await this.getCleanedPageText(page);
    if (this.destroyed) return null;
    const scrollFraction = this.getPageIntraScrollFraction(page);
    const charOffset = cleanText.length > 0
      ? Math.min(cleanText.length, Math.max(0, Math.round(cleanText.length * scrollFraction)))
      : 0;
    const visibleExcerpt = cleanText.slice(charOffset, charOffset + 240).trim();
    return {
      spineIndex: page,
      href: String(page),
      locator: String(page),
      charOffset,
      textLength: cleanText.length,
      ...(visibleExcerpt ? { visibleExcerpt } : {}),
    };
  }

  async resolveSectionOffsetLocation(
    spineIndex: number,
    charOffset: number,
    _textHint?: string,
    chapterLengthHint?: number,
  ): Promise<ReaderLocation | null> {
    const document = this.document;
    if (!document || this.destroyed) return null;
    const targetPage = Math.min(document.numPages, Math.max(1, Math.floor(spineIndex || 1)));
    const pageText = await this.getCleanedPageText(targetPage);
    if (this.destroyed) return null;
    const effectiveLen = Math.max(1, pageText.length || chapterLengthHint || 1);
    const clampedOffset = Math.max(0, Math.min(effectiveLen, Math.round(charOffset)));
    return {
      locator: String(targetPage),
      progress: (targetPage - 1) / Math.max(1, document.numPages - 1),
      current: targetPage,
      total: document.numPages,
      resumeOffset: clampedOffset,
      locatorProgress: Math.min(1, Math.max(0, clampedOffset / effectiveLen)),
      isLastContentPage: document.numPages > 0 && targetPage >= document.numPages,
    };
  }

  async goToSectionOffset(
    spineIndex: number,
    charOffset: number,
    smooth = false,
    options?: {
      textHint?: string;
      chapterLengthHint?: number;
      onlyIfOutOfView?: boolean;
    },
  ): Promise<{ location: ReaderLocation; scrolled: boolean } | null> {
    const callGeneration = this.navigationGeneration;
    const resolved = await this.resolveSectionOffsetLocation(
      spineIndex,
      charOffset,
      options?.textHint,
      options?.chapterLengthHint,
    );
    if (!resolved || this.destroyed || callGeneration !== this.navigationGeneration) return null;
    const targetPage = resolved.current || this.currentPage;
    let scrolled = false;
    const targetFraction = Math.min(1, Math.max(0, resolved.locatorProgress ?? 0));
    const targetY = Math.max(
      0,
      this.getPageTop(targetPage) - PdfReaderEngine.PAGE_PADDING_PX +
        Math.round((this.pageHeights[targetPage - 1] || 0) * targetFraction),
    );
    const viewTop = this.container.scrollTop;
    const viewHeight = Math.max(this.container.clientHeight, 1);
    const maxScroll = Math.max(0, this.container.scrollHeight - viewHeight);
    const comfortTop = maxScroll > 0
      ? Math.min(maxScroll, Math.max(0, Math.round(targetY - viewHeight * 0.14)))
      : Math.max(0, Math.round(targetY - viewHeight * 0.14));
    const isZoomed = this.zoom > 1.005;
    const isPageChange = targetPage !== this.currentPage;
    const inComfortBand = targetY >= viewTop + 8 && targetY <= viewTop + viewHeight * 0.72;
    const shouldScrollSamePage = !isZoomed && (
      options?.onlyIfOutOfView
        ? !inComfortBand && Math.abs(comfortTop - viewTop) >= 12
        : Math.abs(targetY - viewTop) > 8
    );
    const desiredTop = options?.onlyIfOutOfView ? comfortTop : targetY;
    if (isPageChange && isZoomed) {
      const alignment = this.captureCurrentPageAlignment(this.currentPage);
      this.currentPage = targetPage;
      this.applyPageAlignmentScroll(targetPage, alignment, smooth ? 'smooth' : 'auto');
      this.scheduleRenderWindow(targetPage);
      scrolled = true;
    } else if (isPageChange || shouldScrollSamePage) {
      this.currentPage = targetPage;
      this.suppressScrollTrackingUntil = Date.now() + (smooth ? 450 : 120);
      this.container.scrollTo({
        top: desiredTop,
        left: isZoomed ? this.container.scrollLeft : 0,
        behavior: smooth ? 'smooth' : 'auto',
      });
      this.scheduleRenderWindow(targetPage);
      scrolled = true;
    }
    return { location: resolved, scrolled };
  }

  async getCurrentText(): Promise<string> {
    const unit = await this.getCurrentTextUnit();
    return unit?.text.slice(unit.startOffset) || '';
  }

  async getCurrentTextUnit(options?: ReaderTextUnitOptions): Promise<ReaderTextUnit | null> {
    const document = this.document;
    if (!document) return null;
    return this.buildPdfTextUnit(this.currentPage, 1, options, 'playback');
  }

  async getAdjacentTextUnit(
    sourceId: string,
    direction: -1 | 1,
    options?: ReaderTextUnitOptions,
  ): Promise<ReaderTextUnit | null> {
    const raw = sourceId.replace(/^pdf:/, '');
    const parts = raw.split('-').map(Number);
    if (!parts.length || parts.some((n) => !Number.isInteger(n))) return null;
    const targetAnchor = parts.length >= 2
      ? (direction > 0 ? parts[1] + 1 : parts[0] - 1)
      : parts[0] + direction;
    return this.buildPdfTextUnit(targetAnchor, direction, options, 'prefetch');
  }

  private async extractPdfPageRawText(
    pageNumber: number,
    options?: {
      allowOcr?: boolean;
      signal?: AbortSignal;
      onStatus?: (message: string) => void;
    },
  ): Promise<string> {
    const result = await this.extractPdfPageTextWithMeta(pageNumber, options);
    return result.text;
  }

  private async extractPdfPageTextWithMeta(
    pageNumber: number,
    options?: {
      allowOcr?: boolean;
      cachedOnly?: boolean;
      signal?: AbortSignal;
      onStatus?: (message: string) => void;
      ocrPriority?: 'playback' | 'prefetch' | 'background';
    },
  ): Promise<{ text: string; usedLiveOcr: boolean; isScannedOcr: boolean; cacheMiss?: boolean }> {
    const document = this.document;
    if (!document || pageNumber < 1 || pageNumber > document.numPages) {
      return { text: '', usedLiveOcr: false, isScannedOcr: false };
    }
    if (options?.signal?.aborted) {
      throw new DOMException('Đã hủy đọc nội dung PDF.', 'AbortError');
    }

    const cached = this.rawPageTextCache.get(pageNumber);
    if (cached !== undefined) {
      return { text: cached, usedLiveOcr: false, isScannedOcr: this.scannedOcrPages.has(pageNumber) };
    }

    const ocrCache = await this.loadOcrCache();
    const cachedOcrEntry = ocrCache.pages[String(pageNumber)];
    if (cachedOcrEntry && typeof cachedOcrEntry.text === 'string' && cachedOcrEntry.text.trim()) {
      this.rawPageTextCache.set(pageNumber, cachedOcrEntry.text);
      this.scannedOcrPages.add(pageNumber);
      return { text: cachedOcrEntry.text, usedLiveOcr: false, isScannedOcr: true };
    }

    if (options?.cachedOnly) {
      return { text: '', usedLiveOcr: false, isScannedOcr: false, cacheMiss: true };
    }

    const page = await document.getPage(pageNumber);
    let cleanedDigital = '';
    let inspection: { needsOcr: boolean; hasRenderableContent: boolean };
    try {
      cleanedDigital = await extractRawTextFromPdfPage(page);

      if (!options?.allowOcr) {
        if (cleanedDigital) {
          this.rawPageTextCache.set(pageNumber, cleanedDigital);
        }
        return { text: cleanedDigital, usedLiveOcr: false, isScannedOcr: false };
      }

      inspection = await detectPdfPageNeedsOcr(page, cleanedDigital);
    } finally {
      page.cleanup?.();
    }
    if (!inspection.hasRenderableContent) {
      this.rawPageTextCache.set(pageNumber, '');
      return { text: '', usedLiveOcr: false, isScannedOcr: false };
    }
    if (!inspection.needsOcr) {
      this.rawPageTextCache.set(pageNumber, cleanedDigital);
      return { text: cleanedDigital, usedLiveOcr: false, isScannedOcr: false };
    }

    if (cachedOcrEntry && typeof cachedOcrEntry.text === 'string') {
      this.rawPageTextCache.set(pageNumber, cachedOcrEntry.text);
      this.scannedOcrPages.add(pageNumber);
      return { text: cachedOcrEntry.text, usedLiveOcr: false, isScannedOcr: true };
    }

    if (getEffectiveGeminiKeys().length === 0) {
      throw new Error(
        'Sách PDF dạng scan cần Gemini API Key trong Cài đặt để nhận diện chữ (OCR) trước khi nghe online.',
      );
    }

    const notifyStatus = options?.onStatus ?? this.pdfOcrContext?.onStatus;
    notifyStatus?.(`Đang gửi ảnh trang PDF scan ${pageNumber}/${document.numPages} lên Gemini để OCR…`);

    if (options?.signal?.aborted) {
      throw new DOMException('Đã hủy nhận diện chữ trang scan.', 'AbortError');
    }

    const policyBookKey = this.pdfOcrContext?.bookDir || this.pdfFingerprint;
    const currentPolicy = await hydrateCopyrightPolicyState(policyBookKey, 'ocr');
    const attemptPlan = planCopyrightAttempt(currentPolicy);
    let hitFullPageRecitation = false;
    let hitParaphraseRequired = false;

    const ocrResult = await ocrScannedPdfPageWithFallback({
      pdfDoc: document,
      pageNumber,
      totalPages: document.numPages,
      abortSignal: options?.signal,
      priority: options?.ocrPriority ?? 'playback',
      preferDirectParaphrase: attemptPlan.preferDirectRewrite,
      preferBandsFirst: attemptPlan.preferSplitFirst,
      preferParaphraseFirst: false,
      bandResultCache: this.ocrBandMemo,
      onFullPageRecitationBlocked: () => {
        hitFullPageRecitation = true;
        this.fullPageRecitationCount += 1;
      },
      onParaphraseRequired: () => {
        hitParaphraseRequired = true;
        this.paraphraseRequiredCount += 1;
      },
      onStatus: notifyStatus,
    });
    const extractedText = (ocrResult.text || '').trim();
    this.scannedOcrPages.add(pageNumber);
    if (ocrResult.blockedReason === 'RECITATION') {
      updateCopyrightPolicyState(policyBookKey, 'ocr', (curr) =>
        recordCopyrightRecitationBlocked(curr, {
          isProbe: attemptPlan.isProbe,
          escalateDirect: true,
        }),
      );
      // Không ghi chuỗi rỗng do bị chặn vào cache ổ đĩa để có thể thử lại sau
      this.rawPageTextCache.set(pageNumber, '');
      notifyStatus?.(`Trang ${pageNumber}/${document.numPages} bị Google AI hạn chế trích dẫn, đang chuyển trang tiếp theo…`);
      return { text: '', usedLiveOcr: true, isScannedOcr: true };
    }
    const usedParaphrase = Boolean(ocrResult.usedParaphrase || hitParaphraseRequired);
    if (usedParaphrase) {
      updateCopyrightPolicyState(policyBookKey, 'ocr', (curr) => {
        const next = hitParaphraseRequired || hitFullPageRecitation
          ? recordCopyrightRecitationBlocked(curr, {
              isProbe: attemptPlan.isProbe,
              escalateDirect: hitParaphraseRequired,
            })
          : curr;
        return recordCopyrightRewriteSuccess(next);
      });
    } else if (hitFullPageRecitation) {
      updateCopyrightPolicyState(policyBookKey, 'ocr', (curr) =>
        recordCopyrightRecitationBlocked(curr, {
          isProbe: attemptPlan.isProbe,
          escalateDirect: false,
        }),
      );
    } else {
      updateCopyrightPolicyState(policyBookKey, 'ocr', (curr) =>
        recordCopyrightOriginalSuccess(curr, {
          isProbe: attemptPlan.isProbe,
        }),
      );
    }
    this.rawPageTextCache.set(pageNumber, extractedText);
    ocrCache.pages[String(pageNumber)] = {
      text: extractedText,
      updatedAt: Date.now(),
    };
    ocrCache.updatedAt = Date.now();
    this.scheduleOcrCachePersist();
    return { text: extractedText, usedLiveOcr: true, isScannedOcr: true };
  }

  private async buildPdfTextUnit(
    anchorPage: number,
    direction: -1 | 1,
    options?: ReaderTextUnitOptions,
    ocrPriority: 'playback' | 'prefetch' | 'background' = 'playback',
  ): Promise<ReaderTextUnit | null> {
    const document = this.document;
    if (!document || anchorPage < 1 || anchorPage > document.numPages) return null;
    const buildStartedAt = Date.now();
    log.tts('pdf.unit.build.start', {
      anchorPage,
      direction,
      ocrPriority,
      totalPages: document.numPages,
    });
    await this.loadOcrCache();

    const skippedFrontMatter = anchorPage <= 25 || direction > 0
      ? await this.getLeadingFrontMatterSkippedPages()
      : new Set<number>();

    const maxOcrProbePages = 12;
    const plan = await collectPdfTextUnitPages({
      anchorPage,
      direction,
      totalPages: document.numPages,
      ocrPriority,
      maxOcrProbePages,
      isSkippedFrontMatterPage: (pageNumber) => skippedFrontMatter.has(pageNumber),
      isNonBodyPage: (text) => {
        if (isPdfTocPage(text) || isPdfMetadataOrCopyrightPage(text)) {
          return true;
        }
        if (
          document.numPages > 3 &&
          anchorPage <= 12 &&
          direction > 0 &&
          skippedFrontMatter.size === 0
        ) {
          const headLines = text
            .replace(/\r\n?/g, '\n')
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(0, 8);
          if (headLines.some((line) => isPdfFrontMatterStartLine(line))) {
            return true;
          }
        }
        return false;
      },
      signal: options?.signal,
      extractPage: (pageNumber, extractOpts) =>
        this.extractPdfPageTextWithMeta(pageNumber, {
          allowOcr: extractOpts.allowOcr,
          cachedOnly: extractOpts.cachedOnly,
          signal: options?.signal,
          onStatus: options?.onStatus,
          ocrPriority,
        }),
    });
    if (!plan) return null;

    const {
      firstNonEmptyPage,
      collectedPages,
      skippedPages,
      usedLiveOcr,
      usedScannedOcr,
      ocrProbeCount,
    } = plan;
    const isScannedUnit = usedLiveOcr || usedScannedOcr;
    const unitStartPage = collectedPages[0];
    const unitEndPage = collectedPages[collectedPages.length - 1];

    // Mở rộng cửa sổ ngữ cảnh tối thiểu 5 trang (nếu sách đủ dài) để phát hiện Header/Footer lặp >= 3 trang
    // Không gọi OCR trên các trang ngữ cảnh lân cận để tránh phát sinh thêm chi phí/độ trễ không cần thiết
    let contextStart = Math.max(1, unitStartPage - 2);
    let contextEnd = Math.min(document.numPages, unitEndPage + 2);
    while (contextEnd - contextStart + 1 < Math.min(5, document.numPages)) {
      if (contextEnd < document.numPages) contextEnd += 1;
      else if (contextStart > 1) contextStart -= 1;
      else break;
    }

    const contextPages: Array<{ pageNumber: number; text: string }> = [];
    for (let pageNumber = contextStart; pageNumber <= contextEnd; pageNumber += 1) {
      contextPages.push({
        pageNumber,
        text: skippedPages.has(pageNumber)
          ? ''
          : await this.extractPdfPageRawText(pageNumber, { allowOcr: false }),
      });
    }

    if (ocrPriority === 'playback') {
      this.pendingUnitCarry.clear();
    }

    let incomingCarry: TrailingParagraphCarry | null = null;
    if (direction > 0 && ocrPriority !== 'playback') {
      if (this.pendingUnitCarry.has(unitStartPage)) {
        incomingCarry = this.pendingUnitCarry.get(unitStartPage) || null;
        this.pendingUnitCarry.delete(unitStartPage);
      } else if (this.pendingUnitCarry.has(anchorPage)) {
        incomingCarry = this.pendingUnitCarry.get(anchorPage) || null;
        this.pendingUnitCarry.delete(anchorPage);
      }
    }

    const prefixCount = unitStartPage - contextStart;
    const carrySlot = incomingCarry
      ? [{ pageNumber: incomingCarry.pageNumber, text: incomingCarry.text }]
      : [];
    const contextPagesWithCarry = [
      ...contextPages.slice(0, prefixCount),
      ...carrySlot,
      ...contextPages.slice(prefixCount),
    ];

    const sanitized = cleanPdfPagesWithMap(contextPagesWithCarry, {
      stripChapterHeaders: true,
      preserveBlankLineParagraphs: isScannedUnit || Boolean(incomingCarry),
      emitPageRange: {
        startIndex: prefixCount,
        endIndex: prefixCount + carrySlot.length + (unitEndPage - unitStartPage),
      },
    });

    if (!sanitized.text.trim()) {
      const nextAnchor = direction > 0 ? unitEndPage + 1 : unitStartPage - 1;
      if (nextAnchor >= 1 && nextAnchor <= document.numPages && ocrProbeCount < maxOcrProbePages) {
        return this.buildPdfTextUnit(nextAnchor, direction, options, ocrPriority);
      }
      return null;
    }

    let finalText = sanitized.text;
    let finalPageMap = sanitized.pageMap;

    const currentPageScrollFrac =
      direction > 0 && firstNonEmptyPage === this.currentPage
        ? this.getPageIntraScrollFraction(firstNonEmptyPage)
        : 0;

    if (direction > 0 && isScannedUnit && unitEndPage < document.numPages && currentPageScrollFrac <= 0.015) {
      const split = splitTrailingPartialParagraph(sanitized.text, sanitized.pageMap, {
        isLastSegment: false,
        fallbackPageNumber: unitEndPage,
      });
      if (split.carry && split.headText.trim()) {
        finalText = split.headText;
        finalPageMap = split.headPageMap;
        this.pendingUnitCarry.set(unitEndPage + 1, split.carry);
      } else {
        this.pendingUnitCarry.delete(unitEndPage + 1);
      }
    }

    const pageSpans = new Map<number, { start: number; end: number }>();
    for (let idx = 0; idx < finalPageMap.length; idx += 1) {
      const pageNum = finalPageMap[idx];
      if (!pageNum) continue;
      const existing = pageSpans.get(pageNum);
      if (!existing) {
        pageSpans.set(pageNum, { start: idx, end: idx + 1 });
      } else {
        existing.end = idx + 1;
      }
    }

    const pageSpansArray = Array.from(pageSpans.entries())
      .map(([pageNumber, span]) => ({
        pageNumber,
        startOffset: span.start,
        endOffset: span.end,
      }))
      .sort((a, b) => a.startOffset - b.startOffset);

    const text = finalText;
    const totalPages = document.numPages;

    let jumpedFromFrontMatter = anchorPage <= 25 && direction > 0 && firstNonEmptyPage > anchorPage;
    if (
      !jumpedFromFrontMatter &&
      anchorPage <= 25 &&
      direction > 0 &&
      firstNonEmptyPage === anchorPage &&
      currentPageScrollFrac <= 0.15
    ) {
      const rawCurrentPage = contextPages.find((page) => page.pageNumber === firstNonEmptyPage)?.text || '';
      if (rawCurrentPage && findInlineMainChapterStartOffset(rawCurrentPage) > 0) {
        jumpedFromFrontMatter = true;
      }
    }

    let initialStartOffset = 0;
    if (!jumpedFromFrontMatter && direction > 0 && firstNonEmptyPage === this.currentPage) {
      if (currentPageScrollFrac > 0.015) {
        const currentSpan = pageSpans.get(firstNonEmptyPage);
        if (currentSpan) {
          const spanLen = currentSpan.end - currentSpan.start;
          const rawOffset = Math.max(
            0,
            Math.min(Math.max(0, currentSpan.end - 1), currentSpan.start + Math.round(spanLen * currentPageScrollFrac)),
          );
          let snapped = rawOffset;
          if (snapped > currentSpan.start && snapped < text.length && /\S/.test(text[snapped]) && /\S/.test(text[snapped - 1])) {
            let wordStart = snapped;
            while (wordStart > currentSpan.start && snapped - wordStart < 24 && /\S/.test(text[wordStart - 1])) {
              wordStart -= 1;
            }
            if (wordStart === currentSpan.start || /\s/.test(text[wordStart - 1])) {
              snapped = wordStart;
            }
          }
          initialStartOffset = snapped;
        }
      }
    }

    log.tts('pdf.unit.build.complete', {
      unitId: `pdf:${unitStartPage}-${unitEndPage}`,
      anchorPage,
      direction,
      ocrPriority,
      pages: collectedPages,
      usedLiveOcr,
      isScannedUnit,
      jumpedFromFrontMatter,
      ocrPagesTriggered: ocrProbeCount,
      textChars: text.length,
      durationMs: Math.max(0, Date.now() - buildStartedAt),
    });

    return {
      id: `pdf:${unitStartPage}-${unitEndPage}`,
      locator: String(unitStartPage),
      text,
      startOffset: initialStartOffset,
      ...(isScannedUnit ? { usesOcr: true } : {}),
      ...(jumpedFromFrontMatter ? { jumpedFromFrontMatter: true } : {}),
      ...(pageSpansArray.length > 0 ? { pageSpans: pageSpansArray } : {}),
      positionAtOffset: async (offset) => {
        const clamped = Math.min(Math.max(0, offset), Math.max(0, text.length - 1));
        let pageNumber = finalPageMap[clamped] || null;
        if (!pageNumber) {
          for (let i = clamped; i < finalPageMap.length; i += 1) {
            if (finalPageMap[i]) {
              pageNumber = finalPageMap[i];
              break;
            }
          }
          for (let i = clamped; !pageNumber && i >= 0; i -= 1) {
            if (finalPageMap[i]) {
              pageNumber = finalPageMap[i];
              break;
            }
          }
        }
        const resolvedPage = pageNumber || unitStartPage;
        const span = pageSpans.get(resolvedPage);
        const spanStart = span?.start ?? 0;
        const spanEnd = span?.end ?? Math.max(1, text.length);
        const pageOffset = Math.max(0, clamped - spanStart);
        const locatorProgress = Math.min(1, Math.max(0, pageOffset / Math.max(1, spanEnd - spanStart)));
        const progress = (resolvedPage - 1) / Math.max(1, totalPages - 1);

        return {
          locator: String(resolvedPage),
          progress,
          current: resolvedPage,
          total: totalPages,
          resumeOffset: pageOffset,
          locatorProgress,
        };
      },
    };
  }

  private getThemeBackground(): string {
    return this.theme === 'dark'
      ? '#0f172a'
      : this.theme === 'sepia'
        ? '#f4ecd8'
        : '#ffffff';
  }

  private mountPageSlots(): void {
    if (!this.document) return;
    this.pagesRoot?.remove();
    const root = window.document.createElement('div');
    root.setAttribute('data-pdf-pages', 'true');
    root.style.boxSizing = 'border-box';
    root.style.position = 'relative';
    root.style.minWidth = '100%';

    this.container.appendChild(root);
    this.pagesRoot = root;
    this.pageSlots.clear();
  }

  private updateSlotThemeStyles(): void {
    const bg = this.getThemeBackground();
    for (const slot of this.pageSlots.values()) {
      slot.style.backgroundColor = bg;
    }
  }

  private getPageTop(pageNumber: number): number {
    const pageCount = Math.max(0, pageNumber - 1);
    return PdfReaderEngine.PAGE_PADDING_PX + this.getPageHeightSum(pageCount) +
      pageCount * PdfReaderEngine.PAGE_GAP_PX;
  }

  private getPageHeightSum(pageCount: number): number {
    let sum = 0;
    for (let index = Math.min(pageCount, this.pageHeights.length); index > 0; index -= index & -index) {
      sum += this.pageHeightTree[index] || 0;
    }
    return sum;
  }

  private updatePageHeight(pageNumber: number, height: number): void {
    const index = pageNumber - 1;
    if (index < 0 || index >= this.pageHeights.length) return;
    const delta = height - this.pageHeights[index];
    if (Math.abs(delta) < 0.5) return;
    this.pageHeights[index] = height;
    for (let treeIndex = pageNumber; treeIndex < this.pageHeightTree.length; treeIndex += treeIndex & -treeIndex) {
      this.pageHeightTree[treeIndex] = (this.pageHeightTree[treeIndex] || 0) + delta;
    }
    this.updatePagesRootSize();
    this.updateMountedSlotPositions();
  }

  private updatePagesRootSize(): void {
    if (!this.pagesRoot || !this.document) return;
    const totalHeight = this.getPageHeightSum(this.document.numPages) +
      Math.max(0, this.document.numPages - 1) * PdfReaderEngine.PAGE_GAP_PX +
      PdfReaderEngine.PAGE_PADDING_PX * 2;
    this.pagesRoot.style.height = `${Math.max(this.container.clientHeight, totalHeight)}px`;
    this.pagesRoot.style.width = `${Math.max(
      this.container.clientWidth,
      this.totalPageWidth + PdfReaderEngine.PAGE_PADDING_PX * 2,
    )}px`;
  }

  private updateMountedSlotPositions(updateCanvasCss = false): void {
    if (!this.pagesRoot) return;
    for (const [pageNumber, slot] of this.pageSlots) {
      const { width, height } = this.getSlotPixelSize(pageNumber, this.lastRenderedWidth);
      slot.style.width = `${width}px`;
      slot.style.height = `${height}px`;
      slot.style.top = `${this.getPageTop(pageNumber)}px`;
      slot.style.left = `${Math.max(0, (this.pagesRoot.clientWidth - width) / 2)}px`;
      slot.style.containIntrinsicSize = `auto ${height}px`;
      if (updateCanvasCss) {
        const rendered = this.renderedPages.get(pageNumber);
        if (rendered) {
          rendered.canvas.style.width = `${width}px`;
          rendered.canvas.style.height = `${height}px`;
        }
      }
    }
  }

  private mountPageSlot(pageNumber: number): HTMLDivElement | null {
    const existing = this.pageSlots.get(pageNumber);
    if (existing) return existing;
    if (!this.pagesRoot || !this.document || pageNumber < 1 || pageNumber > this.document.numPages) {
      return null;
    }
    const slot = window.document.createElement('div');
    slot.setAttribute('data-pdf-page', String(pageNumber));
    slot.style.position = 'absolute';
    slot.style.backgroundColor = this.getThemeBackground();
    slot.style.boxShadow = '0 10px 25px -10px rgba(15, 23, 42, 0.25)';
    slot.style.overflow = 'hidden';
    slot.style.borderRadius = '2px';
    slot.style.contentVisibility = 'auto';
    this.pagesRoot.appendChild(slot);
    this.pageSlots.set(pageNumber, slot);
    this.updateMountedSlotPositions();
    return slot;
  }

  private prunePageSlots(firstPage: number, lastPage: number): void {
    for (const [pageNumber, slot] of this.pageSlots) {
      if (pageNumber < firstPage || pageNumber > lastPage) {
        slot.remove();
        this.pageSlots.delete(pageNumber);
      }
    }
  }

  private getSlotPixelSize(pageNumber: number, availableWidth: number): { width: number; height: number } {
    const metrics = this.pageMetrics.get(pageNumber) ?? this.defaultPageSize;
    const fitScale = availableWidth / Math.max(1, metrics.width);
    return {
      width: Math.max(120, Math.round(metrics.width * fitScale * this.zoom)),
      height: Math.max(120, Math.round(metrics.height * fitScale * this.zoom)),
    };
  }

  private applySlotSizes(updateCanvasCss: boolean): void {
    const document = this.document;
    if (!document) return;
    const availableWidth = Math.max(
      240,
      this.container.clientWidth - PdfReaderEngine.PAGE_PADDING_PX * 2,
    );
    this.lastRenderedWidth = availableWidth;
    this.pageHeights = new Array(document.numPages);
    this.pageHeightTree = new Array(document.numPages + 1).fill(0);
    this.totalPageWidth = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const { width, height } = this.getSlotPixelSize(pageNumber, availableWidth);
      this.pageHeights[pageNumber - 1] = height;
      this.totalPageWidth = Math.max(this.totalPageWidth, width);
      for (let treeIndex = pageNumber; treeIndex < this.pageHeightTree.length; treeIndex += treeIndex & -treeIndex) {
        this.pageHeightTree[treeIndex] += height;
      }
    }
    this.updatePagesRootSize();
    this.updateMountedSlotPositions(updateCanvasCss);
  }

  private getSlotLeft(pageNumber: number): number {
    const { width } = this.getSlotPixelSize(pageNumber, this.lastRenderedWidth);
    const rootWidth = Math.max(
      this.container.clientWidth,
      this.totalPageWidth + PdfReaderEngine.PAGE_PADDING_PX * 2,
    );
    return Math.max(0, (rootWidth - width) / 2);
  }

  private captureCurrentPageAlignment(referencePage: number): PdfPageViewportAlignment {
    const slotSize = this.getSlotPixelSize(referencePage, this.lastRenderedWidth);
    const slotHeight = this.pageHeights[referencePage - 1] || slotSize.height;
    return capturePdfPageViewportAlignment({
      scrollLeft: this.container.scrollLeft,
      scrollTop: this.container.scrollTop,
      slotLeft: this.getSlotLeft(referencePage),
      pageTop: this.getPageTop(referencePage),
      slotWidth: slotSize.width,
      slotHeight,
      pagePaddingPx: PdfReaderEngine.PAGE_PADDING_PX,
    });
  }

  private applyPageAlignmentScroll(
    pageNumber: number,
    alignment: PdfPageViewportAlignment,
    behavior: ScrollBehavior,
  ): void {
    if (!this.document || pageNumber < 1 || pageNumber > this.document.numPages) return;
    const targetSize = this.getSlotPixelSize(pageNumber, this.lastRenderedWidth);
    const targetHeight = this.pageHeights[pageNumber - 1] || targetSize.height;
    const rootWidth = Math.max(
      this.container.clientWidth,
      this.totalPageWidth + PdfReaderEngine.PAGE_PADDING_PX * 2,
    );
    const maxScrollLeft = Math.max(0, rootWidth - this.container.clientWidth);
    const { left, top } = resolvePdfPageScrollPosition({
      alignment,
      targetSlotLeft: this.getSlotLeft(pageNumber),
      targetPageTop: this.getPageTop(pageNumber),
      targetWidth: targetSize.width,
      targetHeight,
      maxScrollLeft,
      pagePaddingPx: PdfReaderEngine.PAGE_PADDING_PX,
    });
    this.pendingPageAlignment = {
      pageNumber,
      alignment,
      appliedLeft: left,
      appliedTop: top,
    };
    this.suppressScrollTrackingUntil = Date.now() + (behavior === 'smooth' ? 500 : 250);
    if (behavior === 'auto') {
      this.container.scrollTop = top;
      this.container.scrollLeft = left;
    } else {
      this.container.scrollTo({
        top,
        left,
        behavior,
      });
    }
  }

  private scrollToPageSlot(
    pageNumber: number,
    intraFraction: number,
    behavior: ScrollBehavior,
    preserveHorizontal = false,
  ): void {
    if (!this.document || pageNumber < 1 || pageNumber > this.document.numPages) return;
    const clampedFrac = Math.min(1, Math.max(0, intraFraction));
    const targetTop = Math.max(
      0,
      this.getPageTop(pageNumber) - PdfReaderEngine.PAGE_PADDING_PX +
        Math.round((this.pageHeights[pageNumber - 1] || 0) * clampedFrac),
    );
    const targetLeft = preserveHorizontal ? this.container.scrollLeft : 0;
    this.suppressScrollTrackingUntil = Date.now() + 200;
    if (behavior === 'auto') {
      this.container.scrollTop = targetTop;
      this.container.scrollLeft = targetLeft;
    } else {
      this.container.scrollTo({
        top: targetTop,
        left: targetLeft,
        behavior,
      });
    }
  }

  private findClosestSlotIndex(contentY: number): number {
    if (!this.document || this.document.numPages <= 0) return 0;
    let lo = 1;
    let hi = this.document.numPages;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.getPageTop(mid) <= contentY) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo - 1;
  }

  private updateVisiblePageFromScroll(): void {
    if (!this.document || this.document.numPages <= 0) return;
    if (Date.now() < this.suppressScrollTrackingUntil) {
      this.scheduleRenderWindow(this.currentPage);
      return;
    }
    const currentSlotHeight =
      this.pageHeights[this.currentPage - 1] || this.container.clientHeight;
    const probeOffset = Math.min(
      this.container.clientHeight * 0.4,
      currentSlotHeight * 0.55,
    );
    const probeY = this.container.scrollTop + probeOffset;
    const visibleIdx = this.findClosestSlotIndex(probeY);
    const visiblePage = visibleIdx + 1;
    if (visiblePage !== this.currentPage) {
      this.currentPage = visiblePage;
      if (visiblePage !== this.lastEmittedPage) {
        this.emitCurrentLocation();
      }
    }
    this.scheduleRenderWindow(visiblePage);
  }

  private emitCurrentLocation(): void {
    if (!this.document) return;
    this.lastEmittedPage = this.currentPage;
    this.onLocationChange({
      locator: String(this.currentPage),
      progress: (this.currentPage - 1) / Math.max(1, this.document.numPages - 1),
      current: this.currentPage,
      total: this.document.numPages,
      isLastContentPage: this.document.numPages > 0 && this.currentPage >= this.document.numPages,
    });
  }

  private getRenderWindowRange(centerPage: number): { start: number; end: number } {
    const document = this.document;
    if (!document) return { start: 1, end: 0 };
    const topEdge = this.container.scrollTop - this.container.clientHeight * 0.5;
    const bottomEdge = this.container.scrollTop + this.container.clientHeight * 1.5;
    const topIdx = this.findClosestSlotIndex(Math.max(0, topEdge));
    const bottomIdx = this.findClosestSlotIndex(Math.max(0, bottomEdge));
    const start = Math.max(1, Math.min(centerPage - PdfReaderEngine.RENDER_BUFFER_PAGES, topIdx + 1));
    const end = Math.min(
      document.numPages,
      Math.max(centerPage + PdfReaderEngine.RENDER_BUFFER_PAGES, bottomIdx + 1),
    );
    return { start, end };
  }

  private scheduleRenderWindow(centerPage: number): void {
    const document = this.document;
    if (!document || this.destroyed) return;
    const { start, end } = this.getRenderWindowRange(centerPage);
    // Shrink eviction buffer when zoomed in to stay within Android WebView GPU/RAM budget
    const evictBuffer = this.zoom > 1.5 ? 1 : PdfReaderEngine.EVICT_BUFFER_PAGES;
    const evictStart = Math.max(1, start - evictBuffer);
    const evictEnd = Math.min(document.numPages, end + evictBuffer);
    this.prunePageSlots(evictStart, evictEnd);
    for (let pageNumber = evictStart; pageNumber <= evictEnd; pageNumber += 1) {
      this.mountPageSlot(pageNumber);
    }

    for (const [pageNumber, entry] of Array.from(this.renderedPages.entries())) {
      if (pageNumber < evictStart || pageNumber > evictEnd) {
        entry.canvas.width = 0;
        entry.canvas.height = 0;
        entry.canvas.remove();
        this.renderedPages.delete(pageNumber);
      }
    }
    for (const [pageNumber, active] of Array.from(this.activeRenderTasks.entries())) {
      if (pageNumber < evictStart || pageNumber > evictEnd) {
        active.task.cancel();
        this.activeRenderTasks.delete(pageNumber);
      }
    }

    // Ưu tiên render trang hiện tại trước, sau đó mới tới các trang kế cận
    const orderedPages: number[] = [];
    if (centerPage >= start && centerPage <= end) orderedPages.push(centerPage);
    for (let page = start; page <= end; page += 1) {
      if (page !== centerPage) orderedPages.push(page);
    }
    for (const pageNumber of orderedPages) {
      void this.renderSlotCanvas(pageNumber);
    }
  }

  private async renderSlotCanvas(pageNumber: number): Promise<void> {
    const document = this.document;
    const slot = this.mountPageSlot(pageNumber);
    if (!document || !slot || this.destroyed) return;

    const generation = this.renderGeneration;
    const availableWidth = Math.max(
      240,
      this.container.clientWidth - PdfReaderEngine.PAGE_PADDING_PX * 2,
    );
    const deviceScale = Math.min(window.devicePixelRatio || 1, 2);
    const expectedSize = this.getSlotPixelSize(pageNumber, availableWidth);
    const renderKey = `${this.zoom.toFixed(2)}|${this.theme}|${expectedSize.width}x${expectedSize.height}|${deviceScale.toFixed(2)}`;

    const existingRendered = this.renderedPages.get(pageNumber);
    if (existingRendered && existingRendered.renderKey === renderKey) {
      return;
    }
    const existingActive = this.activeRenderTasks.get(pageNumber);
    if (existingActive && existingActive.renderKey === renderKey) {
      return;
    }
    if (existingActive) {
      existingActive.task.cancel();
      this.activeRenderTasks.delete(pageNumber);
    }

    let page: PDFPageProxy;
    try {
      page = await document.getPage(pageNumber);
    } catch (error) {
      if (!this.destroyed) log.warn(`[Reader] Không thể tải trang PDF ${pageNumber}:`, error);
      return;
    }
    if (this.destroyed || generation !== this.renderGeneration) {
      page.cleanup?.();
      return;
    }

    const baseViewport = page.getViewport({ scale: 1 });
    const prevMetrics = this.pageMetrics.get(pageNumber);
    if (
      !prevMetrics ||
      Math.abs(prevMetrics.width - baseViewport.width) > 1 ||
      Math.abs(prevMetrics.height - baseViewport.height) > 1
    ) {
      const prevHeight = this.pageHeights[pageNumber - 1] || 0;
      const wasAboveViewport = this.getPageTop(pageNumber) + prevHeight < this.container.scrollTop + 8;
      this.pageMetrics.set(pageNumber, { width: baseViewport.width, height: baseViewport.height });
      this.lastRenderedWidth = availableWidth;
      const resized = this.getSlotPixelSize(pageNumber, availableWidth);
      this.totalPageWidth = Math.max(this.totalPageWidth, resized.width);
      this.updatePageHeight(pageNumber, resized.height);
      if (this.pendingPageAlignment && this.pendingPageAlignment.pageNumber === pageNumber) {
        this.applyPageAlignmentScroll(pageNumber, this.pendingPageAlignment.alignment, 'auto');
      } else if (wasAboveViewport && Math.abs(resized.height - prevHeight) > 1) {
        this.container.scrollTop = Math.max(0, this.container.scrollTop + (resized.height - prevHeight));
      }
    }

    const slotSize = this.getSlotPixelSize(pageNumber, availableWidth);
    const fitScale = availableWidth / Math.max(1, baseViewport.width);
    const effectiveRenderKey = `${this.zoom.toFixed(2)}|${this.theme}|${slotSize.width}x${slotSize.height}|${deviceScale.toFixed(2)}`;
    const afterCheck = this.renderedPages.get(pageNumber);
    if (afterCheck && afterCheck.renderKey === effectiveRenderKey) {
      page.cleanup?.();
      return;
    }

    let renderScale = fitScale * this.zoom * deviceScale;
    let viewport = page.getViewport({ scale: renderScale });
    const rawPixels = viewport.width * viewport.height;
    if (rawPixels > PdfReaderEngine.MAX_CANVAS_PIXELS) {
      const clampRatio = Math.sqrt(PdfReaderEngine.MAX_CANVAS_PIXELS / rawPixels);
      renderScale *= clampRatio;
      viewport = page.getViewport({ scale: renderScale });
    }
    const offscreen = window.document.createElement('canvas');
    offscreen.width = Math.max(1, Math.ceil(viewport.width));
    offscreen.height = Math.max(1, Math.ceil(viewport.height));
    offscreen.style.display = 'block';
    offscreen.style.width = `${slotSize.width}px`;
    offscreen.style.height = `${slotSize.height}px`;
    const context = offscreen.getContext('2d');
    if (!context) {
      offscreen.width = 0;
      offscreen.height = 0;
      page.cleanup?.();
      return;
    }

    const renderTask = page.render({
      canvas: offscreen,
      canvasContext: context,
      viewport,
      background: this.getThemeBackground(),
    });
    this.activeRenderTasks.set(pageNumber, { task: renderTask, renderKey: effectiveRenderKey });

    try {
      await renderTask.promise;
      if (this.destroyed || generation !== this.renderGeneration) {
        offscreen.width = 0;
        offscreen.height = 0;
        return;
      }
      const latestActive = this.activeRenderTasks.get(pageNumber);
      if (latestActive && latestActive.task !== renderTask) {
        offscreen.width = 0;
        offscreen.height = 0;
        return;
      }

      const previous = this.renderedPages.get(pageNumber);
      slot.appendChild(offscreen);
      if (previous) {
        previous.canvas.width = 0;
        previous.canvas.height = 0;
        previous.canvas.remove();
      }
      this.renderedPages.set(pageNumber, { canvas: offscreen, renderKey: effectiveRenderKey });
    } catch (error) {
      offscreen.width = 0;
      offscreen.height = 0;
      const errName = error && typeof error === 'object' && 'name' in error
        ? String((error as { name?: unknown }).name)
        : '';
      if (errName !== 'RenderingCancelledException' && !this.destroyed) {
        log.warn(`[Reader] Không thể vẽ trang PDF ${pageNumber}:`, error);
      }
    } finally {
      const currentActive = this.activeRenderTasks.get(pageNumber);
      if (currentActive?.task === renderTask) {
        this.activeRenderTasks.delete(pageNumber);
      }
      page.cleanup?.();
    }
  }

  private cancelAllRenderTasks(): void {
    for (const active of this.activeRenderTasks.values()) {
      active.task.cancel();
    }
    this.activeRenderTasks.clear();
  }

  private evictAllRenderedCanvases(): void {
    for (const entry of this.renderedPages.values()) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
      entry.canvas.remove();
    }
    this.renderedPages.clear();
  }

  private async loadOutline(document: PDFDocumentProxy): Promise<ReaderContentsItem[]> {
    const outline = await document.getOutline();
    const contents: ReaderContentsItem[] = [];
    const visit = async (
      items: NonNullable<typeof outline>,
      depth: number,
    ): Promise<void> => {
      for (const item of items) {
        if (this.destroyed) return;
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
            log.warn('[Reader] Bỏ qua mục lục PDF không hợp lệ:', error);
          }
        }
        if (item.items?.length) await visit(item.items, depth + 1);
      }
    };
    if (outline) await visit(outline, 0);
    return contents;
  }
}
