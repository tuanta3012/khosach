export type TranslationFileFormat = 'epub' | 'pdf';

const CJK_FILENAME_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const ALLOWED_EPUB_MIME_TYPES = new Set([
  'application/epub+zip',
  'application/octet-stream',
  'application/x-zip-compressed',
  '',
]);
const ALLOWED_PDF_MIME_TYPES = new Set([
  'application/pdf',
  'application/octet-stream',
  '',
]);

export function containsCjkFilenameCharacters(fileName: string): boolean {
  return CJK_FILENAME_RE.test(fileName);
}

export function sanitizeAsciiFilename(value: string, extension: TranslationFileFormat): string {
  const normalized = (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (char) => (char === 'Đ' ? 'D' : 'd'))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 60)
    .replace(/^[_-]+|[_-]+$/g, '');
  return `${normalized || 'book'}.${extension}`;
}

function shortHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).slice(-8).padStart(8, '0');
}

export function fallbackWorkingFilename(originalName: string, extension: TranslationFileFormat): string {
  const identity = `${originalName}:${Date.now()}`;
  return `book_${shortHash(identity)}.${extension}`;
}

export function getTranslationFileExtension(fileName: string): TranslationFileFormat | null {
  const cleanName = (fileName || '').trim().toLowerCase();
  const dotIndex = cleanName.lastIndexOf('.');
  if (dotIndex < 0 || dotIndex === cleanName.length - 1) return null;
  const extension = cleanName.slice(dotIndex + 1);
  return extension === 'epub' || extension === 'pdf' ? extension : null;
}

async function hasMagicSignature(file: Blob, format: TranslationFileFormat): Promise<boolean> {
  try {
    const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (format === 'pdf') {
      return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
    }
    return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  } catch {
    return false;
  }
}

export async function detectTranslationFileFormat(file: Blob & { name?: string; type?: string }): Promise<TranslationFileFormat | null> {
  const extension = getTranslationFileExtension(file.name || '');
  const mime = (file.type || '').toLowerCase().trim();
  if (extension) {
    const acceptedMime = extension === 'epub'
      ? ALLOWED_EPUB_MIME_TYPES.has(mime)
      : ALLOWED_PDF_MIME_TYPES.has(mime);
    if (acceptedMime) return extension;
  }

  if (extension === 'epub' || extension === 'pdf') {
    return await hasMagicSignature(file, extension) ? extension : null;
  }
  if (await hasMagicSignature(file, 'epub')) return 'epub';
  if (await hasMagicSignature(file, 'pdf')) return 'pdf';
  return null;
}

function hasUnsafeWorkingCharacters(basename: string): boolean {
  return /[^\x00-\x7f]/.test(basename) ||
    /[<>:"/\\|?*]/.test(basename);
}

export async function createSafeTranslationWorkingFile(
  file: File,
  format: TranslationFileFormat,
  requestFilename: (originalName: string, extension: TranslationFileFormat) => Promise<string | null>,
): Promise<{ file: File; renamed: boolean; workingName: string }> {
  const basename = file.name.replace(/\.[^.]+$/, '');
  const needsCjkNormalization = containsCjkFilenameCharacters(basename);
  if (!needsCjkNormalization && !hasUnsafeWorkingCharacters(basename)) {
    return { file, renamed: false, workingName: file.name };
  }

  let workingName: string | null = null;
  if (needsCjkNormalization) {
    try {
      workingName = await requestFilename(file.name, format);
    } catch {
      workingName = null;
    }
  }
  if (!workingName) {
    workingName = fallbackWorkingFilename(file.name, format);
    if (needsCjkNormalization) {
      console.warn(`[WARN] Không chuẩn hóa được tên CJK bằng Gemini; dùng tên dự phòng ${workingName}.`);
    }
  }

  console.info(`[INFO] Tên file dịch nội bộ được chuẩn hóa: ${file.name} -> ${workingName}`);
  const buffer = await file.arrayBuffer();
  const safeType = format === 'epub' ? 'application/epub+zip' : 'application/pdf';
  return {
    file: new File([buffer], workingName, { type: safeType, lastModified: file.lastModified }),
    renamed: true,
    workingName,
  };
}
