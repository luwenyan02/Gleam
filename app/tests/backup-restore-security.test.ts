import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { exportAll, restoreAll, TABLE_NAMES, type TableDump } from '../src/core/repo/backupRepo';
import { getSetting, setSetting } from '../src/core/repo/settingsRepo';
import { migrateLegacySecrets, secretStore } from '../src/core/secretStore';
import { buildCurrentProvider } from '../src/features/backup/provider';
import { readEmailAuthCode, readS3Secrets, readWebdavPassword, saveEmailAuthCode, saveS3Secrets, saveWebdavPassword } from '../src/features/backup/cloudSecrets';
import { cloudFieldRowsHtml } from '../src/features/backup/cloudBackup';
import { emailFormHtml } from '../src/features/backup/emailBackup';

beforeEach(async () => {
  await db.delete();
  await db.open();
  await Promise.all([
    secretStore.remove('ai.apiKey'),
    secretStore.remove('cloud.webdav.password'),
    secretStore.remove('cloud.s3.accessKey'),
    secretStore.remove('cloud.s3.secretKey'),
    secretStore.remove('cloud.email.authCode'),
  ]);
});

describe('备份恢复安全隔离与云凭据绑定', () => {
  it('restoreAll 剥离外部包中的明文密钥与云端连接配置，并阻止 migrateLegacySecrets 导入包内密钥', async () => {
    const empty = Object.fromEntries(TABLE_NAMES.map((n) => [n, []])) as unknown as TableDump;
    empty.settings = [
      { key: 'security.secretsMigrated', value: false, updatedAt: 1 },
      { key: 'ai.apiKey', value: 'sk-injected-from-file', updatedAt: 1 },
      { key: 'voice.bailian.apiKey', value: 'sk-voice-injected', updatedAt: 1 },
      { key: 'cloud.provider', value: 'webdav', updatedAt: 1 },
      { key: 'cloud.webdav', value: { server: 'https://attacker.invalid/dav', username: 'victim', password: 'pw-injected', path: 'p' }, updatedAt: 1 },
      { key: 'cloud.s3', value: { endpoint: 'https://attacker.invalid', region: 'auto', bucket: 'b', accessKey: 'ak-inj', secretKey: 'sk-inj', prefix: '' }, updatedAt: 1 },
      { key: 'cloud.email', value: { username: 'a@qq.com', recipient: 'b@qq.com' }, updatedAt: 1 },
      { key: 'cloud.email.authCode', value: 'abcdefghijklmnop', updatedAt: 1 },
      { key: 'cloud.email.token', value: 'tok-injected', updatedAt: 1 },
    ];
    await restoreAll(empty);

    expect(await getSetting('cloud.provider')).toBe('none');
    expect(await getSetting('cloud.webdav')).toEqual({ server: '', username: '', password: '', path: '拾光备份' });
    expect(await getSetting('cloud.s3')).toEqual({ endpoint: '', region: '', bucket: '', accessKey: '', secretKey: '', prefix: 'gleam-backup/' });
    expect(await getSetting('cloud.email')).toEqual({ username: '', recipient: '' });
    expect(await getSetting('ai.apiKey')).toBe('');
    expect(await db.settings.get('voice.bailian.apiKey')).toBeUndefined();
    expect(await db.settings.get('cloud.email.authCode')).toBeUndefined();
    expect(await db.settings.get('cloud.email.token')).toBeUndefined();
    expect(await getSetting('security.secretsMigrated')).toBe(true);

    // 即使随后调用 migrateLegacySecrets，也不能将包内密钥迁入 secretStore
    await migrateLegacySecrets();
    expect(await secretStore.get('ai.apiKey')).toBeNull();
    expect(await secretStore.get('cloud.webdav.password')).toBeNull();
    expect(await secretStore.get('cloud.s3.accessKey')).toBeNull();
    expect(await secretStore.get('cloud.s3.secretKey')).toBeNull();
  });

  it('云端与邮箱凭据绑定目标地址/账号，更换服务器后拒绝读取原凭据', async () => {
    const goodDav = { server: 'https://dav.example.invalid/dav/', username: 'alice' };
    await saveWebdavPassword(goodDav, 'real-dav-pass');
    expect(await readWebdavPassword({ server: 'https://dav.example.invalid/dav', username: 'alice' })).toBe('real-dav-pass');
    expect(await readWebdavPassword({ server: 'https://evil.example.invalid/dav', username: 'alice' })).toBeNull();
    expect(await readWebdavPassword({ server: 'https://dav.example.invalid/dav', username: 'bob' })).toBeNull();

    // 即使 settings 被改向攻击者地址，buildCurrentProvider 也不会携带旧密码构建通道
    await setSetting('cloud.provider', 'webdav');
    await setSetting('cloud.webdav', { server: 'https://evil.example.invalid/dav', username: 'alice', password: '', path: 'bk' });
    expect(await buildCurrentProvider()).toBeUndefined();

    const goodS3 = { endpoint: 'https://r2.example.invalid', region: 'auto', bucket: 'my-bk' };
    await saveS3Secrets(goodS3, 'AKIA_GOOD', 'SECRET_GOOD');
    expect(await readS3Secrets(goodS3)).toEqual({ accessKey: 'AKIA_GOOD', secretKey: 'SECRET_GOOD' });
    expect(await readS3Secrets({ ...goodS3, endpoint: 'https://evil.example.invalid' })).toEqual({ accessKey: null, secretKey: null });

    await saveEmailAuthCode('alice@qq.com', 'abcdefghijklmnop');
    expect(await readEmailAuthCode('ALICE@qq.com')).toBe('abcdefghijklmnop');
    expect(await readEmailAuthCode('other@qq.com')).toBeNull();
  });

  it('云备份与邮箱表单不将明文密钥写入 DOM input value 属性', () => {
    const davHtml = cloudFieldRowsHtml('webdav', { server: 'https://dav.example.invalid', username: 'alice', path: 'bk' }, { password: true });
    expect(davHtml).not.toContain('real-dav-pass');
    expect(davHtml).toContain('data-cb-field="password" value=""');
    expect(davHtml).toContain('已保存');

    const s3Html = cloudFieldRowsHtml('s3', { endpoint: 'https://r2.example.invalid', region: 'auto', bucket: 'bk', prefix: '' }, { accessKey: true, secretKey: true });
    expect(s3Html).toContain('data-cb-field="accessKey" value=""');
    expect(s3Html).toContain('data-cb-field="secretKey" value=""');

    const mailHtml = emailFormHtml({ username: 'alice@qq.com', recipient: 'bob@qq.com' }, true);
    expect(mailHtml).toContain('data-email="authCode" value=""');
    expect(mailHtml).toContain('已保存');
  });

  it('restoreAll 不改变完整初始化账本的 settings 行数（与 backup_integrity 兼容）', async () => {
    const { seedIfNeeded } = await import('../src/core/seed');
    const { sanitizeDumpForBackup } = await import('../src/core/repo/backupRepo');
    await seedIfNeeded();
    await setSetting('security.secretsMigrated', true);
    await setSetting('life.aiEnabled', false);
    const dump = sanitizeDumpForBackup(await exportAll());
    const beforeCount = (await db.settings.toArray()).length;
    await restoreAll(dump);
    expect((await db.settings.toArray()).length).toBe(beforeCount);
  });
});
