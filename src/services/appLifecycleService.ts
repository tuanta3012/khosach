import { log } from '../utils/logger';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { isGoogleTokenValid, trySilentRefresh } from './googleAuthService';

export interface AppResumeCallback {
  onTokenRefreshed?: (newToken: string) => void;
  onForeground?: () => void;
  onBackground?: () => void;
}

/**
 * Lắng nghe vòng đời của ứng dụng khi người dùng mở lại app từ chạy ngầm (Background -> Foreground)
 * hoặc chuyển đổi tab quay lại màn hình trên Web:
 * - Tự động kiểm tra thời hạn của Token Google
 * - Tự động Silent Refresh ngầm nếu token đã hết hạn
 * - Kích hoạt callback để app cập nhật trạng thái hoặc đồng bộ nếu cần
 */
const FOREGROUND_RESUME_COOLDOWN_MS = 8000;

export function setupAppLifecycleListener(callbacks: AppResumeCallback): () => void {
  let isChecking = false;
  let wasBackgrounded = false;
  let lastHandledAt = Date.now();

  const handleAppResumed = async (requireBackgroundTransition = false) => {
    const now = Date.now();
    if (isChecking) return;
    if (requireBackgroundTransition && !wasBackgrounded) return;
    if (now - lastHandledAt < FOREGROUND_RESUME_COOLDOWN_MS) return;

    wasBackgrounded = false;
    lastHandledAt = now;
    isChecking = true;

    try {
      log.debug('[AppLifecycle] Ứng dụng đã chuyển về Foreground (hoạt động trở lại). Đang kiểm tra phiên làm việc...');

      // Kiểm tra xem đã từng có phiên đăng nhập trên thiết bị hay chưa
      const hasStoredSession = Boolean(
        localStorage.getItem('google_drive_access_token') ||
        localStorage.getItem('library_user_v2')
      );

      if (hasStoredSession) {
        if (!isGoogleTokenValid()) {
          log.info('[AppLifecycle] Token Google đã hết hạn trong thời gian chạy ngầm. Tiến hành Silent Refresh đón đầu...');
          const newToken = await trySilentRefresh();
          if (newToken) {
            log.info('[AppLifecycle] Silent Refresh đón đầu thành công! Đã có token mới sẵn sàng.');
            callbacks.onTokenRefreshed?.(newToken);
          } else {
            log.info('[AppLifecycle] Chưa thể gia hạn ngầm (có thể mất mạng), giữ nguyên phiên offline.');
          }
        }
      }

      callbacks.onForeground?.();
    } catch (err) {
      log.warn('[AppLifecycle] Lỗi trong quá trình kiểm tra khi app resume:', err);
    } finally {
      isChecking = false;
    }
  };

  // 1. Lắng nghe qua Capacitor App (trên thiết bị Android / iOS Native)
  let disposed = false;
  let removeCapacitorListener: (() => void) | null = null;
  if (Capacitor.isNativePlatform()) {
    try {
      const listenerPromise = CapApp.addListener('appStateChange', (state) => {
        if (!state.isActive) {
          wasBackgrounded = true;
          callbacks.onBackground?.();
        } else {
          void handleAppResumed(true);
        }
      });
      listenerPromise
        .then((handle) => {
          if (disposed) {
            void handle.remove().catch(() => {});
          } else {
            removeCapacitorListener = () => {
              void handle.remove().catch(() => {});
            };
          }
        })
        .catch((capErr) => {
          log.warn('[AppLifecycle] Không thể đăng ký CapApp.addListener:', capErr);
        });
    } catch (capErr) {
      log.warn('[AppLifecycle] Không thể đăng ký CapApp.addListener:', capErr);
    }
  }

  // 2. Lắng nghe qua sự kiện VisibilityChange & Focus (trên Web / Browser)
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      wasBackgrounded = true;
      callbacks.onBackground?.();
    } else if (document.visibilityState === 'visible') {
      void handleAppResumed(true);
    }
  };

  const handleBlur = () => {
    wasBackgrounded = true;
  };

  const handleFocus = () => {
    if (document.visibilityState === 'visible') {
      void handleAppResumed(true);
    }
  };

  const isNative = Capacitor.isNativePlatform();
  document.addEventListener('visibilitychange', handleVisibilityChange);
  if (!isNative) {
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
  }

  return () => {
    disposed = true;
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    if (!isNative) {
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
    }
    if (removeCapacitorListener) {
      removeCapacitorListener();
    }
  };
}
