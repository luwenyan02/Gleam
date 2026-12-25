/**
 * 拾光 · 云备份与邮箱凭据目标绑定
 * 将云端密码/密钥与目标服务器地址/账号绑定存储在 SecretStore，
 * 避免服务器地址被篡改后将本机真实凭据发送到非预期主机。
 */
import {
  decodeBoundSecret,
  emailSecretScope,
  encodeBoundSecret,
  s3SecretScope,
  webdavSecretScope,
} from '../../core/cloudSecretScope';
import { secretStore } from '../../core/secretStore';

export { emailSecretScope, s3SecretScope, webdavSecretScope };

export async function readWebdavPassword(cfg: { server: string; username: string }): Promise<string | null> {
  const scope = webdavSecretScope(cfg);
  if (!scope) return null;
  return decodeBoundSecret(await secretStore.get('cloud.webdav.password'), scope);
}

export async function saveWebdavPassword(cfg: { server: string; username: string }, password: string): Promise<void> {
  const scope = webdavSecretScope(cfg);
  if (!password || !scope) {
    await secretStore.remove('cloud.webdav.password');
    return;
  }
  await secretStore.set('cloud.webdav.password', encodeBoundSecret(scope, password));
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
    accessKey: decodeBoundSecret(rawAk, scope),
    secretKey: decodeBoundSecret(rawSk, scope),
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
      ? secretStore.set('cloud.s3.accessKey', encodeBoundSecret(scope, accessKey))
      : secretStore.remove('cloud.s3.accessKey'),
    secretKey && scope
      ? secretStore.set('cloud.s3.secretKey', encodeBoundSecret(scope, secretKey))
      : secretStore.remove('cloud.s3.secretKey'),
  ]);
}

export async function readEmailAuthCode(username: string): Promise<string | null> {
  const scope = emailSecretScope(username);
  if (!scope) return null;
  return decodeBoundSecret(await secretStore.get('cloud.email.authCode'), scope);
}

export async function saveEmailAuthCode(username: string, authCode: string): Promise<void> {
  const scope = emailSecretScope(username);
  if (!authCode || !scope) {
    await secretStore.remove('cloud.email.authCode');
    return;
  }
  await secretStore.set('cloud.email.authCode', encodeBoundSecret(scope, authCode));
}
