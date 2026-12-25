import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { getNetWorth } from '../src/core/repo/accountRepo';
import { restoreAll, TABLE_NAMES, type TableDump } from '../src/core/repo/backupRepo';
import { parseSkbak, SKBAK_SCHEMA_VERSION } from '../src/features/backup/skbak';

function emptyDump(): TableDump {
  return Object.fromEntries(TABLE_NAMES.map((name) => [name, []])) as unknown as TableDump;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface ArchiveOptions {
  data?: Record<string, unknown>;
  attachmentBytes?: ReadonlyMap<number, Uint8Array>;
  mutateManifest?: (manifest: Record<string, unknown>) => void;
}

async function archive({
  data = emptyDump(),
  attachmentBytes = new Map(),
  mutateManifest,
}: ArchiveOptions = {}): Promise<ArrayBuffer> {
  const dataJson = JSON.stringify(data);
  const counts = Object.fromEntries(TABLE_NAMES.map((name) => [
    name,
    Array.isArray(data[name]) ? data[name].length : 0,
  ]));
  const manifest: Record<string, unknown> = {
    app: '拾光',
    appVersion: '1.4.1',
    schemaVersion: 2,
    generatedAt: 1,
    counts,
    checksum: await sha256Hex(dataJson),
  };
  mutateManifest?.(manifest);

  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify(manifest));
  zip.file('data.json', dataJson);
  for (const [id, bytes] of attachmentBytes) zip.file(`attachments/${id}`, bytes);
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

describe('SKBAK 解析完整性', () => {
  it.each([5,6])('v%s 明文包即使夹带扩展配置，也不能覆盖本机技能与服务', async schemaVersion => {
    const data = emptyDump();
    data.settings = [
      {key:'life.extensions',value:{skills:[],services:[]},updatedAt:1},
      {key:'mcp.service.fictional',value:'fictional-key',updatedAt:1},
      {key:'theme.mode',value:'dark',updatedAt:1},
    ];
    const parsed = await parseSkbak(await archive({data,mutateManifest: m => { m.schemaVersion = schemaVersion; }}));
    expect(parsed.extensions).toBeUndefined();
    expect(parsed.dump.settings).toEqual([data.settings[2]]);
  });

  it('当前格式为 v6，同时兼容含旧生活草稿的 v4 包', async () => {
    expect(SKBAK_SCHEMA_VERSION).toBe(6);
    const data = emptyDump();
    data.lifeDrafts = [{
      key: 'legacy-v4', title: '', body: '', occurredAt: 1,
      photos: [], existingPhotoRefs: [], aiExcluded: false,
      messages: [{ role: 'user', content: '旧包里的一句话。' }],
      summaryProposal: { title: '旧建议', body: '旧包里的整理稿。', tags: [], sourceMessageCount: 1 },
    }];
    const parsed = await parseSkbak(await archive({ data, mutateManifest: manifest => { manifest.schemaVersion = 4; } }));
    expect(parsed.dump.lifeDrafts[0]).toMatchObject({
      key: 'legacy-v4',
      messages: [{ role: 'user', content: '旧包里的一句话。' }],
      summaryProposal: { body: '旧包里的整理稿。' },
    });
  });

  it('兼容 v3 无生活新表的旧包，并拒绝新表的畸形内容', async () => {
    const data = emptyDump() as Record<string, unknown>;
    delete data.lifeDrafts; delete data.lifeEditions;
    const parsed = await parseSkbak(await archive({ data, mutateManifest: manifest => {
      manifest.schemaVersion = 3;
      delete (manifest.counts as Record<string, number>).lifeDrafts;
      delete (manifest.counts as Record<string, number>).lifeEditions;
    } }));
    expect(parsed.dump.lifeDrafts).toEqual([]);
    expect(parsed.dump.lifeEditions).toEqual([]);
    await expect(parseSkbak(await archive({ data: { ...emptyDump(), lifeDrafts: [{ key: 'bad' }] } }))).rejects.toThrow('生活草稿');
    await expect(parseSkbak(await archive({ data: { ...emptyDump(), lifeEditions: [{ weekKey: 'bad' }] } }))).rejects.toThrow('生活周刊');
  });
  it('接受包含全部表和真实附件字节的合法 v2 包', async () => {
    const data = emptyDump();
    data.accounts = [{ id: 1, name: '虚构现金' }];
    data.attachments = [{
      id: 7,
      mime: 'image/png',
      name: '虚构照片.png',
      size: 4,
      blob: null,
      createdAt: 1,
      updatedAt: 1,
    }];

    const parsed = await parseSkbak(await archive({
      data,
      attachmentBytes: new Map([[7, new Uint8Array([1, 2, 3, 4])]]),
    }));

    expect(TABLE_NAMES).toHaveLength(23);
    expect(TABLE_NAMES.every((name) => Array.isArray(parsed.dump[name]))).toBe(true);
    expect(parsed.manifest.counts.accounts).toBe(1);
    expect([...new Uint8Array(await (parsed.dump.attachments[0] as { blob: Blob }).blob.arrayBuffer())])
      .toEqual([1, 2, 3, 4]);
  });

  it('拒绝缺少基本必需字段或字段类型错误的 manifest', async () => {
    const missingCounts = await archive({ mutateManifest: (manifest) => { delete manifest.counts; } });
    const stringSchema = await archive({ mutateManifest: (manifest) => { manifest.schemaVersion = '1'; } });

    await expect(parseSkbak(missingCounts)).rejects.toThrow(/manifest.*结构/i);
    await expect(parseSkbak(stringSchema)).rejects.toThrow(/manifest.*结构/i);
  });

  it('拒绝比当前应用更新的 schemaVersion', async () => {
    const source = await archive({ mutateManifest: (manifest) => { manifest.schemaVersion = SKBAK_SCHEMA_VERSION + 1; } });
    await expect(parseSkbak(source)).rejects.toThrow('请先升级应用');
  });

  it('兼容 v1 旧备份，为信用账单新表补空集合且不认领历史转账', async () => {
    const legacy = emptyDump() as Record<string, unknown>;
    delete legacy.creditStatements;
    delete legacy.creditPayments;
    legacy.entries = [{ id: 1, type: 'transfer', amount: 3000, fromAccountId: 1, toAccountId: 2 }];
    const source = await archive({
      data: legacy,
      mutateManifest: manifest => {
        manifest.schemaVersion = 1;
        const counts = manifest.counts as Record<string, number>;
        delete counts.creditStatements;
        delete counts.creditPayments;
      },
    });
    const parsed = await parseSkbak(source);
    expect(parsed.dump.creditStatements).toEqual([]);
    expect(parsed.dump.creditPayments).toEqual([]);
  });

  it.each([true, false, undefined])('v1 文件恢复沿用旧版隐藏账户统计范围（全局开关 %s）', async includeHidden => {
    const data = emptyDump();
    if (includeHidden !== undefined) {
      data.settings = [{ key: 'netWorth.includeHidden', value: includeHidden, updatedAt: 1 }];
    }
    const visible = { id: 1, group: 'cash', balance: 9950, hidden: false };
    const hidden = { id: 2, group: 'cash', balance: 12345, hidden: true, countInNetWorth: false, creditReminderEnabled: false };
    data.accounts = [visible, hidden];
    const { dump } = await parseSkbak(await archive({ data, mutateManifest: m => { m.schemaVersion = 1; } }));
    expect(dump.accounts).toEqual([
      { ...visible, countInNetWorth: true, creditReminderEnabled: true },
      { ...hidden, countInNetWorth: includeHidden === true },
    ]);
    await restoreAll(dump);
    expect((await getNetWorth()).net).toBe(includeHidden ? 22295 : 9950);
  });

  it('v1 可见账户始终计入，隐藏账户在全局关闭时按原账户标记统计', async () => {
    const data = emptyDump();
    data.accounts = [
      { id: 1, hidden: false, countInNetWorth: false, balance: 9000 },
      { id: 2, hidden: true, countInNetWorth: true, balance: -2000 },
      { id: 3, hidden: true, balance: 1000 },
    ];
    const { dump } = await parseSkbak(await archive({ data, mutateManifest: m => { m.schemaVersion = 1; } }));
    await restoreAll(dump);
    expect(await getNetWorth()).toMatchObject({ assets: 9000, debts: 2000, net: 7000 });
  });

  it.each([2, 3, 4, 5, 6])('v%s 文件按账户自身设置统计，忽略遗留的全局开关', async schemaVersion => {
    const data = emptyDump();
    data.settings = [{ key: 'netWorth.includeHidden', value: true, updatedAt: 1 }];
    data.accounts = [{ id: 1, group: 'cash', balance: 12345, hidden: true, countInNetWorth: false }];
    const { dump } = await parseSkbak(await archive({ data, mutateManifest: m => { m.schemaVersion = schemaVersion; } }));
    expect(dump.accounts).toEqual(data.accounts);
    await restoreAll(dump);
    expect((await getNetWorth()).net).toBe(0);
  });

  it('拒绝当前格式不支持的更旧 schemaVersion', async () => {
    const source = await archive({ mutateManifest: (manifest) => { manifest.schemaVersion = 0; } });
    await expect(parseSkbak(source)).rejects.toThrow(/不支持.*数据版本/);
  });

  it('拒绝缺表或必需表不是数组的 data.json', async () => {
    const missing = emptyDump() as Record<string, unknown>;
    delete missing.settings;
    const notArray = { ...emptyDump(), accounts: {} };

    await expect(parseSkbak(await archive({ data: missing }))).rejects.toThrow(/数据表.*settings.*数组/);
    await expect(parseSkbak(await archive({ data: notArray }))).rejects.toThrow(/数据表.*accounts.*数组/);
  });

  it('拒绝 manifest counts 与实际数组条数不一致', async () => {
    const data = emptyDump();
    data.accounts = [{ id: 1, name: '虚构现金' }];
    const source = await archive({
      data,
      mutateManifest: (manifest) => {
        (manifest.counts as Record<string, number>).accounts = 99;
      },
    });

    await expect(parseSkbak(source)).rejects.toThrow(/计数.*accounts/);
  });

  it('拒绝附件行对应的 zip 文件缺失', async () => {
    const data = emptyDump();
    data.attachments = [{ id: 7, mime: 'image/png', size: 4, blob: null }];
    await expect(parseSkbak(await archive({ data }))).rejects.toThrow(/附件.*7.*缺失/);
  });

  it('拒绝附件 zip 字节数与行内 size 声明不一致', async () => {
    const data = emptyDump();
    data.attachments = [{ id: 7, mime: 'image/png', size: 5, blob: null }];
    const source = await archive({
      data,
      attachmentBytes: new Map([[7, new Uint8Array([1, 2, 3, 4])]]),
    });

    await expect(parseSkbak(source)).rejects.toThrow(/附件.*7.*大小/);
  });

  it.each([1, 2])('兼容 v%s 不含普通记账附件关联的旧包', async schemaVersion => {
    const data = emptyDump() as Record<string, unknown>;
    delete data.entryAttachments;
    const parsed = await parseSkbak(await archive({ data, mutateManifest: manifest => {
      manifest.schemaVersion = schemaVersion;
      delete (manifest.counts as Record<string, number>).entryAttachments;
    } }));
    expect(parsed.dump.entryAttachments).toEqual([]);
  });

  it('v3 验证附件内容哈希，拒绝等长篡改和缺失哈希', async () => {
    const data = emptyDump();
    data.attachments = [{ id: 7, mime: 'image/png', size: 4, blob: null }];
    const checksum = await sha256Hex('test');
    const make = (content: string, includeHash = true) => archive({
      data,
      attachmentBytes: new Map([[7, new TextEncoder().encode(content)]]),
      mutateManifest: manifest => {
        manifest.schemaVersion = 3;
        if (includeHash) manifest.attachmentChecksums = { 7: checksum };
      },
    });
    await expect(parseSkbak(await make('test'))).resolves.toBeDefined();
    await expect(parseSkbak(await make('evil'))).rejects.toThrow(/附件.*7.*校验/);
    await expect(parseSkbak(await make('test', false))).rejects.toThrow(/附件.*7.*校验/);
  });

  it('拒绝指向不存在流水的附件关联', async () => {
    const data = emptyDump();
    data.entryAttachments = [{ id: 1, entryId: 999, attachmentId: 7, sortOrder: 0 }];
    await expect(parseSkbak(await archive({ data }))).rejects.toThrow(/凭证.*关联/);
  });

  it('恢复前拒绝重复凭证关系主键', async () => {
    const data = emptyDump();
    data.entries = [{ id: 1 }, { id: 2 }];
    data.attachments = [{ id: 7, mime: 'image/png', size: 1, blob: null }];
    data.entryAttachments = [
      { id: 1, entryId: 1, attachmentId: 7, sortOrder: 0 },
      { id: 1, entryId: 2, attachmentId: 7, sortOrder: 0 },
    ];
    await expect(parseSkbak(await archive({ data, attachmentBytes: new Map([[7, new Uint8Array([1])]]) }))).rejects.toThrow(/凭证.*重复/);
  });
});
