/**
 * 拾光 · 云备份与邮箱凭据目标绑定
 * 将云端密码/密钥与目标服务器地址/账号绑定存储在 SecretStore，
 * 避免服务器地址被篡改后将本机真实凭据发送到非预期主机。
 */
import { secretStore } from '../../core/secretStore';

const BOUND_TAG = 1;

function normalizeUrlBase(value: string): string {
  return value.trim().replace(/\/+$/, '').toLowerCase();
}

export function webdavSecretScope(cfg: { server: string; username: string }): string {
  const server = normalizeUrlBase(cfg.server);
  const username = cfg.username.trim();
  return server && username ? JSON.stringify(['webdav', server, username]) : '';
}

export function s3SecretScope(cfg: { endpoint: string; region: string; bucket: string }): string {
  const bucket = cfg.bucket.trim();
  if (!bucket) return '';
  return JSON.stringify(['s3', normalizeUrlBase(cfg.endpoint), cfg.region.trim().toLowerCase(), bucket]);
}

export function emailSecretScope(username: string): string {
  const normalized = username.trim().toLowerCase();
  return normalized ? JSON.stringify(['email', normalized]) : '';
}

function encodeBound(scope: string, value: string): string {
  return JSON.stringify({ __gleamCloudBound: BOUND_TAG, scope, value });
}

function decodeBound(raw: string | null, expectedScope: string): string | null {
  if (!raw || !expectedScope) return null;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { __gleamCloudBound?: unknown; scope?: unknown; value?: unknown };
      if (parsed && parsed.__gleamCloudBound === BOUND_TAG) {
        return parsed.scope === expectedScope && typeof parsed.value === 'string' && parsed.value
          ? parsed.value
          : null;
      }
    } catch {
      // 非绑定 JSON 则按旧版明文字符串兼容处理
    }
  }
  return raw;
}

export async function readWebdavPassword(cfg: { server: string; username: string }): Promise<string | null> {
  const scope = webdavSecretScope(cfg);
  if (!scope) return null;
  return decodeBound(await secretStore.get('cloud.webdav.password'), scope);
}

export async function saveWebdavPassword(cfg: { server: string; username: string }, password: string): Promise<void> {
  const scope = webdavSecretScope(cfg);
  if (!password || !scope) {
    await secretStore.remove('cloud.webdav.password');
    return;
  }
  await secretStore.set('cloud.webdav.password', encodeBound(scope, password));
}

export async function readS3Secrets(cfg: { endpoint: string; region: string; bucket: string }): Promise<{
  accessKey: string | null;
  secretKey: string | null;
}> {
  const scope = s3SecretScope(cfg);
  if (!scope) return { accessKey: null, secretKey: null };
  const [rawAk, rawSk] = await Promise.all([
    secretStore.get('cloud.s3.accessKey'),
    secretStore.get('cloud.s3.secretKey'),
  ]);
  return {
    accessKey: decodeBound(rawAk, scope),
    secretKey: decodeBound(rawSk, scope),
  };
}

export async function saveS3Secrets(
  cfg: { endpoint: string; region: string; bucket: string },
  accessKey: string,
  secretKey: string,
): Promise<void> {
  const scope = s3SecretScope(cfg);
  await Promise.all([
    accessKey && scope
      ? secretStore.set('cloud.s3.accessKey', encodeBound(scope, accessKey))
      : secretStore.remove('cloud.s3.accessKey'),
    secretKey && scope
      ? secretStore.set('cloud.s3.secretKey', encodeBound(scope, secretKey))
      : secretStore.remove('cloud.s3.secretKey'),
  ]);
}

export async function readEmailAuthCode(username: string): Promise<string | null> {
  const scope = emailSecretScope(username);
  if (!scope) return null;
  return decodeBound(await secretStore.get('cloud.email.authCode'), scope);
}

export async function saveEmailAuthCode(username: string, authCode: string): Promise<void> {
  const scope = emailSecretScope(username);
  if (!authCode || !scope) {
    await secretStore.remove('cloud.email.authCode');
    return;
  }
  await secretStore.set('cloud.email.authCode', encodeBound(scope, authCode));
}
