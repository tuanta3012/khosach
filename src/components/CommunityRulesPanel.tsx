import { useCallback, useEffect, useMemo, useState, type FC } from 'react';
import { BookOpen, ChevronDown, ChevronUp, Loader2, RefreshCw } from 'lucide-react';
import type { ConsensusRule } from '../types';
import {
  CURATION_RULES_UPDATED_EVENT,
  getAllKnownRules,
  getDisabledLocalRuleIds,
  refreshCloudRulesNow,
  setLocalRuleDisabled,
} from '../services/curationLearningService';

interface CommunityRulesPanelProps {
  showToast: (message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

const GROUP_META = [
  { key: 'title', label: 'Sửa tên sách' },
  { key: 'author', label: 'Sửa tác giả' },
  { key: 'preserve', label: 'Bảo toàn / Không sửa' },
  { key: 'pair', label: 'Phân biệt & Gộp trùng' },
  { key: 'category', label: 'Thể loại' },
] as const;

function classifyRuleGroup(rule: ConsensusRule): (typeof GROUP_META)[number]['key'] {
  if (rule.action === 'PRESERVE' || rule.type === 'PRESERVE_PATTERN') return 'preserve';
  if (rule.targetField === 'pair') return 'pair';
  if (rule.targetField === 'author') return 'author';
  if (rule.targetField === 'category') return 'category';
  return 'title';
}

export const CommunityRulesPanel: FC<CommunityRulesPanelProps> = ({ showToast }) => {
  const [expanded, setExpanded] = useState(false);
  const [rules, setRules] = useState<ConsensusRule[]>(() => getAllKnownRules());
  const [disabledIds, setDisabledIds] = useState<string[]>(() => getDisabledLocalRuleIds());
  const [isRefreshing, setIsRefreshing] = useState(false);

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

  return (
    <div className="bg-white rounded-2xl border border-slate-200/80 shadow-3xs overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left active:bg-slate-50 cursor-pointer"
      >
        <div className="flex items-center gap-2 min-w-0">
          <BookOpen className="w-4 h-4 shrink-0 text-emerald-600" />
          <div className="min-w-0">
            <div className="text-xs font-black text-slate-900 leading-tight truncate">
              Quy tắc cộng đồng
            </div>
            <div className="text-[10.5px] font-medium text-slate-500">
              {activeCount}/{rules.length} đang bật · Áp dụng ngay không cần vote
            </div>
          </div>
        </div>
        {expanded ? (
          <ChevronUp className="w-4 h-4 shrink-0 text-slate-400" />
        ) : (
          <ChevronDown className="w-4 h-4 shrink-0 text-slate-400" />
        )}
      </button>

      {expanded && (
        <div className="border-t border-slate-100 px-3.5 py-2.5 space-y-2.5 bg-slate-50/40">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10.5px] text-slate-500 leading-snug">
              Hiệu chỉnh thủ công vẫn giữ bước duyệt. Hiệu chỉnh tự động và dọn trùng lặp tự thực hiện theo quy tắc.
            </span>
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={isRefreshing}
              className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-[11px] font-bold text-slate-700 active:bg-slate-100 disabled:opacity-60 cursor-pointer"
            >
              {isRefreshing ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <RefreshCw className="w-3 h-3" />
              )}
              <span>Làm mới</span>
            </button>
          </div>

          <div className="space-y-2 max-h-64 overflow-y-auto pr-0.5">
            {GROUP_META.map((group) => {
              const items = groupedRules.get(group.key) || [];
              if (items.length === 0) return null;
              return (
                <div key={group.key} className="space-y-1">
                  <div className="text-[10px] font-black uppercase tracking-wider text-slate-400 px-0.5">
                    {group.label} ({items.length})
                  </div>
                  {items.map((rule) => {
                    const cloudDisabled = rule.enabled === false;
                    const localDisabled = disabledSet.has(rule.id);
                    const isEffective = !cloudDisabled && !localDisabled;
                    return (
                      <div
                        key={rule.id}
                        className="rounded-xl border border-slate-200/80 bg-white px-2.5 py-2 flex items-start justify-between gap-2"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className={`text-[11px] font-bold leading-snug ${isEffective ? 'text-slate-800' : 'text-slate-400 line-through'}`}>
                              {rule.title}
                            </span>
                            <span className="text-[9.5px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                              {rule.source === 'COMMUNITY' ? 'Cộng đồng' : 'Tự học'}
                            </span>
                            {cloudDisabled && (
                              <span className="text-[9.5px] font-semibold px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                                Đã tắt chung
                              </span>
                            )}
                          </div>
                          {rule.example && (
                            <div className="text-[10px] text-slate-500 truncate">
                              {rule.example}
                            </div>
                          )}
                        </div>
                        {!cloudDisabled && (
                          <button
                            type="button"
                            onClick={() => handleToggleLocal(rule.id, isEffective)}
                            aria-label={isEffective ? `Tắt quy tắc ${rule.title}` : `Bật quy tắc ${rule.title}`}
                            className={`shrink-0 px-2 py-1 rounded-lg text-[10px] font-bold transition cursor-pointer ${
                              isEffective
                                ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                : 'bg-slate-100 text-slate-500 border border-slate-200'
                            }`}
                          >
                            {isEffective ? 'Bật' : 'Tắt'}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
