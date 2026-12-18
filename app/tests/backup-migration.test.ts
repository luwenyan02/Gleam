import 'fake-indexeddb/auto';
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { db } from '../src/core/db';
import { commitAction, listAssistantPlans } from '../src/core/repo/assistantActionRepo';
import { exportAll, restoreAll, sanitizeDumpForBackup } from '../src/core/repo/backupRepo';
import { getExtensions, saveService, saveSkill } from '../src/core/repo/extensionRepo';
import { getLifeDraft } from '../src/core/repo/lifeDraftRepo';
import { getLifeNote, listHabits } from '../src/core/repo/lifeRepo';
import { listPersonalMemories, savePersonalMemory } from '../src/core/repo/personalMemoryRepo';
import { getSetting, setSetting } from '../src/core/repo/settingsRepo';
import { createWish, getWishBills, listWishes, wishTotal } from '../src/core/repo/wishRepo';
import { buildSkbak, parseSkbak } from '../src/features/backup/skbak';

beforeEach(async () => { await db.delete(); await db.open(); });

const password = '虚构迁移口令';
const at = Date.parse('2026-09-21T09:30:00+08:00');
const stamp = { createdAt: at, updatedAt: at };
const memory = { id: crypto.randomUUID(), text: '偏爱无糖茶', updatedAt: at };
const wish = {
  ...stamp, id: crypto.randomUUID(), title: '看展', category: '想去', who: '小云', note: '周六',
  planned: false, archived: false, bills: [],
  visits: [{ id: crypto.randomUUID(), markedAt: at, date: '2026-09-21', text: '画很美', free: false,
    bills: [{ id: 711, createdAt: at }] }],
};
const plan = { kind: 'plan', sessionKey: 'life:plans', title: '取书', date: '2026-12-24', note: '带证件' } as const;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

// 依据 1.x 导出结构独立构造旧包，不引用当前 TABLE_NAMES 或打包器，以免新旧两端一起变化而漏报。
async function legacyFile(version: number, encrypted: boolean) {
  const data: Record<string, unknown[]> = {
    accounts: [{ ...stamp, id: 701, name: '现金', group: 'cash', balance: 9950, hidden: false, countInNetWorth: true, sortOrder: 1 }],
    entries: [{ ...stamp, id: 711, type: 'expense', amount: 1050, accountId: 701, categoryId: 1, merchantId: 1, occurredAt: at, deletedAt: 0 }],
    habits: [{ ...stamp, id: 2, name: '步行', sortOrder: 1 }],
    habitChecks: [{ ...stamp, id: 3, habitId: 2, day: '2026-09-21', checkAt: at }],
    lifeNotes: [{ ...stamp, id: 4, kind: 'habit', habitId: 2, body: '公园两圈', occurredAt: at, deletedAt: 0 }],
    categories: [{ ...stamp, id: 1, kind: 'expense', name: '展览', icon: 'art', sortOrder: 1 }],
    tags: [{ ...stamp, id: 1, name: '周末' }], entryTags: [{ id: 1, entryId: 711, tagId: 1 }],
    merchants: [{ ...stamp, id: 1, name: '美术馆', useCount: 1 }],
    loanContacts: [{ ...stamp, id: 1, name: '小云', balance: 200 }],
    budgets: [{ ...stamp, id: 1, month: '2026-09', totalLimit: 100000, autoRenew: true }],
    categoryBudgets: [{ ...stamp, id: 1, month: '2026-09', categoryId: 1, limit: 20000 }],
    recurringRules: [{ ...stamp, id: 1, name: '月票', amount: 1050, amountConfirm: false, freq: 'monthly',
      days: [21], accountId: 701, categoryId: 1, enabled: false, nextRunAt: at }],
    quickTemplates: [{ ...stamp, id: 1, name: '门票', amount: 1050, categoryId: 1, accountId: 701, sortOrder: 1 }],
    backupRecords: [{ ...stamp, id: 1, fileName: 'old.skbak', provider: 'local', entryCount: 1, size: 300, encrypted }],
    importBatches: [{ ...stamp, id: 1, fileName: '旧账单.csv', source: 'wechat', counts: { expense: 1 } }],
    attachments: [], settings: [],
  };
  if (version >= 2) {
    data.accounts.push({ ...stamp, id: 702, name: '信用卡', group: 'credit', balance: 0, hidden: false, countInNetWorth: true, sortOrder: 2 });
    data.entries.push({ ...stamp, id: 712, type: 'transfer', fromAccountId: 701, toAccountId: 702,
      occurredAt: at, amount: 2000, deletedAt: 0 });
    data.creditStatements = [{ ...stamp, id: 5, accountId: 702, periodStart: at - 30 * 86400000,
      periodEnd: at - 86400000, dueAt: at + 86400000, amountDue: 2000, reminderEnabled: true }];
    data.creditPayments = [{ ...stamp, id: 6, statementId: 5, entryId: 712, allocatedAmount: 2000 }];
  }
  const zip = new JSZip();
  if (version >= 3) {
    data.attachments.push({ ...stamp, id: 7, mime: 'image/png', size: 4, blob: null });
    data.entryAttachments = [{ id: 8, attachmentId: 7, entryId: 711, sortOrder: 0 }];
    zip.file('attachments/7', 'demo');
  }
  if (version >= 4) {
    data.lifeDrafts = [{ key: 'new', title: '', body: '旧版草稿', occurredAt: at, photos: [], existingPhotoRefs: [],
      aiExcluded: true, messages: [] }];
    data.lifeEditions = [{ ...stamp, id: 1, weekKey: '2026-09-21', title: '步行周记', coverAttachmentId: 7,
      blocks: [{ noteId: 4, text: '公园两圈' }], sourceRefs: [{ noteId: 4, updatedAt: at }] }];
  }
  if (version >= 5) {
    data.lifeNotes.push({ ...stamp, id: 9, kind: 'diary', occurredAt: at, deletedAt: 0, photoRefs: [7],
      conversation: [{ role: 'user', content: '看展照片', photoRefs: [7] }, { role: 'assistant', content: '已看到' }] });
    data.settings.push({ key: 'life.wishes', value: [wish], updatedAt: at });
    if (encrypted) data.settings.push({ key: 'life.personalMemories', value: [memory], updatedAt: at });
  }
  const json = JSON.stringify(data);
  const appVersion = ['1.0.8', '1.5.0', '1.6.0', '1.7.0', '1.17.1'][version - 1];
  zip.file('data.json', json);
  zip.file('manifest.json', JSON.stringify({
    app: '拾光', appVersion, schemaVersion: version, generatedAt: at, checksum: hash(json),
    counts: Object.fromEntries(Object.entries(data).map(([key, rows]) => [key, rows.length])),
    attachmentChecksums: version < 3 ? undefined : { 7: hash('demo') },
  }));
  const bytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
  if (!encrypted) return bytes;
  const salt = randomBytes(16), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', pbkdf2Sync(password, salt, 150000, 32, 'sha256'), iv);
  return Uint8Array.from(Buffer.concat([Buffer.from('SKBAK1E:'), salt, iv,
    cipher.update(new Uint8Array(bytes)), cipher.final(), cipher.getAuthTag()])).buffer;
}

async function addExtensions() {
  const service = await saveService({
    id: crypto.randomUUID(), name: '展览', url: 'https://example.org/mcp', auth: 'bearer', credentialId: crypto.randomUUID(),
    enabled: true, verified: true, tools: [{ name: 'list', description: '展览目录', inputSchema: { type: 'object' }, enabled: true }],
  });
  await saveSkill({ name: '周末看展', description: '查询展览', instructions: '列出近期展览', enabled: true,
    bindings: [{ serviceId: service.id, toolName: 'list' }] });
  return getExtensions();
}

async function checkLife(hasWish: boolean, hasMemory: boolean) {
  expect(await listHabits()).toMatchObject([{ id: 2, name: '步行' }]);
  expect(await db.habitChecks.where('[habitId+day]').equals([2, '2026-09-21']).first()).toMatchObject({ checkAt: at });
  expect(await getLifeNote(4)).toMatchObject({ kind: 'habit', habitId: 2, body: '公园两圈' });
  expect(await listPersonalMemories()).toEqual(hasMemory ? [memory] : []);
  const wishes = await listWishes();
  expect(wishes).toEqual(hasWish ? [wish] : []);
  if (hasWish) {
    const refs = wishes[0].visits[0].bills;
    expect(wishTotal(refs, await getWishBills(refs))).toBe(1050);
  }
}

for (const encrypted of [false, true]) {
  it.each([1, 2, 3, 4, 5])(`旧格式 v%i ${encrypted ? '加密' : '明文'}包迁入，缺失的清单清空，本机扩展保留`, async version => {
    const local = await addExtensions();
    await commitAction(plan);
    await createWish({ title: '仅在本机', category: '其他', who: '', note: '' });
    await savePersonalMemory('仅在本机的记忆');
    const file = await legacyFile(version, encrypted);
    const { dump } = await parseSkbak(file, encrypted ? password : undefined);
    await restoreAll(dump);
    await checkLife(version >= 5, version >= 5 && encrypted);
    expect(await listAssistantPlans()).toEqual([]);
    expect(await getExtensions()).toEqual(local);
    expect(await db.entries.get(711)).toMatchObject({ accountId: 701, amount: 1050 });
    expect(await db.creditStatements.count()).toBe(version >= 2 ? 1 : 0);
    if (version >= 2) expect(await db.creditPayments.get(6)).toMatchObject({ statementId: 5, entryId: 712, allocatedAmount: 2000 });
    expect((await getLifeDraft('new'))?.body).toBe(version >= 4 ? '旧版草稿' : undefined);
    if (version >= 3) {
      expect(await db.entryAttachments.get(8)).toMatchObject({ attachmentId: 7, entryId: 711 });
      expect(await (await db.attachments.get(7))!.blob.text()).toBe('demo');
    }
  });
}

afterEach(() => vi.unstubAllGlobals());

it.each([false, true])('旧数据迁入后新增待办，v6 换机保留关联并遵循授权和隐私规则，加密 %s', async encrypted => {
  await restoreAll((await parseSkbak(await legacyFile(5, true), password)).dump);
  // Node 环境为 JSZip 提供浏览器的 Blob 读取接口。
  vi.stubGlobal('FileReader', class {
    onload?: (event: { target: { result: ArrayBuffer } }) => void;
    async readAsArrayBuffer(blob: Blob) { this.onload?.({ target: { result: await blob.arrayBuffer() } }); }
  });
  const extensions = await addExtensions();
  await commitAction(plan);
  const plans = await listAssistantPlans();
  expect(plans).toMatchObject([{ title: '取书', date: '2026-12-24' }]);
  await setSetting('ai.apiKey', 'fictional-only');
  await setSetting('life.aiEnabled', true);
  const key = encrypted ? password : undefined;
  const source = sanitizeDumpForBackup(await exportAll());
  const bytes = await (await buildSkbak(source, key)).arrayBuffer();
  if (!encrypted) {
    const json = await (await JSZip.loadAsync(bytes)).file('data.json')!.async('string');
    expect(json).not.toMatch(/personalMemories|life\.extensions|偏爱无糖茶|周末看展/);
  }
  await db.delete();
  await db.open();
  const { dump, manifest } = await parseSkbak(bytes, key);
  expect(manifest.schemaVersion).toBe(6);
  expect(Object.keys(manifest.counts).sort()).toEqual(db.tables.map(t => t.name).sort());
  expect(JSON.stringify(dump)).not.toContain('fictional-only');
  await restoreAll(dump);
  const result = await exportAll();
  for (const name of Object.keys(source) as (keyof typeof source)[]) {
    expect(source[name].length, name).toBeGreaterThan(0);
    if (name !== 'settings') expect(result[name], name).toEqual(source[name]);
  }
  expect(await (await db.attachments.get(7))!.blob.text()).toBe('demo');
  await checkLife(true, encrypted);
  expect(await listAssistantPlans()).toEqual(plans);
  expect(await getSetting('life.aiEnabled')).toBe(false);
  const restored = await getExtensions();
  expect(restored.skills).toEqual(encrypted ? extensions.skills : []);
  expect(restored.services).toEqual(encrypted ? [{ ...extensions.services[0], verified: false, credentialId: undefined }] : []);
});
