export type UiStyle = 'warm' | 'classic';
export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const UI_STYLE_STORAGE_KEY = 'khosach_ui_style_v1';
export const THEME_MODE_STORAGE_KEY = 'khosach_theme_mode_v1';

export interface AppearancePreferences {
  uiStyle: UiStyle;
  themeMode: ThemeMode;
}

export const DEFAULT_UI_STYLE: UiStyle = 'warm';
export const DEFAULT_THEME_MODE: ThemeMode = 'system';

export function normalizeUiStyle(raw: unknown): UiStyle {
  return raw === 'classic' ? 'classic' : 'warm';
}

export function normalizeThemeMode(raw: unknown): ThemeMode {
  if (raw === 'light' || raw === 'dark' || raw === 'system') {
    return raw;
  }
  return DEFAULT_THEME_MODE;
}

export function loadAppearancePreferences(
  storage: Pick<Storage, 'getItem'> | null | undefined =
    typeof localStorage !== 'undefined' ? localStorage : null,
): AppearancePreferences {
  if (!storage) {
    return { uiStyle: DEFAULT_UI_STYLE, themeMode: DEFAULT_THEME_MODE };
  }
  try {
    return {
      uiStyle: normalizeUiStyle(storage.getItem(UI_STYLE_STORAGE_KEY)),
      themeMode: normalizeThemeMode(storage.getItem(THEME_MODE_STORAGE_KEY)),
    };
  } catch {
    return { uiStyle: DEFAULT_UI_STYLE, themeMode: DEFAULT_THEME_MODE };
  }
}

export function saveUiStyle(
  uiStyle: UiStyle,
  storage: Pick<Storage, 'setItem'> | null | undefined =
    typeof localStorage !== 'undefined' ? localStorage : null,
): void {
  try {
    storage?.setItem(UI_STYLE_STORAGE_KEY, normalizeUiStyle(uiStyle));
  } catch {
    // Ignore storage quota/access errors
  }
}

export function saveThemeMode(
  themeMode: ThemeMode,
  storage: Pick<Storage, 'setItem'> | null | undefined =
    typeof localStorage !== 'undefined' ? localStorage : null,
): void {
  try {
    storage?.setItem(THEME_MODE_STORAGE_KEY, normalizeThemeMode(themeMode));
  } catch {
    // Ignore storage quota/access errors
  }
}

export function resolveEffectiveTheme(
  uiStyle: UiStyle,
  themeMode: ThemeMode,
  systemPrefersDark: boolean,
): ResolvedTheme {
  if (uiStyle === 'classic') {
    return 'light';
  }
  if (themeMode === 'system') {
    return systemPrefersDark ? 'dark' : 'light';
  }
  return themeMode;
}

export interface SystemBarAppearance {
  statusBarColor: string;
  navigationBarColor: string;
  lightStatusBars: boolean;
  lightNavigationBars: boolean;
}

export function getChromeThemeColor(
  uiStyle: UiStyle,
  resolvedTheme: ResolvedTheme,
): string {
  if (uiStyle === 'classic') {
    return '#0284C7';
  }
  return resolvedTheme === 'dark' ? '#110F0D' : '#F6F2EA';
}

export function getSystemBarAppearance(
  uiStyle: UiStyle,
  resolvedTheme: ResolvedTheme,
): SystemBarAppearance {
  if (uiStyle === 'classic') {
    return {
      statusBarColor: '#0284C7',
      navigationBarColor: '#0284C7',
      lightStatusBars: false,
      lightNavigationBars: false,
    };
  }
  if (resolvedTheme === 'dark') {
    return {
      statusBarColor: '#110F0D',
      navigationBarColor: '#110F0D',
      lightStatusBars: false,
      lightNavigationBars: false,
    };
  }
  return {
    statusBarColor: '#F6F2EA',
    navigationBarColor: '#F6F2EA',
    lightStatusBars: true,
    lightNavigationBars: true,
  };
}

