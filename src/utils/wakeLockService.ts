import { log } from './logger';
import { Capacitor } from '@capacitor/core';
import { ScreenAwake } from '@khosach/ebook-folder-picker';

let wakeLockSentinel: WakeLockSentinel | null = null;
let keepAliveAudioCtx: AudioContext | null = null;
let keepAliveOscillator: OscillatorNode | null = null;
let keepAliveRefCount = 0;
let visibilityListenerBound = false;
let activationPromise: Promise<void> | null = null;

async function ensureWakeLockAndAudioActive(): Promise<void> {
  if (activationPromise) return activationPromise;

  const activation = (async () => {
    if (keepAliveRefCount <= 0) return;

    if (Capacitor.getPlatform() === 'android') {
      try {
        await ScreenAwake.setEnabled({ enabled: true });
      } catch (error) {
        log.warn('[WakeLock] Native screen-awake flag is unavailable:', error);
      }
    }

    // 1. Screen WakeLock (trình duyệt & Android WebView)
    try {
      const nav =
        typeof navigator !== 'undefined'
          ? (navigator as Navigator & {
              wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinel> };
            })
          : null;
      if (nav?.wakeLock && !wakeLockSentinel) {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          const sentinel = await nav.wakeLock.request('screen');
          if (keepAliveRefCount <= 0) {
            await sentinel.release();
            return;
          }
          wakeLockSentinel = sentinel;
          sentinel.addEventListener?.('release', () => {
            if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
          });
        }
      }
    } catch (error) {
      log.warn('[WakeLock] Screen wake lock is unavailable:', error);
    }

    if (keepAliveRefCount <= 0) return;

    // 2. Keep WebView timers active on platforms without the Screen Wake Lock API.
    try {
      if (typeof window !== 'undefined') {
        if (!keepAliveAudioCtx) {
          const AudioCtx =
            window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
          if (AudioCtx) {
            const ctx = new AudioCtx();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            gain.gain.value = 0.00001;
            osc.frequency.value = 30;
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            keepAliveAudioCtx = ctx;
            keepAliveOscillator = osc;
          }
        }
        if (keepAliveAudioCtx?.state === 'suspended') {
          await keepAliveAudioCtx.resume();
        }
      }
    } catch (error) {
      log.warn('[WakeLock] Could not activate the WebView keep-alive audio:', error);
    }
  })();

  activationPromise = activation;
  try {
    await activation;
  } finally {
    if (activationPromise === activation) activationPromise = null;
  }
}

function bindVisibilityRefreshListener(): void {
  if (visibilityListenerBound || typeof document === 'undefined') return;
  visibilityListenerBound = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && keepAliveRefCount > 0) {
      void ensureWakeLockAndAudioActive();
    }
  });
}

export async function acquireBackgroundKeepAlive(): Promise<void> {
  bindVisibilityRefreshListener();
  keepAliveRefCount += 1;
  await ensureWakeLockAndAudioActive();
}

export async function refreshBackgroundKeepAlive(): Promise<void> {
  if (keepAliveRefCount <= 0) return;
  await ensureWakeLockAndAudioActive();
}

export async function releaseBackgroundKeepAlive(): Promise<void> {
  keepAliveRefCount = Math.max(0, keepAliveRefCount - 1);
  if (keepAliveRefCount > 0) {
    return;
  }

  const sentinel = wakeLockSentinel;
  const oscillator = keepAliveOscillator;
  const audioContext = keepAliveAudioCtx;
  wakeLockSentinel = null;
  keepAliveOscillator = null;
  keepAliveAudioCtx = null;

  if (Capacitor.getPlatform() === 'android') {
    try {
      await ScreenAwake.setEnabled({ enabled: false });
    } catch (error) {
      log.warn('[WakeLock] Could not release the native screen-awake flag:', error);
    }
  }

  if (sentinel) {
    try {
      await sentinel.release();
    } catch (error) {
      log.warn('[WakeLock] Could not release the screen wake lock:', error);
    }
  }
  if (oscillator) {
    try {
      oscillator.stop();
      oscillator.disconnect();
    } catch (error) {
      log.warn('[WakeLock] Could not stop keep-alive audio:', error);
    }
  }
  if (audioContext) {
    try {
      await audioContext.close();
    } catch (error) {
      log.warn('[WakeLock] Could not close keep-alive audio:', error);
    }
  }
}

export function getActiveKeepAliveCount(): number {
  return keepAliveRefCount;
}
