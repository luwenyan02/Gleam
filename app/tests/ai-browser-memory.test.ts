import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { secretStore } from '../src/core/secretStore';
import { setSetting } from '../src/core/repo/settingsRepo';
import {
  getActiveAiConfig, initializeAiProviderProfiles, setActiveAiKey, setRememberAi,
  switchAiProvider, testAndSaveAiProvider,
} from '../src/core/repo/aiProviderRepo';
import { canRememberAi, isAiRemembered } from '../src/core/repo/browserAiVault';

const first = 'fixture-browser-alpha';
const second = 'fixture-browser-beta';
const session = new Map<string, string>();
const inspect = new Dexie('GleamAiVault');
inspect.version(1).stores({ vault: 'id' });
const table = inspect.table('vault');

beforeEach(async () => {
  vi.stubGlobal('window', {
    isSecureContext: true, location: { hostname: 'localhost' },
    sessionStorage: { getItem: (k: string) => session.get(k), setItem: (k: string, v: string) => session.set(k, v) },
    navigator: { locks: { request: (_: string, op: () => Promise<unknown>) => op() } },
  });
  await db.delete(); await db.open(); await table.clear(); session.clear();
  await setSetting('ai.baseUrl', 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  await setSetting('ai.model', 'fixture-model');
  await initializeAiProviderProfiles();
  await setActiveAiKey(first);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await setRememberAi(false);
  vi.unstubAllGlobals();
});

it('defaults to the tab, then moves the active key and tested profiles only, with an opaque encryption key', async () => {
  expect(await isAiRemembered()).toBe(false);
  expect(await table.count()).toBe(0);
  await secretStore.set('cloud.webdav.password', 'fixture-cloud');
  await testAndSaveAiProvider(async () => {});
  await switchAiProvider('openai');
  await setActiveAiKey(second);
  await setRememberAi(true);
  expect(await isAiRemembered()).toBe(true);
  expect(await secretStore.get('ai.apiKey')).toBeNull();
  expect(await secretStore.get('ai.provider.dashscope')).toBeNull();
  expect(await secretStore.get('cloud.webdav.password')).toBe('fixture-cloud');
  const row = await table.get('ai');
  expect(row.sealed.key.extractable).toBe(false);
  expect(JSON.stringify(row)).not.toContain('fixture');
  session.clear();
  expect((await getActiveAiConfig()).apiKey).toBe(second);
  await switchAiProvider('dashscope');
  expect((await getActiveAiConfig()).apiKey).toBe(first);
  await setActiveAiKey(second);
  expect((await getActiveAiConfig()).apiKey).toBe(second);
  await setSetting('ai.baseUrl', 'https://unrelated.invalid');
  expect((await getActiveAiConfig()).apiKey).toBe('');
});

it('cannot resurrect a deleted key from a saved profile or stale tab after forgetting', async () => {
  await setRememberAi(true);
  await testAndSaveAiProvider(async () => {});
  await setActiveAiKey('');
  await switchAiProvider('openai'); await switchAiProvider('dashscope');
  expect((await getActiveAiConfig()).apiKey).toBe('');
  await setActiveAiKey(second);
  await setRememberAi(false);
  expect((await table.get('ai')).sealed).toBeUndefined();
  const destination = await getActiveAiConfig();
  session.clear();
  await secretStore.set('ai.apiKey', first);
  await secretStore.set('ai.activeCredential', JSON.stringify({ ...destination, apiKey: first }));
  expect((await getActiveAiConfig()).apiKey).toBe('');
  await setActiveAiKey(first);
  expect(await secretStore.get('ai.apiKey')).toBe(first);
});

it('leaves the session intact if enabling fails and allows erasing a broken vault without decrypting it', async () => {
  vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValueOnce(new Error('fixture error'));
  await expect(setRememberAi(true)).rejects.toThrow();
  expect(await isAiRemembered()).toBe(false);
  expect((await getActiveAiConfig()).apiKey).toBe(first);
  await setRememberAi(true);
  await table.update('ai', { 'sealed.cipher': new ArrayBuffer(8) });
  await expect(getActiveAiConfig()).rejects.toThrow();
  await setRememberAi(false);
  expect((await getActiveAiConfig()).apiKey).toBe('');
});

it('never enables browser retention outside the local preview', async () => {
  window.location.hostname = 'example.org';
  expect(canRememberAi()).toBe(false);
  await expect(setRememberAi(true)).rejects.toThrow();
  expect((await getActiveAiConfig()).apiKey).toBe(first);
  expect(await table.count()).toBe(0);
  window.location.hostname = 'localhost';
});
