import { beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const mocks = vi.hoisted(() => ({ native: false, register: vi.fn() }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => mocks.native } }));
vi.mock('virtual:pwa-register', () => ({ registerSW: mocks.register }));
import { registerWebPwa } from '../src/core/registerWebPwa';

beforeEach(() => { vi.clearAllMocks(); mocks.native = false; });
it('native hosts do not register a new PWA worker after the legacy boot cleanup', () => {
  mocks.native = true;
  registerWebPwa();
  expect(mocks.register).not.toHaveBeenCalled();
});
it('browser hosts keep virtual-module worker registration', () => {
  registerWebPwa();
  expect(mocks.register).toHaveBeenCalledExactlyOnceWith({ immediate: true });
});
it('the build disables unconditional registration while preserving browser autoUpdate', () => {
  const config = readFileSync('vite.config.ts', 'utf8');
  expect(config).toContain('injectRegister: false');
  expect(config).toContain('skipWaiting: true');
  expect(config).toContain('clientsClaim: true');
  expect(config).toContain("registerType: 'autoUpdate'");
  expect(readFileSync('src/main.ts', 'utf8')).toContain('registerWebPwa();');
});

it('defers vite:preloadError reload when an interactive sheet or unsaved draft is active', async () => {
  const { handleVitePreloadError } = await import('../src/core/registerWebPwa');
  const preventDefault = vi.fn();
  const reload = vi.fn();
  const notify = vi.fn();
  const storage = new Map<string, string>();
  const store = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
  };

  const offlineResult = handleVitePreloadError(
    { preventDefault },
    { isOnline: () => false, isBusy: () => false, reload, notify, storage: store, now: () => 100_000 },
  );
  expect(offlineResult).toBe('offline');
  expect(preventDefault).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();

  const busyResult = handleVitePreloadError(
    { preventDefault },
    { isOnline: () => true, isBusy: () => true, reload, notify, storage: store, now: () => 100_000 },
  );
  expect(busyResult).toBe('deferred');
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(reload).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledOnce();

  const idleResult = handleVitePreloadError(
    { preventDefault },
    { isOnline: () => true, isBusy: () => false, reload, notify, storage: store, now: () => 100_000 },
  );
  expect(idleResult).toBe('reloaded');
  expect(reload).toHaveBeenCalledOnce();

  const cooldownResult = handleVitePreloadError(
    { preventDefault },
    { isOnline: () => true, isBusy: () => false, reload, notify, storage: store, now: () => 105_000 },
  );
  expect(cooldownResult).toBe('cooldown');
  expect(reload).toHaveBeenCalledOnce();
});

