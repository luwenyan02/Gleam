import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TABLE_NAMES, type TableDump } from '../src/core/repo/backupRepo';
import { buildSkbak, parseSkbak } from '../src/features/backup/skbak';
import { createS3Provider } from '../src/features/backup/providers/s3';

function emptyDump(): TableDump {
  return Object.fromEntries(TABLE_NAMES.map((name) => [name, []])) as unknown as TableDump;
}

async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('v2.1 备份流式上限、打包优化与 S3 分页', () => {
  it('parseSkbak 通过流式字节上限拦截超限解压包（防 Zip Bomb OOM）', async () => {
    const dump = emptyDump();
    dump.entries = [{
      id: 1, type: 'expense', amount: 100, occurredAt: 1, deletedAt: 0,
      note: 'A'.repeat(20_000), reimburseStatus: 'none', createdAt: 1, updatedAt: 1,
    }];
    const blob = await buildSkbak(dump);
    const buf = await blob.arrayBuffer();

    // 使用受限上限参数模拟超限：data.json 实际 > 20KB，限制为 4KB 时应中止解压并报体积超限
    await expect(
      (parseSkbak as unknown as (
        b: ArrayBuffer,
        pwd?: string,
        limits?: { maxDataJsonBytes?: number; maxTotalBytes?: number },
      ) => Promise<unknown>)(buf, undefined, { maxDataJsonBytes: 4096 }),
    ).rejects.toThrow('安全上限');
  });

  it('buildSkbak 对已压缩图片附件使用 STORE 模式，对文本数据保持 DEFLATE', async () => {
    const dump = emptyDump();
    const imgBytes = new Uint8Array(2048).fill(0xab);
    dump.attachments = [{
      id: 9, mime: 'image/jpeg', size: imgBytes.byteLength,
      blob: new Blob([imgBytes], { type: 'image/jpeg' }),
      createdAt: 1, updatedAt: 1,
    }];
    const skbakBlob = await buildSkbak(dump);
    const zip = await JSZip.loadAsync(await skbakBlob.arrayBuffer());
    const attEntry = zip.file('attachments/9') as unknown as { _data?: { compression?: { magic?: string } } };
    const dataEntry = zip.file('data.json') as unknown as { _data?: { compression?: { magic?: string } } };
    // JSZip compression magic: '\x00\x00' = STORE, '\x08\x00' = DEFLATE
    expect(attEntry._data?.compression?.magic).toBe('\x00\x00');
    expect(dataEntry._data?.compression?.magic).toBe('\x08\x00');
  });

  it('parseSkbak 拒绝账单非整数分金额或损坏的账户余额', async () => {
    const dump = emptyDump();
    dump.entries = [{
      id: 1, type: 'expense', amount: 12.34, occurredAt: 1, deletedAt: 0,
      reimburseStatus: 'none', createdAt: 1, updatedAt: 1,
    }];
    const dataJson = JSON.stringify(dump);
    const zip = new JSZip();
    zip.file('data.json', dataJson);
    zip.file('manifest.json', JSON.stringify({
      app: '拾光',
      appVersion: '2.0.1',
      schemaVersion: 6,
      generatedAt: 1,
      counts: Object.fromEntries(TABLE_NAMES.map((n) => [n, dump[n].length])),
      checksum: await sha256Hex(dataJson),
    }));
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    await expect(parseSkbak(buf)).rejects.toThrow('账单');
  });

  it('S3 listObjects 沿 IsTruncated/NextContinuationToken 分页拉取全部备份并全链路禁重定向', async () => {
    const calls: Array<{ url: string; redirect?: RequestRedirect; method?: string }> = [];
    vi.stubGlobal('DOMParser', class {
      parseFromString(xml: string) {
        const isTrunc = /<IsTruncated>true<\/IsTruncated>/.test(xml);
        const nextTok = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '';
        const contents = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((m) => {
          const inner = m[1]!;
          const get = (tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(inner)?.[1] ?? '';
          return {
            localName: 'Contents',
            getElementsByTagName: () => [
              { localName: 'Key', textContent: get('Key') },
              { localName: 'Size', textContent: get('Size') },
              { localName: 'LastModified', textContent: get('LastModified') },
            ],
          };
        });
        const allNodes: Array<{ localName: string; textContent?: string; getElementsByTagName?: () => unknown[] }> = [
          ...contents,
          { localName: 'IsTruncated', textContent: isTrunc ? 'true' : 'false' },
        ];
        if (nextTok) allNodes.push({ localName: 'NextContinuationToken', textContent: nextTok });
        return {
          querySelector: () => null,
          getElementsByTagName: () => allNodes,
        };
      }
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
      calls.push({ url, redirect, method });
      if (url.includes('continuation-token=page-2')) {
        return new Response(
          `<ListBucketResult><IsTruncated>false</IsTruncated>
            <Contents><Key>gleam-backup/b101.skbak</Key><Size>101</Size><LastModified>2026-12-19T10:00:00Z</LastModified></Contents>
          </ListBucketResult>`,
          { status: 200 },
        );
      }
      if (url.includes('list-type=2')) {
        return new Response(
          `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>page-2</NextContinuationToken>
            <Contents><Key>gleam-backup/b001.skbak</Key><Size>100</Size><LastModified>2026-12-01T10:00:00Z</LastModified></Contents>
          </ListBucketResult>`,
          { status: 200 },
        );
      }
      return new Response('ok', { status: 200 });
    }));

    const provider = createS3Provider({
      endpoint: 'https://r2.example.invalid',
      region: 'auto',
      bucket: 'gleam',
      accessKey: 'AKIA_TEST',
      secretKey: 'SECRET_TEST',
      prefix: 'gleam-backup/',
    });

    const list = await provider.list();
    expect(list.map((f) => f.name)).toEqual(['b101.skbak', 'b001.skbak']);
    await provider.upload('b102.skbak', new Blob(['x']));
    await provider.download('b102.skbak');
    await provider.delete('b102.skbak');

    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const c of calls) {
      expect(c.redirect).toBe('error');
    }
  });
});
