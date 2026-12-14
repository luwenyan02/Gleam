import type { McpService } from './extensionAssets';
import { secretStore, type SecretKey } from './secretStore';

export function normalizeMcpUrl(input: string): string {
  const raw = input.trim();
  const invalid = new Error('请填写 HTTPS 服务地址，不附带用户名、口令、查询参数或片段');
  if (!/^https:\/\/[^/]/i.test(raw) || /[?#\s\\\u0000-\u001f\u007f]/.test(raw)
    || raw.split('/')[2].includes('@') || raw.length>2048) throw invalid;
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid; }
  if (url.protocol!=='https:' || url.username || url.password || !url.hostname || url.href.length>2048) throw invalid;
  return url.href;
}

function slot(s: McpService): SecretKey {
  if (!s.credentialId || !/^[a-zA-Z0-9_-]{1,64}$/.test(s.credentialId)) throw new Error('请重新配置此服务的密钥');
  return `mcp.service.${s.credentialId}`;
}

function binding(s: McpService) {
  if (s.keyHeader !== undefined && !['X-API-Key','Api-Key'].includes(s.keyHeader)) throw new Error('认证方式无效');
  return JSON.stringify([s.id,normalizeMcpUrl(s.url),s.auth,s.keyHeader]);
}

export function checkedMcpKey(key:string) {
  const value=key.trim();
  if (!/^[\x21-\x7e]{1,4096}$/.test(value) || /[\r\n]/.test(key)) throw new Error('请填写有效的服务密钥');
  return value;
}

export async function saveMcpKey(s:McpService,key:string):Promise<void> {
  if (s.auth!=='bearer') throw new Error('此服务未启用密钥认证');
  const payload=JSON.stringify({bind:binding(s),key:checkedMcpKey(key)});
  await secretStore.set(slot(s),payload);
}

export async function readMcpKey(s:McpService):Promise<string | undefined> {
  if (s.auth!=='bearer' || !s.credentialId) return;
  const payload = await secretStore.get(slot(s));
  if (!payload) return;
  try {
    const saved=JSON.parse(payload);
    if (saved.bind===binding(s) && typeof saved.key==='string') return checkedMcpKey(saved.key);
  } catch { /* 损坏、替换或换机后的记录均视为未配置。 */ }
}

export async function hasMcpKey(s:McpService) { return Boolean(await readMcpKey(s)); }
export async function forgetMcpKey(s:McpService) {
  if (s.credentialId) await secretStore.remove(slot(s));
}
