import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadEvalCases, runSingleEvalCase } from '../eval/agent-lite/harness';

const EVAL_ROOT = resolve(__dirname, '../eval/agent-lite');

function collectTextFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) files.push(...collectTextFiles(full));
    else if (/\.(json|ts|mjs|md)$/i.test(name)) files.push(full);
  }
  return files;
}

describe('agent-lite 40-case eval harness integrity', () => {
  it('6 类共加载 40 条唯一评测用例，且零出现历史盲测编号', () => {
    const cases = loadEvalCases();
    expect(cases).toHaveLength(40);
    const ids = new Set(cases.map((c) => c.id));
    expect(ids.size).toBe(40);

    const files = collectTextFiles(EVAL_ROOT);
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content).not.toMatch(/\b(?:S(?:0[1-9]|[12]\d|30)|B(?:0[1-9]|1\d|20))\b/);
    }
  });

  it('离线运行用例时零次触发真实 fetch 网络请求', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const cases = loadEvalCases();
      const ledgerCase = cases.find((c) => c.id === 'eval_ledger_01')!;
      const res = await runSingleEvalCase(ledgerCase, { engine: 'lite', live: false });
      expect(res.passed).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
