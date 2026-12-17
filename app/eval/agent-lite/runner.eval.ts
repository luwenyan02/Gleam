import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { loadEvalCases, runSingleEvalCase, type TrajectoryRecord } from './harness';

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

const ALL_CASES = loadEvalCases();
const ENGINE: 'lite' | 'legacy' = process.env.GLEAM_EVAL_ENGINE === 'legacy' ? 'legacy' : 'lite';
const LIVE = process.env.GLEAM_EVAL_LIVE === '1' && Boolean(process.env.GLEAM_EVAL_API_KEY?.trim());
const OUT_DIR = join(ROOT_DIR, '.tmp', 'eval', resolveShortSha(), ENGINE);

describe(`agent-lite 40-case eval harness (${ENGINE})`, () => {
  const trajectories: TrajectoryRecord[] = [];
  const suiteStart = Date.now();

  beforeAll(() => {
    mkdirSync(OUT_DIR, { recursive: true });
  });

  for (const evalCase of ALL_CASES) {
    it(`[${evalCase.category}] ${evalCase.id}: ${evalCase.title}`, async () => {
      const record = await runSingleEvalCase(evalCase, { engine: ENGINE, live: LIVE });
      trajectories.push(record);
      writeFileSync(join(OUT_DIR, `${evalCase.id}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
      if (!record.passed) throw new Error(record.error || 'eval case failed');
    });
  }

  afterAll(() => {
    const passed = trajectories.filter((t) => t.passed).length;
    const total = trajectories.length;
    const avgSteps = total ? Number((trajectories.reduce((s, t) => s + t.stepsTotal, 0) / total).toFixed(2)) : 0;
    const summary = {
      engine: ENGINE,
      mode: LIVE ? 'live' : 'offline',
      total,
      passed,
      failed: total - passed,
      avgSteps,
      durationMs: Date.now() - suiteStart,
      outDir: OUT_DIR,
    };
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(join(OUT_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  });
});
