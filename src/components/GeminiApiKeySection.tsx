import React from 'react';
import { ChevronDown, ChevronUp, ExternalLink, Loader2 } from 'lucide-react';

interface GeminiApiKeySectionProps {
  apiKeys: string[];
  sharedGroupKeysCount: number;
  isExpanded: boolean;
  onToggleExpanded: () => void;
  shareKeys: boolean;
  onToggleShareKeys: () => void;
  newKeyInput: string;
  onNewKeyInputChange: (value: string) => void;
  draftKeyCount: number;
  keyTestSummary: string;
  isTestingKeyGroup: boolean;
  onAddKey: () => void | Promise<void>;
  onClearKeyGroup: () => void | Promise<void>;
}

export const GeminiApiKeySection: React.FC<GeminiApiKeySectionProps> = ({
  apiKeys,
  sharedGroupKeysCount,
  isExpanded,
  onToggleExpanded,
  shareKeys,
  onToggleShareKeys,
  newKeyInput,
  onNewKeyInputChange,
  draftKeyCount,
  keyTestSummary,
  isTestingKeyGroup,
  onAddKey,
  onClearKeyGroup,
}) => (
  <div className="bg-surface rounded-2xl border border-line p-3 transition-all duration-200">
    <div
      onClick={onToggleExpanded}
      className="flex items-center justify-between gap-2 cursor-pointer select-none min-h-[36px]"
    >
      <div className="space-y-0.5 min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-black text-ink leading-tight">
            Gemini API Key
          </span>
          {apiKeys.length > 0 || sharedGroupKeysCount > 0 ? (
            <span className="text-[10px] font-bold px-2 py-0.5 bg-accent-soft text-accent border border-accent/25 rounded-full">
              Đã kích hoạt
            </span>
          ) : (
            <span className="text-[10px] font-bold px-2 py-0.5 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200/70 dark:border-amber-500/30 rounded-full">
              Chưa cấu hình
            </span>
          )}
          {sharedGroupKeysCount > 0 && (
            <span className="text-[10px] font-semibold text-ink-muted">
              +{sharedGroupKeysCount} nhóm
            </span>
          )}
        </div>
      </div>

      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          className="p-1.5 rounded-lg hover:bg-surface-muted text-ink-subtle hover:text-ink transition"
          title={isExpanded ? 'Thu gọn' : 'Mở rộng'}
        >
          {isExpanded ? (
            <ChevronUp className="w-4 h-4 text-accent" />
          ) : (
            <ChevronDown className="w-4 h-4 text-ink-muted" />
          )}
        </button>
      </div>
    </div>

    {isExpanded && (
      <div className="space-y-2.5 pt-2 mt-1.5 border-t border-line">
        <div className="p-2 px-3 bg-accent-soft/60 border border-line rounded-xl flex items-center justify-between">
          <span className="text-xs font-bold text-ink">
            Chia sẻ key với nhóm
          </span>
          <button
            type="button"
            onClick={onToggleShareKeys}
            className={`w-10 h-5.5 flex items-center rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ${
              shareKeys ? 'bg-accent' : 'bg-line-strong'
            }`}
          >
            <div
              className={`bg-white w-4.5 h-4.5 rounded-full shadow-md transform transition-transform ${
                shareKeys ? 'translate-x-4.5' : 'translate-x-0'
              }`}
            />
          </button>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-end gap-2">
            <a
              href="https://aistudio.google.com/app/apikey"
              target="_blank"
              rel="noopener noreferrer"
              className="text-[10.5px] font-bold text-accent hover:underline flex items-center gap-0.5 shrink-0"
            >
              <span>Lấy Key</span>
              <ExternalLink className="w-2.5 h-2.5" />
            </a>
          </div>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void onAddKey();
            }}
            autoComplete="off"
            className="space-y-1.5"
          >
            <textarea
              name="gemini-api-key-group"
              id="gemini-api-key-group"
              autoComplete="new-password"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore="true"
              data-form-type="other"
              value={newKeyInput}
              onChange={(event) => onNewKeyInputChange(event.target.value)}
              placeholder={'Dán một hoặc nhiều API Key\nMỗi dòng một key hoặc phân cách bằng dấu phẩy'}
              rows={Math.min(6, Math.max(3, draftKeyCount))}
              className="w-full resize-y rounded-xl border border-line bg-surface-muted/60 px-3 py-2 font-mono text-xs font-medium text-ink transition focus:border-accent focus:bg-surface focus:outline-none focus:ring-2 focus:ring-accent/20"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] text-ink-subtle">
                {draftKeyCount ? `${draftKeyCount} key trong ô nhập` : 'Ô nhập đang trống'}
              </span>
              <div className="flex items-center gap-2">
                {apiKeys.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void onClearKeyGroup()}
                    disabled={isTestingKeyGroup}
                    className="rounded-lg border border-rose-200 dark:border-rose-500/30 px-2.5 py-1.5 text-[10px] font-bold text-rose-600 dark:text-rose-300 transition hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-50"
                  >
                    Xóa hết
                  </button>
                )}
                <button
                  type="submit"
                  disabled={!newKeyInput.trim() || isTestingKeyGroup}
                  className="flex min-w-16 items-center justify-center gap-1.5 rounded-xl bg-accent px-3.5 py-1.5 text-xs font-bold text-accent-ink transition hover:bg-accent-hover disabled:opacity-40 cursor-pointer"
                >
                  {isTestingKeyGroup && <Loader2 className="h-3 w-3 animate-spin" />}
                  {isTestingKeyGroup ? 'Đang test' : 'Thêm'}
                </button>
              </div>
            </div>
            {keyTestSummary && (
              <p
                role="status"
                className={`rounded-lg px-2.5 py-1.5 text-[10px] font-semibold ${
                  keyTestSummary.includes('key lỗi') || keyTestSummary.includes('Không thể')
                    ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300'
                    : 'bg-accent-2-soft text-accent-2'
                }`}
              >
                {keyTestSummary}
              </p>
            )}
          </form>
        </div>
      </div>
    )}
  </div>
);
