import Dexie from 'dexie';
import { AI_PROVIDERS } from '../aiModels';
import { secretStore, type SecretKey, type SecretStore } from '../secretStore';

type AiKey = Extract<SecretKey, `ai.${string}`>;
export type AiStore = Pick<SecretStore, 'get' | 'set' | 'remove'>;
const keys: AiKey[] = [
  'ai.apiKey', 'ai.activeCredential', 'ai.provider.custom',
  ...AI_PROVIDERS.map(p => `ai.provider.${p.id}` as const),
];
type Values = Partial<Record<AiKey, string>>;
interface Vault {
  id: 'ai';
  epoch: string;
  sealed?: { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; cipher: ArrayBuffer };
}

// Separate from GleamDB and its backups. The browser can use the non-exportable
// key, so this is only suitable for a trusted, private browser profile.
const storage = new Dexie('GleamAiVault');
storage.version(1).stores({ vault: 'id' });
const vault = storage.table<Vault, string>('vault');
const sessionEpoch = 'gleam-ai-session-generation';
export function canRememberAi(): boolean {
  return secretStore.kind === 'session' && typeof window !== 'undefined' && window.isSecureContext === true
    && ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)
    && !!window.navigator.locks && !!globalThis.crypto?.subtle && typeof indexedDB !== 'undefined';
}
export async function isAiRemembered(): Promise<boolean> {
  return canRememberAi() && !!(await vault.get('ai'))?.sealed;
}

// Serialize the entire profile operation across tabs. Never hold the lock over a network call.
async function locked<T>(operation: (row: Vault | undefined) => Promise<T>): Promise<T> {
  return await window.navigator.locks.request('gleam-ai-config', async () => operation(await vault.get('ai')));
}

async function clearSession(epoch: string): Promise<void> {
  await Promise.all(keys.map(k => secretStore.remove(k)));
  window.sessionStorage.setItem(sessionEpoch, epoch);
}
async function syncSession(row?: Vault): Promise<void> {
  // A tab left open before "forget" must not restore its old session keys.
  if (row && window.sessionStorage.getItem(sessionEpoch) !== row.epoch) await clearSession(row.epoch);
}

async function save(values: Values, epoch: string, existing?: CryptoKey): Promise<void> {
  const key = existing ?? await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = new TextEncoder().encode(JSON.stringify(values));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  await vault.put({ id: 'ai', epoch, sealed: { key, iv, cipher } });
}

export async function changeBrowserRetention(enabled: boolean): Promise<void> {
  if (!canRememberAi()) throw new Error('当前浏览器不支持保存 AI 配置');
  try {
    await locked(async row => {
      const epoch = crypto.randomUUID();
      if (!enabled) {
        // Forget even if a previous encryption key or ciphertext is unreadable.
        await vault.put({ id: 'ai', epoch });
      } else {
        if (row?.sealed) return;
        await syncSession(row);
        const values: Values = {};
        for (const k of keys) {
          const value = await secretStore.get(k);
          if (value) values[k] = value;
        }
        await save(values, epoch);
      }
      await clearSession(epoch);
    });
  } catch { throw new Error('无法更改 AI 配置保存方式，请检查浏览器的站点存储设置'); }
}

export function withAiStore<T>(operation: (store: AiStore) => Promise<T>): Promise<T> {
  if (!canRememberAi()) return operation(secretStore);
  return locked(async row => {
    await syncSession(row);
    if (!row?.sealed) return operation(secretStore);
    const { key, iv, cipher } = row.sealed;
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    const values: Values = JSON.parse(new TextDecoder().decode(plain));
    let dirty = false;
    function checked(k: SecretKey): AiKey {
      if (!keys.includes(k as AiKey)) throw new Error('无效的 AI 配置项');
      return k as AiKey;
    }
    const result = await operation({
      async get(k) { return values[checked(k)] ?? null; },
      async set(k, v) { values[checked(k)] = v; dirty = true; },
      async remove(k) { delete values[checked(k)]; dirty = true; },
    });
    if (dirty) await save(values, row.epoch, key);
    return result;
  });
}
