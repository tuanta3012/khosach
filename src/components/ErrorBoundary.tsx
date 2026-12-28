import { log } from '../utils/logger';
import { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RefreshCw, Home } from 'lucide-react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = {
    hasError: false,
    error: null,
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    log.error('Uncaught error caught by ErrorBoundary:', error, errorInfo);
  }

  private handleReset = () => {
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith('lazy_retry_reloaded_')) {
          sessionStorage.removeItem(key);
        }
      }
    } catch {}
    this.setState({ hasError: false, error: null });
    window.location.reload();
  };

  override render() {
    if (this.state.hasError) {
      const rawMessage = this.state.error?.message || '';
      const isChunkLoadErr =
        rawMessage.includes('dynamically imported module') ||
        rawMessage.includes('Loading chunk') ||
        rawMessage.includes('ChunkLoadError');
      return (
        <div className="min-h-screen bg-canvas text-ink flex items-center justify-center p-4">
          <div className="bg-surface border border-line rounded-3xl max-w-md w-full p-6 text-center space-y-4 shadow-xl">
            <div className="w-12 h-12 bg-rose-500/15 text-rose-600 dark:text-rose-400 rounded-full flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-ink">Đã xảy ra lỗi không mong muốn</h2>
              <p className="text-xs text-ink-muted mt-1 leading-relaxed">
                {isChunkLoadErr
                  ? 'Ứng dụng vừa được cập nhật hoặc mạng tạm gián đoạn khi tải màn hình mới. Vui lòng bấm Tải lại trang.'
                  : rawMessage || 'Ứng dụng đã gặp sự cố tạm thời.'}
              </p>
            </div>
            <div className="flex items-center justify-center gap-3 pt-2">
              <button
                onClick={this.handleReset}
                className="min-h-[44px] px-4 py-2 bg-accent hover:bg-accent-hover text-accent-ink rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Tải lại trang</span>
              </button>
              <button
                onClick={() => {
                  this.setState({ hasError: false, error: null });
                  window.location.href = '/';
                }}
                className="min-h-[44px] px-4 py-2 bg-surface-muted hover:bg-line text-ink rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <Home className="w-4 h-4" />
                <span>Về trang chủ</span>
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
