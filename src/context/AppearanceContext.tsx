import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { StatusBar, Style } from '@capacitor/status-bar';
import { ScreenAwake } from '@khosach/ebook-folder-picker';
import {
  getChromeThemeColor,
  getSystemBarAppearance,
  loadAppearancePreferences,
  resolveEffectiveTheme,
  saveThemeMode,
  saveUiStyle,
  type ResolvedTheme,
  type ThemeMode,
  type UiStyle,
} from '../utils/appearancePreferences';

interface AppearanceContextValue {
  uiStyle: UiStyle;
  themeMode: ThemeMode;
  resolvedTheme: ResolvedTheme;
  isClassic: boolean;
  isDark: boolean;
  setUiStyle: (next: UiStyle) => void;
  setThemeMode: (next: ThemeMode) => void;
}

const AppearanceContext = createContext<AppearanceContextValue | null>(null);

function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export async function syncNativeSystemBars(
  uiStyle: UiStyle,
  resolvedTheme: ResolvedTheme,
): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  const bars = getSystemBarAppearance(uiStyle, resolvedTheme);

  if (Capacitor.getPlatform() === 'android') {
    const pluginWithBars = ScreenAwake as unknown as {
      setSystemBars?: (options: {
        statusBarColor?: string;
        navigationBarColor?: string;
        lightStatusBars?: boolean;
        lightNavigationBars?: boolean;
      }) => Promise<void>;
    };
    if (typeof pluginWithBars.setSystemBars === 'function') {
      await pluginWithBars.setSystemBars(bars).catch(() => undefined);
    }
  }

  await StatusBar.setBackgroundColor({ color: bars.statusBarColor }).catch(() => undefined);
  await StatusBar.setStyle({ style: bars.lightStatusBars ? Style.Light : Style.Dark }).catch(() => undefined);
}

export async function syncCurrentNativeSystemBars(): Promise<void> {
  const prefs = loadAppearancePreferences();
  const resolved = resolveEffectiveTheme(prefs.uiStyle, prefs.themeMode, getSystemPrefersDark());
  await syncNativeSystemBars(prefs.uiStyle, resolved);
}

function applyDocumentAppearance(uiStyle: UiStyle, resolvedTheme: ResolvedTheme) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.ui = uiStyle;
  root.classList.toggle('dark', resolvedTheme === 'dark');

  const metaColor = getChromeThemeColor(uiStyle, resolvedTheme);
  let metaTag = document.querySelector('meta[name="theme-color"]');
  if (!metaTag) {
    metaTag = document.createElement('meta');
    metaTag.setAttribute('name', 'theme-color');
    document.head.appendChild(metaTag);
  }
  metaTag.setAttribute('content', metaColor);

  void syncNativeSystemBars(uiStyle, resolvedTheme);
}

export const AppearanceProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [prefs, setPrefs] = useState(() => loadAppearancePreferences());
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() => getSystemPrefersDark());

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (event: MediaQueryListEvent) => {
      setSystemPrefersDark(event.matches);
    };
    setSystemPrefersDark(media.matches);
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', handleChange);
      return () => media.removeEventListener('change', handleChange);
    }
    media.addListener(handleChange);
    return () => media.removeListener(handleChange);
  }, []);

  const resolvedTheme = useMemo(
    () => resolveEffectiveTheme(prefs.uiStyle, prefs.themeMode, systemPrefersDark),
    [prefs.uiStyle, prefs.themeMode, systemPrefersDark],
  );

  useEffect(() => {
    applyDocumentAppearance(prefs.uiStyle, resolvedTheme);
  }, [prefs.uiStyle, resolvedTheme]);

  const setUiStyle = useCallback((next: UiStyle) => {
    saveUiStyle(next);
    setPrefs((prev) => (prev.uiStyle === next ? prev : { ...prev, uiStyle: next }));
  }, []);

  const setThemeMode = useCallback((next: ThemeMode) => {
    saveThemeMode(next);
    setPrefs((prev) => (prev.themeMode === next ? prev : { ...prev, themeMode: next }));
  }, []);

  const value = useMemo<AppearanceContextValue>(
    () => ({
      uiStyle: prefs.uiStyle,
      themeMode: prefs.themeMode,
      resolvedTheme,
      isClassic: prefs.uiStyle === 'classic',
      isDark: resolvedTheme === 'dark',
      setUiStyle,
      setThemeMode,
    }),
    [prefs.uiStyle, prefs.themeMode, resolvedTheme, setUiStyle, setThemeMode],
  );

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
};

export function useAppearance(): AppearanceContextValue {
  const ctx = useContext(AppearanceContext);
  if (!ctx) {
    throw new Error('useAppearance must be used inside AppearanceProvider');
  }
  return ctx;
}
