import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_DIR = resolve(APP_DIR, '..');

function parseArgs(argv) {
  let engine = 'lite';
  let live = false;
  let model = process.env.GLEAM_EVAL_MODEL || 'qwen4-max';
  let baseUrl = process.env.GLEAM_EVAL_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  let cases = process.env.GLEAM_EVAL_CASES || '';
  let maxRequests = process.env.GLEAM_EVAL_MAX_REQUESTS || '300';

  for (const arg of argv) {
    if (arg.startsWith('--engine=')) {
      const val = arg.slice('--engine='.length);
      if (val === 'lite' || val === 'legacy') engine = val;
      else throw new Error(`不支持的引擎参数：${val}`);
    } else if (arg === '--live') {
      live = true;
    } else if (arg.startsWith('--model=')) {
      model = arg.slice('--model='.length).trim();
    } else if (arg.startsWith('--base-url=')) {
      baseUrl = arg.slice('--base-url='.length).trim();
    } else if (arg.startsWith('--cases=')) {
      cases = arg.slice('--cases='.length).trim();
    } else if (arg.startsWith('--max-requests=')) {
      maxRequests = arg.slice('--max-requests='.length).trim();
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return { engine, live, model, baseUrl, cases, maxRequests };
}

function resolveShortSha() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT_DIR, encoding: 'utf8' }).trim() || 'nogit';
  } catch {
    return 'nogit';
  }
}

export function main(argv = process.argv.slice(2)) {
  const { engine, live, model, baseUrl, cases, maxRequests } = parseArgs(argv);
  if (live) {
    const hasExplicitKey = Boolean(process.env.GLEAM_EVAL_API_KEY?.trim());
    const hasDashKey = process.env.GLEAM_EVAL_USE_DASHSCOPE === '1' && Boolean(process.env.DASHSCOPE_API_KEY?.trim());
    if (process.env.GLEAM_EVAL_LIVE !== '1' || (!hasExplicitKey && !hasDashKey)) {
      console.error(
        '拒绝执行 live 评测：必须显式传入 --live，设置 GLEAM_EVAL_LIVE=1，并提供 GLEAM_EVAL_API_KEY 或 GLEAM_EVAL_USE_DASHSCOPE=1 + DASHSCOPE_API_KEY。',
      );
      process.exit(2);
    }
  }

  const env = {
    ...process.env,
    GLEAM_EVAL_ENGINE: engine,
    GLEAM_EVAL_MODEL: model,
    GLEAM_EVAL_BASE_URL: baseUrl,
    GLEAM_EVAL_CASES: cases,
    GLEAM_EVAL_MAX_REQUESTS: maxRequests,
    ...(live ? { GLEAM_EVAL_LIVE: '1' } : { GLEAM_EVAL_LIVE: '0' }),
  };

  const vitestBin = join(APP_DIR, 'node_modules', 'vitest', 'vitest.mjs');
  const res = spawnSync(process.execPath, [vitestBin, 'run', '--config', 'eval/agent-lite/vitest.config.ts'], {
    cwd: APP_DIR,
    env,
    stdio: 'inherit',
  });

  const safeModel = model.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const summaryPath = live
    ? join(ROOT_DIR, '.tmp', 'eval', resolveShortSha(), safeModel, engine, 'summary.json')
    : join(ROOT_DIR, '.tmp', 'eval', resolveShortSha(), engine, 'summary.json');

  if (existsSync(summaryPath)) {
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    console.log(
      `[agent-lite-eval] engine=${summary.engine} model=${summary.model} mode=${summary.mode} passed=${summary.passed}/${summary.total} avgSteps=${summary.avgSteps} avgLlmCalls=${summary.avgLlmCalls} totalTokens=${summary.totalTokens} durationMs=${summary.durationMs}`,
    );
  }

  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
