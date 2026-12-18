import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { loadEvalCases, resolveEvalConfig, runSingleEvalCase, type TrajectoryRecord } from './harness';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(HERE, '../..');
const ROOT_DIR = resolve(APP_DIR, '..');

function resolveShortSha(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT_DIR, encoding: 'utf8' }).trim() || 'nogit';
  } catch {
    return 'nogit';
  }
}

const LIVE = process.env.GLEAM_EVAL_LIVE === '1';
const ENGINE: 'lite' | 'legacy' = process.env.GLEAM_EVAL_ENGINE === 'legacy' ? 'legacy' : 'lite';
const cfg = resolveEvalConfig();
const SAFE_MODEL = cfg.model.replace(/[^a-zA-Z0-9._-]+/g, '_');

const ALL_CASES = loadEvalCases().filter((c) => {
  if (cfg.caseFilter && !cfg.caseFilter.has(c.id)) return false;
  if (LIVE && c.liveSkip) return false;
  return true;
});

const OUT_DIR = LIVE
  ? join(ROOT_DIR, '.tmp', 'eval', resolveShortSha(), SAFE_MODEL, ENGINE)
  : join(ROOT_DIR, '.tmp', 'eval', resolveShortSha(), ENGINE);

describe(`agent-lite eval harness (${ENGINE} / ${LIVE ? cfg.model : 'offline'})`, () => {
  const trajectories: TrajectoryRecord[] = [];
  const suiteStart = Date.now();
  const budget = { used: 0, max: cfg.maxRequests };

  beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const evalCase of ALL_CASES) {
    it(`[${evalCase.category}] ${evalCase.id}: ${evalCase.title}`, async () => {
      const record = await runSingleEvalCase(evalCase, {
        engine: ENGINE,
        live: LIVE,
        model: cfg.model,
        baseUrl: cfg.baseUrl,
        budget,
      });
      trajectories.push(record);
      writeFileSync(join(OUT_DIR, `${evalCase.id}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
      if (!record.passed) throw new Error(record.error || 'eval case failed');
    });
  }

  afterAll(() => {
    const total = trajectories.length;
    const passed = trajectories.filter((t) => t.passed).length;
    const avg = (fn: (t: TrajectoryRecord) => number) =>
      total ? Number((trajectories.reduce((s, t) => s + fn(t), 0) / total).toFixed(2)) : 0;

    const byCategory: Record<string, { total: number; passed: number }> = {};
    for (const t of trajectories) {
      const entry = (byCategory[t.category] ??= { total: 0, passed: 0 });
      entry.total++;
      if (t.passed) entry.passed++;
    }

    const summary = {
      engine: ENGINE,
      model: LIVE ? cfg.model : 'offline',
      mode: LIVE ? 'live' : 'offline',
      total,
      passed,
      failed: total - passed,
      avgSteps: avg((t) => t.stepsTotal),
      avgLlmCalls: avg((t) => t.llmCalls),
      avgConfirmCalls: avg((t) => t.confirmCallsTotal),
      avgDurationMs: avg((t) => t.durationMs),
      promptTokens: trajectories.reduce((s, t) => s + t.promptTokens, 0),
      completionTokens: trajectories.reduce((s, t) => s + t.completionTokens, 0),
      totalTokens: trajectories.reduce((s, t) => s + t.totalTokens, 0),
      durationMs: Date.now() - suiteStart,
      byCategory,
      failedCases: trajectories
        .filter((t) => !t.passed)
        .map((t) => ({ caseId: t.caseId, category: t.category, title: t.title, error: t.error ?? '' })),
      outDir: OUT_DIR,
    };
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(join(OUT_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  });
});
