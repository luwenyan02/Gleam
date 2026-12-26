/**
 * 拾光 · 云备份与邮箱凭据目标绑定编码（纯函数，供 secretStore 与 cloudSecrets 共用）
 */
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

export function encodeBoundSecret(scope: string, value: string): string {
  return JSON.stringify({ __gleamCloudBound: BOUND_TAG, scope, value });
}

/** 仅接受带目标范围绑定的凭据；未绑定的旧明文一律拒绝，防止跨目标泄露。 */
export function decodeBoundSecret(raw: string | null, expectedScope: string): string | null {
  if (!raw || !expectedScope || !raw.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw) as { __gleamCloudBound?: unknown; scope?: unknown; value?: unknown };
    if (parsed && parsed.__gleamCloudBound === BOUND_TAG) {
      return parsed.scope === expectedScope && typeof parsed.value === 'string' && parsed.value
        ? parsed.value
        : null;
    }
  } catch {
    return null;
  }
  return null;
}
