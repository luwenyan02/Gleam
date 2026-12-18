import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const appRoot = resolve(__dirname, '../..');
const pkg = JSON.parse(readFileSync(resolve(appRoot, 'package.json'), 'utf8')) as { version: string };
const isLive = process.env.GLEAM_EVAL_LIVE === '1';

export default defineConfig({
  root: appRoot,
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  test: {
    include: ['eval/agent-lite/runner.eval.ts'],
    environment: 'node',
    pool: 'forks',
    maxWorkers: 1,
    fileParallelism: false,
    passWithNoTests: false,
    testTimeout: isLive ? 150_000 : 15_000,
  },
});
