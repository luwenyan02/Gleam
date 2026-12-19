import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const APP_ROOT = resolve(__dirname, '..');

describe('v2.1 CSP、Android 清单/FileProvider 加固与共享 SSE 解析', () => {
  it('index.html 声明严格 CSP（script-src 仅允许 self，无内联脚本），并外置 theme-init.js', () => {
    const html = readFileSync(resolve(APP_ROOT, 'index.html'), 'utf8');
    const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch![1];
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-eval'/);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    // 所有 <script> 标签必须带 src，不得包含内联脚本正文
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc="/i);
      expect(body.trim()).toBe('');
    }
    expect(html).toContain('src="/theme-init.js"');
    const themeScriptPath = resolve(APP_ROOT, 'public/theme-init.js');
    expect(existsSync(themeScriptPath)).toBe(true);
    const themeScript = readFileSync(themeScriptPath, 'utf8');
    expect(themeScript).toContain("localStorage.getItem('gleam-theme')");
    expect(themeScript).toContain("setAttribute('data-theme', 'dark')");
  });

  it('Android file_paths.xml 收紧至实际共享子目录，禁止 path="." 暴露整个存储或缓存根', () => {
    const xml = readFileSync(resolve(APP_ROOT, 'android/app/src/main/res/xml/file_paths.xml'), 'utf8');
    expect(xml).not.toMatch(/path="\."/);
    expect(xml).toContain('path="Documents/拾光/"');
    expect(xml).toContain('path="Pictures/"');
    expect(xml).toContain('path="gleam-update/"');
    expect(xml).toContain('path="chat-images/"');
  });

  it('AndroidManifest.xml 显式禁明文流量并移除非精确通知不需要的 SCHEDULE_EXACT_ALARM', () => {
    const manifest = readFileSync(resolve(APP_ROOT, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
    expect(manifest).toContain('android:usesCleartextTraffic="false"');
    expect(manifest).toMatch(/SCHEDULE_EXACT_ALARM"[^>]*tools:node="remove"/);
  });

  it('共享 SSE 分帧解析器 extractSseEvents 正确处理 CRLF/LF、多行 data、event 字段与半帧保留', async () => {
    const { extractSseEvents } = await import('../src/core/sse');
    const step1 = extractSseEvents('event: delta\r\ndata: {"a":1}\r\ndata: {"b":2}\r\n\r\ndata: [DO');
    expect(step1.events).toEqual([{ event: 'delta', data: '{"a":1}\n{"b":2}' }]);
    expect(step1.rest).toBe('data: [DO');

    const step2 = extractSseEvents(`${step1.rest}NE]\n\n`);
    expect(step2.events).toEqual([{ event: undefined, data: '[DONE]' }]);
    expect(step2.rest).toBe('');
  });
});
