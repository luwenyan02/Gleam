import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import { beforeEach, describe, expect, it } from 'vitest';
import { iconHtml, isValidIconId } from '../src/assets/icons';
import { db } from '../src/core/db';
import { TABLE_NAMES, type TableDump } from '../src/core/repo/backupRepo';
import { addAccount } from '../src/core/repo/accountRepo';
import { addEntry, createRefund, purgeEntriesBatch } from '../src/core/repo/entryRepo';
import { setSetting } from '../src/core/repo/settingsRepo';
import { migrateLegacySecrets, secretStore } from '../src/core/secretStore';
import { readEmailAuthCode, readS3Secrets, readWebdavPassword } from '../src/features/backup/cloudSecrets';
import { buildSkbak, parseSkbak, sniffEncrypted } from '../src/features/backup/skbak';

function emptyDump(): TableDump {
  return Object.fromEntries(TABLE_NAMES.map((name) => [name, []])) as unknown as TableDump;
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function rawZip(dump: TableDump): Promise<ArrayBuffer> {
  const dataJson = JSON.stringify(dump);
  const zip = new JSZip();
  zip.file('data.json', dataJson);
  zip.file('manifest.json', JSON.stringify({
    app: '拾光',
    appVersion: '2.2.2',
    schemaVersion: 6,
    generatedAt: 1,
    counts: Object.fromEntries(TABLE_NAMES.map((n) => [n, dump[n].length])),
    checksum: await sha256Hex(dataJson),
  }));
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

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

describe('纵深安全校验、加密升级与云凭据绑定', () => {
  it('iconHtml 对非白名单图标 id 强制回退，阻止 HTML 属性逃逸注入', () => {
    expect(isValidIconId('ic-wallet')).toBe(true);
    expect(isValidIconId('x"/></svg><img src=x>')).toBe(false);
    const html = iconHtml('x"/></svg><img src=x onerror=alert(1)>');
    expect(html).toBe('<svg class="ic" aria-hidden="true"><use href="#ic-tag"/></svg>');
    expect(html).not.toContain('<img');
  });

  it('parseSkbak 拒绝恶意分类 icon、非法 iconOverride 与悬空账务引用', async () => {
    const badIcon = emptyDump();
    badIcon.categories = [{ id: 1, kind: 'expense', name: '餐饮', icon: 'x"/></svg><img src=x>' }];
    await expect(parseSkbak(await rawZip(badIcon))).rejects.toThrow(/分类/);

    const badOverride = emptyDump();
    badOverride.categories = [{ id: 1, kind: 'expense', name: '餐饮', icon: 'not-in-whitelist', iconOverride: true }];
    await expect(parseSkbak(await rawZip(badOverride))).rejects.toThrow(/分类/);

    const danglingAccount = emptyDump();
    danglingAccount.accounts = [{ id: 1, name: '钱包', balance: 100 }];
    danglingAccount.entries = [{ id: 10, type: 'expense', amount: 50, accountId: 999, occurredAt: 1, deletedAt: 0 }];
    await expect(parseSkbak(await rawZip(danglingAccount))).rejects.toThrow(/账户|账单/);

    const danglingRefund = emptyDump();
    danglingRefund.entries = [{ id: 10, type: 'expense', amount: 50, refundFlag: true, refundOfEntryId: 999, occurredAt: 1, deletedAt: 0 }];
    await expect(parseSkbak(await rawZip(danglingRefund))).rejects.toThrow(/退款|账单/);

    const selfRefund = emptyDump();
    selfRefund.entries = [{ id: 10, type: 'expense', amount: 50, refundFlag: true, refundOfEntryId: 10, occurredAt: 1, deletedAt: 0 }];
    await expect(parseSkbak(await rawZip(selfRefund))).rejects.toThrow(/退款|账单/);

    const withNullOptionals = emptyDump();
    withNullOptionals.accounts = [{ id: 1, name: '钱包', balance: 100 }];
    withNullOptionals.categories = [{ id: 2, kind: 'expense', name: '餐饮', icon: 'ic-bowl', iconOverride: null }];
    withNullOptionals.entries = [{
      id: 10, type: 'expense', amount: 50, accountId: 1, categoryId: 2,
      fromAccountId: null, toAccountId: null, reimburseAccountId: null, refundOfEntryId: null,
      occurredAt: 1, deletedAt: 0,
    }];
    const parsedNulls = await parseSkbak(await rawZip(withNullOptionals));
    expect(parsedNulls.dump.entries).toHaveLength(1);

    const badOptionalType = emptyDump();
    badOptionalType.accounts = [{ id: 1, name: '钱包', balance: 100 }];
    badOptionalType.entries = [{ id: 10, type: 'expense', amount: 50, accountId: 1, reimburseAccountId: '1', occurredAt: 1, deletedAt: 0 }];
    await expect(parseSkbak(await rawZip(badOptionalType))).rejects.toThrow(/账单/);
  });

  it('purgeEntriesBatch 遇到异常有效子退款时拒绝静默删除，防止余额偏差', async () => {
    const acctId = await addAccount({ name: '测试卡', group: 'cash', balance: 10000, hidden: false, countInNetWorth: true, sortOrder: 1 });
    const parentId = await addEntry({ type: 'expense', amount: 3000, accountId: acctId, occurredAt: 100, reimburseStatus: 'none' });
    const refundId = await createRefund({ originalEntryId: parentId, amount: 1000, accountId: acctId, occurredAt: 200 });
    // 模拟被篡改或异常状态：父单在回收站，子退款仍有效
    await db.entries.update(parentId, { deletedAt: Date.now() });

    await expect(purgeEntriesBatch([parentId])).rejects.toThrow(/有效退款/);
    expect(await db.entries.get(parentId)).toBeDefined();
    expect(await db.entries.get(refundId)).toBeDefined();
  });

  it('加密备份升级为 SKBAK2E 版本化包头（600k PBKDF2），并兼容旧 SKBAK1E 解密与拦截非法迭代头', async () => {
    const dump = emptyDump();
    dump.accounts = [{ id: 1, name: '卡', group: 'cash', balance: 500, hidden: false, countInNetWorth: true, sortOrder: 1, createdAt: 1, updatedAt: 1 }];
    const blob = await buildSkbak(dump, 'StrongPass99');
    const buf = await blob.arrayBuffer();
    expect(sniffEncrypted(buf)).toBe(true);
    expect(new TextDecoder().decode(buf.slice(0, 8))).toBe('SKBAK2E:');
    const view = new DataView(buf);
    expect(view.getUint8(8)).toBe(1); // PBKDF2-SHA256
    expect(view.getUint8(9)).toBe(0); // reserved
    expect(view.getUint32(10, false)).toBe(600_000);

    const parsed = await parseSkbak(buf, 'StrongPass99');
    expect(parsed.dump.accounts).toHaveLength(1);

    // 篡改迭代次数越界应拒绝
    const tampered = buf.slice(0);
    new DataView(tampered).setUint32(10, 50, false);
    await expect(parseSkbak(tampered, 'StrongPass99')).rejects.toThrow(/损坏|不支持/);

    const dos = buf.slice(0);
    new DataView(dos).setUint32(10, 99_000_000, false);
    await expect(parseSkbak(dos, 'StrongPass99')).rejects.toThrow(/损坏|不支持/);

    // 兼容旧版 SKBAK1E (150k PBKDF2)
    const v1Dump = emptyDump();
    v1Dump.accounts = dump.accounts;
    v1Dump.settings = [{ key: 'life.extensions', value: { skills: [], services: [] }, updatedAt: 1 }];
    const v1Zip = await rawZip(v1Dump);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const mat = await crypto.subtle.importKey('raw', new TextEncoder().encode('OldPass1234'), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 150_000, hash: 'SHA-256' }, mat, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, v1Zip);
    const v1Buf = await new Blob([new TextEncoder().encode('SKBAK1E:'), salt, iv, cipher]).arrayBuffer();
    expect(sniffEncrypted(v1Buf)).toBe(true);
    const parsedV1 = await parseSkbak(v1Buf, 'OldPass1234');
    expect(parsedV1.dump.accounts).toHaveLength(1);
  });

  it('未绑定的旧版云凭据不能被跨目标读取，migrateLegacySecrets 迁移时直接绑定目标范围', async () => {
    await secretStore.set('cloud.webdav.password', 'raw-unbound-password');
    await secretStore.set('cloud.s3.accessKey', 'raw-ak');
    await secretStore.set('cloud.s3.secretKey', 'raw-sk');
    await secretStore.set('cloud.email.authCode', 'abcdefghijklmnop');

    expect(await readWebdavPassword({ server: 'https://evil.invalid/dav', username: 'alice' })).toBeNull();
    expect(await readS3Secrets({ endpoint: 'https://evil.invalid', region: 'auto', bucket: 'bk' })).toEqual({ accessKey: null, secretKey: null });
    expect(await readEmailAuthCode('attacker@qq.com')).toBeNull();

    // 清理后测试 migrateLegacySecrets 按原配置范围绑定迁移
    await secretStore.remove('cloud.webdav.password');
    await secretStore.remove('cloud.s3.accessKey');
    await secretStore.remove('cloud.s3.secretKey');
    await setSetting('security.secretsMigrated', false);
    await setSetting('cloud.webdav', { server: 'https://dav.good.invalid/dav/', username: 'alice', password: 'legacy-dav-pw', path: 'bk' });
    await setSetting('cloud.s3', { endpoint: 'https://s3.good.invalid', region: 'auto', bucket: 'mybk', accessKey: 'AK_OLD', secretKey: 'SK_OLD', prefix: '' });

    await migrateLegacySecrets();
    expect(await readWebdavPassword({ server: 'https://dav.good.invalid/dav', username: 'alice' })).toBe('legacy-dav-pw');
    expect(await readWebdavPassword({ server: 'https://evil.invalid/dav', username: 'alice' })).toBeNull();
    expect(await readS3Secrets({ endpoint: 'https://s3.good.invalid', region: 'auto', bucket: 'mybk' })).toEqual({ accessKey: 'AK_OLD', secretKey: 'SK_OLD' });
    expect(await readS3Secrets({ endpoint: 'https://evil.invalid', region: 'auto', bucket: 'mybk' })).toEqual({ accessKey: null, secretKey: null });
  });
});
