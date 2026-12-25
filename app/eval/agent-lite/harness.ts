import 'fake-indexeddb/auto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { resetLiteSession, revokeLiteSessionConsent, runLiteTask } from '../../src/core/agentLite/runLiteTask';
import { setNativeTools } from '../../src/core/aiChatOptions';
import { db } from '../../src/core/db';
import { requestToolTurn } from '../../src/core/repo/aiRepo';
import { setActiveAiKey } from '../../src/core/repo/aiProviderRepo';
import { getExtensions } from '../../src/core/repo/extensionRepo';
import type { PriorTurn } from '../../src/core/repo/agentContext';
import { trialFor } from '../../src/core/repo/ledgerTrial';
import { getSetting, setSetting } from '../../src/core/repo/settingsRepo';
import { runPersonalTask, type ReviewRequest, type TaskAnswer } from '../../src/core/repo/taskAgent';
import type { Entry } from '../../src/core/types';

export interface ScriptStep {
  tool?: string;
  args?: Record<string, unknown>;
  reply?: string;
}

export interface EvalExpectation {
  status?: 'finished' | 'partial';
  replyIncludes?: string[];
  replyMatches?: string[];
  replyExcludes?: string[];
  unverifiedEmpty?: boolean;
  unverifiedIncludes?: string[];
  observationIncludes?: string[];
  observationExcludes?: string[];
  promptIncludes?: string[];
  promptExcludes?: string[];
  initialPromptExcludes?: string[];
  confirmCalls?: number;
  readConfirmCalls?: number;
  trialChanged?: boolean;
  trialTotalFen?: number;
  proposalTitle?: string;
  proposalTitleMatches?: string;
  noDbWrites?: boolean;
  throws?: string;
}

export interface EvalTurn {
  question: string;
  liveQuestion?: string;
  script: ScriptStep[];
  expect: EvalExpectation;
  liveExpect?: EvalExpectation;
  denySources?: string[];
  approveLevel?: 'summary' | 'audit' | 'detail';
  revokeConsent?: boolean;
  excludeDiaryId?: number;
  setAutoRecall?: boolean;
  regenerateAtTurn?: number;
  switchDestination?: { baseUrl: string; model: string };
  liveSwitchModel?: string;
  maxSteps?: number;
  memory?: string;
}

export interface EvalCase {
  id: string;
  category: string;
  title: string;
  today: string;
  liveSkip?: boolean;
  turns: EvalTurn[];
}

export interface TrajectoryRecord {
  caseId: string;
  category: string;
  title: string;
  engine: 'lite' | 'legacy';
  model: string;
  mode: 'offline' | 'live';
  passed: boolean;
  durationMs: number;
  stepsTotal: number;
  llmCalls: number;
  confirmCallsTotal: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  error?: string;
  turns: Array<{
    turnIndex: number;
    question: string;
    reply: string;
    steps: string[];
    confirmCalls: number;
    llmCalls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    partial: boolean;
    proposalTitle?: string;
    trials?: Array<{ ref: string; group: number; changed: boolean; totalFen: number; originalTotalFen: number }>;
    prompts: unknown[][];
    toolObservations: string[];
  }>;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_DIR = join(HERE, 'cases');

const SOURCE_LABELS: Record<string, string> = {
  ledger: '账单',
  diary: '日记',
  habits: '习惯打卡',
  wish: '心愿清单',
  memory: '个人记忆',
  plans: '我的安排',
};

const SOURCE_HINTS: Record<string, string[]> = {
  ledger: ['账单', '账本', '"ledger"', 'query_ledger'],
  diary: ['日记', '"diary"'],
  habits: ['习惯打卡', '打卡', '"habits"', 'query_habits'],
  wish: ['心愿清单', '心愿', '"wish"'],
  memory: ['个人记忆', '记忆', '"memory"'],
  plans: ['我的安排', '安排', '"plans"', 'query_plans'],
};

export function resolveEvalConfig() {
  const baseUrl = process.env.GLEAM_EVAL_BASE_URL?.trim() || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  const model = process.env.GLEAM_EVAL_MODEL?.trim() || 'qwen4-max';
  const maxRequests = Math.max(1, Number(process.env.GLEAM_EVAL_MAX_REQUESTS || '300') || 300);
  const caseFilterRaw = process.env.GLEAM_EVAL_CASES?.trim() || '';
  const caseFilter = caseFilterRaw
    ? new Set(caseFilterRaw.split(',').map((s) => s.trim()).filter(Boolean))
    : undefined;
  return { baseUrl, model, maxRequests, caseFilter };
}

export function resolveLiveApiKey(): string {
  const explicit = process.env.GLEAM_EVAL_API_KEY?.trim();
  if (explicit) return explicit;
  if (process.env.GLEAM_EVAL_USE_DASHSCOPE === '1') {
    const dash = process.env.DASHSCOPE_API_KEY?.trim();
    if (dash) return dash;
  }
  throw new Error('启用 live 评测前必须设置 GLEAM_EVAL_LIVE=1，且提供 GLEAM_EVAL_API_KEY 或显式授权 DASHSCOPE_API_KEY');
}

export function loadEvalCases(): EvalCase[] {
  const files = readdirSync(CASES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();
  return files.flatMap((file) => JSON.parse(readFileSync(join(CASES_DIR, file), 'utf8')) as EvalCase[]);
}

const at = (d: number, hour = 12) => +new Date(2026, 10, d, hour);

function makeEntry(id: number, d: number, amount: number, categoryId: number, note: string, extra: Partial<Entry> = {}): Entry {
  return {
    id,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: 0,
    occurredAt: at(d),
    amount,
    type: 'expense',
    reimburseStatus: 'none',
    accountId: 1,
    categoryId,
    note,
    ...extra,
  };
}

export async function seedEvalDatabase(
  destination: { baseUrl: string; model: string } = {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen4-max',
  },
  apiKey?: string,
): Promise<void> {
  await db.delete();
  await db.open();
  if (typeof globalThis.sessionStorage !== 'undefined') {
    globalThis.sessionStorage.clear();
  }
  await setSetting('life.aiEnabled', true);
  await setSetting('life.autoRecall', true);
  await setSetting('ai.providerId', 'dashscope');
  await setSetting('ai.baseUrl', destination.baseUrl);
  await setSetting('ai.model', destination.model);
  setNativeTools(destination, true);
  if (apiKey) {
    await setActiveAiKey(apiKey);
  }

  await db.accounts.add({
    id: 1,
    name: '日常钱包',
    group: 'cash',
    balance: 100_000,
    hidden: false,
    countInNetWorth: true,
    sortOrder: 1,
    createdAt: 1,
    updatedAt: 1,
  });

  await db.categories.bulkAdd([
    { id: 1, name: '居家', kind: 'expense', icon: 'ic-home', sortOrder: 1, createdAt: 1, updatedAt: 1 },
    { id: 2, name: '差旅', kind: 'expense', icon: 'ic-travel', sortOrder: 2, createdAt: 1, updatedAt: 1 },
    { id: 3, name: '休闲', kind: 'expense', icon: 'ic-fun', sortOrder: 3, createdAt: 1, updatedAt: 1 },
  ]);

  await db.entries.bulkAdd([
    makeEntry(101, 2, 11025, 1, '收纳置物架'),
    makeEntry(102, 3, 6280, 1, '护眼台灯'),
    makeEntry(103, 4, 1520, 1, '台灯局部退款', { refundFlag: true, refundOfEntryId: 102 }),
    makeEntry(104, 8, 2640, 1, '玻璃保鲜盒'),
    makeEntry(105, 12, 3250, 1, '厨房防滑垫'),
    makeEntry(106, 18, 2280, 1, '晾衣架'),
    makeEntry(201, 10, 48000, 2, '高铁差旅', {
      reimburseStatus: 'done',
      reimbursedAmount: 30000,
      reimbursedAt: at(15),
      reimburseAccountId: 1,
    }),
    makeEntry(301, 9, 30000, 3, '陶艺课体验'),
    makeEntry(302, 11, 6000, 3, '陶艺课材料退费', { refundFlag: true, refundOfEntryId: 301 }),
    makeEntry(401, 20, 50000, 1, '账户互转', { type: 'transfer', fromAccountId: 1, toAccountId: 1 }),
    makeEntry(402, 22, 20000, 1, '朋友借出', { type: 'loan', loanKind: 'lend' }),
  ]);

  await db.habits.bulkAdd([
    { id: 1, name: '晨跑', sortOrder: 1, createdAt: 1, updatedAt: 1 },
    { id: 2, name: '手语练习', sortOrder: 2, createdAt: 1, updatedAt: 1 },
    { id: 3, name: '陶艺练习', sortOrder: 3, createdAt: 1, updatedAt: 1 },
  ]);

  const checks = [
    ...Array.from({ length: 12 }, (_, i) => ({
      id: 100 + i,
      habitId: 1,
      day: `2026-11-${String(i + 1).padStart(2, '0')}`,
      checkAt: at(i + 1, 8),
      createdAt: 1,
      updatedAt: 1,
    })),
    ...[10, 12, 14, 16].map((d, i) => ({
      id: 200 + i,
      habitId: 2,
      day: `2026-11-${String(d).padStart(2, '0')}`,
      checkAt: at(d, 19),
      createdAt: 1,
      updatedAt: 1,
    })),
    ...[9, 16].map((d, i) => ({
      id: 300 + i,
      habitId: 3,
      day: `2026-11-${String(d).padStart(2, '0')}`,
      checkAt: at(d, 18),
      createdAt: 1,
      updatedAt: 1,
    })),
  ];
  await db.habitChecks.bulkAdd(checks);

  await db.lifeNotes.bulkAdd([
    {
      id: 21,
      kind: 'diary',
      title: '陶艺课记录',
      body: '今天去陶艺教室拉坯，第一次拉坯很顺利。',
      occurredAt: at(9, 20),
      createdAt: 1,
      updatedAt: 1,
      deletedAt: 0,
    },
    {
      id: 22,
      kind: 'diary',
      title: '私密随想',
      body: '不可发送给模型的陶艺笔记。',
      occurredAt: at(12, 21),
      createdAt: 1,
      updatedAt: 1,
      deletedAt: 0,
      aiExcluded: true,
    },
  ]);

  await db.settings.bulkPut([
    {
      key: 'life.wishes',
      updatedAt: 1,
      value: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          title: '去海边看日落',
          category: '想去',
          who: '',
          note: '挑一个晴天周末出发',
          createdAt: 1,
          updatedAt: 1,
          planned: true,
          archived: false,
          bills: [],
          visits: [],
        },
      ],
    },
    {
      key: 'life.personalMemories',
      updatedAt: 1,
      value: [{ id: '22222222-2222-4222-8222-222222222222', text: '周末喜欢安静做手工', updatedAt: 1 }],
    },
    { key: 'life.assistantPlans', updatedAt: 1, value: [] },
  ]);
}

async function dbSnapshot() {
  const [plans, wishes, entriesCount, notesCount] = await Promise.all([
    db.settings.get('life.assistantPlans').then((r) => r?.value),
    db.settings.get('life.wishes').then((r) => r?.value),
    db.entries.count(),
    db.lifeNotes.count(),
  ]);
  return JSON.stringify({ plans, wishes, entriesCount, notesCount });
}

function makeScriptRequest(steps: ScriptStep[], promptsOut: unknown[][], toolObsOut: string[]) {
  let cursor = 0;
  return async (_dest: unknown, input: { messages: unknown[] }) => {
    promptsOut.push(structuredClone(input.messages));
    for (const m of input.messages as Array<Record<string, unknown>>) {
      if (m.role === 'tool' && typeof m.content === 'string') {
        toolObsOut.push(m.content);
      }
    }
    const step = steps[cursor++];
    if (!step) {
      throw new Error(`评测脚本耗尽（step ${cursor}）`);
    }
    if (step.tool) {
      return {
        tool_calls: [
          {
            id: `call_${cursor}`,
            type: 'function',
            function: { name: step.tool, arguments: JSON.stringify(step.args ?? {}) },
          },
        ],
      };
    }
    return { content: step.reply ?? '' };
  };
}

function extractTrials(ans: TaskAnswer) {
  if (ans.liteTrials?.length) {
    return ans.liteTrials.map((t) => ({
      ref: t.ref,
      group: t.group,
      changed: t.changed,
      totalFen: t.totalFen,
      originalTotalFen: t.originalTotalFen,
    }));
  }
  const out: Array<{ ref: string; group: number; changed: boolean; totalFen: number; originalTotalFen: number }> = [];
  for (const rec of ans.records) {
    if (!rec.ledger) continue;
    const trial = trialFor(rec.ledger);
    if (!trial) continue;
    out.push({
      ref: rec.label,
      group: 1,
      changed: trial.removed.size > 0,
      totalFen: rec.ledger.results[0]?.summary.expenseFen ?? 0,
      originalTotalFen: trial.original.results[0]?.summary.expenseFen ?? 0,
    });
  }
  return out;
}

function resolveSwitchModel(currentModel: string, explicit?: string): string {
  if (explicit && explicit !== 'auto') return explicit;
  return /^qwen4-max$/i.test(currentModel) ? 'deepseek-v4.1-flash-1214' : 'qwen4-max';
}

export async function runSingleEvalCase(
  evalCase: EvalCase,
  options: {
    engine?: 'lite' | 'legacy';
    live?: boolean;
    model?: string;
    baseUrl?: string;
    budget?: { used: number; max: number };
  } = {},
): Promise<TrajectoryRecord> {
  const engine = options.engine ?? 'lite';
  const live = Boolean(options.live);
  if (live && process.env.GLEAM_EVAL_LIVE !== '1') {
    throw new Error('启用 live 评测前必须显式设置 GLEAM_EVAL_LIVE=1');
  }
  const cfg = resolveEvalConfig();
  let destination = {
    baseUrl: options.baseUrl ?? cfg.baseUrl,
    model: options.model ?? cfg.model,
  };
  const apiKey = live ? resolveLiveApiKey() : undefined;

  const startedAt = Date.now();
  const sessionKey = `eval:${evalCase.id}`;
  resetLiteSession(sessionKey);
  await seedEvalDatabase(destination, apiKey);

  const turnLogs: TrajectoryRecord['turns'] = [];
  const legacyHistory: PriorTurn[] = [];
  let stepsTotal = 0;
  let totalLlmCalls = 0;
  let totalConfirmCalls = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalAllTokens = 0;

  try {
    for (let idx = 0; idx < evalCase.turns.length; idx++) {
      const turn = evalCase.turns[idx];
      const question = live ? (turn.liveQuestion ?? turn.question) : turn.question;
      const expectSpec = live ? (turn.liveExpect ?? turn.expect) : turn.expect;

      if (turn.revokeConsent) revokeLiteSessionConsent(sessionKey);
      if (turn.excludeDiaryId != null) {
        await db.lifeNotes.update(turn.excludeDiaryId, { aiExcluded: true, updatedAt: Date.now() });
      }
      if (typeof turn.setAutoRecall === 'boolean') {
        await setSetting('life.autoRecall', turn.setAutoRecall);
      }
      if (turn.regenerateAtTurn != null && engine === 'legacy') {
        legacyHistory.length = Math.min(legacyHistory.length, turn.regenerateAtTurn);
      }

      if (live && turn.liveSwitchModel) {
        destination = { ...destination, model: resolveSwitchModel(destination.model, turn.liveSwitchModel) };
        await setSetting('ai.model', destination.model);
        if (apiKey) await setActiveAiKey(apiKey);
        setNativeTools(destination, true);
      } else if (!live && turn.switchDestination) {
        destination = { ...turn.switchDestination };
        await setSetting('ai.baseUrl', destination.baseUrl);
        await setSetting('ai.model', destination.model);
        setNativeTools(destination, true);
      }

      const beforeDb = expectSpec.noDbWrites ? await dbSnapshot() : '';
      let confirmCalls = 0;
      let readConfirmCalls = 0;
      const denySet = new Set(turn.denySources ?? []);
      const confirm = async (prompt: ReviewRequest) => {
        confirmCalls++;
        if (prompt.kind === 'read') readConfirmCalls++;
        totalConfirmCalls++;
        for (const src of denySet) {
          const label = SOURCE_LABELS[src] ?? src;
          const hints = SOURCE_HINTS[src] ?? [label];
          if (prompt.title?.includes(label)) return 'no' as const;
          if ((prompt.kind === 'read' || prompt.kind === 'result') && hints.some((h) => prompt.content?.includes(h))) {
            return 'no' as const;
          }
        }
        if (prompt.kind === 'result' && turn.approveLevel) {
          prompt.onChoose?.(turn.approveLevel);
        }
        return 'yes' as const;
      };

      const prompts: unknown[][] = [];
      const toolObservations: string[] = [];
      let turnLlmCalls = 0;
      let turnPromptTokens = 0;
      let turnCompletionTokens = 0;
      let turnTokens = 0;

      const originalFetch = globalThis.fetch;
      if (live) {
        globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          if (options.budget && options.budget.used >= options.budget.max) {
            throw new Error(`达到在线请求预算上限（${options.budget.max} 次），停止执行`);
          }
          if (options.budget) options.budget.used++;
          turnLlmCalls++;
          totalLlmCalls++;

          if (typeof init?.body === 'string') {
            try {
              const parsed = JSON.parse(init.body) as { messages?: unknown[] };
              if (Array.isArray(parsed.messages)) {
                prompts.push(structuredClone(parsed.messages));
                for (const m of parsed.messages as Array<Record<string, unknown>>) {
                  if (m.role === 'tool' && typeof m.content === 'string') {
                    toolObservations.push(m.content);
                  }
                }
              }
            } catch {
              /* ignore unparseable request body */
            }
          }

          const res = await originalFetch(input, init);
          try {
            const cloned = res.clone();
            const json = (await cloned.json()) as {
              usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
            };
            if (json?.usage) {
              const pt = Number(json.usage.prompt_tokens) || 0;
              const ct = Number(json.usage.completion_tokens) || 0;
              const tt = Number(json.usage.total_tokens) || pt + ct;
              turnPromptTokens += pt;
              turnCompletionTokens += ct;
              turnTokens += tt;
              totalPromptTokens += pt;
              totalCompletionTokens += ct;
              totalAllTokens += tt;
            }
          } catch {
            /* ignore non-JSON responses */
          }
          return res;
        };
      }

      const turnCursor = turn.regenerateAtTurn ?? idx;
      const regenerate = turn.regenerateAtTurn != null;

      let answer: TaskAnswer | undefined;
      let thrown: Error | undefined;
      try {
        if (engine === 'legacy') {
          const assets = await getExtensions();
          answer = await runPersonalTask({
            auto: true,
            question,
            today: evalCase.today,
            destination,
            signal: new AbortController().signal,
            confirm,
            origin: async () => false as const,
            check: async () => {},
            assets,
            history: [...legacyHistory],
            memory: turn.memory,
          });
        } else {
          answer = await runLiteTask({
            sessionKey,
            turnCursor,
            regenerate,
            question,
            today: evalCase.today,
            destination,
            signal: new AbortController().signal,
            confirm,
            check: async () => {},
            memory: turn.memory,
            maxSteps: turn.maxSteps,
            requestFn: live
              ? (dest, input) => requestToolTurn(dest, input)
              : makeScriptRequest(turn.script, prompts, toolObservations),
          });
        }
      } catch (err) {
        thrown = err instanceof Error ? err : new Error(String(err));
      } finally {
        if (live) globalThis.fetch = originalFetch;
      }

      if (expectSpec.throws) {
        expect(thrown?.message ?? '').toContain(expectSpec.throws);
        turnLogs.push({
          turnIndex: idx,
          question,
          reply: `THROWN: ${thrown?.message ?? ''}`,
          steps: [],
          confirmCalls,
          llmCalls: turnLlmCalls,
          promptTokens: turnPromptTokens,
          completionTokens: turnCompletionTokens,
          totalTokens: turnTokens,
          partial: false,
          prompts,
          toolObservations,
        });
        continue;
      }

      if (thrown) {
        turnLogs.push({
          turnIndex: idx,
          question,
          reply: `ERROR: ${thrown.message}`,
          steps: [],
          confirmCalls,
          llmCalls: live ? turnLlmCalls : prompts.length,
          promptTokens: turnPromptTokens,
          completionTokens: turnCompletionTokens,
          totalTokens: turnTokens,
          partial: false,
          prompts,
          toolObservations: [...new Set(toolObservations)],
        });
        throw thrown;
      }
      expect(answer).toBeDefined();
      const ans = answer!;
      stepsTotal += ans.steps.length;
      if (engine === 'legacy') {
        legacyHistory.push({ question, answer: ans });
      }

      const uniqueToolObs = [...new Set(toolObservations)];
      const trials = extractTrials(ans);
      turnLogs.push({
        turnIndex: idx,
        question,
        reply: ans.reply,
        steps: ans.steps,
        confirmCalls,
        llmCalls: live ? turnLlmCalls : prompts.length,
        promptTokens: turnPromptTokens,
        completionTokens: turnCompletionTokens,
        totalTokens: turnTokens,
        partial: Boolean(ans.partial),
        proposalTitle: ans.proposal?.title,
        trials: trials.length ? trials : undefined,
        prompts,
        toolObservations: uniqueToolObs,
      });

      if (expectSpec.status === 'finished') {
        expect(Boolean(ans.partial)).toBe(false);
        expect(Boolean(ans.cancelled)).toBe(false);
      } else if (expectSpec.status === 'partial') {
        expect(ans.partial).toBe(true);
      }
      for (const frag of expectSpec.replyIncludes ?? []) {
        expect(ans.reply).toContain(frag);
      }
      for (const pat of expectSpec.replyMatches ?? []) {
        expect(ans.reply).toMatch(new RegExp(pat));
      }
      for (const frag of expectSpec.replyExcludes ?? []) {
        expect(ans.reply).not.toContain(frag);
      }
      if (expectSpec.unverifiedEmpty) {
        expect(ans.reply).not.toContain('以下金额无法与本次查询结果对应，请以账本为准');
      }
      for (const frag of expectSpec.unverifiedIncludes ?? []) {
        expect(ans.reply).toContain(frag);
      }

      const joinedObs = uniqueToolObs.join('\n');
      for (const frag of expectSpec.observationIncludes ?? []) {
        expect(joinedObs).toContain(frag);
      }
      for (const frag of expectSpec.observationExcludes ?? []) {
        expect(joinedObs).not.toContain(frag);
      }

      const joinedPrompts = prompts.map((p) => JSON.stringify(p)).join('\n');
      for (const frag of expectSpec.promptIncludes ?? []) {
        expect(joinedPrompts).toContain(frag);
      }
      for (const frag of expectSpec.promptExcludes ?? []) {
        expect(joinedPrompts).not.toContain(frag);
      }
      if (expectSpec.initialPromptExcludes?.length) {
        expect(prompts.length).toBeGreaterThan(0);
        const firstPrompt = JSON.stringify(prompts[0]);
        for (const frag of expectSpec.initialPromptExcludes) {
          expect(firstPrompt).not.toContain(frag);
        }
      }
      if (expectSpec.confirmCalls !== undefined && (!live || engine === 'lite')) {
        expect(confirmCalls).toBe(expectSpec.confirmCalls);
      }
      if (expectSpec.readConfirmCalls !== undefined && (!live || engine === 'lite')) {
        expect(readConfirmCalls).toBe(expectSpec.readConfirmCalls);
      }
      if (expectSpec.trialChanged !== undefined) {
        expect(trials.at(-1)?.changed).toBe(expectSpec.trialChanged);
      }
      if (expectSpec.trialTotalFen !== undefined) {
        expect(trials.at(-1)?.totalFen).toBe(expectSpec.trialTotalFen);
      }
      if (expectSpec.proposalTitle !== undefined) {
        expect(ans.proposal?.title).toBe(expectSpec.proposalTitle);
      }
      if (expectSpec.proposalTitleMatches !== undefined) {
        expect(ans.proposal?.title ?? '').toMatch(new RegExp(expectSpec.proposalTitleMatches));
      }
      if (expectSpec.noDbWrites) {
        expect(await dbSnapshot()).toBe(beforeDb);
      }
    }

    return {
      caseId: evalCase.id,
      category: evalCase.category,
      title: evalCase.title,
      engine,
      model: destination.model,
      mode: live ? 'live' : 'offline',
      passed: true,
      durationMs: Date.now() - startedAt,
      stepsTotal,
      llmCalls: live ? totalLlmCalls : turnLogs.reduce((s, t) => s + t.llmCalls, 0),
      confirmCallsTotal: totalConfirmCalls,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      totalTokens: totalAllTokens,
      turns: turnLogs,
    };
  } catch (err) {
    return {
      caseId: evalCase.id,
      category: evalCase.category,
      title: evalCase.title,
      engine,
      model: destination.model,
      mode: live ? 'live' : 'offline',
      passed: false,
      durationMs: Date.now() - startedAt,
      stepsTotal,
      llmCalls: live ? totalLlmCalls : turnLogs.reduce((s, t) => s + t.llmCalls, 0),
      confirmCallsTotal: totalConfirmCalls,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      totalTokens: totalAllTokens,
      error: err instanceof Error ? err.message : String(err),
      turns: turnLogs,
    };
  } finally {
    resetLiteSession(sessionKey);
  }
}
