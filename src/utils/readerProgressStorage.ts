import { Preferences } from '@capacitor/preferences';

export interface ReaderProgress {
  fileKey: string;
  format: string;
  locator: string;
  progress: number;
  updatedAt: number;
  tts?: {
    locator: string;
    offset: number;
  };
}

function getStorageKey(fileKey: string): string {
  let firstHash = 2166136261;
  let secondHash = 0x9e3779b9;
  for (let index = 0; index < fileKey.length; index += 1) {
    const character = fileKey.charCodeAt(index);
    firstHash = Math.imul(firstHash ^ character, 16777619);
    secondHash = Math.imul(secondHash ^ character, 2246822519);
  }
  return `reader_progress_${(firstHash >>> 0).toString(16)}_${(secondHash >>> 0).toString(16)}`;
}

export async function loadReaderProgress(fileKey: string): Promise<ReaderProgress | null> {
  const { value } = await Preferences.get({ key: getStorageKey(fileKey) });
  if (!value) return null;

  try {
    const parsed: unknown = JSON.parse(value);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('fileKey' in parsed) ||
      !('format' in parsed) ||
      !('locator' in parsed) ||
      !('progress' in parsed) ||
      typeof parsed.fileKey !== 'string' ||
      typeof parsed.format !== 'string' ||
      typeof parsed.locator !== 'string' ||
      typeof parsed.progress !== 'number' ||
      parsed.fileKey !== fileKey
    ) {
      return null;
    }
    return parsed as ReaderProgress;
  } catch (error) {
    console.warn('[Reader] Không thể đọc vị trí đọc đã lưu:', error);
    return null;
  }
}

export async function saveReaderProgress(progress: ReaderProgress): Promise<void> {
  await Preferences.set({
    key: getStorageKey(progress.fileKey),
    value: JSON.stringify(progress),
  });
}
