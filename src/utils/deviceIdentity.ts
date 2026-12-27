import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { EbookFolderPicker } from '@khosach/ebook-folder-picker';
import { log } from './logger';

const DEVICE_SHORT_ID_KEY = 'khosach_device_short_id_v1';
const DEVICE_NAME_KEY = 'khosach_device_name_v1';
const DEVICE_LIBRARY_FILENAME_KEY = 'khosach_device_library_filename_v1';

export interface DeviceIdentity {
  deviceName: string;
  shortDeviceId: string;
  libraryFileName: string;
}

let cachedIdentity: DeviceIdentity | null = null;
let resolvingIdentityPromise: Promise<DeviceIdentity> | null = null;

function readStorageValue(key: string): string {
  try {
    if (typeof localStorage !== 'undefined') {
      return (localStorage.getItem(key) || '').trim();
    }
  } catch {}
  return '';
}

function writeStorageValue(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value);
    }
  } catch {}
}

async function readPreferenceValue(key: string): Promise<string> {
  try {
    const result = await Preferences.get({ key });
    return (result.value || '').trim();
  } catch {
    return '';
  }
}

async function writePreferenceValue(key: string, value: string): Promise<void> {
  try {
    await Preferences.set({ key, value });
  } catch {}
}

function generateShortDeviceId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 8).toLowerCase();
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`.slice(0, 8).toLowerCase();
}

export function normalizeShortDeviceId(raw: string): string {
  const cleaned = (raw || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (cleaned.length >= 4) return cleaned.slice(0, 12);
  return '';
}

export function sanitizeDeviceNameForFile(rawName: string): string {
  const normalized = (rawName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (char) => (char === 'đ' ? 'd' : 'D'))
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 32)
    .replace(/^[_.-]+|[_.-]+$/g, '');

  if (!normalized || normalized.toLowerCase().includes('conflict')) {
    return 'Device';
  }
  return normalized;
}

export function buildDeviceLibraryFileName(deviceName: string, shortDeviceId: string): string {
  const safeName = sanitizeDeviceNameForFile(deviceName);
  const safeId = normalizeShortDeviceId(shortDeviceId) || generateShortDeviceId();
  return `ebook-library_${safeName}_${safeId}.json`;
}

export function isValidDeviceLibraryFileName(fileName: string): boolean {
  const trimmed = (fileName || '').trim();
  if (!/^ebook-library_[A-Za-z0-9._-]+\.json$/.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (lower.includes('conflict')) return false;
  if (lower.endsWith('.tmp.json') || lower.includes('.tmp.')) return false;
  return true;
}

export function getCachedDeviceIdSync(): string {
  if (cachedIdentity?.shortDeviceId) return cachedIdentity.shortDeviceId;
  return normalizeShortDeviceId(readStorageValue(DEVICE_SHORT_ID_KEY)) || '';
}

export function getCachedDeviceLibraryFileNameSync(): string | undefined {
  if (cachedIdentity?.libraryFileName) return cachedIdentity.libraryFileName;
  const saved = readStorageValue(DEVICE_LIBRARY_FILENAME_KEY);
  return isValidDeviceLibraryFileName(saved) ? saved : undefined;
}

export async function getOrResolveDeviceIdentity(): Promise<DeviceIdentity> {
  if (cachedIdentity) return cachedIdentity;
  if (resolvingIdentityPromise) return resolvingIdentityPromise;

  resolvingIdentityPromise = (async () => {
    let storedShortId = normalizeShortDeviceId(
      readStorageValue(DEVICE_SHORT_ID_KEY) || (await readPreferenceValue(DEVICE_SHORT_ID_KEY)),
    );
    let storedName =
      readStorageValue(DEVICE_NAME_KEY) || (await readPreferenceValue(DEVICE_NAME_KEY));
    let storedFileName =
      readStorageValue(DEVICE_LIBRARY_FILENAME_KEY) ||
      (await readPreferenceValue(DEVICE_LIBRARY_FILENAME_KEY));

    if (Capacitor.isNativePlatform()) {
      try {
        const pickerWithIdentity = EbookFolderPicker as unknown as {
          getDeviceIdentity?: () => Promise<{ shortDeviceId?: string; deviceName?: string }>;
        };
        if (typeof pickerWithIdentity.getDeviceIdentity === 'function') {
          const nativeIdentity = await pickerWithIdentity.getDeviceIdentity();
          const nativeShortId = normalizeShortDeviceId(nativeIdentity?.shortDeviceId || '');
          const nativeName = (nativeIdentity?.deviceName || '').trim();
          if (nativeShortId) {
            storedShortId = nativeShortId;
          }
          if (!storedName && nativeName) {
            storedName = nativeName;
          }
        }
      } catch (error) {
        log.warn('[DeviceIdentity] Không đọc được thông tin thiết bị Android:', error);
      }
    }

    if (!storedShortId) {
      storedShortId = generateShortDeviceId();
    }
    if (!storedName) {
      storedName = Capacitor.isNativePlatform() ? 'Android' : 'Web';
    }

    const expectedFileName =
      isValidDeviceLibraryFileName(storedFileName) &&
      storedFileName.endsWith(`_${storedShortId}.json`)
        ? storedFileName
        : buildDeviceLibraryFileName(storedName, storedShortId);

    const identity: DeviceIdentity = {
      deviceName: storedName,
      shortDeviceId: storedShortId,
      libraryFileName: expectedFileName,
    };

    cachedIdentity = identity;
    writeStorageValue(DEVICE_SHORT_ID_KEY, identity.shortDeviceId);
    writeStorageValue(DEVICE_NAME_KEY, identity.deviceName);
    writeStorageValue(DEVICE_LIBRARY_FILENAME_KEY, identity.libraryFileName);
    await Promise.all([
      writePreferenceValue(DEVICE_SHORT_ID_KEY, identity.shortDeviceId),
      writePreferenceValue(DEVICE_NAME_KEY, identity.deviceName),
      writePreferenceValue(DEVICE_LIBRARY_FILENAME_KEY, identity.libraryFileName),
    ]);
    return identity;
  })().finally(() => {
    resolvingIdentityPromise = null;
  });

  return resolvingIdentityPromise;
}

export function resetCachedDeviceIdentityForTest(): void {
  cachedIdentity = null;
  resolvingIdentityPromise = null;
}
