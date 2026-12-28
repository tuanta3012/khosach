import { useState, useRef, useEffect } from 'react';
import {
  Camera,
  Layers,
  Settings,
  PlusCircle,
  ArrowUpDown,
  Users,
  LogOut,
  ChevronDown,
  Sparkles,
  Languages,
} from 'lucide-react';
import { AuthUser } from '../types';
import { useAppearance } from '../context/AppearanceContext';

export type NavTabType = 'table' | 'scanner' | 'translator';

export interface NavbarProps {
  currentTab: NavTabType;
  onTabChange: (tab: NavTabType) => void;
  currentUser: AuthUser | null;
  onOpenSyncModal: () => void;
  onOpenAddModal: () => void;
  onOpenSettingsModal: () => void;
  onOpenModeModal?: () => void;
  onOpenFamilyShare?: () => void;
  appMode?: 'offline' | 'online';
  isSyncingDrive?: boolean;
  isScanningEbooks?: boolean;
  hasLinkedSpreadsheet?: boolean;
  spreadsheetInfo?: { id?: string; name?: string } | null;
  pendingPaperAiCount?: number;
  onSwitchToCloud?: () => Promise<void>;
  onGoogleSignIn?: () => Promise<void>;
  onGoogleLogout?: () => Promise<void>;
}

export const Navbar: React.FC<NavbarProps> = ({
  currentTab,
  onTabChange,
  currentUser,
  onOpenSyncModal,
  onOpenAddModal,
  onOpenSettingsModal,
  onOpenModeModal,
  onOpenFamilyShare,
  appMode = 'offline',
  isSyncingDrive = false,
  isScanningEbooks = false,
  hasLinkedSpreadsheet = true,
  pendingPaperAiCount = 0,
  onGoogleSignIn,
  onGoogleLogout,
}) => {
  const { isClassic } = useAppearance();
  const [isAccountMenuOpen, setIsAccountMenuOpen] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement>(null);

  type LibraryOperation = 'paper' | 'ebook' | 'both';
  const activeOperation: LibraryOperation | null = isSyncingDrive && isScanningEbooks
    ? 'both'
    : isSyncingDrive
      ? 'paper'
      : isScanningEbooks
        ? 'ebook'
        : null;
  const [completedOperation, setCompletedOperation] = useState<LibraryOperation | null>(null);
  const previousOperationRef = useRef<LibraryOperation | null>(null);

  useEffect(() => {
    if (activeOperation) {
      previousOperationRef.current = activeOperation;
      setCompletedOperation(null);
    } else if (previousOperationRef.current) {
      setCompletedOperation(previousOperationRef.current);
      previousOperationRef.current = null;
    }
  }, [activeOperation]);

  useEffect(() => {
    if (completedOperation) {
      const timer = setTimeout(() => {
        setCompletedOperation(null);
      }, 3000);
      return () => clearTimeout(timer);
    }
  }, [completedOperation]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (accountMenuRef.current && !accountMenuRef.current.contains(event.target as Node)) {
        setIsAccountMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const statusLabel = activeOperation === 'both'
    ? 'Đang cập nhật 2 kho'
    : activeOperation === 'paper'
      ? 'Đang đồng bộ sách giấy'
      : activeOperation === 'ebook'
        ? 'Đang quét ebook'
        : completedOperation === 'both'
          ? 'Đã cập nhật 2 kho'
          : completedOperation === 'paper'
            ? 'Đã đồng bộ sách giấy'
            : completedOperation === 'ebook'
              ? 'Đã quét ebook'
              : appMode === 'online'
                ? hasLinkedSpreadsheet ? 'Online' : 'Chưa liên kết'
                : 'Offline';

  const statusDotClass = activeOperation
    ? 'bg-[#F59E0B] animate-ping'
    : completedOperation || (appMode === 'online' && hasLinkedSpreadsheet)
      ? 'bg-[#10B981] shadow-xs shadow-emerald-400/50'
      : appMode === 'online'
        ? 'bg-[#F59E0B] animate-pulse'
        : 'bg-slate-300';

  const statusTextClass = activeOperation
    ? 'text-amber-100'
    : appMode === 'online' && !hasLinkedSpreadsheet && !completedOperation
      ? 'text-amber-100'
      : appMode === 'offline' && !completedOperation
        ? 'text-sky-200/80'
        : 'text-sky-100';

  const warmStatusTextClass = activeOperation
    ? 'text-amber-700 dark:text-amber-300'
    : completedOperation
      ? 'text-accent-2'
      : appMode === 'online' && !hasLinkedSpreadsheet
        ? 'text-amber-700 dark:text-amber-300'
        : 'text-ink-muted';

  const statusTooltip =
    activeOperation === 'paper'
      ? 'Đang đồng bộ sách giấy với Google Drive'
      : activeOperation === 'ebook'
        ? 'Đang quét và cập nhật kho ebook trên thiết bị'
        : activeOperation === 'both'
          ? 'Đang đồng bộ sách giấy và cập nhật kho ebook'
          : appMode === 'online' && hasLinkedSpreadsheet
            ? 'Chế độ Online · Sách giấy đồng bộ với Google Drive'
            : appMode === 'online'
              ? 'Đã đăng nhập Online nhưng chưa liên kết Google Sheet'
              : 'Chế độ Offline · Dữ liệu sách giấy lưu trên thiết bị';

  const accountDropdown = isAccountMenuOpen && currentUser ? (
    <div
      onMouseDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      className={
        isClassic
          ? 'absolute right-0 mt-1.5 w-56 bg-white text-slate-800 border border-slate-200/90 rounded-2xl shadow-2xl p-2 z-50 animate-in fade-in duration-150 space-y-1'
          : 'absolute right-0 mt-1.5 w-56 bg-surface text-ink border border-line rounded-2xl shadow-xl p-2 z-50 animate-in fade-in duration-150 space-y-1'
      }
    >
      <div className={`p-2 border-b ${isClassic ? 'border-slate-100' : 'border-line'}`}>
        <p className={`text-xs font-bold truncate ${isClassic ? 'text-slate-900' : 'text-ink'}`}>
          {currentUser.name}
        </p>
        <p className={`text-[10px] truncate ${isClassic ? 'text-slate-500' : 'text-ink-muted'}`}>
          {currentUser.email}
        </p>
      </div>

      {onOpenFamilyShare && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setIsAccountMenuOpen(false);
            onOpenFamilyShare();
          }}
          className={
            isClassic
              ? 'w-full flex items-center gap-2 p-2 rounded-xl text-xs font-semibold text-slate-700 hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 transition text-left cursor-pointer min-h-[40px]'
              : 'w-full flex items-center gap-2 p-2 rounded-xl text-xs font-semibold text-ink hover:bg-surface-muted transition text-left cursor-pointer min-h-[40px]'
          }
        >
          <Users className={`w-4 h-4 ${isClassic ? 'text-[#0284C7]' : 'text-accent'}`} />
          <span>Quản lý thành viên</span>
        </button>
      )}

      {onGoogleLogout && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setIsAccountMenuOpen(false);
            onGoogleLogout();
          }}
          className="w-full flex items-center gap-2 p-2 rounded-xl text-xs font-bold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition text-left cursor-pointer min-h-[40px]"
        >
          <LogOut className="w-4 h-4" />
          <span>Đăng xuất</span>
        </button>
      )}
    </div>
  ) : null;

  if (isClassic) {
    return (
      <>
        <header className="sticky top-0 z-40 bg-[#0284C7] text-white shadow-md border-b border-sky-700/80 pt-[env(safe-area-inset-top,0px)]">
          <div className="max-w-7xl mx-auto px-3 sm:px-5">
            <div className="flex items-center justify-between h-15 sm:h-16 gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <img
                  src="/stk_app_icon.png"
                  alt="Kho Sách"
                  className="w-7.5 h-7.5 sm:w-8 sm:h-8 rounded-lg object-cover shadow-xs border border-sky-200/40 shrink-0"
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <h1 className="text-xs sm:text-sm font-extrabold tracking-tight text-white leading-tight">
                      Kho Sách
                    </h1>
                    {pendingPaperAiCount > 0 && (
                      <button
                        type="button"
                        onClick={onOpenSettingsModal}
                        title={`${pendingPaperAiCount} cuốn sách giấy đang chờ duyệt đề xuất AI`}
                        className="px-1.5 py-0.2 text-[9.5px] font-black bg-[#F59E0B] hover:bg-amber-400 text-slate-950 rounded-full shadow-xs flex items-center gap-0.5 cursor-pointer"
                      >
                        <Sparkles className="w-2.5 h-2.5" />
                        !{pendingPaperAiCount}
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={onOpenModeModal}
                    className={`min-w-0 max-w-full text-[9.5px] sm:text-xs flex items-center gap-1 font-bold hover:text-white transition text-left ${statusTextClass}`}
                    title={statusTooltip}
                    role="status"
                    aria-live="polite"
                  >
                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDotClass}`} />
                    <span className="truncate">{statusLabel}</span>
                  </button>
                </div>
              </div>

              <div className="hidden xl:flex items-center gap-1 bg-[#0369a1] p-1 rounded-xl border border-sky-500/50">
                <button
                  onClick={() => onTabChange('table')}
                  className={`flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-bold transition ${
                    currentTab === 'table'
                      ? 'bg-[#10B981] text-white shadow-xs'
                      : 'text-sky-100/80 hover:text-white hover:bg-sky-600/60'
                  }`}
                >
                  <Layers className="w-3.5 h-3.5" />
                  <span>Kho Sách</span>
                </button>

                <button
                  onClick={() => onTabChange('scanner')}
                  className={`flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-bold transition ${
                    currentTab === 'scanner'
                      ? 'bg-[#10B981] text-white shadow-xs'
                      : 'text-sky-100/80 hover:text-white hover:bg-sky-600/60'
                  }`}
                >
                  <div className="relative inline-flex items-center">
                    <Camera className="w-3.5 h-3.5" />
                    <span className="absolute -top-1 -right-1.5 bg-[#F59E0B] text-slate-950 text-[6.5px] font-black px-0.5 rounded leading-tight shadow-xs">
                      AI
                    </span>
                  </div>
                  <span>Quét AI</span>
                </button>

                <button
                  onClick={() => onTabChange('translator')}
                  className={`flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-bold transition ${
                    currentTab === 'translator'
                      ? 'bg-[#10B981] text-white shadow-xs'
                      : 'text-sky-100/80 hover:text-white hover:bg-sky-600/60'
                  }`}
                >
                  <Languages className="w-3.5 h-3.5" />
                  <span>Dịch Sách</span>
                </button>
              </div>

              <div className="flex items-center gap-1">
                <div className="relative" ref={accountMenuRef}>
                  {appMode === 'online' && currentUser ? (
                    <button
                      type="button"
                      onClick={() => setIsAccountMenuOpen(!isAccountMenuOpen)}
                      className="flex items-center gap-1 p-0.5 sm:px-1.5 rounded-full bg-[#0369a1] hover:bg-sky-600 border border-sky-300/50 text-white text-xs font-bold transition active:scale-95 shadow-xs"
                      title={currentUser.email}
                    >
                      {currentUser.photoURL ? (
                        <img
                          src={currentUser.photoURL}
                          alt={currentUser.name}
                          className="w-6 h-6 rounded-full object-cover border border-white/60"
                          referrerPolicy="no-referrer"
                        />
                      ) : (
                        <div className="w-6 h-6 rounded-full bg-[#F59E0B] text-slate-950 flex items-center justify-center font-black text-[11px] shadow-xs">
                          {(currentUser.name || currentUser.email || 'U').charAt(0).toUpperCase()}
                        </div>
                      )}
                      <span className="hidden sm:inline max-w-[100px] truncate text-white font-semibold">{currentUser.name}</span>
                      <ChevronDown className="w-3 h-3 text-sky-200 opacity-80" />
                    </button>
                  ) : (
                    <button
                      onClick={() => {
                        if (onGoogleSignIn) {
                          onGoogleSignIn();
                        } else if (onOpenModeModal) {
                          onOpenModeModal();
                        }
                      }}
                      className="flex items-center gap-1.5 px-2.5 py-1 bg-[#EA580C] hover:bg-[#c2410c] active:scale-95 text-white text-[11px] font-bold rounded-lg shadow-xs transition border border-orange-400/30 cursor-pointer"
                    >
                      <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24">
                        <path fill="#ffffff" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
                        <path fill="#fef3c7" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
                      </svg>
                      <span>Đăng nhập</span>
                    </button>
                  )}
                  {accountDropdown}
                </div>

                <button
                  onClick={onOpenSettingsModal}
                  title="Cài đặt"
                  className="p-1.5 text-sky-100 hover:text-white hover:bg-sky-600/60 active:scale-95 rounded-lg transition border border-transparent hover:border-sky-400/40"
                >
                  <Settings className="w-4.5 h-4.5" />
                </button>
              </div>
            </div>
          </div>
        </header>

        <nav className="xl:hidden fixed bottom-0 left-0 right-0 z-40 bg-[#0284C7]/95 backdrop-blur-md border-t border-sky-700/80 px-3 pt-1.5 pb-[max(0.4rem,env(safe-area-inset-bottom,0px))] shadow-2xl">
          <div className="flex items-center justify-around max-w-md mx-auto h-12">
            <button
              onClick={() => onTabChange('table')}
              title="Kho Sách"
              aria-label="Kho Sách"
              className={`min-w-[44px] min-h-[44px] flex items-center justify-center p-1.5 rounded-lg transition-all duration-150 active:scale-95 ${
                currentTab === 'table'
                  ? 'text-white bg-[#10B981] font-bold shadow-xs'
                  : 'text-sky-100/80 hover:text-white hover:bg-sky-600/50'
              }`}
            >
              <Layers className="w-[22px] h-[22px]" />
            </button>

            <button
              onClick={() => onTabChange('scanner')}
              title="Quét AI"
              aria-label="Quét AI"
              className={`min-w-[44px] min-h-[44px] flex items-center justify-center p-1.5 rounded-lg transition-all duration-150 active:scale-95 ${
                currentTab === 'scanner'
                  ? 'text-white bg-[#10B981] font-bold shadow-xs'
                  : 'text-sky-100/80 hover:text-white hover:bg-sky-600/50'
              }`}
            >
              <div className="relative inline-flex items-center justify-center">
                <Camera className="w-[22px] h-[22px]" />
                <span className="absolute -top-1 -right-1.5 bg-[#F59E0B] text-slate-950 text-[6.5px] font-black px-0.5 rounded leading-tight shadow-xs">
                  AI
                </span>
              </div>
            </button>

            <button
              onClick={onOpenAddModal}
              title="Thêm Sách"
              aria-label="Thêm Sách"
              className="min-w-[44px] min-h-[44px] flex items-center justify-center p-1.5 rounded-lg text-[#F59E0B] hover:text-amber-300 transition-all duration-150 active:scale-95"
            >
              <PlusCircle className="w-[22px] h-[22px]" />
            </button>

            <button
              onClick={onOpenSyncModal}
              title="Đồng Bộ"
              aria-label="Đồng Bộ"
              className="min-w-[44px] min-h-[44px] flex items-center justify-center p-1.5 rounded-lg text-sky-100/80 hover:text-white hover:bg-sky-600/50 transition-all duration-150 active:scale-95"
            >
              <ArrowUpDown className="w-[22px] h-[22px]" />
            </button>

            <button
              onClick={() => onTabChange('translator')}
              title="Dịch Sách EPUB"
              aria-label="Dịch Sách EPUB"
              className={`min-w-[44px] min-h-[44px] flex items-center justify-center p-1.5 rounded-lg transition-all duration-150 active:scale-95 ${
                currentTab === 'translator'
                  ? 'text-white bg-[#10B981] font-bold shadow-xs'
                  : 'text-sky-100/80 hover:text-white hover:bg-sky-600/50'
              }`}
            >
              <Languages className="w-[22px] h-[22px]" />
            </button>
          </div>
        </nav>
      </>
    );
  }

  return (
    <>
      {/* Warm Bookstore Header: calm, uncluttered, hairline divider */}
      <header className="sticky top-0 z-40 bg-header-bg/95 backdrop-blur-md text-header-ink border-b border-header-border pt-[env(safe-area-inset-top,0px)] transition-colors duration-200">
        <div className="max-w-7xl mx-auto px-3 sm:px-5">
          <div className="flex items-center justify-between h-14 sm:h-15 gap-3">
            {/* Brand Zone */}
            <div className="flex items-center gap-2.5 min-w-0">
              <img
                src="/stk_app_icon.png"
                alt="Kho Sách"
                className="w-8 h-8 rounded-lg object-cover ring-1 ring-line shrink-0"
              />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="font-editorial text-base sm:text-lg font-semibold tracking-tight text-ink leading-none whitespace-nowrap">
                    Kho Sách
                  </h1>
                  {pendingPaperAiCount > 0 && (
                    <button
                      type="button"
                      onClick={onOpenSettingsModal}
                      title={`${pendingPaperAiCount} cuốn đang chờ duyệt đề xuất AI`}
                      className="text-[11px] font-semibold text-accent hover:underline whitespace-nowrap tabular-nums cursor-pointer"
                    >
                      · {pendingPaperAiCount} chờ duyệt
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={onOpenModeModal}
                  className={`min-w-0 max-w-full text-[11px] font-medium transition text-left truncate block mt-0.5 cursor-pointer hover:text-ink ${warmStatusTextClass}`}
                  title={statusTooltip}
                  role="status"
                  aria-live="polite"
                >
                  {statusLabel}
                </button>
              </div>
            </div>

            {/* Wide Tablet / Desktop Tabs */}
            <div className="hidden xl:flex items-center gap-1 bg-surface-muted p-1 rounded-xl border border-line">
              {([
                { id: 'table' as const, label: 'Kho sách', Icon: Layers },
                { id: 'scanner' as const, label: 'Quét AI', Icon: Camera },
                { id: 'translator' as const, label: 'Dịch sách', Icon: Languages },
              ]).map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onTabChange(id)}
                  className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
                    currentTab === id
                      ? 'bg-surface text-accent shadow-xs'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            {/* Account & Settings */}
            <div className="flex items-center gap-1 shrink-0">
              <div className="relative" ref={accountMenuRef}>
                {appMode === 'online' && currentUser ? (
                  <button
                    type="button"
                    onClick={() => setIsAccountMenuOpen(!isAccountMenuOpen)}
                    className="min-h-[40px] flex items-center gap-1.5 px-1.5 rounded-full hover:bg-surface-muted text-ink text-xs font-medium transition active:scale-95 cursor-pointer"
                    title={currentUser.email}
                  >
                    {currentUser.photoURL ? (
                      <img
                        src={currentUser.photoURL}
                        alt={currentUser.name}
                        className="w-7 h-7 rounded-full object-cover ring-1 ring-line"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <div className="w-7 h-7 rounded-full bg-accent text-accent-ink flex items-center justify-center font-bold text-xs">
                        {(currentUser.name || currentUser.email || 'U').charAt(0).toUpperCase()}
                      </div>
                    )}
                    <span className="hidden sm:inline max-w-[110px] truncate text-ink font-semibold">
                      {currentUser.name}
                    </span>
                    <ChevronDown className="w-3.5 h-3.5 text-ink-muted" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      if (onGoogleSignIn) {
                        onGoogleSignIn();
                      } else if (onOpenModeModal) {
                        onOpenModeModal();
                      }
                    }}
                    className="min-h-[40px] px-3 rounded-xl bg-accent hover:bg-accent-hover text-accent-ink text-xs font-semibold transition active:scale-95 cursor-pointer whitespace-nowrap"
                  >
                    Đăng nhập
                  </button>
                )}
                {accountDropdown}
              </div>

              <button
                type="button"
                onClick={onOpenSettingsModal}
                title="Cài đặt"
                aria-label="Cài đặt"
                className="min-w-[44px] min-h-[44px] flex items-center justify-center text-ink-muted hover:text-ink hover:bg-surface-muted active:scale-95 rounded-xl transition cursor-pointer"
              >
                <Settings className="w-5 h-5" />
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* Warm Bookstore Bottom Dock: clear 1-word labels + >=44px targets + tablet max-w-xl */}
      <nav className="xl:hidden fixed bottom-0 left-0 right-0 z-40 bg-dock-bg backdrop-blur-md border-t border-line px-2 pt-1 pb-[max(0.45rem,env(safe-area-inset-bottom,0px))] transition-colors duration-200">
        <div className="grid grid-cols-5 items-center max-w-xl mx-auto h-13 gap-0.5">
          <button
            type="button"
            onClick={() => onTabChange('table')}
            aria-label="Kho sách"
            className={`min-h-[46px] flex flex-col items-center justify-center gap-0.5 rounded-xl transition active:scale-95 cursor-pointer ${
              currentTab === 'table'
                ? 'text-accent bg-accent-soft font-semibold'
                : 'text-ink-muted hover:text-ink hover:bg-surface-muted'
            }`}
          >
            <Layers className="w-5 h-5" />
            <span className="text-[10.5px] leading-none whitespace-nowrap">Kho</span>
          </button>

          <button
            type="button"
            onClick={() => onTabChange('scanner')}
            aria-label="Quét AI"
            className={`min-h-[46px] flex flex-col items-center justify-center gap-0.5 rounded-xl transition active:scale-95 cursor-pointer ${
              currentTab === 'scanner'
                ? 'text-accent bg-accent-soft font-semibold'
                : 'text-ink-muted hover:text-ink hover:bg-surface-muted'
            }`}
          >
            <Camera className="w-5 h-5" />
            <span className="text-[10.5px] leading-none whitespace-nowrap">Quét AI</span>
          </button>

          <button
            type="button"
            onClick={onOpenAddModal}
            aria-label="Thêm sách"
            className="min-h-[46px] flex flex-col items-center justify-center gap-0.5 rounded-xl text-accent hover:bg-accent-soft transition active:scale-95 cursor-pointer font-semibold"
          >
            <PlusCircle className="w-5 h-5" />
            <span className="text-[10.5px] leading-none whitespace-nowrap">Thêm</span>
          </button>

          <button
            type="button"
            onClick={onOpenSyncModal}
            aria-label="Đồng bộ"
            className="min-h-[46px] flex flex-col items-center justify-center gap-0.5 rounded-xl text-ink-muted hover:text-ink hover:bg-surface-muted transition active:scale-95 cursor-pointer"
          >
            <ArrowUpDown className="w-5 h-5" />
            <span className="text-[10.5px] leading-none whitespace-nowrap">Đồng bộ</span>
          </button>

          <button
            type="button"
            onClick={() => onTabChange('translator')}
            aria-label="Dịch sách EPUB"
            className={`min-h-[46px] flex flex-col items-center justify-center gap-0.5 rounded-xl transition active:scale-95 cursor-pointer ${
              currentTab === 'translator'
                ? 'text-accent bg-accent-soft font-semibold'
                : 'text-ink-muted hover:text-ink hover:bg-surface-muted'
            }`}
          >
            <Languages className="w-5 h-5" />
            <span className="text-[10.5px] leading-none whitespace-nowrap">Dịch</span>
          </button>
        </div>
      </nav>
    </>
  );
};
