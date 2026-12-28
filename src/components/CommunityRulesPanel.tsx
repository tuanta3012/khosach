import { useCallback, useEffect, useMemo, useState, type FC } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Check,
  ArrowLeft,
} from 'lucide-react';
import type { ConsensusRule } from '../types';
import {
  CURATION_RULES_UPDATED_EVENT,
  SEMANTIC_AI_GUIDELINE_PATTERN,
  buildSafeCustomConsensusRuleDraft,
  getAllKnownRules,
  getDisabledLocalRuleIds,
  refreshCloudRulesNow,
  saveCustomCommunityRuleAndSync,
  setLocalRuleDisabled,
  type CustomConsensusRuleDraft,
} from '../services/curationLearningService';
import { GEMINI_BOOK_CATEGORIES, interpretCustomCommunityRule } from '../services/geminiService';
import { getAccessToken } from '../services/googleAuthService';

interface CommunityRulesPanelProps {
  showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
  categories?: string[];
  spreadsheetId?: string;
}

const GROUP_META = [
  { key: 'title', label: 'Sửa tên sách' },
  { key: 'author', label: 'Sửa tác giả' },
  { key: 'publisher', label: 'Nhà xuất bản' },
  { key: 'preserve', label: 'Bảo toàn / Không sửa' },
  { key: 'pair', label: 'Phân biệt & Gộp trùng' },
  { key: 'category', label: 'Thể loại' },
] as const;

const TARGET_FIELD_OPTIONS: Array<{ value: ConsensusRule['targetField']; label: string }> = [
  { value: 'title', label: 'Tên sách' },
  { value: 'author', label: 'Tác giả' },
  { value: 'publisher', label: 'Nhà xuất bản' },
  { value: 'category', label: 'Thể loại' },
  { value: 'pair', label: 'Gộp trùng / Phân biệt cặp sách' },
];

const QUICK_RULE_TEMPLATES = [
  'Không dịch tên tác giả nước ngoài sang âm Hán Việt',
  'Xóa nhãn [Bản đẹp] hoặc (Bản scan) ở cuối tên sách',
  'Sách về lập trình Python xếp thể loại Khoa học & Công nghệ',
];

function classifyRuleGroup(rule: ConsensusRule): (typeof GROUP_META)[number]['key'] {
  if (rule.action === 'PRESERVE' || rule.type === 'PRESERVE_PATTERN') return 'preserve';
  if (rule.targetField === 'pair') return 'pair';
  if (rule.targetField === 'author') return 'author';
  if (rule.targetField === 'publisher') return 'publisher';
  if (rule.targetField === 'category') return 'category';
  return 'title';
}

function getRuleExecutionSummary(rule: ConsensusRule): string {
  if (rule.action === 'AI_GUIDELINE' || rule.pattern === SEMANTIC_AI_GUIDELINE_PATTERN) {
    return 'Chỉ dẫn AI';
  }
  return 'Tự động + AI';
}

export const CommunityRulesPanel: FC<CommunityRulesPanelProps> = ({
  showToast,
  categories,
  spreadsheetId,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [rules, setRules] = useState<ConsensusRule[]>(() => getAllKnownRules());
  const [disabledIds, setDisabledIds] = useState<string[]>(() => getDisabledLocalRuleIds());
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Trạng thái soạn thảo & duyệt quy tắc mới bằng AI
  const [composerOpen, setComposerOpen] = useState(false);
  const [promptInput, setPromptInput] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState('');
  const [draftRule, setDraftRule] = useState<CustomConsensusRuleDraft | null>(null);
  const [isSavingRule, setIsSavingRule] = useState(false);

  const validCategories = useMemo(
    () => (categories && categories.length > 0 ? categories : [...GEMINI_BOOK_CATEGORIES]),
    [categories],
  );

  const reloadLocal = useCallback(() => {
    setRules(getAllKnownRules());
    setDisabledIds(getDisabledLocalRuleIds());
  }, []);

  useEffect(() => {
    reloadLocal();
    const handler = () => reloadLocal();
    window.addEventListener(CURATION_RULES_UPDATED_EVENT, handler);
    return () => window.removeEventListener(CURATION_RULES_UPDATED_EVENT, handler);
  }, [reloadLocal]);

  const disabledSet = useMemo(() => new Set(disabledIds), [disabledIds]);
  const activeCount = useMemo(
    () => rules.filter((r) => r.enabled !== false && !disabledSet.has(r.id)).length,
    [rules, disabledSet],
  );

  const groupedRules = useMemo(() => {
    const map = new Map<string, ConsensusRule[]>();
    for (const r of rules) {
      const key = classifyRuleGroup(r);
      const list = map.get(key) || [];
      list.push(r);
      map.set(key, list);
    }
    return map;
  }, [rules]);

  const handleRefresh = async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    try {
      const res = await refreshCloudRulesNow();
      reloadLocal();
      if (res.error) {
        showToast(`Chưa thể làm mới quy tắc cộng đồng: ${res.error}`, 'warning');
      } else {
        showToast(`Đang áp dụng ${res.count} quy tắc cộng đồng.`, 'success');
      }
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleToggleLocal = (ruleId: string, currentlyEnabled: boolean) => {
    const next = setLocalRuleDisabled(ruleId, currentlyEnabled);
    setDisabledIds(next);
  };

  const handleOpenComposer = () => {
    setExpanded(true);
    setComposerOpen(true);
    setAnalyzeError('');
  };

  const handleCloseComposer = () => {
    if (isAnalyzing || isSavingRule) return;
    setComposerOpen(false);
    setDraftRule(null);
    setAnalyzeError('');
  };

  const handleAnalyzePrompt = async () => {
    if (isAnalyzing) return;
    const clean = promptInput.trim();
    if (clean.length < 4) {
      setAnalyzeError('Hãy mô tả cụ thể quy tắc bạn muốn áp dụng (ít nhất 4 ký tự).');
      return;
    }

    setIsAnalyzing(true);
    setAnalyzeError('');
    try {
      const draft = await interpretCustomCommunityRule(clean, {
        categories: validCategories,
      });
      setDraftRule(draft);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Chưa thể phân tích quy tắc. Vui lòng thử lại.';
      setAnalyzeError(message);
    } finally {
      setIsAnalyzing(false);
    }
  };

  const resolvedPreviewDraft = useMemo(() => {
    if (!draftRule) return null;
    return buildSafeCustomConsensusRuleDraft(draftRule);
  }, [draftRule]);

  const handleSaveCustomRule = async () => {
    if (!draftRule || isSavingRule) return;
    const cleanTitle = draftRule.title.trim();
    const cleanDesc = draftRule.description.trim();
    if (!cleanTitle || !cleanDesc) {
      setAnalyzeError('Tên quy tắc và chỉ dẫn cho AI không được để trống.');
      return;
    }

    setIsSavingRule(true);
    setAnalyzeError('');
    try {
      let sheetContext: { accessToken?: string; spreadsheetId?: string } | undefined;
      if (spreadsheetId) {
        try {
          const accessToken = await getAccessToken();
          if (accessToken) {
            sheetContext = { accessToken, spreadsheetId };
          }
        } catch {
          sheetContext = undefined;
        }
      }

      const result = await saveCustomCommunityRuleAndSync(draftRule, sheetContext);
      reloadLocal();
      setDraftRule(null);
      setPromptInput('');
      setComposerOpen(false);

      if (result.syncStatus === 'synced') {
        showToast('Đã lưu và chia sẻ quy tắc lên Quy tắc cộng đồng chung.', 'success');
      } else if (result.syncStatus === 'queued_unauthenticated') {
        showToast(
          'Đã áp dụng ngay trên máy. Quy tắc sẽ đẩy lên cộng đồng chung sau khi bạn đăng nhập Google.',
          'info',
        );
      } else {
        showToast(
          'Đã áp dụng ngay trên máy và xếp hàng đồng bộ lên cộng đồng chung khi có mạng.',
          'info',
        );
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Không thể lưu quy tắc. Vui lòng kiểm tra lại.';
      setAnalyzeError(message);
      showToast(message, 'error');
    } finally {
      setIsSavingRule(false);
    }
  };

  return (
    <div className="bg-surface rounded-xl border border-line overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full px-3 py-3 flex items-center justify-between gap-2 text-left active:bg-surface-muted cursor-pointer"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <BookOpen className="w-4 h-4 shrink-0 text-accent-2" />
          <div className="min-w-0">
            <div className="text-xs font-black text-ink leading-tight truncate">
              Quy tắc cộng đồng
            </div>
            <div className="text-[11px] font-medium text-ink-muted">
              {activeCount}/{rules.length} đang bật · Tự áp dụng cho hiệu chỉnh AI
            </div>
          </div>
        </div>
        {expanded ? (
          <ChevronUp className="w-4 h-4 shrink-0 text-ink-subtle" />
        ) : (
          <ChevronDown className="w-4 h-4 shrink-0 text-ink-subtle" />
        )}
      </button>

      {expanded && (
        <div className="border-t border-line px-3 py-3 space-y-3 bg-surface-muted/40">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-ink-muted leading-snug flex-1 min-w-[180px]">
              Hiệu chỉnh AI và dọn trùng lặp tự thực hiện theo các quy tắc đang bật.
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => (composerOpen ? handleCloseComposer() : handleOpenComposer())}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-accent-2 hover:bg-accent-2-hover text-white text-xs font-bold active:scale-95 transition whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{composerOpen ? 'Đóng' : 'Thêm quy tắc'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                disabled={isRefreshing}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-line bg-surface text-xs font-bold text-ink-muted active:bg-surface-muted disabled:opacity-60 whitespace-nowrap cursor-pointer"
              >
                {isRefreshing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5" />
                )}
                <span>Làm mới</span>
              </button>
            </div>
          </div>

          {composerOpen && (
            <div className="rounded-xl border border-line bg-surface p-3 space-y-3">
              {!draftRule ? (
                <>
                  <div className="space-y-1">
                    <label
                      htmlFor="custom-community-rule-prompt"
                      className="block text-xs font-black text-ink"
                    >
                      Mô tả quy tắc bằng tiếng Việt
                    </label>
                    <p className="text-[11px] text-ink-muted leading-snug">
                      Viết yêu cầu hiệu chỉnh bạn muốn, AI sẽ định nghĩa cấu trúc kèm ví dụ để bạn kiểm tra trước khi lưu lên cộng đồng chung.
                    </p>
                  </div>

                  <textarea
                    id="custom-community-rule-prompt"
                    rows={3}
                    value={promptInput}
                    onChange={(e) => {
                      setPromptInput(e.target.value);
                      if (analyzeError) setAnalyzeError('');
                    }}
                    placeholder="Ví dụ: Không dịch tên tác giả nước ngoài sang âm Hán Việt, hoặc xóa nhãn [Bản đẹp] ở cuối tên sách..."
                    className="w-full rounded-xl border border-line bg-surface-muted/50 px-3 py-2 text-xs text-ink placeholder:text-ink-subtle focus:outline-none focus:border-accent-2 focus:bg-surface transition"
                  />

                  <div className="space-y-1.5">
                    <div className="text-[10.5px] font-bold text-ink-subtle">Gợi ý nhanh:</div>
                    <div className="flex flex-wrap gap-1.5">
                      {QUICK_RULE_TEMPLATES.map((tpl) => (
                        <button
                          key={tpl}
                          type="button"
                          onClick={() => {
                            setPromptInput(tpl);
                            setAnalyzeError('');
                          }}
                          className="text-left text-[11px] font-medium text-ink-muted bg-surface-muted hover:opacity-90 px-2.5 py-1.5 rounded-lg transition cursor-pointer"
                        >
                          {tpl}
                        </button>
                      ))}
                    </div>
                  </div>

                  {analyzeError && (
                    <div className="rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-500/30 px-2.5 py-2 text-[11px] font-medium text-rose-700 dark:text-rose-300">
                      {analyzeError}
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={handleCloseComposer}
                      disabled={isAnalyzing}
                      className="min-h-[44px] px-3.5 rounded-xl border border-line text-xs font-bold text-ink-muted active:bg-surface-muted whitespace-nowrap cursor-pointer"
                    >
                      Hủy
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleAnalyzePrompt()}
                      disabled={isAnalyzing || !promptInput.trim()}
                      className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 rounded-xl bg-accent-2 hover:bg-accent-2-hover disabled:opacity-50 text-white text-xs font-bold active:scale-95 transition whitespace-nowrap cursor-pointer"
                    >
                      {isAnalyzing ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Sparkles className="w-4 h-4" />
                      )}
                      <span>{isAnalyzing ? 'Đang phân tích...' : 'AI phân tích quy tắc'}</span>
                    </button>
                  </div>
                </>
              ) : (
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-black text-ink">
                      Xem trước &amp; duyệt quy tắc
                    </span>
                    <span className="text-[11px] font-semibold text-accent-2">
                      {resolvedPreviewDraft?.executionMode === 'hybrid'
                        ? 'Tự động nhanh + AI'
                        : 'Chỉ dẫn AI'}
                    </span>
                  </div>

                  <div className="space-y-2.5">
                    <div>
                      <label
                        htmlFor="draft-rule-title"
                        className="block text-[11px] font-bold text-ink-muted mb-1"
                      >
                        Tên quy tắc
                      </label>
                      <input
                        id="draft-rule-title"
                        type="text"
                        value={draftRule.title}
                        onChange={(e) =>
                          setDraftRule((prev) => (prev ? { ...prev, title: e.target.value } : prev))
                        }
                        className="w-full min-h-[40px] rounded-xl border border-line bg-surface-muted/40 px-3 py-1.5 text-xs font-semibold text-ink focus:outline-none focus:border-accent-2"
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <label
                          htmlFor="draft-rule-target"
                          className="block text-[11px] font-bold text-ink-muted mb-1"
                        >
                          Áp dụng cho
                        </label>
                        <select
                          id="draft-rule-target"
                          value={draftRule.targetField}
                          onChange={(e) =>
                            setDraftRule((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    targetField: e.target.value as ConsensusRule['targetField'],
                                  }
                                : prev,
                            )
                          }
                          className="w-full min-h-[40px] rounded-xl border border-line bg-surface px-2.5 py-1.5 text-xs font-semibold text-ink focus:outline-none focus:border-accent-2"
                        >
                          {TARGET_FIELD_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      {(draftRule.action === 'REPLACE' || draftRule.action === 'SET_CATEGORY') && (
                        <div>
                          <label
                            htmlFor="draft-rule-value"
                            className="block text-[11px] font-bold text-ink-muted mb-1"
                          >
                            {draftRule.action === 'SET_CATEGORY'
                              ? 'Thể loại đích'
                              : 'Chuỗi thay thế'}
                          </label>
                          {draftRule.action === 'SET_CATEGORY' ? (
                            <select
                              id="draft-rule-value"
                              value={draftRule.value || ''}
                              onChange={(e) =>
                                setDraftRule((prev) =>
                                  prev ? { ...prev, value: e.target.value } : prev,
                                )
                              }
                              className="w-full min-h-[40px] rounded-xl border border-line bg-surface px-2.5 py-1.5 text-xs font-semibold text-ink focus:outline-none focus:border-accent-2"
                            >
                              {!draftRule.value && <option value="">-- Chọn thể loại --</option>}
                              {validCategories.map((cat) => (
                                <option key={cat} value={cat}>
                                  {cat}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              id="draft-rule-value"
                              type="text"
                              value={draftRule.value || ''}
                              onChange={(e) =>
                                setDraftRule((prev) =>
                                  prev ? { ...prev, value: e.target.value } : prev,
                                )
                              }
                              className="w-full min-h-[40px] rounded-xl border border-line bg-surface-muted/40 px-3 py-1.5 text-xs text-ink focus:outline-none focus:border-accent-2"
                            />
                          )}
                        </div>
                      )}
                    </div>

                    <div>
                      <label
                        htmlFor="draft-rule-desc"
                        className="block text-[11px] font-bold text-ink-muted mb-1"
                      >
                        Chỉ dẫn nạp cho AI
                      </label>
                      <textarea
                        id="draft-rule-desc"
                        rows={2}
                        value={draftRule.description}
                        onChange={(e) =>
                          setDraftRule((prev) =>
                            prev ? { ...prev, description: e.target.value } : prev,
                          )
                        }
                        className="w-full rounded-xl border border-line bg-surface-muted/40 px-3 py-2 text-xs text-ink focus:outline-none focus:border-accent-2"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="draft-rule-example"
                        className="block text-[11px] font-bold text-ink-muted mb-1"
                      >
                        Ví dụ minh họa (Trước → Sau)
                      </label>
                      <input
                        id="draft-rule-example"
                        type="text"
                        value={draftRule.example || ''}
                        onChange={(e) =>
                          setDraftRule((prev) =>
                            prev ? { ...prev, example: e.target.value } : prev,
                          )
                        }
                        placeholder="Ví dụ: Dế Mèn [Bản đẹp] → Dế Mèn"
                        className="w-full min-h-[40px] rounded-xl border border-line bg-surface-muted/40 px-3 py-1.5 text-xs text-ink-muted focus:outline-none focus:border-accent-2"
                      />
                    </div>
                  </div>

                  {analyzeError && (
                    <div className="rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-500/30 px-2.5 py-2 text-[11px] font-medium text-rose-700 dark:text-rose-300">
                      {analyzeError}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setDraftRule(null);
                        setAnalyzeError('');
                      }}
                      disabled={isSavingRule}
                      className="min-h-[44px] inline-flex items-center gap-1 px-3 rounded-xl border border-line text-xs font-bold text-ink-muted active:bg-surface-muted whitespace-nowrap cursor-pointer"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                      <span>Sửa mô tả</span>
                    </button>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleCloseComposer}
                        disabled={isSavingRule}
                        className="min-h-[44px] px-3 rounded-xl border border-line text-xs font-bold text-ink-muted active:bg-surface-muted whitespace-nowrap cursor-pointer"
                      >
                        Hủy
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSaveCustomRule()}
                        disabled={isSavingRule}
                        className="min-h-[44px] inline-flex items-center gap-1.5 px-4 rounded-xl bg-accent-2 hover:bg-accent-2-hover disabled:opacity-50 text-white text-xs font-bold active:scale-95 transition whitespace-nowrap cursor-pointer"
                      >
                        {isSavingRule ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Check className="w-4 h-4" />
                        )}
                        <span>{isSavingRule ? 'Đang lưu...' : 'Lưu & Chia sẻ cộng đồng'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="space-y-3 max-h-72 overflow-y-auto pr-0.5">
            {GROUP_META.map((group) => {
              const items = groupedRules.get(group.key) || [];
              if (items.length === 0) return null;
              return (
                <div key={group.key} className="space-y-1">
                  <div className="text-[10.5px] font-black uppercase tracking-wider text-ink-subtle px-0.5">
                    {group.label} ({items.length})
                  </div>
                  <div className="rounded-xl border border-line bg-surface divide-y divide-line">
                    {items.map((rule) => {
                      const cloudDisabled = rule.enabled === false;
                      const localDisabled = disabledSet.has(rule.id);
                      const isEffective = !cloudDisabled && !localDisabled;
                      const metaParts = [
                        rule.source === 'COMMUNITY' ? 'Cộng đồng' : 'Tự học',
                        getRuleExecutionSummary(rule),
                        cloudDisabled ? 'Đã tắt chung' : null,
                      ].filter(Boolean);

                      return (
                        <div
                          key={rule.id}
                          className="px-3 py-2.5 flex items-center justify-between gap-2.5"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div
                              className={`text-xs font-bold leading-snug ${
                                isEffective ? 'text-ink' : 'text-ink-subtle line-through'
                              }`}
                            >
                              {rule.title}
                            </div>
                            <div className="text-[11px] font-medium text-ink-muted">
                              {metaParts.join(' · ')}
                            </div>
                            {rule.example && (
                              <div className="text-[11px] text-ink-subtle truncate">
                                {rule.example}
                              </div>
                            )}
                          </div>
                          {!cloudDisabled && (
                            <button
                              type="button"
                              onClick={() => handleToggleLocal(rule.id, isEffective)}
                              aria-label={
                                isEffective
                                  ? `Tắt quy tắc ${rule.title}`
                                  : `Bật quy tắc ${rule.title}`
                              }
                              className={`shrink-0 min-h-[36px] min-w-[52px] px-3 rounded-xl text-xs font-bold transition whitespace-nowrap cursor-pointer ${
                                isEffective
                                  ? 'bg-accent-2-soft text-accent-2 border border-accent-2/35'
                                  : 'bg-surface-muted text-ink-muted border border-line'
                              }`}
                            >
                              {isEffective ? 'Bật' : 'Tắt'}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
