import { log } from '../utils/logger';
import { Network, ConnectionStatus } from '@capacitor/network';
import { Capacitor, CapacitorHttp } from '@capacitor/core';

export interface DetailedNetworkStatus {
  hasPhysicalConnection: boolean;
  connectionType: string;
}

/**
 * 1. Kiểm tra trạng thái kết nối phần cứng (Wifi hoặc Mobile Data)
 * Thiết bị được coi là KHÔNG CÓ MẠNG nếu không có cả Wifi lẫn Mobile Data.
 */
export async function getNetworkStatus(): Promise<DetailedNetworkStatus> {
  if (!Capacitor.isNativePlatform()) {
    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
    const nav = typeof navigator !== 'undefined'
      ? (navigator as Navigator & {
          connection?: { type?: string; effectiveType?: string };
          mozConnection?: { type?: string; effectiveType?: string };
          webkitConnection?: { type?: string; effectiveType?: string };
        })
      : undefined;
    const connection = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
    const rawType = connection?.type || connection?.effectiveType;
    const connectionType = !isOnline
      ? 'none'
      : rawType === 'wifi' || rawType === 'ethernet' || rawType === 'wimax'
        ? 'wifi'
        : rawType === 'cellular' || rawType === 'bluetooth' || rawType === '2g' || rawType === '3g' || rawType === '4g'
          ? 'cellular'
          : 'unknown';
    return {
      hasPhysicalConnection: isOnline,
      connectionType,
    };
  }
  try {
    const status: ConnectionStatus = await Network.getStatus();
    const hasPhysicalConnection = Boolean(
      status.connected && status.connectionType !== 'none'
    );
    return {
      hasPhysicalConnection,
      connectionType: status.connectionType || (hasPhysicalConnection ? 'cellular' : 'none'),
    };
  } catch (err) {
    log.warn('[Network] Lỗi đọc Network.getStatus(), dùng fallback navigator:', err);
    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
    return {
      hasPhysicalConnection: isOnline,
      connectionType: isOnline ? 'unknown' : 'none',
    };
  }
}

let lastSuccessfulNetworkActivityAt = 0;
let activeNetworkTransferCount = 0;
const SUCCESSFUL_PROBE_CACHE_MS = 120_000;
let lastSuccessfulProbeAt = 0;
let activeInternetProbe: Promise<boolean> | null = null;

/**
 * Đánh dấu đang có request HTTP/TTS hoạt động để tránh ping thăm dò mạng thừa.
 */
export function beginNetworkTransfer(): void {
  activeNetworkTransferCount += 1;
  lastSuccessfulNetworkActivityAt = Date.now();
}

export function endNetworkTransfer(): void {
  activeNetworkTransferCount = Math.max(0, activeNetworkTransferCount - 1);
  lastSuccessfulNetworkActivityAt = Date.now();
}

export function hasActiveNetworkTransfers(): boolean {
  return activeNetworkTransferCount > 0;
}

/**
 * Ghi nhận mạng đang hoạt động bình thường khi có request HTTP/TTS/Sync thành công.
 * Giúp bỏ qua các lượt ping probe không cần thiết nếu thiết bị đang truyền nhận dữ liệu tốt.
 */
export function recordNetworkActivity(): void {
  lastSuccessfulNetworkActivityAt = Date.now();
}

export function isRecentNetworkActivityActive(withinMs = 60_000): boolean {
  return Date.now() - lastSuccessfulNetworkActivityAt < withinMs;
}

/**
 * 2. Ping kiểm tra kết nối Internet thực tế tới máy chủ (Active Probe)
 * Khi bật kết nối lại (Wifi / 4G), hệ thống gửi ping siêu nhẹ (generate_204) để xác nhận
 * mạng đã thông ra ngoài Internet thực tế hay chưa (tránh trường hợp dính captive portal hoặc rớt mạng).
 */
export async function checkRealInternetAccess(timeoutMs = 4000, force = false): Promise<boolean> {
  const now = Date.now();
  if (!force && now - lastSuccessfulProbeAt < SUCCESSFUL_PROBE_CACHE_MS) {
    return true;
  }
  if (activeInternetProbe) return activeInternetProbe;
  if (!force && (hasActiveNetworkTransfers() || isRecentNetworkActivityActive(60_000))) return true;

  const probe = performInternetProbe(timeoutMs);
  activeInternetProbe = probe;
  try {
    const success = await probe;
    lastSuccessfulProbeAt = success ? Date.now() : 0;
    return success;
  } finally {
    if (activeInternetProbe === probe) activeInternetProbe = null;
  }
}

async function performInternetProbe(timeoutMs: number): Promise<boolean> {
  const { hasPhysicalConnection } = await getNetworkStatus();
  if (!hasPhysicalConnection) return false;

  const pingUrl = `https://clients3.google.com/generate_204?_t=${Date.now()}`;

  // Trên thiết bị Native Android/iOS, sử dụng CapacitorHttp để bypass CORS và đo chính xác HTTP status
  if (Capacitor.isNativePlatform()) {
    try {
      const res = await CapacitorHttp.request({
        url: pingUrl,
        method: 'GET',
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
      });
      const ok = res.status === 204 || res.status === 200;
      if (ok) recordNetworkActivity();
      return ok;
    } catch (nativeErr) {
      log.info('[Network] Native ping generate_204 thất bại:', nativeErr);
      return false;
    }
  }

  // Trên Web Browser: fetch với mode 'no-cors' và AbortController timeout
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    await fetch(pingUrl, {
      method: 'GET',
      mode: 'no-cors',
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timer);
    recordNetworkActivity();
    return true;
  } catch (webErr) {
    clearTimeout(timer);
    log.info('[Network] Web ping generate_204 thất bại, thử fallback endpoint:', webErr);

    // Thử fallback sang endpoint phụ
    const fbController = new AbortController();
    const fbTimer = setTimeout(() => fbController.abort(), 2500);
    try {
      await fetch(`https://www.cloudflare.com/cdn-cgi/trace?_t=${Date.now()}`, {
        method: 'GET',
        mode: 'no-cors',
        cache: 'no-store',
        signal: fbController.signal,
      });
      clearTimeout(fbTimer);
      recordNetworkActivity();
      return true;
    } catch {
      clearTimeout(fbTimer);
      return false;
    }
  }
}

/**
 * 3. Bộ lắng nghe sự kiện phục hồi kết nối mạng (Network Recovery Listener)
 * Chỉ kích hoạt callback khi:
 * - Thiết bị đã bật Wifi hoặc Mobile Data
 * - VÀ ĐÃ PING THÀNH CÔNG ra Internet thực tế (hoặc vừa có hoạt động mạng thành công)
 */
const NETWORK_RECOVERY_COOLDOWN_MS = 45_000;
const NETWORK_DEBOUNCE_DELAY_MS = 1500;

export function setupNetworkRecoveryListener(onInternetRestored: () => void): () => void {
  let isChecking = false;
  let lastCheckedAt = 0;
  let lastNotifiedAt = 0;
  let lastKnownConnected: boolean | null = null;
  let lastKnownConnectionType: string | null = null;
  let needsRecoveryVerification = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const notifyRestored = () => {
    const now = Date.now();
    if (now - lastNotifiedAt < NETWORK_RECOVERY_COOLDOWN_MS) {
      return;
    }
    lastNotifiedAt = now;
    onInternetRestored();
  };

  const executeConnectionCheck = async () => {
    const now = Date.now();
    if (isChecking) return;
    if (now - lastCheckedAt < NETWORK_RECOVERY_COOLDOWN_MS) return;

    const networkActiveRecently = hasActiveNetworkTransfers() || isRecentNetworkActivityActive(60_000);
    if (!needsRecoveryVerification && networkActiveRecently) {
      return;
    }

    isChecking = true;
    lastCheckedAt = now;

    try {
      // Nếu vừa thực sự phục hồi kết nối (offline -> online hoặc đổi loại mạng) và vừa có transfer thành công, bỏ qua ping
      if (networkActiveRecently) {
        needsRecoveryVerification = false;
        notifyRestored();
        return;
      }

      const status = await getNetworkStatus();
      if (!status.hasPhysicalConnection) {
        lastKnownConnected = false;
        lastKnownConnectionType = 'none';
        needsRecoveryVerification = true;
        log.info('[Network] Thiết bị không có kết nối Wifi lẫn Mobile Data.');
        return;
      }
      lastKnownConnected = true;
      lastKnownConnectionType = status.connectionType;

      log.info(`[Network] Phát hiện kết nối ${status.connectionType}, đang ping kiểm tra Internet thực tế...`);
      const hasRealInternet = await checkRealInternetAccess(4000);

      if (hasRealInternet) {
        needsRecoveryVerification = false;
        log.info('[Network] Ping thành công! Internet thực tế đã sẵn sàng, tiến hành quy trình tiếp theo.');
        notifyRestored();
      } else {
        needsRecoveryVerification = true;
        log.info('[Network] Có sóng nhưng ping thất bại (chưa có internet). Chờ 3s thử lại 1 lần...');
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(async () => {
          retryTimer = null;
          if (hasActiveNetworkTransfers() || isRecentNetworkActivityActive(60_000)) {
            needsRecoveryVerification = false;
            notifyRestored();
            return;
          }
          const retrySuccess = await checkRealInternetAccess(4000);
          if (retrySuccess) {
            needsRecoveryVerification = false;
            log.info('[Network] Ping lần 2 thành công! Tiến hành quy trình tiếp theo.');
            notifyRestored();
          } else {
            log.info('[Network] Ping lần 2 vẫn thất bại, giữ nguyên chế độ chờ.');
          }
        }, 3000);
      }
    } finally {
      isChecking = false;
    }
  };

  const scheduleConnectionCheck = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void executeConnectionCheck();
    }, NETWORK_DEBOUNCE_DELAY_MS);
  };

  // Ghi nhận trạng thái kết nối ban đầu để tránh sự kiện Wifi RSSI lặp lại gây ping giả
  void getNetworkStatus().then((initial) => {
    if (lastKnownConnected === null) {
      lastKnownConnected = initial.hasPhysicalConnection;
      lastKnownConnectionType = initial.connectionType;
      needsRecoveryVerification = !initial.hasPhysicalConnection;
    }
  }).catch(() => undefined);

  // Đăng ký Capacitor Network Listener (chỉ trên thiết bị Native; Web dùng online/offline listener)
  let disposed = false;
  let removeCapacitorListener: (() => void) | null = null;
  if (Capacitor.isNativePlatform()) {
    try {
      const listenerPromise = Network.addListener('networkStatusChange', (status) => {
        if (!status.connected || status.connectionType === 'none') {
          lastKnownConnected = false;
          lastKnownConnectionType = 'none';
          needsRecoveryVerification = true;
          clearTimers();
          return;
        }

        const isGenuineTransition =
          lastKnownConnected === false ||
          (lastKnownConnectionType !== null && lastKnownConnectionType !== status.connectionType) ||
          needsRecoveryVerification;
        lastKnownConnected = true;
        lastKnownConnectionType = status.connectionType;

        if (isGenuineTransition) {
          scheduleConnectionCheck();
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
        .catch((err) => {
          log.warn('[Network] Lỗi đăng ký Network.addListener:', err);
        });
    } catch (err) {
      log.warn('[Network] Lỗi đăng ký Network.addListener:', err);
    }
  }

  // Đăng ký Web Event Listener
  const onOffline = () => {
    lastKnownConnected = false;
    lastKnownConnectionType = 'none';
    needsRecoveryVerification = true;
    clearTimers();
  };
  const onOnline = () => {
    const wasDisconnected = lastKnownConnected === false || needsRecoveryVerification;
    lastKnownConnected = true;
    if (wasDisconnected) {
      needsRecoveryVerification = true;
      scheduleConnectionCheck();
    }
  };
  window.addEventListener('offline', onOffline);
  window.addEventListener('online', onOnline);

  return () => {
    disposed = true;
    window.removeEventListener('offline', onOffline);
    window.removeEventListener('online', onOnline);
    clearTimers();
    if (removeCapacitorListener) {
      removeCapacitorListener();
    }
  };
}
