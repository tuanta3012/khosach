import React, { useState, useEffect } from 'react';
import { CURRENT_APP_VERSION } from '../version';
import { useAppearance } from '../context/AppearanceContext';

export interface SplashScreenProps {
  onFinished: () => void;
  minDurationMs?: number;
}

export const SplashScreen: React.FC<SplashScreenProps> = ({
  onFinished,
  minDurationMs = 800,
}) => {
  const { isClassic } = useAppearance();
  const [isFadingOut, setIsFadingOut] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => {
      setIsFadingOut(true);
      const finishTimer = setTimeout(() => {
        onFinished();
      }, 200);
      return () => clearTimeout(finishTimer);
    }, minDurationMs);

    return () => clearTimeout(timer);
  }, [minDurationMs, onFinished]);

  if (isClassic) {
    return (
      <div
        className={`fixed inset-0 z-100 bg-[#0f172a] text-white flex flex-col items-center justify-center p-6 select-none transition-opacity duration-200 ${
          isFadingOut ? 'opacity-0 pointer-events-none' : 'opacity-100'
        }`}
      >
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center -z-10 overflow-hidden">
          <div className="w-[380px] h-[380px] bg-[#0284C7]/25 rounded-full blur-3xl animate-pulse" />
        </div>

        <div className="flex flex-col items-center justify-center text-center space-y-5 animate-in zoom-in-95 duration-300">
          <div className="w-28 h-28 sm:w-32 sm:h-32 rounded-3xl overflow-hidden shadow-[0_0_50px_rgba(2,132,199,0.35)] border border-sky-300/40 bg-white p-1">
            <img src="/stk_app_icon.png" alt="Kho Sách" className="w-full h-full object-cover rounded-2xl block" />
          </div>

          <div className="space-y-1.5">
            <h1 className="text-3xl font-black tracking-tight text-white">
              Kho sách
            </h1>
            <p className="text-xs text-sky-200/80 font-medium tracking-wide">
              Quản lý & Hiệu chỉnh thư viện cá nhân
            </p>
          </div>

          <div className="pt-6 flex flex-col items-center space-y-2">
            <div className="w-36 h-1.5 bg-slate-800 rounded-full overflow-hidden shadow-inner">
              <div className="h-full bg-gradient-to-r from-sky-400 to-emerald-400 rounded-full" style={{ width: '100%' }} />
            </div>
            <span className="text-[10px] text-slate-400 tracking-wider font-semibold">
              v{CURRENT_APP_VERSION}
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`fixed inset-0 z-100 bg-canvas text-ink flex flex-col items-center justify-center p-6 select-none transition-opacity duration-200 ${
        isFadingOut ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
    >
      <div className="flex flex-col items-center justify-center text-center space-y-5 animate-in zoom-in-95 duration-300">
        <div className="w-28 h-28 sm:w-32 sm:h-32 rounded-3xl overflow-hidden shadow-xl ring-1 ring-line bg-surface p-1">
          <img src="/stk_app_icon.png" alt="Kho Sách" className="w-full h-full object-cover rounded-2xl block" />
        </div>

        <div className="space-y-1.5">
          <h1 className="font-editorial text-3xl font-semibold tracking-tight text-ink">
            Kho sách
          </h1>
          <p className="text-xs text-ink-muted font-medium">
            Thư viện & đọc sách gia đình
          </p>
        </div>

        <div className="pt-6 flex flex-col items-center space-y-2.5">
          <div className="w-32 h-1 bg-surface-muted rounded-full overflow-hidden">
            <div className="h-full bg-accent rounded-full w-2/3 animate-pulse" />
          </div>
          <span className="text-[11px] text-ink-subtle font-medium tabular-nums">
            v{CURRENT_APP_VERSION}
          </span>
        </div>
      </div>
    </div>
  );
};
