import { log } from '../utils/logger';
import { useEffect } from 'react';
import {
  acquireBackgroundKeepAlive,
  releaseBackgroundKeepAlive,
} from '../utils/wakeLockService';

export function useKeepScreenAwake(active: boolean): void {
  useEffect(() => {
    if (!active) return;

    let released = false;
    let acquired = false;
    const acquisition = acquireBackgroundKeepAlive()
      .then(async () => {
        acquired = true;
        if (released) await releaseBackgroundKeepAlive();
      })
      .catch(async (error: unknown) => {
        log.error('[WakeLock] Could not keep the screen awake:', error);
        await releaseBackgroundKeepAlive();
      });

    return () => {
      released = true;
      if (acquired) void acquisition.then(() => releaseBackgroundKeepAlive());
    };
  }, [active]);
}
