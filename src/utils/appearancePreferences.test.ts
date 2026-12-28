import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_THEME_MODE,
  DEFAULT_UI_STYLE,
  THEME_MODE_STORAGE_KEY,
  UI_STYLE_STORAGE_KEY,
  getChromeThemeColor,
  getSystemBarAppearance,
  loadAppearancePreferences,
  normalizeThemeMode,
  normalizeUiStyle,
  resolveEffectiveTheme,
  saveThemeMode,
  saveUiStyle,
} from './appearancePreferences.ts';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return data.has(key) ? (data.get(key) ?? null) : null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    dump() {
      return Object.fromEntries(data.entries());
    },
  };
}

test('normalizeUiStyle and normalizeThemeMode return defaults for invalid inputs', () => {
  assert.equal(normalizeUiStyle('warm'), 'warm');
  assert.equal(normalizeUiStyle('classic'), 'classic');
  assert.equal(normalizeUiStyle('unknown'), DEFAULT_UI_STYLE);
  assert.equal(normalizeUiStyle(null), DEFAULT_UI_STYLE);
  assert.equal(normalizeUiStyle(123), DEFAULT_UI_STYLE);

  assert.equal(normalizeThemeMode('system'), 'system');
  assert.equal(normalizeThemeMode('light'), 'light');
  assert.equal(normalizeThemeMode('dark'), 'dark');
  assert.equal(normalizeThemeMode('sepia'), DEFAULT_THEME_MODE);
  assert.equal(normalizeThemeMode(undefined), DEFAULT_THEME_MODE);
});

test('loadAppearancePreferences, saveUiStyle, and saveThemeMode persist and recover safely', () => {
  assert.deepEqual(loadAppearancePreferences(null), {
    uiStyle: DEFAULT_UI_STYLE,
    themeMode: DEFAULT_THEME_MODE,
  });

  const storage = createMemoryStorage();
  assert.deepEqual(loadAppearancePreferences(storage), {
    uiStyle: 'warm',
    themeMode: 'system',
  });

  saveUiStyle('classic', storage);
  saveThemeMode('dark', storage);
  assert.deepEqual(storage.dump(), {
    [UI_STYLE_STORAGE_KEY]: 'classic',
    [THEME_MODE_STORAGE_KEY]: 'dark',
  });
  assert.deepEqual(loadAppearancePreferences(storage), {
    uiStyle: 'classic',
    themeMode: 'dark',
  });

  // Invalid values stored directly fall back to defaults
  const corruptStorage = createMemoryStorage({
    [UI_STYLE_STORAGE_KEY]: 'neon',
    [THEME_MODE_STORAGE_KEY]: 'midnight',
  });
  assert.deepEqual(loadAppearancePreferences(corruptStorage), {
    uiStyle: DEFAULT_UI_STYLE,
    themeMode: DEFAULT_THEME_MODE,
  });

  // Throwing storage never crashes reads or writes
  const throwingStorage = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('quota');
    },
  };
  assert.deepEqual(loadAppearancePreferences(throwingStorage), {
    uiStyle: DEFAULT_UI_STYLE,
    themeMode: DEFAULT_THEME_MODE,
  });
  assert.doesNotThrow(() => saveUiStyle('classic', throwingStorage));
  assert.doesNotThrow(() => saveThemeMode('dark', throwingStorage));
});

test('resolveEffectiveTheme forces light in classic mode and tracks OS preference in system mode', () => {
  assert.equal(resolveEffectiveTheme('classic', 'dark', true), 'light');
  assert.equal(resolveEffectiveTheme('classic', 'system', true), 'light');
  assert.equal(resolveEffectiveTheme('classic', 'light', false), 'light');

  assert.equal(resolveEffectiveTheme('warm', 'light', true), 'light');
  assert.equal(resolveEffectiveTheme('warm', 'dark', false), 'dark');
  assert.equal(resolveEffectiveTheme('warm', 'system', true), 'dark');
  assert.equal(resolveEffectiveTheme('warm', 'system', false), 'light');
});

test('getChromeThemeColor returns exact system bar colors for classic, warm light, and AMOLED dark', () => {
  assert.equal(getChromeThemeColor('classic', 'light'), '#0284C7');
  assert.equal(getChromeThemeColor('classic', 'dark'), '#0284C7');
  assert.equal(getChromeThemeColor('warm', 'light'), '#F6F2EA');
  assert.equal(getChromeThemeColor('warm', 'dark'), '#110F0D');
});

test('getSystemBarAppearance returns matched status and navigation bar colors and icon polarity', () => {
  assert.deepEqual(getSystemBarAppearance('classic', 'light'), {
    statusBarColor: '#0284C7',
    navigationBarColor: '#0284C7',
    lightStatusBars: false,
    lightNavigationBars: false,
  });
  assert.deepEqual(getSystemBarAppearance('classic', 'dark'), {
    statusBarColor: '#0284C7',
    navigationBarColor: '#0284C7',
    lightStatusBars: false,
    lightNavigationBars: false,
  });
  assert.deepEqual(getSystemBarAppearance('warm', 'light'), {
    statusBarColor: '#F6F2EA',
    navigationBarColor: '#F6F2EA',
    lightStatusBars: true,
    lightNavigationBars: true,
  });
  assert.deepEqual(getSystemBarAppearance('warm', 'dark'), {
    statusBarColor: '#110F0D',
    navigationBarColor: '#110F0D',
    lightStatusBars: false,
    lightNavigationBars: false,
  });
});
