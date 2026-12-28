import { lazy, type ComponentType } from 'react';

export function lazyWithRetry<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  _moduleKey: string,
) {
  return lazy(async () => {
    let lastError: unknown;
    for (const delay of [0, 350, 900]) {
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      try {
        return await factory();
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  });
}
