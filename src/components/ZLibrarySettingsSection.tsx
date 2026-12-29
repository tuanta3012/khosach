import { useState, useEffect, useRef, type FC } from 'react';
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
  Plus,
  X,
} from 'lucide-react';
import {
  applyQuotaToZLibraryAccount,
  fetchZLibraryProfile,
  formatZLibraryError,
  getZLibraryAccounts,
  hasZLibrarySession,
  isZLibraryAccountExhaustedToday,
  loadZLibraryConfig,
  loginZLibrary,
  normalizeAndValidateHttpsUrl,
  parseCookiePair,
  removeZLibraryAccount,
  saveZLibraryConfig,
  setActiveZLibraryAccount,
  testZLibraryConnection,
  upsertZLibraryAccount,
  ZLIBRARY_CONFIG_CHANGED_EVENT,
  ZLIBRARY_QUOTA_CHANGED_EVENT,
  type ZLibraryAccount,
  type ZLibraryConfig,
} from '../services/zlibraryService';
import { log } from '../utils/logger';

interface ZLibrarySettingsSectionProps {
  isOpen?: boolean;
  onSyncConfig?: (config: ZLibraryConfig) => Promise<boolean> | boolean | void;
  isDriveConnected?: boolean;
  canSyncToDrive?: boolean;
}

function formatCompactAccountQuota(account: ZLibraryAccount): { label: string; exhausted: boolean } | null {
  const exhausted = isZLibraryAccountExhaustedToday(account);
  if (typeof account.quotaLimit === 'number' && typeof account.quotaUsed === 'number') {
    const remaining = typeof account.quotaRemaining === 'number'
      ? account.quotaRemaining
      : Math.max(0, account.quotaLimit - account.quotaUsed);
    return {
      label: exhausted ? 'Hết' : `${account.quotaUsed}/${account.quotaLimit} · còn ${remaining}`,
      exhausted,
    };
  }
  if (exhausted) {
    return { label: 'Hết', exhausted: true };
  }
  return null;
}

export const ZLibrarySettingsSection: FC<ZLibrarySettingsSectionProps> = ({
  isOpen = true,
  onSyncConfig,
  isDriveConnected = false,
  canSyncToDrive = false,
}) => {
  const [config, setConfig] = useState<ZLibraryConfig>(() => loadZLibraryConfig());
  const [isExpanded, setIsExpanded] = useState(false);
  const [showAuthForm, setShowAuthForm] = useState(() => !hasZLibrarySession(loadZLibraryConfig()));
  const [authTab, setAuthTab] = useState<'login' | 'cookie'>('login');

  const [mirrorInput, setMirrorInput] = useState(config.mirrorUrl);
  const [emailInput, setEmailInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [cookieInput, setCookieInput] = useState('');
  const [userIdInput, setUserIdInput] = useState('');
  const [userKeyInput, setUserKeyInput] = useState('');

  const [suggestedDomains, setSuggestedDomains] = useState<string[]>([]);
  const [isTesting, setIsTesting] = useState(false);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [isSavingCookie, setIsSavingCookie] = useState(false);
  const [refreshingAccountId, setRefreshingAccountId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error' | 'warning'; text: string } | null>(null);

  const isNative = Capacitor.isNativePlatform();
  const accounts = getZLibraryAccounts(config);
  const isSignedIn = hasZLibrarySession(config) && accounts.length > 0;
  const autoReverifiedAccountsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!isOpen) {
      setPasswordInput('');
      return;
    }
    const latest = loadZLibraryConfig();
    setConfig(latest);
    setMirrorInput(latest.mirrorUrl);
    if (!hasZLibrarySession(latest)) {
      setShowAuthForm(true);
    }
  }, [isOpen]);

  useEffect(() => {
    const syncConfig = () => {
      const latest = loadZLibraryConfig();
      setConfig(latest);
      setMirrorInput(latest.mirrorUrl);
      if (!hasZLibrarySession(latest)) {
        setShowAuthForm(true);
      }
    };
    window.addEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, syncConfig);
    window.addEventListener(ZLIBRARY_QUOTA_CHANGED_EVENT, syncConfig);
    return () => {
      window.removeEventListener(ZLIBRARY_CONFIG_CHANGED_EVENT, syncConfig);
      window.removeEventListener(ZLIBRARY_QUOTA_CHANGED_EVENT, syncConfig);
    };
  }, []);

  useEffect(() => {
    if (!isOpen || !isExpanded) return;
    const latest = loadZLibraryConfig();
    if (!hasZLibrarySession(latest)) return;
    const suspectAccounts = getZLibraryAccounts(latest).filter((acc) => {
      if (!isZLibraryAccountExhaustedToday(acc)) return false;
      if (autoReverifiedAccountsRef.current.has(acc.remixUserId)) return false;
      const confirmedFull =
        typeof acc.quotaLimit === 'number' &&
        acc.quotaLimit > 0 &&
        typeof acc.quotaUsed === 'number' &&
        acc.quotaUsed >= acc.quotaLimit;
      return !confirmedFull;
    });
    if (suspectAccounts.length === 0) return;
    for (const acc of suspectAccounts) {
      autoReverifiedAccountsRef.current.add(acc.remixUserId);
    }
    let cancelled = false;
    void (async () => {
      let working = loadZLibraryConfig();
      let updatedAny = false;
      const results = await Promise.allSettled(
        suspectAccounts.map(async (acc) => ({
          accountId: acc.remixUserId,
          quota: await fetchZLibraryProfile({
            ...working,
            remixUserId: acc.remixUserId,
            remixUserKey: acc.remixUserKey,
            email: acc.email,
          }),
        })),
      );
      if (cancelled) return;
      for (const item of results) {
        if (item.status !== 'fulfilled') continue;
        working = applyQuotaToZLibraryAccount(working, item.value.accountId, item.value.quota);
        updatedAny = true;
      }
      if (updatedAny) {
        const saved = saveZLibraryConfig(working, { notify: false });
        setConfig(saved);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, isExpanded]);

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
      const latest = loadZLibraryConfig();
      let working: ZLibraryConfig = { ...latest, mirrorUrl: validatedMirror };
      if (result.quota && latest.remixUserId) {
        working = applyQuotaToZLibraryAccount(working, latest.remixUserId, result.quota);
      }
      const otherAccounts = getZLibraryAccounts(working).filter(
        (acc) => acc.remixUserId !== latest.remixUserId,
      );
      if (otherAccounts.length > 0) {
        const settled = await Promise.allSettled(
          otherAccounts.map(async (acc) => ({
            accountId: acc.remixUserId,
            quota: await fetchZLibraryProfile({
              ...working,
              remixUserId: acc.remixUserId,
              remixUserKey: acc.remixUserKey,
              email: acc.email,
            }),
          })),
        );
        for (const item of settled) {
          if (item.status === 'fulfilled') {
            working = applyQuotaToZLibraryAccount(working, item.value.accountId, item.value.quota);
          }
        }
      }
      if (working !== latest) {
        persistConfig(working);
      }
      if (result.warning) {
        setStatusMessage({
          type: 'warning',
          text: `Mirror OK (${result.domains.length} domain), lỗi phiên: ${result.warning}`,
        });
      } else {
        setStatusMessage({
          type: 'success',
          text: `Kết nối OK (${result.domains.length} mirror).`,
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
      const latest = loadZLibraryConfig();
      const updated = upsertZLibraryAccount(
        { ...latest, mirrorUrl: validatedMirror },
        {
          remixUserId: session.remixUserId,
          remixUserKey: session.remixUserKey,
          email: session.email,
          quota: session.quota,
        },
        { setActive: true },
      );
      const saved = persistConfig(updated, true);
      const total = getZLibraryAccounts(saved).length;
      setPasswordInput('');
      setEmailInput('');
      setShowAuthForm(false);
      setStatusMessage({
        type: 'success',
        text: total > 1 ? `Đã lưu ${session.email} (${total} TK).` : `Đã đăng nhập ${session.email}.`,
      });
    } catch (error) {
      log.warn('[ZLibrary] Đăng nhập thất bại:', error);
      setStatusMessage({ type: 'error', text: formatZLibraryError(error) });
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleSaveCookies = async () => {
    if (isSavingCookie) return;
    setStatusMessage(null);
    const validatedMirror = handleSaveMirror(mirrorInput);
    if (!validatedMirror) return;

    const parsed = cookieInput.trim() ? parseCookiePair(cookieInput) : { remixUserId: '', remixUserKey: '' };
    const nextUserId = (parsed.remixUserId || userIdInput).trim();
    const nextUserKey = (parsed.remixUserKey || userKeyInput).trim();
    if (!nextUserId || !nextUserKey) {
      setStatusMessage({
        type: 'error',
        text: 'Cần đủ remix_userid và remix_userkey.',
      });
      return;
    }

    const latestBefore = loadZLibraryConfig();
    const candidateConfig: ZLibraryConfig = {
      ...latestBefore,
      enabled: true,
      mirrorUrl: validatedMirror,
      remixUserId: nextUserId,
      remixUserKey: nextUserKey,
    };

    setIsSavingCookie(true);
    try {
      const quota = await fetchZLibraryProfile(candidateConfig);
      const latestAfter = loadZLibraryConfig();
      const updated = upsertZLibraryAccount(
        { ...latestAfter, mirrorUrl: validatedMirror },
        {
          remixUserId: nextUserId,
          remixUserKey: nextUserKey,
          email: emailInput.trim() || undefined,
          quota,
        },
        { setActive: true },
      );
      const saved = persistConfig(updated, true);
      const total = getZLibraryAccounts(saved).length;
      setUserIdInput('');
      setUserKeyInput('');
      setCookieInput('');
      setEmailInput('');
      setShowAuthForm(false);
      setStatusMessage({
        type: 'success',
        text: total > 1 ? `Đã thêm cookie (${total} TK).` : 'Cookie hợp lệ · Đã lưu.',
      });
    } catch (error) {
      log.warn('[ZLibrary] Cookie không hợp lệ hoặc không xác thực được:', error);
      setStatusMessage({
        type: 'error',
        text: `Cookie chưa hợp lệ: ${formatZLibraryError(error)}`,
      });
    } finally {
      setIsSavingCookie(false);
    }
  };

  const handleRefreshAccountQuota = async (account: ZLibraryAccount) => {
    setStatusMessage(null);
    setRefreshingAccountId(account.remixUserId);
    try {
      const current = loadZLibraryConfig();
      const quota = await fetchZLibraryProfile({
        ...current,
        remixUserId: account.remixUserId,
        remixUserKey: account.remixUserKey,
        email: account.email,
      });
      const latest = loadZLibraryConfig();
      persistConfig(applyQuotaToZLibraryAccount(latest, account.remixUserId, quota));
      setStatusMessage({ type: 'success', text: 'Đã cập nhật hạn mức.' });
    } catch (error) {
      log.warn('[ZLibrary] Không thể làm mới hạn mức:', error);
      setStatusMessage({ type: 'error', text: formatZLibraryError(error) });
    } finally {
      setRefreshingAccountId(null);
    }
  };

  const handleSelectAccount = (accountId: string) => {
    if (accountId === config.remixUserId) return;
    const latest = loadZLibraryConfig();
    persistConfig(setActiveZLibraryAccount(latest, accountId), true);
  };

  const handleRemoveAccount = (account: ZLibraryAccount) => {
    const latest = loadZLibraryConfig();
    const updated = removeZLibraryAccount(latest, account.remixUserId);
    const saved = persistConfig(updated, true);
    const remaining = getZLibraryAccounts(saved).length;
    if (remaining === 0) {
      setShowAuthForm(true);
      setStatusMessage({ type: 'success', text: 'Đã đăng xuất.' });
    } else {
      setStatusMessage({ type: 'success', text: `Đã xóa ${account.email || `ID ${account.remixUserId}`}.` });
    }
  };

  return (
    <section
      aria-label="Cấu hình Z-Library"
      className="overflow-hidden rounded-2xl border border-line bg-surface"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          onClick={() => setIsExpanded((prev) => !prev)}
          aria-expanded={isExpanded}
          className="flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
            <Globe className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-sm font-bold text-ink">Z-Library (EAPI)</span>
              {isExpanded ? (
                <ChevronUp className="h-4 w-4 shrink-0 text-ink-subtle" />
              ) : (
                <ChevronDown className="h-4 w-4 shrink-0 text-ink-subtle" />
              )}
            </div>
            <p className="truncate text-xs text-ink-muted">
              {config.enabled
                ? isSignedIn
                  ? `${config.email || `ID ${config.remixUserId}`}${accounts.length > 1 ? ` · ${accounts.length} TK` : ''}`
                  : 'Đang bật · Chưa đăng nhập'
                : 'Đang tắt'}
            </p>
          </div>
        </button>

        <button
          type="button"
          role="switch"
          aria-checked={config.enabled}
          aria-label="Bật hoặc tắt tìm kiếm Z-Library"
          onClick={handleToggleEnabled}
          className={`flex h-7 w-12 shrink-0 items-center rounded-full p-0.5 transition-colors cursor-pointer ${
            config.enabled ? 'bg-accent-2' : 'bg-line-strong'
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
        <div className="space-y-3 border-t border-line bg-surface-muted/40 p-3">
          {!isNative && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>Chỉ hoạt động đầy đủ trên Android APK.</span>
            </div>
          )}

          <p className="text-[11px] text-ink-muted">
            {isDriveConnected
              ? canSyncToDrive
                ? 'Tự đồng bộ qua Drive Config · Không lưu mật khẩu.'
                : 'Dùng chung từ Drive Config (chỉ xem).'
              : 'Không lưu mật khẩu · Tự đồng bộ khi gắn Drive.'}
          </p>

          <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-surface px-3 py-2.5">
            <p className="min-w-0 flex-1 text-xs font-semibold text-ink">
              Ưu tiên sách tiếng Việt
            </p>
            <button
              type="button"
              role="switch"
              aria-checked={config.preferVietnamese !== false}
              aria-label="Ưu tiên tìm kiếm sách tiếng Việt"
              onClick={() => persistConfig({ ...config, preferVietnamese: config.preferVietnamese === false }, true)}
              className={`flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors cursor-pointer ${
                config.preferVietnamese !== false ? 'bg-accent' : 'bg-line-strong'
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
            <label htmlFor="zlib-mirror-url" className="block text-xs font-semibold text-ink-muted">
              Mirror URL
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
                className="min-h-[44px] min-w-0 flex-1 rounded-xl border border-line bg-surface px-3 text-xs text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
              />
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={isTesting}
                className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-line bg-surface px-3 text-xs font-semibold text-ink-muted transition hover:border-accent hover:text-accent disabled:opacity-60 cursor-pointer"
              >
                {isTesting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                <span>Kiểm tra</span>
              </button>
            </div>
            {suggestedDomains.length > 1 && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-[11px] text-ink-muted">
                <span>Gợi ý:</span>
                {suggestedDomains.slice(0, 4).map((domain) => (
                  <button
                    key={domain}
                    type="button"
                    onClick={() => {
                      setStatusMessage(null);
                      handleSaveMirror(domain);
                    }}
                    className="font-medium text-accent underline underline-offset-2 cursor-pointer"
                  >
                    {domain.replace(/^https:\/\//i, '')}
                  </button>
                ))}
              </div>
            )}
          </div>

          {isSignedIn && (
            <div className="space-y-1.5 rounded-xl border border-line bg-surface p-2">
              {accounts.map((account) => {
                const isActive = account.remixUserId === config.remixUserId;
                const quotaInfo = formatCompactAccountQuota(account);
                const isRefreshing = refreshingAccountId === account.remixUserId;
                return (
                  <div
                    key={account.remixUserId}
                    className={`flex items-center gap-1.5 rounded-lg border px-2 py-1.5 transition ${
                      isActive
                        ? 'border-accent-2/40 bg-accent-2-soft/70'
                        : 'border-line bg-surface-muted/60'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectAccount(account.remixUserId)}
                      className="flex min-h-[34px] min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                    >
                      <UserCheck
                        className={`h-3.5 w-3.5 shrink-0 ${
                          isActive ? 'text-accent-2' : 'text-ink-subtle'
                        }`}
                      />
                      <span
                        className={`truncate text-xs font-semibold ${
                          isActive ? 'text-ink' : 'text-ink-muted'
                        }`}
                      >
                        {account.email || `ID ${account.remixUserId}`}
                      </span>
                      {quotaInfo && (
                        <span
                          className={`ml-auto shrink-0 whitespace-nowrap text-[11px] font-medium tabular-nums ${
                            quotaInfo.exhausted ? 'text-amber-700 dark:text-amber-300' : 'text-accent-2'
                          }`}
                        >
                          {quotaInfo.label}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRefreshAccountQuota(account)}
                      disabled={isRefreshing}
                      aria-label="Cập nhật hạn mức tải"
                      className="flex min-h-[34px] min-w-[34px] shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted disabled:opacity-60 cursor-pointer"
                    >
                      {isRefreshing ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemoveAccount(account)}
                      aria-label={accounts.length > 1 ? 'Xóa tài khoản này' : 'Đăng xuất Z-Library'}
                      className="flex min-h-[34px] min-w-[34px] shrink-0 items-center justify-center rounded-lg border border-rose-200 dark:border-rose-500/30 bg-surface text-rose-600 dark:text-rose-400 cursor-pointer"
                    >
                      {accounts.length > 1 ? (
                        <X className="h-3.5 w-3.5" />
                      ) : (
                        <LogOut className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                );
              })}

              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="truncate text-[11px] text-ink-muted">
                  {accounts.length > 1 ? 'Tự đổi TK khi hết lượt.' : ''}
                </span>
                <button
                  type="button"
                  onClick={() => setShowAuthForm((prev) => !prev)}
                  className="inline-flex min-h-[32px] shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-xs font-semibold text-accent hover:bg-accent-soft cursor-pointer"
                >
                  {showAuthForm ? (
                    <>
                      <X className="h-3.5 w-3.5" />
                      <span>Đóng</span>
                    </>
                  ) : (
                    <>
                      <Plus className="h-3.5 w-3.5" />
                      <span>Thêm TK</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {(!isSignedIn || showAuthForm) && (
            <div className="space-y-2.5 rounded-xl border border-line bg-surface p-2.5">
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-surface-muted p-1">
                <button
                  type="button"
                  onClick={() => setAuthTab('login')}
                  className={`min-h-[36px] whitespace-nowrap rounded-md px-2 text-xs font-semibold transition cursor-pointer ${
                    authTab === 'login' ? 'bg-surface text-accent shadow-sm' : 'text-ink-muted'
                  }`}
                >
                  Đăng nhập
                </button>
                <button
                  type="button"
                  onClick={() => setAuthTab('cookie')}
                  className={`min-h-[36px] whitespace-nowrap rounded-md px-2 text-xs font-semibold transition cursor-pointer ${
                    authTab === 'cookie' ? 'bg-surface text-accent shadow-sm' : 'text-ink-muted'
                  }`}
                >
                  Cookie
                </button>
              </div>

              {authTab === 'login' ? (
                <div className="space-y-2">
                  <input
                    type="email"
                    autoComplete="off"
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    placeholder="Email"
                    className="min-h-[44px] w-full rounded-xl border border-line bg-surface-muted/60 px-3 text-xs text-ink outline-none focus:border-accent focus:bg-surface"
                  />
                  <input
                    type="password"
                    autoComplete="off"
                    value={passwordInput}
                    onChange={(e) => setPasswordInput(e.target.value)}
                    placeholder="Mật khẩu"
                    className="min-h-[44px] w-full rounded-xl border border-line bg-surface-muted/60 px-3 text-xs text-ink outline-none focus:border-accent focus:bg-surface"
                  />
                  <button
                    type="button"
                    onClick={handleLogin}
                    disabled={isLoggingIn}
                    className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-accent px-3 text-xs font-bold text-accent-ink transition hover:bg-accent-hover disabled:opacity-60 cursor-pointer"
                  >
                    {isLoggingIn ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                    <span>{isSignedIn ? 'Thêm tài khoản' : 'Đăng nhập'}</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  <textarea
                    rows={2}
                    value={cookieInput}
                    onChange={(e) => setCookieInput(e.target.value)}
                    placeholder="remix_userid=...; remix_userkey=..."
                    className="w-full rounded-xl border border-line bg-surface-muted/60 px-3 py-2 text-xs text-ink outline-none focus:border-accent focus:bg-surface"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      autoComplete="off"
                      value={userIdInput}
                      onChange={(e) => setUserIdInput(e.target.value)}
                      placeholder="remix_userid"
                      className="min-h-[42px] rounded-xl border border-line bg-surface-muted/60 px-3 text-xs text-ink outline-none focus:border-accent focus:bg-surface"
                    />
                    <input
                      type="text"
                      autoComplete="off"
                      value={userKeyInput}
                      onChange={(e) => setUserKeyInput(e.target.value)}
                      placeholder="remix_userkey"
                      className="min-h-[42px] rounded-xl border border-line bg-surface-muted/60 px-3 text-xs text-ink outline-none focus:border-accent focus:bg-surface"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={handleSaveCookies}
                    disabled={isSavingCookie}
                    className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-accent px-3 text-xs font-bold text-accent-ink transition hover:bg-accent-hover disabled:opacity-60 cursor-pointer"
                  >
                    {isSavingCookie ? <Loader2 className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
                    <span>{isSavingCookie ? 'Đang kiểm tra...' : 'Lưu cookie'}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {statusMessage && (
            <div
              role="status"
              className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
                statusMessage.type === 'success'
                  ? 'border-accent-2/35 bg-accent-2-soft text-accent-2'
                  : statusMessage.type === 'warning'
                    ? 'border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300'
                    : 'border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300'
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
