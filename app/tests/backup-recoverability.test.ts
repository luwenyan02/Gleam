import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db';
import { TABLE_NAMES, type TableDump } from '../src/core/repo/backupRepo';
import { addAttachment } from '../src/core/repo/lifeRepo';
import { saveAiAttachment } from '../src/core/repo/aiRepo';
import { MAX_RECEIPT_BYTES } from '../src/core/repo/entryAttachmentRepo';
import { buildSkbak, DEFAULT_SKBAK_LIMITS, parseSkbak } from '../src/features/backup/skbak';

function emptyDump(): TableDump {
  return Object.fromEntries(TABLE_NAMES.map((name) => [name, []])) as unknown as TableDump;
}

beforeEach(async () => {
  await db.delete();
  await db.open();
});

describe('备份可恢复性与附件写入体积上限', () => {
  it('addAttachment 与 saveAiAttachment 拒绝空附件和超过 10 MB 的附件', async () => {
    const empty = new Blob([], { type: 'image/jpeg' });
    const oversized = new Blob([new Uint8Array(MAX_RECEIPT_BYTES + 1)], { type: 'image/jpeg' });

    await expect(addAttachment(empty, 'empty.jpg')).rejects.toThrow(/10 MB/);
    await expect(addAttachment(oversized, 'huge.jpg')).rejects.toThrow(/10 MB/);
    await expect(saveAiAttachment(empty, 'empty.png')).rejects.toThrow(/10 MB/);
    await expect(saveAiAttachment(oversized, 'huge.png')).rejects.toThrow(/10 MB/);
    expect(await db.attachments.count()).toBe(0);
  });

  it('buildSkbak 预检单个附件超过恢复上限时阻止生成', async () => {
    const dump = emptyDump();
    const bytes = new Uint8Array(2048).fill(0x42);
    dump.attachments = [{
      id: 1, mime: 'image/jpeg', size: bytes.byteLength,
      blob: new Blob([bytes], { type: 'image/jpeg' }),
      createdAt: 1, updatedAt: 1,
    }];

    await expect(
      buildSkbak(dump, undefined, { ...DEFAULT_SKBAK_LIMITS, maxAttachmentBytes: 1024 }),
    ).rejects.toThrow(/恢复|安全上限/);
  });

  it('buildSkbak 预检总解压体积超过恢复上限时阻止生成', async () => {
    const dump = emptyDump();
    const chunk = new Uint8Array(1024).fill(0x55);
    dump.attachments = [1, 2, 3].map((id) => ({
      id, mime: 'image/png', size: chunk.byteLength,
      blob: new Blob([chunk], { type: 'image/png' }),
      createdAt: 1, updatedAt: 1,
    }));

    await expect(
      buildSkbak(dump, undefined, { ...DEFAULT_SKBAK_LIMITS, maxTotalBytes: 2500 }),
    ).rejects.toThrow(/总体积|上限/);
  });

  it('buildSkbak 预检 data.json 超过上限时阻止生成', async () => {
    const dump = emptyDump();
    dump.entries = [{
      id: 1, type: 'expense', amount: 100, occurredAt: 1, deletedAt: 0,
      note: 'X'.repeat(5000), reimburseStatus: 'none', createdAt: 1, updatedAt: 1,
    }];

    await expect(
      buildSkbak(dump, undefined, { ...DEFAULT_SKBAK_LIMITS, maxDataJsonBytes: 2048 }),
    ).rejects.toThrow(/上限/);
  });

  it('默认上限下打包的明文与加密备份包均可通过 parseSkbak 完整解析往返', async () => {
    const dump = emptyDump();
    const img = new Uint8Array(512).fill(0x7a);
    dump.accounts = [{
      id: 1, name: '虚构钱包', group: 'cash', balance: 10000,
      hidden: false, countInNetWorth: true, sortOrder: 1, createdAt: 1, updatedAt: 1,
    }];
    dump.entries = [{
      id: 1, type: 'expense', amount: 2500, accountId: 1, occurredAt: 100,
      deletedAt: 0, reimburseStatus: 'none', createdAt: 1, updatedAt: 1,
    }];
    dump.attachments = [{
      id: 1, mime: 'image/jpeg', size: img.byteLength,
      blob: new Blob([img], { type: 'image/jpeg' }),
      createdAt: 1, updatedAt: 1,
    }];

    const plainBlob = await buildSkbak(dump);
    const plainParsed = await parseSkbak(await plainBlob.arrayBuffer());
    expect(plainParsed.dump.attachments).toHaveLength(1);
    expect(plainParsed.dump.entries).toHaveLength(1);

    const encBlob = await buildSkbak(dump, 'TestPass1234');
    const encParsed = await parseSkbak(await encBlob.arrayBuffer(), 'TestPass1234');
    expect(encParsed.dump.attachments).toHaveLength(1);
    expect(encParsed.dump.entries).toHaveLength(1);
  });
});
