import { lazy, type ComponentType } from 'react';

export function lazyWithRetry<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  moduleKey: string
) {
  return lazy(async () => {
    const storageKey = `lazy_retry_reloaded_${moduleKey}`;
    try {
      const mod = await factory();
      try {
        sessionStorage.removeItem(storageKey);
      } catch {}
      return mod;
    } catch (firstErr) {
      for (const delay of [350, 900]) {
        await new Promise((r) => setTimeout(r, delay));
        try {
          const mod = await factory();
          try {
            sessionStorage.removeItem(storageKey);
          } catch {}
          return mod;
        } catch {}
      }

      try {
        if (!sessionStorage.getItem(storageKey)) {
          sessionStorage.setItem(storageKey, '1');
          window.location.reload();
          return new Promise<{ default: T }>(() => {});
        }
      } catch {}

      throw firstErr;
    }
  });
}
