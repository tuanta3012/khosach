import {
  executeEpubFlashLiteWithKey,
  getAvailableEpubTranslationKeys,
} from '../services/geminiService';
import {
  createSafeTranslationWorkingFile,
  sanitizeAsciiFilename,
  TranslationFileFormat,
} from './translationWorkingFile';

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  try {
    const parsed = JSON.parse(fenced ? fenced[1] : trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export async function requestSafeWorkingFilename(
  originalName: string,
  extension: TranslationFileFormat,
): Promise<string | null> {
  const keys = getAvailableEpubTranslationKeys();
  if (!keys.length) return null;
  const basename = originalName.replace(/\.[^.]+$/, '');
  const systemInstruction =
    'Chuẩn hóa tên file sách sang tên làm việc ASCII an toàn. Chỉ trả JSON thuần.';
  const promptText =
    `Tên file gốc: ${basename}\n` +
    'Trả JSON với safeFilename và displayTitle. safeFilename chỉ gồm a-z, 0-9, _; không đuôi mở rộng; tối đa 60 ký tự.';
  try {
    const result = await executeEpubFlashLiteWithKey({
      key: keys[0],
      systemInstruction,
      promptText,
      timeoutMs: 12_000,
      temperature: 0.2,
    });
    if (!result.success) return null;
    const raw = typeof result.data === 'string'
      ? result.data
      : JSON.stringify(result.data || {});
    const parsed = parseJsonObject(raw);
    const safeFilename = typeof parsed?.safeFilename === 'string' ? parsed.safeFilename : '';
    return safeFilename ? sanitizeAsciiFilename(safeFilename, extension) : null;
  } catch {
    return null;
  }
}

export async function createSafeTranslationWorkingFileWithAi(
  file: File,
  format: TranslationFileFormat,
) {
  return createSafeTranslationWorkingFile(file, format, requestSafeWorkingFilename);
}
