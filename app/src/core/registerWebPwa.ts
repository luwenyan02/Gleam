import { Capacitor } from '@capacitor/core';
import { registerSW } from 'virtual:pwa-register';

const PRELOAD_RELOAD_KEY = 'gleam:vite-preload-reload-at';
const PRELOAD_RELOAD_COOLDOWN_MS = 15_000;

/** The native boot gate removes legacy workers; never install another in a native host. */
export function registerWebPwa(): void {
  if (typeof window !== 'undefined') {
    window.addEventListener('vite:preloadError', (event) => {
      try {
        const now = Date.now();
        const prev = Number(sessionStorage.getItem(PRELOAD_RELOAD_KEY) ?? '0');
        if (Number.isFinite(prev) && now - prev < PRELOAD_RELOAD_COOLDOWN_MS) return;
        sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(now));
      } catch {
        // sessionStorage 不可用时仍执行一次兜底重载
      }
      event.preventDefault();
      window.location.reload();
    });
  }
  if (Capacitor.isNativePlatform()) return;
  registerSW({ immediate: true });
}
