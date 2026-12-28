import { initDiagnosticLogger } from './utils/logger';
import { CURRENT_APP_VERSION } from './version';
initDiagnosticLogger(CURRENT_APP_VERSION);
import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { ToastProvider } from './context/ToastContext.tsx';
import { AppearanceProvider } from './context/AppearanceContext.tsx';
import './index.css';

const VITE_PRELOAD_RELOAD_KEY = 'khosach_vite_preload_reloaded';
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    try {
      if (!sessionStorage.getItem(VITE_PRELOAD_RELOAD_KEY)) {
        sessionStorage.setItem(VITE_PRELOAD_RELOAD_KEY, '1');
        event.preventDefault();
        window.location.reload();
      }
    } catch {
      // Ignore storage access errors in restricted iframes
    }
  });
  window.addEventListener('load', () => {
    try {
      sessionStorage.removeItem(VITE_PRELOAD_RELOAD_KEY);
    } catch {}
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppearanceProvider>
      <ErrorBoundary>
        <ToastProvider>
          <App />
        </ToastProvider>
      </ErrorBoundary>
    </AppearanceProvider>
  </StrictMode>,
);

