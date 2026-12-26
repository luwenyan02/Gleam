import { Capacitor } from '@capacitor/core';
import { registerSW } from 'virtual:pwa-register';

const PRELOAD_RELOAD_KEY = 'gleam:vite-preload-reload-at';
const PRELOAD_RELOAD_COOLDOWN_MS = 15_000;

export interface PreloadErrorOptions {
  isOnline?: () => boolean;
  isBusy?: () => boolean;
  reload?: () => void;
  notify?: (message: string) => void;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  now?: () => number;
}

/** 检测是否存在正在编辑的抽屉、确认框或未提交文本输入，避免热更新强刷清空草稿。 */
export function hasActiveUiDraft(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('#sheet.open, #dialog-scrim.show, [data-overlay-active]')) return true;
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    if (!active.readOnly && !active.disabled && active.value.trim().length > 0) return true;
  }
  const chatInput = document.querySelector<HTMLTextAreaElement>('#sp-life-chat textarea');
  if (chatInput && chatInput.value.trim().length > 0) return true;
  return false;
}

export function handleVitePreloadError(
  event: { preventDefault(): void },
  options: PreloadErrorOptions = {},
): 'offline' | 'deferred' | 'reloaded' | 'cooldown' {
  const isOnline = options.isOnline ?? (() => typeof navigator === 'undefined' || navigator.onLine !== false);
  if (!isOnline()) {
    return 'offline';
  }
  const isBusy = options.isBusy ?? hasActiveUiDraft;
  const reload = options.reload ?? (() => window.location.reload());
  const notify = options.notify ?? ((message: string) => {
    void import('../features/shell/toast')
      .then((m) => m.showToast(message, { duration: 6000, actionText: '刷新', onAction: reload }))
      .catch(() => { /* toast 模块自身不可用时静默忽略 */ });
  });
  const now = options.now ?? (() => Date.now());

  if (isBusy()) {
    event.preventDefault();
    notify('应用已更新，保存当前内容后可刷新');
    return 'deferred';
  }

  let storage = options.storage;
  if (storage === undefined && typeof sessionStorage !== 'undefined') {
    storage = sessionStorage;
  }
  try {
    if (storage) {
      const ts = now();
      const prev = Number(storage.getItem(PRELOAD_RELOAD_KEY) ?? '0');
      if (Number.isFinite(prev) && prev > 0 && ts - prev < PRELOAD_RELOAD_COOLDOWN_MS) {
        return 'cooldown';
      }
      storage.setItem(PRELOAD_RELOAD_KEY, String(ts));
    }
  } catch {
    // sessionStorage 不可用时仍执行一次兜底重载
  }

  event.preventDefault();
  reload();
  return 'reloaded';
}

/** The native boot gate removes legacy workers; never install another in a native host. */
export function registerWebPwa(): void {
  if (typeof window !== 'undefined') {
    window.addEventListener('vite:preloadError', (event) => {
      handleVitePreloadError(event);
    });
  }
  if (Capacitor.isNativePlatform()) return;
  registerSW({ immediate: true });
}

