import { log } from '../utils/logger';
import { useState, useEffect } from 'react';
import { 
  X, Users, UserPlus, Trash2, Loader2,
  Mail, RefreshCw, LogOut, ChevronDown, Eye, Pencil, Crown
} from 'lucide-react';
import { 
  FamilyMember, 
  fetchFamilyMembers, 
  addFamilyMember, 
  updateFamilyMemberRole,
  removeFamilyMember, 
  SpreadsheetInfo,
  getKnownSpreadsheets,
  autoDiscoverSharedSpreadsheets,
  checkSpreadsheetStatusOnDrive,
  clearSyncCaches,
} from '../services/driveSyncService';
import { getAccessToken } from '../services/googleAuthService';
import { useToast } from '../context/ToastContext';
import { AuthUser } from '../types';
import { 
  publishAssignedFile, 
  ensureAssignedFilesPublishedForMembers, 
  removeAssignedFileForMember 
} from '../services/firebaseShareRelayService';

interface FamilyShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  spreadsheetInfo: SpreadsheetInfo | null;
  currentUser: AuthUser | null;
}

export const FamilyShareModal: React.FC<FamilyShareModalProps> = ({
  isOpen,
  onClose,
  spreadsheetInfo,
  currentUser,
}) => {
  const { showToast } = useToast();
  const [members, setMembers] = useState<FamilyMember[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [emailInput, setEmailInput] = useState('');
  const [roleInput, setRoleInput] = useState<'Editor' | 'Viewer'>('Viewer');
  const [updatingRoleEmail, setUpdatingRoleEmail] = useState<string | null>(null);
  const [isRemovingEmail, setIsRemovingEmail] = useState<string | null>(null);

  const resolveSheetId = async (): Promise<string | null> => {
    if (spreadsheetInfo?.id) return spreadsheetInfo.id;
    try {
      const saved = localStorage.getItem('library_spreadsheet_info_v2');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed?.id) return parsed.id;
      }
      const token = await getAccessToken();
      if (!token) return null;
      const known = getKnownSpreadsheets();
      if (known.length > 0 && known[0].id) {
        return known[0].id;
      }
      const discovered = await autoDiscoverSharedSpreadsheets(token, currentUser?.email || '');
      if (discovered.length > 0 && discovered[0].id) {
        return discovered[0].id;
      }
    } catch {}
    return null;
  };

  const loadMembers = async (isManualRefresh = false) => {
    setIsLoading(true);
    try {
      const sheetId = await resolveSheetId();
      if (!sheetId) return;
      const token = await getAccessToken();
      if (!token) return;

      if (isManualRefresh) {
        clearSyncCaches(sheetId);
      }

      const list = await fetchFamilyMembers(token, sheetId, isManualRefresh);
      setMembers(list);

      const driveStatus = await checkSpreadsheetStatusOnDrive(token, sheetId).catch(() => null);
      const liveTitle = driveStatus?.name || spreadsheetInfo?.name || 'Kho Sách';

      const myEmail = (currentUser?.email || '').trim().toLowerCase();
      const isAdminViewing =
        currentUser?.userRole === 'ADMIN' ||
        list.some((m) => m.email.trim().toLowerCase() === myEmail && m.role === 'Owner');
      if (isAdminViewing && list.length > 0) {
        ensureAssignedFilesPublishedForMembers(list, sheetId, liveTitle, currentUser?.email || '').catch(() => {});
      }

    } catch (err: any) {
      log.warn('[FamilyShare] Tải danh sách thành viên thất bại:', err);
      showToast(`Không tải được danh sách thành viên: ${err?.message || String(err)}`, 'warning');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      loadMembers();
    }
  }, [isOpen, spreadsheetInfo?.id]);

  if (!isOpen) return null;

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    let email = emailInput.trim().toLowerCase();
    if (!email) {
      showToast('Vui lòng nhập email hoặc username!', 'warning');
      return;
    }
    
    // Tự động append @gmail.com nếu thiếu
    if (!email.includes('@')) {
      email = `${email}@gmail.com`;
    }

    const sheetId = await resolveSheetId();
    if (!sheetId) {
      showToast('Chưa có file Google Sheet liên kết.', 'error');
      return;
    }

    setIsSubmitting(true);
    const prevMembers = [...members];
    try {
      const token = await getAccessToken();
      if (!token) throw new Error('Chưa đăng nhập tài khoản Google.');

      // 1. Cập nhật giao diện ngay lập tức (Zero-delay)
      const optimisticMember: FamilyMember = {
        email,
        role: roleInput,
        addedAt: new Date().toISOString(),
      };
      setMembers((prev) => {
        const filtered = prev.filter((m) => m.email.toLowerCase() !== email.toLowerCase());
        return [...filtered, optimisticMember];
      });

      // 2. Cấp quyền Google Drive & Lưu vào Tab __CONFIG__ (Thứ tự nghiêm ngặt 1 & 2)
      const updatedList = await addFamilyMember(token, sheetId, email, roleInput);
      setMembers(updatedList);
      setEmailInput('');

      // 3. CHỈ KHI CẢ QUYỀN DRIVE VÀ SHEET CONFIG THÀNH CÔNG: Mới phát hành liên kết ngầm lên Firestore Relay
      try {
        const driveStatus = await checkSpreadsheetStatusOnDrive(token, sheetId).catch(() => null);
        const liveTitle = driveStatus?.name || spreadsheetInfo?.name || 'Kho Sách';
        await publishAssignedFile(
          email,
          sheetId,
          liveTitle,
          currentUser?.email || '',
          roleInput
        );
      } catch (relayErr) {
        log.warn('[FamilyShare] Firestore relay ngầm gặp lỗi (không chặn luồng chính):', relayErr);
      }

      showToast(`✅ Đã cấp quyền ${roleInput === 'Editor' ? 'Được sửa' : 'Chỉ xem'} cho ${email}!`, 'success');
    } catch (err: any) {
      // Hoàn tác nếu có lỗi
      setMembers(prevMembers);
      showToast(`Lỗi cấp quyền: ${err.message || String(err)}`, 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleToggleRole = async (email: string, newRole: 'Editor' | 'Viewer') => {
    const sheetId = await resolveSheetId();
    if (!sheetId) return;
    setUpdatingRoleEmail(email);
    const prevMembers = [...members];
    // Cập nhật giao diện ngay lập tức
    setMembers((prev) =>
      prev.map((m) => (m.email.toLowerCase() === email.toLowerCase() ? { ...m, role: newRole } : m))
    );
    try {
      const token = await getAccessToken();
      if (!token) throw new Error('Chưa đăng nhập tài khoản Google.');

      await updateFamilyMemberRole(token, sheetId, email, newRole);

      // Cập nhật lại vai trò lên Firestore relay sau khi quyền Drive và Sheet config đã cập nhật xong
      try {
        const driveStatus = await checkSpreadsheetStatusOnDrive(token, sheetId).catch(() => null);
        const liveTitle = driveStatus?.name || spreadsheetInfo?.name || 'Kho Sách';
        await publishAssignedFile(
          email,
          sheetId,
          liveTitle,
          currentUser?.email || '',
          newRole
        );
      } catch (err) {
        log.warn('[FamilyShare] Cập nhật relay Firestore thất bại:', err);
      }

      showToast(`Đã chuyển quyền của ${email} sang "${newRole === 'Editor' ? 'Được sửa' : 'Chỉ xem'}"!`, 'success');
    } catch (err: any) {
      setMembers(prevMembers);
      showToast(`Lỗi đổi quyền: ${err.message || String(err)}`, 'error');
    } finally {
      setUpdatingRoleEmail(null);
    }
  };

  const cleanCurrentEmail = (currentUser?.email || '').trim().toLowerCase();
  const myMemberRecord = members.find((m) => m.email.trim().toLowerCase() === cleanCurrentEmail);
  const myRole = myMemberRecord?.role || (currentUser?.userRole === 'ADMIN' ? 'Owner' : currentUser?.userRole === 'EDITOR' ? 'Editor' : 'Viewer');
  const isOwnerAdmin = myRole === 'Owner';
  const canManageMembers = isOwnerAdmin || myRole === 'Editor';

  const handleRemoveMember = async (email: string) => {
    if (!isOwnerAdmin) {
      showToast('Chỉ Quản trị viên (Admin) mới có quyền xóa thành viên và thu hồi truy cập!', 'warning');
      return;
    }
    const sheetId = await resolveSheetId();
    if (!sheetId) return;
    setIsRemovingEmail(email);
    const prevMembers = [...members];
    // Cập nhật giao diện ngay lập tức
    setMembers((prev) => prev.filter((m) => m.email.toLowerCase() !== email.toLowerCase()));
    try {
      const token = await getAccessToken();
      if (!token) throw new Error('Chưa đăng nhập tài khoản Google.');

      await removeFamilyMember(token, sheetId, email, currentUser?.email);

      // Dọn dẹp bản ghi gán trên Firestore (nếu có)
      removeAssignedFileForMember(email).catch(() => {});

      showToast(`Đã gỡ quyền truy cập của ${email}!`, 'success');
    } catch (err: any) {
      setMembers(prevMembers);
      showToast(`Lỗi gỡ quyền: ${err.message || String(err)}`, 'error');
    } finally {
      setIsRemovingEmail(null);
    }
  };

  const getInitials = (email: string, name?: string) => {
    if (name) return name.charAt(0).toUpperCase();
    return email.charAt(0).toUpperCase();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/60">
      <div 
        className="absolute inset-0 backdrop-blur-xs transition-opacity"
        onClick={onClose}
      />

      <div className="relative w-full max-w-lg bg-surface rounded-2xl shadow-xl max-h-[92vh] sm:max-h-[96vh] flex flex-col overflow-hidden border border-line">
        
        {/* Decoy input to trap browser autofill */}
        <input 
          type="text" 
          name="prevent_autofill" 
          id="prevent_autofill" 
          defaultValue="" 
          tabIndex={-1} 
          aria-hidden="true"
          className="hidden" 
          style={{ display: 'none', position: 'absolute', opacity: 0, pointerEvents: 'none' }} 
        />

        {/* Header */}
        <div className="px-4 py-3 bg-header-bg text-header-ink flex items-center justify-between shrink-0 border-b border-header-border">
          <div className="flex items-center gap-2.5">
            <Users className="w-5 h-5 text-accent-2" />
            <h2 className="text-base font-extrabold text-header-ink tracking-tight">
              Quản lý thành viên
            </h2>
          </div>
          <button
            onClick={onClose}
            className="p-2 min-h-[38px] min-w-[38px] flex items-center justify-center rounded-full text-header-muted hover:text-header-ink hover:bg-surface-muted/60 transition cursor-pointer"
            aria-label="Đóng"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto p-3 space-y-2.5 bg-canvas">

          {/* Block 2: Thêm thành viên mới */}
          {canManageMembers && (
            <form onSubmit={handleAddMember} autoComplete="off" className="bg-surface p-3 rounded-2xl border border-line space-y-2.5">
              <div className="flex items-center gap-1.5 text-xs font-bold text-ink">
                <UserPlus className="w-3.5 h-3.5 text-accent-2" />
                <span>Thêm thành viên</span>
              </div>

              <div className="space-y-1.5">
                <div className="relative">
                  <Mail className="w-3.5 h-3.5 text-ink-subtle absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    name="x_f2"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    data-1p-ignore="true"
                    data-lpignore="true"
                    data-form-type="other"
                    readOnly
                    onFocus={(e) => e.target.removeAttribute('readonly')}
                    placeholder="Nhập email..."
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    className="w-full min-h-[40px] pl-8.5 pr-3 py-2 bg-surface-muted/60 border border-line rounded-xl text-xs text-ink placeholder-ink-subtle focus:outline-none focus:border-accent focus:bg-surface transition font-mono"
                    required
                  />
                </div>
              </div>

              {/* Segmented Toggle Control */}
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setRoleInput('Viewer')}
                  className={`min-h-[38px] px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 border cursor-pointer ${
                    roleInput === 'Viewer'
                      ? 'bg-accent-2 text-white border-accent-2 shadow-xs'
                      : 'bg-surface border-line text-ink-muted hover:bg-surface-muted'
                  }`}
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>Chỉ xem</span>
                </button>

                <button
                  type="button"
                  onClick={() => setRoleInput('Editor')}
                  className={`min-h-[38px] px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 border cursor-pointer ${
                    roleInput === 'Editor'
                      ? 'bg-[#EA580C] text-white border-[#EA580C] shadow-xs'
                      : 'bg-surface border-line text-ink-muted hover:bg-surface-muted'
                  }`}
                >
                  <Pencil className="w-3.5 h-3.5" />
                  <span>Được sửa</span>
                </button>
              </div>

              {/* Action Button */}
              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full min-h-[40px] bg-accent hover:bg-accent-hover disabled:opacity-50 text-accent-ink font-bold text-xs rounded-xl transition flex items-center justify-center gap-1.5 active:scale-95 shadow-xs cursor-pointer"
              >
                {isSubmitting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <>
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>Thêm</span>
                  </>
                )}
              </button>
            </form>
          )}

          {/* Block 3: Danh sách thành viên */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs font-bold text-ink px-1">
              <div className="flex items-center gap-1.5">
                <Users className="w-4 h-4 text-accent-2" />
                <span>Thành viên ({members.length})</span>
              </div>
              <button
                type="button"
                onClick={() => loadMembers(true)}
                disabled={isLoading}
                className="text-ink-muted hover:text-ink px-2 py-1 rounded-lg hover:bg-surface-muted transition flex items-center gap-1 text-[11px] cursor-pointer"
                title="Làm mới danh sách thành viên"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                <span>Làm mới</span>
              </button>
            </div>

            {isLoading ? (
              <div className="py-6 flex flex-col items-center justify-center text-ink-muted text-xs gap-2 bg-surface rounded-2xl border border-line">
                <Loader2 className="w-5 h-5 animate-spin text-accent" />
                <span>Đang tải thành viên...</span>
              </div>
            ) : members.length === 0 ? (
              <div className="py-6 text-center text-ink-muted text-xs bg-surface rounded-2xl border border-line">
                Chưa có danh sách thành viên trong cấu hình.
              </div>
            ) : (
              <div className="space-y-2">
                {[...members].sort((a, b) => {
                  const score = (r: string) => (r === 'Owner' ? 3 : r === 'Editor' ? 2 : 1);
                  return score(b.role) - score(a.role);
                }).map((m, idx) => {
                  const isOwner = m.role === 'Owner';
                  const isSelf = cleanCurrentEmail && m.email.trim().toLowerCase() === cleanCurrentEmail;
                  const displayName = m.email.split('@')[0];

                  return (
                    <div
                      key={idx}
                      className="p-3 bg-surface border border-line rounded-2xl flex items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <div className="relative shrink-0">
                          <div className="w-8.5 h-8.5 rounded-full bg-accent-soft text-accent font-black text-xs flex items-center justify-center border border-accent/25">
                            {getInitials(m.email, displayName)}
                          </div>
                          {isSelf && (
                            <span className="absolute -bottom-1 -right-1 bg-accent text-accent-ink text-[8px] font-black px-1 py-0.2 rounded-full border border-surface shadow-xs leading-none">
                              Bạn
                            </span>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <span className="text-xs sm:text-sm font-bold text-ink truncate block" title={m.email}>
                            {displayName}
                          </span>
                        </div>
                      </div>

                      <div className="shrink-0 flex items-center gap-2">
                        {isOwner ? (
                          <div className="flex items-center gap-1 px-2.5 py-1 bg-amber-100 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-500/30 rounded-xl text-amber-800 dark:text-amber-300 text-xs font-bold">
                            <Crown className="w-3.5 h-3.5" />
                            <span>Admin</span>
                          </div>
                        ) : canManageMembers && !isSelf ? (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={updatingRoleEmail === m.email || isRemovingEmail === m.email}
                              onClick={() => handleToggleRole(m.email, m.role === 'Editor' ? 'Viewer' : 'Editor')}
                              title={`Bấm để chuyển quyền sang "${m.role === 'Editor' ? 'Chỉ xem' : 'Được sửa'}"`}
                              className={`flex items-center gap-1 min-h-[34px] px-2.5 py-1 rounded-xl text-xs font-bold border transition active:scale-95 cursor-pointer disabled:opacity-50 ${
                                m.role === 'Editor'
                                  ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-300 border-amber-200 dark:border-amber-500/30'
                                  : 'bg-accent-2-soft text-accent-2 border-accent-2/30'
                              }`}
                            >
                              {updatingRoleEmail === m.email ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <>
                                  {m.role === 'Editor' ? (
                                    <Pencil className="w-3 h-3" />
                                  ) : (
                                    <Eye className="w-3 h-3" />
                                  )}
                                  <span>{m.role === 'Editor' ? 'Sửa' : 'Xem'}</span>
                                  <ChevronDown className="w-3 h-3 opacity-60" />
                                </>
                              )}
                            </button>

                            {isOwnerAdmin && (
                              <button
                                type="button"
                                disabled={!!isRemovingEmail || !!updatingRoleEmail}
                                onClick={() => handleRemoveMember(m.email)}
                                className="p-2 min-h-[34px] min-w-[34px] flex items-center justify-center text-ink-subtle hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-lg transition active:scale-95 cursor-pointer disabled:opacity-50"
                                title="Xóa thành viên"
                              >
                                {isRemovingEmail === m.email ? (
                                  <Loader2 className="w-4 h-4 animate-spin text-rose-600" />
                                ) : (
                                  <Trash2 className="w-4 h-4" />
                                )}
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className={`flex items-center gap-1 px-2.5 py-1 rounded-xl text-xs font-bold border ${
                            m.role === 'Editor'
                              ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-300 border-amber-200 dark:border-amber-500/30'
                              : 'bg-accent-2-soft text-accent-2 border-accent-2/30'
                          }`}>
                            {m.role === 'Editor' ? (
                              <Pencil className="w-3 h-3" />
                            ) : (
                              <Eye className="w-3 h-3" />
                            )}
                            <span>{m.role === 'Editor' ? 'Được sửa' : 'Chỉ xem'}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="px-4 py-3 bg-surface border-t border-line flex items-center justify-between gap-2 shrink-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={() => {
              showToast('Đang chuyển về kho sách cá nhân riêng...', 'info');
              onClose();
            }}
            className="min-h-[38px] px-3 py-2 bg-surface-muted hover:opacity-90 text-ink-muted font-bold text-xs rounded-xl transition flex items-center gap-1.5 border border-line cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Rời không gian</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="min-h-[38px] px-5 py-2 bg-accent hover:bg-accent-hover text-accent-ink font-bold text-xs rounded-xl transition shadow-xs cursor-pointer"
          >
            Đóng
          </button>
        </div>
      </div>
    </div>
  );
};
