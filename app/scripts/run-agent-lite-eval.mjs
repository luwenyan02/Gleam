import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_DIR = resolve(APP_DIR, '..');

function parseArgs(argv) {
  let engine = 'lite';
  let live = false;
  for (const arg of argv) {
    if (arg.startsWith('--engine=')) {
      const val = arg.slice('--engine='.length);
      if (val === 'lite' || val === 'legacy') engine = val;
      else throw new Error(`不支持的引擎参数：${val}`);
    } else if (arg === '--live') {
      live = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return { engine, live };
}

function resolveShortSha() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT_DIR, encoding: 'utf8' }).trim() || 'nogit';
  } catch {
    return 'nogit';
  }
}

export function main(argv = process.argv.slice(2)) {
  const { engine, live } = parseArgs(argv);
  if (live) {
    if (process.env.GLEAM_EVAL_LIVE !== '1' || !process.env.GLEAM_EVAL_API_KEY?.trim()) {
      console.error('拒绝执行 live 评测：必须显式传入 --live，且同时设置 GLEAM_EVAL_LIVE=1 与非空 GLEAM_EVAL_API_KEY。');
      process.exit(2);
    }
  }

  const env = {
    ...process.env,
    GLEAM_EVAL_ENGINE: engine,
    ...(live ? { GLEAM_EVAL_LIVE: '1' } : { GLEAM_EVAL_LIVE: '0' }),
  };

  const vitestBin = join(APP_DIR, 'node_modules', 'vitest', 'vitest.mjs');
  const res = spawnSync(process.execPath, [vitestBin, 'run', '--config', 'eval/agent-lite/vitest.config.ts'], {
    cwd: APP_DIR,
    env,
    stdio: 'inherit',
  });

  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }

  const summaryPath = join(ROOT_DIR, '.tmp', 'eval', resolveShortSha(), engine, 'summary.json');
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
  console.log(
    `[agent-lite-eval] engine=${summary.engine} mode=${summary.mode} passed=${summary.passed}/${summary.total} avgSteps=${summary.avgSteps} durationMs=${summary.durationMs}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
