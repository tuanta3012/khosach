import { useState, useEffect, type FC } from 'react';
import { Capacitor } from '@capacitor/core';
import {
  ChevronDown,
  ChevronUp,
  Globe,
  CheckCircle2,
  AlertCircle,
  Loader2,
  LogOut,
  RefreshCw,
  KeyRound,
  UserCheck,
} from 'lucide-react';
import {
  clearZLibrarySession,
  fetchZLibraryProfile,
  formatZLibraryError,
  hasZLibrarySession,
  loadZLibraryConfig,
  loginZLibrary,
  normalizeAndValidateHttpsUrl,
  parseCookiePair,
  saveZLibraryConfig,
  testZLibraryConnection,
  ZLIBRARY_CONFIG_CHANGED_EVENT,
  type ZLibraryConfig,
} from '../services/zlibraryService';
import { log } from '../utils/logger';

interface ZLibrarySettingsSectionProps {
  isOpen?: boolean;
  onSyncConfig?: (config: ZLibraryConfig) => Promise<boolean> | boolean | void;
  isDriveConnected?: boolean;
  canSyncToDrive?: boolean;
}

export const ZLibrarySettingsSection: FC<ZLibrarySettingsSectionProps> = ({
  isOpen = true,
  onSyncConfig,
  isDriveConnected = false,
  canSyncToDrive = false,
}) => {
  const [config, setConfig] = useState<ZLibraryConfig>(() => loadZLibraryConfig());
  const [isExpanded, setIsExpanded] = useState(false);
  const [authTab, setAuthTab] = useState<'login' | 'cookie'>('login');

  const [mirrorInput, setMirrorInput] = useState(config.mirrorUrl);
  const [emailInput, setEmailInput] = useState(config.email);
  const [passwordInput, setPasswordInput] = useState('');
  const [cookieInput, setCookieInput] = useState('');
  const [userIdInput, setUserIdInput] = useState(config.remixUserId);
  const [userKeyInput, setUserKeyInput] = useState(config.remixUserKey);

  const [suggestedDomains, setSuggestedDomains] = useState<string[]>([]);
  const [isTesting, setIsTesting] = useState(false);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [isRefreshingQuota, setIsRefreshingQuota] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error' | 'warning'; text: string } | null>(null);

  const isNative = Capacitor.isNativePlatform();
  const isSignedIn = hasZLibrarySession(config);

  useEffect(() => {
    if (!isOpen) {
      setPasswordInput('');
      return;
    }
    const latest = loadZLibraryConfig();
    setConfig(latest);
    setMirrorInput(latest.mirrorUrl);
    setEmailInput(latest.email);
    setUserIdInput(latest.remixUserId);
    setUserKeyInput(latest.remixUserKey);
  }, [isOpen]);

  useEffect(() => {
    const syncConfig = () => {
      const latest = loadZLibraryConfig();
      setConfig(latest);
      setMirrorInput(latest.mirrorUrl);
      setEmailInput(latest.email);
      setUserIdInput(latest.remixUserId);
      setUserKeyInput(latest.remixUserKey);
    };
    window.addEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, syncConfig);
    return () => {
      window.removeEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, syncConfig);
    };
  }, []);

  const persistConfig = (next: ZLibraryConfig, shouldSyncShared = false) => {
    const saved = saveZLibraryConfig(
      shouldSyncShared ? { ...next, updatedAt: Date.now() } : next,
    );
    setConfig(saved);
    if (shouldSyncShared && onSyncConfig) {
      void Promise.resolve(onSyncConfig(saved)).catch((err) => {
        log.warn('[ZLibrary] Đồng bộ cấu hình lên Drive thất bại:', err);
      });
    }
    return saved;
  };

  const handleToggleEnabled = () => {
    const nextEnabled = !config.enabled;
    persistConfig({ ...config, enabled: nextEnabled }, true);
    if (nextEnabled) setIsExpanded(true);
  };

  const handleSaveMirror = (rawValue: string): string | null => {
    try {
      const normalized = normalizeAndValidateHttpsUrl(rawValue);
      setMirrorInput(normalized);
      const changed = normalized !== config.mirrorUrl;
      persistConfig({ ...config, mirrorUrl: normalized }, changed);
      return normalized;
    } catch (error) {
      setStatusMessage({ type: 'error', text: formatZLibraryError(error) });
      return null;
    }
  };

  const handleTestConnection = async () => {
    setStatusMessage(null);
    const validatedMirror = handleSaveMirror(mirrorInput);
    if (!validatedMirror) return;

    setIsTesting(true);
    try {
      const result = await testZLibraryConnection({ ...config, mirrorUrl: validatedMirror });
      setSuggestedDomains(result.domains);
      if (result.quota) {
        persistConfig({
          ...config,
          mirrorUrl: validatedMirror,
          quotaUsed: result.quota.used,
          quotaLimit: result.quota.limit,
          quotaRemaining: result.quota.remaining,
          quotaCheckedAt: result.quota.checkedAt,
        });
      }
      if (result.warning) {
        setStatusMessage({
          type: 'warning',
          text: `Mirror phản hồi tốt (${result.domains.length} domain), nhưng phiên tài khoản báo lỗi: ${result.warning}`,
        });
      } else {
        setStatusMessage({
          type: 'success',
          text: result.quota
            ? `Kết nối thành công tới ${validatedMirror}. Tìm thấy ${result.domains.length} mirror.`
            : `Mirror ${validatedMirror} phản hồi tốt (${result.domains.length} domain).`,
        });
      }
    } catch (error) {
      log.warn('[ZLibrary] Kiểm tra kết nối thất bại:', error);
      setStatusMessage({ type: 'error', text: formatZLibraryError(error) });
    } finally {
      setIsTesting(false);
    }
  };

  const handleLogin = async () => {
    setStatusMessage(null);
    const validatedMirror = handleSaveMirror(mirrorInput);
    if (!validatedMirror) return;

    setIsLoggingIn(true);
    try {
      const session = await loginZLibrary(validatedMirror, emailInput, passwordInput);
      setPasswordInput('');
      setUserIdInput(session.remixUserId);
      setUserKeyInput(session.remixUserKey);
      setEmailInput(session.email);
      persistConfig(
        {
          ...config,
          enabled: true,
          mirrorUrl: validatedMirror,
          remixUserId: session.remixUserId,
          remixUserKey: session.remixUserKey,
          email: session.email,
          quotaUsed: session.quota?.used ?? config.quotaUsed ?? null,
          quotaLimit: session.quota?.limit ?? config.quotaLimit ?? null,
          quotaRemaining: session.quota?.remaining ?? config.quotaRemaining ?? null,
          quotaCheckedAt: session.quota?.checkedAt ?? config.quotaCheckedAt,
        },
        true,
      );
      setStatusMessage({
        type: 'success',
        text: `Đã đăng nhập ${session.email}. Mật khẩu không được lưu trên thiết bị.`,
      });
    } catch (error) {
      log.warn('[ZLibrary] Đăng nhập thất bại:', error);
      setStatusMessage({ type: 'error', text: formatZLibraryError(error) });
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleSaveCookies = async () => {
    setStatusMessage(null);
    const validatedMirror = handleSaveMirror(mirrorInput);
    if (!validatedMirror) return;

    const parsed = cookieInput.trim() ? parseCookiePair(cookieInput) : { remixUserId: '', remixUserKey: '' };
    const nextUserId = (parsed.remixUserId || userIdInput).trim();
    const nextUserKey = (parsed.remixUserKey || userKeyInput).trim();
    if (!nextUserId || !nextUserKey) {
      setStatusMessage({
        type: 'error',
        text: 'Cần đủ cả remix_userid và remix_userkey để lưu phiên Z-Library.',
      });
      return;
    }

    const updated = persistConfig(
      {
        ...config,
        enabled: true,
        mirrorUrl: validatedMirror,
        remixUserId: nextUserId,
        remixUserKey: nextUserKey,
      },
      true,
    );
    setUserIdInput(nextUserId);
    setUserKeyInput(nextUserKey);
    setCookieInput('');
    setStatusMessage({ type: 'success', text: 'Đã lưu cookie Z-Library trên thiết bị.' });

    try {
      const quota = await fetchZLibraryProfile(updated);
      persistConfig({
        ...updated,
        quotaUsed: quota.used,
        quotaLimit: quota.limit,
        quotaRemaining: quota.remaining,
        quotaCheckedAt: quota.checkedAt,
      });
    } catch (error) {
      log.warn('[ZLibrary] Không lấy được quota sau khi lưu cookie:', error);
      setStatusMessage({
        type: 'warning',
        text: `Đã lưu cookie nhưng chưa kiểm tra được hạn mức: ${formatZLibraryError(error)}`,
      });
    }
  };

  const handleRefreshQuota = async () => {
    setStatusMessage(null);
    setIsRefreshingQuota(true);
    try {
      const quota = await fetchZLibraryProfile(config);
      persistConfig({
        ...config,
        quotaUsed: quota.used,
        quotaLimit: quota.limit,
        quotaRemaining: quota.remaining,
        quotaCheckedAt: quota.checkedAt,
      });
      setStatusMessage({ type: 'success', text: 'Đã cập nhật hạn mức tải trong ngày.' });
    } catch (error) {
      log.warn('[ZLibrary] Không thể làm mới hạn mức:', error);
      setStatusMessage({ type: 'error', text: formatZLibraryError(error) });
    } finally {
      setIsRefreshingQuota(false);
    }
  };

  const handleLogout = () => {
    const cleared = clearZLibrarySession({ ...config, updatedAt: Date.now() });
    setConfig(cleared);
    setUserIdInput('');
    setUserKeyInput('');
    setPasswordInput('');
    setCookieInput('');
    setEmailInput('');
    if (onSyncConfig) {
      void Promise.resolve(onSyncConfig(cleared)).catch((err) => {
        log.warn('[ZLibrary] Đồng bộ đăng xuất Z-Library lên Drive thất bại:', err);
      });
    }
    setStatusMessage({ type: 'success', text: 'Đã xóa phiên Z-Library khỏi thiết bị.' });
  };

  const quotaSummary = (() => {
    if (typeof config.quotaLimit === 'number' && typeof config.quotaUsed === 'number') {
      const remaining = typeof config.quotaRemaining === 'number'
        ? config.quotaRemaining
        : Math.max(0, config.quotaLimit - config.quotaUsed);
      return `Đã tải ${config.quotaUsed}/${config.quotaLimit} · Còn ${remaining} lượt hôm nay`;
    }
    return null;
  })();

  return (
    <section
      aria-label="Cấu hình Z-Library"
      className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          onClick={() => setIsExpanded((prev) => !prev)}
          aria-expanded={isExpanded}
          className="flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-sky-50 text-[#0284C7]">
            <Globe className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-bold text-slate-800">Z-Library (EAPI)</span>
              {isExpanded ? (
                <ChevronUp className="h-4 w-4 shrink-0 text-slate-400" />
              ) : (
                <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
              )}
            </div>
            <p className="truncate text-xs text-slate-500">
              {config.enabled
                ? isSignedIn
                  ? `Đang bật · ${config.email || `ID ${config.remixUserId}`}`
                  : 'Đang bật · Chưa đăng nhập'
                : 'Đang tắt · Chỉ lưu cục bộ trên máy'}
            </p>
          </div>
        </button>

        <button
          type="button"
          role="switch"
          aria-checked={config.enabled}
          aria-label="Bật hoặc tắt tìm kiếm Z-Library"
          onClick={handleToggleEnabled}
          className={`flex h-7 w-12 shrink-0 items-center rounded-full p-0.5 transition-colors ${
            config.enabled ? 'bg-[#10B981]' : 'bg-slate-300'
          }`}
        >
          <span
            className={`h-6 w-6 rounded-full bg-white shadow transition-transform ${
              config.enabled ? 'translate-x-5' : 'translate-x-0'
            }`}
          />
        </button>
      </div>

      {isExpanded && (
        <div className="space-y-3 border-t border-slate-100 bg-slate-50/60 p-3">
          {!isNative && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                Bản xem trước web bị trình duyệt chặn CORS khi gọi EAPI. Chức năng tìm và tải hoạt động đầy đủ trên Android APK.
              </span>
            </div>
          )}

          <p className="text-[11px] leading-relaxed text-slate-500">
            {isDriveConnected
              ? canSyncToDrive
                ? 'Cấu hình (mirror, tùy chọn tiếng Việt, phiên đăng nhập) tự động đồng bộ qua tab Config trên Google Drive để cả gia đình dùng chung. Mật khẩu không bao giờ được lưu.'
                : 'Đang dùng chung cấu hình Z-Library từ tab Config trên Google Drive (chế độ chỉ xem).'
              : 'Mật khẩu không bao giờ được lưu; chỉ giữ cookie phiên cục bộ. Khi liên kết Google Drive, cấu hình sẽ tự động đồng bộ cho cả gia đình.'}
          </p>

          <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-slate-800">Ưu tiên sách tiếng Việt</p>
              <p className="text-[11px] leading-snug text-slate-500">
                Tìm sách tiếng Việt & khớp từ khóa có dấu trước, rồi mới hiển thị ngôn ngữ khác.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={config.preferVietnamese !== false}
              aria-label="Ưu tiên tìm kiếm sách tiếng Việt"
              onClick={() => persistConfig({ ...config, preferVietnamese: config.preferVietnamese === false }, true)}
              className={`flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors cursor-pointer ${
                config.preferVietnamese !== false ? 'bg-[#0284C7]' : 'bg-slate-300'
              }`}
            >
              <span
                className={`h-5 w-5 rounded-full bg-white shadow transition-transform ${
                  config.preferVietnamese !== false ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="zlib-mirror-url" className="block text-xs font-semibold text-slate-700">
              Mirror URL (HTTPS)
            </label>
            <div className="flex gap-2">
              <input
                id="zlib-mirror-url"
                type="url"
                value={mirrorInput}
                onChange={(e) => setMirrorInput(e.target.value)}
                onBlur={() => {
                  if (mirrorInput.trim()) handleSaveMirror(mirrorInput);
                }}
                placeholder="https://z-lib.sk"
                className="min-h-[44px] min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 text-xs text-slate-800 outline-none focus:border-[#0284C7] focus:ring-2 focus:ring-sky-100"
              />
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={isTesting}
                className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition hover:border-[#0284C7] hover:text-[#0284C7] disabled:opacity-60"
              >
                {isTesting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                <span>Kiểm tra</span>
              </button>
            </div>
            {suggestedDomains.length > 1 && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-[11px] text-slate-500">
                <span>Mirror gợi ý:</span>
                {suggestedDomains.slice(0, 4).map((domain) => (
                  <button
                    key={domain}
                    type="button"
                    onClick={() => {
                      setMirrorInput(domain);
                      persistConfig({ ...config, mirrorUrl: domain }, true);
                    }}
                    className="font-medium text-[#0284C7] underline decoration-sky-200 underline-offset-2"
                  >
                    {domain.replace(/^https:\/\//i, '')}
                  </button>
                ))}
              </div>
            )}
          </div>

          {isSignedIn && (
            <div className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50/60 p-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-800">
                    <UserCheck className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{config.email || `Phiên ID: ${config.remixUserId}`}</span>
                  </div>
                  {quotaSummary && (
                    <p className="mt-0.5 text-[11px] font-medium tabular-nums text-emerald-700">
                      {quotaSummary}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={handleRefreshQuota}
                    disabled={isRefreshingQuota}
                    aria-label="Cập nhật hạn mức tải"
                    className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg border border-emerald-200 bg-white text-emerald-700 disabled:opacity-60"
                  >
                    {isRefreshingQuota ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={handleLogout}
                    aria-label="Đăng xuất Z-Library"
                    className="inline-flex min-h-[36px] items-center gap-1 whitespace-nowrap rounded-lg border border-rose-200 bg-white px-2.5 text-[11px] font-semibold text-rose-600"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span>Đăng xuất</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-2.5">
            <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1">
              <button
                type="button"
                onClick={() => setAuthTab('login')}
                className={`min-h-[36px] whitespace-nowrap rounded-md px-2 text-xs font-semibold transition ${
                  authTab === 'login' ? 'bg-white text-[#0284C7] shadow-sm' : 'text-slate-500'
                }`}
              >
                Đăng nhập
              </button>
              <button
                type="button"
                onClick={() => setAuthTab('cookie')}
                className={`min-h-[36px] whitespace-nowrap rounded-md px-2 text-xs font-semibold transition ${
                  authTab === 'cookie' ? 'bg-white text-[#0284C7] shadow-sm' : 'text-slate-500'
                }`}
              >
                Dán Cookie
              </button>
            </div>

            {authTab === 'login' ? (
              <div className="space-y-2">
                <input
                  type="email"
                  autoComplete="off"
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="Email Z-Library"
                  className="min-h-[44px] w-full rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs text-slate-800 outline-none focus:border-[#0284C7] focus:bg-white"
                />
                <input
                  type="password"
                  autoComplete="off"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder="Mật khẩu (chỉ dùng lấy phiên, không lưu)"
                  className="min-h-[44px] w-full rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs text-slate-800 outline-none focus:border-[#0284C7] focus:bg-white"
                />
                <button
                  type="button"
                  onClick={handleLogin}
                  disabled={isLoggingIn}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-[#0284C7] px-3 text-xs font-bold text-white transition hover:bg-sky-700 disabled:opacity-60"
                >
                  {isLoggingIn ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                  <span>Đăng nhập & lưu phiên</span>
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                <textarea
                  rows={2}
                  value={cookieInput}
                  onChange={(e) => setCookieInput(e.target.value)}
                  placeholder="Dán chuỗi: remix_userid=...; remix_userkey=..."
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800 outline-none focus:border-[#0284C7] focus:bg-white"
                />
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    autoComplete="off"
                    value={userIdInput}
                    onChange={(e) => setUserIdInput(e.target.value)}
                    placeholder="remix_userid"
                    className="min-h-[42px] rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs text-slate-800 outline-none focus:border-[#0284C7] focus:bg-white"
                  />
                  <input
                    type="text"
                    autoComplete="off"
                    value={userKeyInput}
                    onChange={(e) => setUserKeyInput(e.target.value)}
                    placeholder="remix_userkey"
                    className="min-h-[42px] rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs text-slate-800 outline-none focus:border-[#0284C7] focus:bg-white"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleSaveCookies}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-[#0284C7] px-3 text-xs font-bold text-white transition hover:bg-sky-700"
                >
                  <KeyRound className="h-4 w-4" />
                  <span>Lưu cookie phiên</span>
                </button>
              </div>
            )}
          </div>

          {statusMessage && (
            <div
              role="status"
              className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
                statusMessage.type === 'success'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : statusMessage.type === 'warning'
                    ? 'border-amber-200 bg-amber-50 text-amber-800'
                    : 'border-rose-200 bg-rose-50 text-rose-700'
              }`}
            >
              {statusMessage.type === 'success' ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              ) : (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              )}
              <span>{statusMessage.text}</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
