import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { exportAll, restoreAll, sanitizeDumpForBackup, TABLE_NAMES, type TableDump } from '../src/core/repo/backupRepo';
import { getSetting, setSetting } from '../src/core/repo/settingsRepo';
import { setPin, verifyPin } from '../src/features/settings/lock';
import { MIN_BACKUP_PASSWORD_LENGTH, validateBackupPassword } from '../src/features/backup/backupScope';

beforeEach(async () => {
  await db.delete();
  await db.open();
});

describe('备份口令门槛与设备锁 PIN 加固', () => {
  it('本地与云端加密备份口令要求至少 8 位且两次一致', () => {
    expect(MIN_BACKUP_PASSWORD_LENGTH).toBe(8);
    expect(validateBackupPassword('1234', '1234')).toContain('8');
    expect(validateBackupPassword('1234567', '1234567')).toContain('8');
    expect(validateBackupPassword('12345678', '87654321')).toContain('不一致');
    expect(validateBackupPassword('12345678', '12345678')).toBeUndefined();
  });

  it('setPin 使用 PBKDF2-SHA256 存储，并兼容旧版单轮 SHA-256 验证后自动升级', async () => {
    await setPin('123456');
    const stored = await getSetting('security.pin');
    expect(stored).toMatchObject({ algo: 'pbkdf2-sha256', iterations: 200000 });
    expect(await verifyPin('123456')).toBe(true);
    expect(await verifyPin('000000')).toBe(false);

    // 模拟旧版单轮 SHA-256 PIN 记录
    const salt = '0123456789abcdef0123456789abcdef';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + '2468'));
    const legacyHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    await setSetting('security.pin', { hash: legacyHash, salt });

    expect(await verifyPin('9999')).toBe(false);
    expect(await verifyPin('2468')).toBe(true);
    const upgraded = await getSetting('security.pin');
    expect(upgraded).toMatchObject({ algo: 'pbkdf2-sha256', iterations: 200000 });
    expect(await verifyPin('2468')).toBe(true);
  });

  it('备份导出排除设备锁 PIN 与生物识别，外部恢复保留本机锁且不采用包内锁', async () => {
    await setPin('1357');
    await setSetting('security.webauthn', { credId: 'local-cred-1' });
    const exported = sanitizeDumpForBackup(await exportAll());
    expect(exported.settings.some((r) => (r as { key: string }).key === 'security.pin')).toBe(false);
    expect(exported.settings.some((r) => (r as { key: string }).key === 'security.webauthn')).toBe(false);

    // 外部旧包携带其他设备的 PIN/WebAuthn
    const foreign = Object.fromEntries(TABLE_NAMES.map((n) => [n, []])) as unknown as TableDump;
    foreign.settings = [
      { key: 'security.pin', value: { hash: 'foreign-hash', salt: 'foreign-salt' }, updatedAt: 1 },
      { key: 'security.webauthn', value: { credId: 'foreign-cred' }, updatedAt: 1 },
    ];

    // 场景 1：本机已有锁 -> 外部恢复后保留本机锁，不被外部包替换
    await restoreAll(foreign);
    expect(await verifyPin('1357')).toBe(true);
    expect(await getSetting('security.webauthn')).toEqual({ credId: 'local-cred-1' });

    // 场景 2：新手机无锁 -> 外部恢复后不带入旧机锁
    await db.settings.bulkDelete(['security.pin', 'security.webauthn']);
    await restoreAll(foreign);
    expect(await getSetting('security.pin')).toBeNull();
    expect(await getSetting('security.webauthn')).toBeNull();
  });
});
