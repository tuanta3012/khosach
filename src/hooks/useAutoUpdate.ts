import { log } from '../utils/logger';
import { useState, useCallback } from 'react';
import { App } from '@capacitor/app';
import { CURRENT_APP_VERSION } from '../version';
import { UpdateInfo } from '../components/AppUpdateModal';
import { IS_BUILD_AAB } from '../config/buildConfig';

export function compareVersions(v1: string, v2: string): number {
  const clean1 = (v1 || '').replace(/[^0-9.]/g, '').split('.').map(Number);
  const clean2 = (v2 || '').replace(/[^0-9.]/g, '').split('.').map(Number);
  
  const len = Math.max(clean1.length, clean2.length);
  for (let i = 0; i < len; i++) {
    const num1 = clean1[i] || 0;
    const num2 = clean2[i] || 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  return 0;
}

const AUTO_UPDATE_COOLDOWN_MS = 60_000;
const AUTO_UPDATE_STORAGE_KEY = 'khosach_auto_update_last_check_v1';
let autoUpdateInFlightPromise: Promise<{
  result: { hasUpdate: boolean; currentVersion: string; latestVersion: string };
  latestInfo: UpdateInfo | null;
}> | null = null;
let lastAutoUpdateCompletedAt = 0;
let lastAutoUpdateCache: {
  result: { hasUpdate: boolean; currentVersion: string; latestVersion: string };
  latestInfo: UpdateInfo | null;
} | null = null;

function readLastAutoUpdateTimestamp(): number {
  if (lastAutoUpdateCompletedAt > 0) return lastAutoUpdateCompletedAt;
  try {
    const raw = Number(localStorage.getItem(AUTO_UPDATE_STORAGE_KEY) || '0');
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  } catch {
    return 0;
  }
}

export function useAutoUpdate() {
  const [isChecking, setIsChecking] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);

  const checkForUpdate = useCallback(async (isManual = false): Promise<{ hasUpdate: boolean; currentVersion: string; latestVersion: string }> => {
    // Nếu là bản AAB xuất bản lên Google Play Store: Vô hiệu hóa 100% việc kiểm tra và cập nhật APK
    if (IS_BUILD_AAB) {
      log.info('[useAutoUpdate] Chế độ Google Play Store (AAB): Bỏ qua kiểm tra Auto Update.');
      return {
        hasUpdate: false,
        currentVersion: CURRENT_APP_VERSION,
        latestVersion: CURRENT_APP_VERSION,
      };
    }

    const now = Date.now();
    const lastCheckAt = readLastAutoUpdateTimestamp();
    if (!isManual && now - lastCheckAt < AUTO_UPDATE_COOLDOWN_MS) {
      if (lastAutoUpdateCache?.latestInfo) {
        setUpdateInfo(lastAutoUpdateCache.latestInfo);
      }
      return (
        lastAutoUpdateCache?.result ?? {
          hasUpdate: false,
          currentVersion: CURRENT_APP_VERSION,
          latestVersion: CURRENT_APP_VERSION,
        }
      );
    }

    setIsChecking(true);
    try {
      if (!autoUpdateInFlightPromise) {
        const runCheck = (async () => {
          let appVersion = CURRENT_APP_VERSION;

          // Lấy version thực tế từ Capacitor App plugin nếu đang chạy trên Android
          try {
            const isNative = typeof window !== 'undefined' && !!((window as any).Capacitor?.isNativePlatform?.());
            if (isNative) {
              const info = await App.getInfo();
              if (info && info.version) {
                appVersion = info.version;
              }
            }
          } catch (err) {
            log.warn('[useAutoUpdate] Lấy info từ Capacitor skipped:', err);
          }

          const timestamp = Date.now();
          // 100% Client-Side: Kiểm tra trực tiếp qua GitHub Raw version.json
          const updateUrl = `https://raw.githubusercontent.com/tuanta3012/khosach/refs/heads/main/version.json?t=${timestamp}`;

          let latestInfo: UpdateInfo | null = null;
          let fetchSucceeded = false;

          try {
            log.info(`[useAutoUpdate] Đang kiểm tra cập nhật trực tiếp từ GitHub: ${updateUrl}`);
            const res = await fetch(updateUrl, { cache: 'no-store' });

            if (res.ok) {
              const data = await res.json();
              if (data && data.version) {
                latestInfo = {
                  version: data.version.trim(),
                  apkUrl: data.apkUrl || `https://github.com/tuanta3012/khosach/releases/download/v${data.version}/khosach_v${data.version}.apk`,
                  downloadUrl: data.apkUrl || `https://github.com/tuanta3012/khosach/releases/download/v${data.version}/khosach_v${data.version}.apk`,
                  changelog: data.notes ? [data.notes] : ['Bản cập nhật tối ưu hóa hiệu năng và sửa lỗi.'],
                  notes: data.notes,
                };
                fetchSucceeded = true;
                log.info(`[useAutoUpdate] Kiểm tra thành công! Phiên bản mới nhất trên GitHub là v${latestInfo.version}`);
              }
            }
          } catch (err) {
            log.warn('[useAutoUpdate] Kiểm tra cập nhật từ GitHub thất bại:', err);
          }

          const result = latestInfo && latestInfo.version
            ? {
                hasUpdate: compareVersions(latestInfo.version, appVersion) > 0,
                currentVersion: appVersion,
                latestVersion: latestInfo.version,
              }
            : {
                hasUpdate: false,
                currentVersion: appVersion,
                latestVersion: appVersion,
              };

          if (fetchSucceeded) {
            lastAutoUpdateCompletedAt = Date.now();
            lastAutoUpdateCache = { result, latestInfo };
            try {
              localStorage.setItem(AUTO_UPDATE_STORAGE_KEY, String(lastAutoUpdateCompletedAt));
            } catch {}
          }
          return { result, latestInfo };
        })().finally(() => {
          autoUpdateInFlightPromise = null;
        });

        autoUpdateInFlightPromise = runCheck;
      }

      const { result, latestInfo } = await autoUpdateInFlightPromise;
      if (latestInfo) {
        setUpdateInfo(latestInfo);
        const isAiStudioPreview = typeof window !== 'undefined' && window.location.hostname.includes('run.app');
        if (result.hasUpdate && (isManual || !isAiStudioPreview)) {
          setIsModalOpen(true);
        }
      }
      return result;
    } finally {
      setIsChecking(false);
    }
  }, []);

  const closeModal = useCallback(() => {
    setIsModalOpen(false);
  }, []);

  return {
    isChecking,
    updateInfo,
    isModalOpen,
    checkForUpdate,
    closeModal,
  };
}
