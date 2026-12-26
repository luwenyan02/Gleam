import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC_DIR = resolve(process.cwd(), 'src');

function walkFiles(dir: string, ext: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = resolve(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, ext, out);
    else if (full.endsWith(ext)) out.push(full);
  }
  return out;
}

function extractCssClasses(cssText: string): Set<string> {
  const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const classes = new Set<string>();
  let buf = '';
  let depth = 0;
  for (const ch of clean) {
    if (ch === '{') {
      const header = buf.trim();
      if (!header.startsWith('@')) {
        for (const m of header.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
          classes.add(m[1]!);
        }
      }
      buf = '';
      depth++;
    } else if (ch === '}') {
      buf = '';
      depth = Math.max(0, depth - 1);
    } else if (ch === ';' && depth > 0) {
      buf = '';
    } else {
      buf += ch;
    }
  }
  return classes;
}

function staticClosure(entryFile: string): { ts: Set<string>; css: Set<string> } {
  const ts = new Set<string>();
  const css = new Set<string>();
  function visit(file: string): void {
    const rel = relative(SRC_DIR, file);
    if (ts.has(rel)) return;
    ts.add(rel);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^\s*import\s+(?:[^'"\n]+\s+from\s+)?['"]([^'"]+)['"]/gm)) {
      const imp = m[1]!;
      if (!imp.startsWith('.')) continue;
      const target = resolve(dirname(file), imp);
      if (imp.endsWith('.css')) {
        try {
          if (statSync(target).isFile()) css.add(relative(SRC_DIR, target));
        } catch {
          // ignore
        }
      } else {
        for (const cand of [`${target}.ts`, resolve(target, 'index.ts')]) {
          try {
            if (statSync(cand).isFile()) {
              visit(cand);
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }
  visit(entryFile);
  return { ts, css };
}

function extractHtmlClasses(tsText: string): Set<string> {
  const classes = new Set<string>();
  for (const m of tsText.matchAll(/class="([^"]*)"/g)) {
    const raw = m[1]!;
    for (const tok of raw.replace(/\$\{[^}]*\}/g, ' ').split(/\s+/)) {
      if (/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(tok)) classes.add(tok);
    }
    for (const expr of raw.matchAll(/\$\{([^}]*)\}/g)) {
      for (const lit of expr[1]!.matchAll(/['"]([^'"]+)['"]/g)) {
        for (const tok of lit[1]!.split(/\s+/)) {
          if (/^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(tok)) classes.add(tok);
        }
      }
    }
  }
  for (const m of tsText.matchAll(/classList\.(?:add|remove|toggle)\(\s*['"]([a-zA-Z0-9_-]+)['"]/g)) {
    classes.add(m[1]!);
  }
  return classes;
}

describe('懒加载模块 CSS 闭包完整性', () => {
  it('基础样式包含 .sr-only 与 textarea.note，避免首屏或子页在未访问拾光页前样式缺失', () => {
    const baseCss = readFileSync(resolve(SRC_DIR, 'styles/base.css'), 'utf8');
    expect(baseCss).toMatch(/\.sr-only\s*\{/);
    expect(baseCss).toMatch(/textarea\.note\s*\{/);
  });

  it('首屏入口及每个懒加载入口所用的 CSS 类均已包含在自身或基础 CSS 闭包内', () => {
    const cssFiles = walkFiles(SRC_DIR, '.css');
    const cssClasses = new Map<string, Set<string>>();
    const definedBy = new Map<string, string[]>();
    for (const file of cssFiles) {
      const rel = relative(SRC_DIR, file);
      const classes = extractCssClasses(readFileSync(file, 'utf8'));
      cssClasses.set(rel, classes);
      for (const c of classes) {
        const list = definedBy.get(c) ?? [];
        list.push(rel);
        definedBy.set(c, list);
      }
    }

    const tsFiles = walkFiles(SRC_DIR, '.ts');
    const dynEntries = new Set<string>();
    for (const file of tsFiles) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        const target = resolve(dirname(file), m[1]!);
        for (const cand of [`${target}.ts`, resolve(target, 'index.ts')]) {
          try {
            if (statSync(cand).isFile()) {
              dynEntries.add(cand);
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    const mainEntry = resolve(SRC_DIR, 'main.ts');
    const baseClosure = staticClosure(mainEntry);
    // 作用域修饰类（如 .rc-amount.expense / .tm-bars .income），非独立样式类
    const scopedModifiers = new Set(['expense', 'income']);

    const violations: string[] = [];
    for (const entry of [mainEntry, ...[...dynEntries].sort()]) {
      const relEntry = relative(SRC_DIR, entry);
      const closure = entry === mainEntry ? baseClosure : staticClosure(entry);
      const availClasses = new Set<string>();
      for (const cfile of new Set([...baseClosure.css, ...closure.css])) {
        for (const c of cssClasses.get(cfile) ?? []) availClasses.add(c);
      }
      const checkedTs = entry === mainEntry ? closure.ts : new Set([...closure.ts].filter((f) => !baseClosure.ts.has(f)));
      for (const relTs of checkedTs) {
        const used = extractHtmlClasses(readFileSync(resolve(SRC_DIR, relTs), 'utf8'));
        for (const c of used) {
          if (scopedModifiers.has(c)) continue;
          if (!availClasses.has(c) && definedBy.has(c)) {
            violations.push(`${relEntry} -> ${relTs} uses .${c} (only in ${definedBy.get(c)!.join(', ')})`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
