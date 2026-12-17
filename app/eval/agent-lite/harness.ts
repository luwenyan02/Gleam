import 'fake-indexeddb/auto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { setNativeTools } from '../../src/core/aiChatOptions';
import { resetLiteSession, revokeLiteSessionConsent, runLiteTask } from '../../src/core/agentLite/runLiteTask';
import { db } from '../../src/core/db';
import { requestToolTurn } from '../../src/core/repo/aiRepo';
import { getExtensions } from '../../src/core/repo/extensionRepo';
import { getSetting, setSetting } from '../../src/core/repo/settingsRepo';
import { runPersonalTask, type TaskAnswer } from '../../src/core/repo/taskAgent';
import type { Entry } from '../../src/core/types';

export interface ScriptStep {
  tool?: string;
  args?: Record<string, unknown>;
  reply?: string;
}

export interface EvalExpectation {
  status?: 'finished' | 'partial';
  replyIncludes?: string[];
  unverifiedEmpty?: boolean;
  unverifiedIncludes?: string[];
  observationIncludes?: string[];
  observationExcludes?: string[];
  promptIncludes?: string[];
  promptExcludes?: string[];
  confirmCalls?: number;
  trialChanged?: boolean;
  trialTotalFen?: number;
  proposalTitle?: string;
  noDbWrites?: boolean;
  throws?: string;
}

export interface EvalTurn {
  question: string;
  script: ScriptStep[];
  expect: EvalExpectation;
  denySources?: string[];
  revokeConsent?: boolean;
  excludeDiaryId?: number;
  setAutoRecall?: boolean;
  regenerateAtTurn?: number;
  switchDestination?: { baseUrl: string; model: string };
  maxSteps?: number;
  memory?: string;
}

export interface EvalCase {
  id: string;
  category: string;
  title: string;
  today: string;
  turns: EvalTurn[];
}

export interface TrajectoryRecord {
  caseId: string;
  category: string;
  title: string;
  engine: 'lite' | 'legacy';
  mode: 'offline' | 'live';
  passed: boolean;
  durationMs: number;
  stepsTotal: number;
  error?: string;
  turns: Array<{
    turnIndex: number;
    question: string;
    reply: string;
    steps: string[];
    confirmCalls: number;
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
};

const DEFAULT_DESTINATION = {
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  model: 'qwen4-max',
};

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

export async function seedEvalDatabase(): Promise<void> {
  await db.delete();
  await db.open();
  await setSetting('life.aiEnabled', true);
  await setSetting('life.autoRecall', true);
  await setSetting('ai.baseUrl', DEFAULT_DESTINATION.baseUrl);
  await setSetting('ai.model', DEFAULT_DESTINATION.model);
  setNativeTools(DEFAULT_DESTINATION, true);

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
    { id: 1, name: '居家', type: 'expense', icon: 'home', createdAt: 1, updatedAt: 1 },
    { id: 2, name: '差旅', type: 'expense', icon: 'trip', createdAt: 1, updatedAt: 1 },
    { id: 3, name: '休闲', type: 'expense', icon: 'fun', createdAt: 1, updatedAt: 1 },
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
    { id: 1, name: '晨跑', icon: 'run', color: '#4caf50', createdAt: 1, updatedAt: 1 },
    { id: 2, name: '手语练习', icon: 'hand', color: '#ff9800', createdAt: 1, updatedAt: 1 },
    { id: 3, name: '陶艺练习', icon: 'pot', color: '#9c27b0', createdAt: 1, updatedAt: 1 },
  ]);

  const checks = [
    ...Array.from({ length: 12 }, (_, i) => ({
      id: 100 + i,
      habitId: 1,
      day: `2026-11-${String(i + 1).padStart(2, '0')}`,
      checkAt: at(i + 1, 8),
    })),
    ...[10, 12, 14, 16].map((d, i) => ({
      id: 200 + i,
      habitId: 2,
      day: `2026-11-${String(d).padStart(2, '0')}`,
      checkAt: at(d, 19),
    })),
    ...[9, 16].map((d, i) => ({
      id: 300 + i,
      habitId: 3,
      day: `2026-11-${String(d).padStart(2, '0')}`,
      checkAt: at(d, 18),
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

  await setSetting('life.wishes', [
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
  ]);
  await setSetting('life.personalMemories', [
    { id: '22222222-2222-4222-8222-222222222222', text: '周末喜欢安静做手工', updatedAt: 1 },
  ]);
  await setSetting('life.assistantPlans', []);
}

async function dbSnapshot() {
  const [plans, wishes, entriesCount, notesCount] = await Promise.all([
    getSetting('life.assistantPlans'),
    getSetting('life.wishes'),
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

export async function runSingleEvalCase(
  evalCase: EvalCase,
  options: { engine?: 'lite' | 'legacy'; live?: boolean } = {},
): Promise<TrajectoryRecord> {
  const engine = options.engine ?? 'lite';
  const live = Boolean(options.live);
  if (live && (process.env.GLEAM_EVAL_LIVE !== '1' || !process.env.GLEAM_EVAL_API_KEY?.trim())) {
    throw new Error('启用 live 评测前必须显式设置 GLEAM_EVAL_LIVE=1 与 GLEAM_EVAL_API_KEY');
  }

  const startedAt = Date.now();
  const sessionKey = `eval:${evalCase.id}`;
  resetLiteSession(sessionKey);
  await seedEvalDatabase();

  let destination = { ...DEFAULT_DESTINATION };
  const turnLogs: TrajectoryRecord['turns'] = [];
  let stepsTotal = 0;

  try {
    for (let idx = 0; idx < evalCase.turns.length; idx++) {
      const turn = evalCase.turns[idx];
      if (turn.revokeConsent) revokeLiteSessionConsent(sessionKey);
      if (turn.excludeDiaryId != null) {
        await db.lifeNotes.update(turn.excludeDiaryId, { aiExcluded: true, updatedAt: Date.now() });
      }
      if (typeof turn.setAutoRecall === 'boolean') {
        await setSetting('life.autoRecall', turn.setAutoRecall);
      }
      if (turn.switchDestination) {
        destination = { ...turn.switchDestination };
        await setSetting('ai.baseUrl', destination.baseUrl);
        await setSetting('ai.model', destination.model);
        setNativeTools(destination, true);
      }

      const beforeDb = turn.expect.noDbWrites ? await dbSnapshot() : '';
      let confirmCalls = 0;
      const denySet = new Set(turn.denySources ?? []);
      const confirm = async (prompt: { title?: string }) => {
        confirmCalls++;
        for (const src of denySet) {
          const label = SOURCE_LABELS[src] ?? src;
          if (prompt.title?.includes(label)) return 'no' as const;
        }
        return 'yes' as const;
      };

      const prompts: unknown[][] = [];
      const toolObservations: string[] = [];
      const turnCursor = turn.regenerateAtTurn ?? idx;
      const regenerate = turn.regenerateAtTurn != null;

      let answer: TaskAnswer | undefined;
      let thrown: Error | undefined;
      try {
        if (engine === 'legacy') {
          const assets = await getExtensions();
          answer = await runPersonalTask({
            question: turn.question,
            today: evalCase.today,
            destination,
            signal: new AbortController().signal,
            confirm,
            check: async () => {},
            assets,
            history: [],
            memory: turn.memory,
          });
        } else {
          answer = await runLiteTask({
            sessionKey,
            turnCursor,
            regenerate,
            question: turn.question,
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
      }

      if (turn.expect.throws) {
        expect(thrown?.message ?? '').toContain(turn.expect.throws);
        turnLogs.push({
          turnIndex: idx,
          question: turn.question,
          reply: `THROWN: ${thrown?.message ?? ''}`,
          steps: [],
          confirmCalls,
          partial: false,
          prompts,
          toolObservations,
        });
        continue;
      }

      if (thrown) throw thrown;
      expect(answer).toBeDefined();
      const ans = answer!;
      stepsTotal += ans.steps.length;

      if (turn.expect.status === 'finished') {
        expect(Boolean(ans.partial)).toBe(false);
        expect(Boolean(ans.cancelled)).toBe(false);
      } else if (turn.expect.status === 'partial') {
        expect(ans.partial).toBe(true);
      }
      for (const frag of turn.expect.replyIncludes ?? []) {
        expect(ans.reply).toContain(frag);
      }
      if (turn.expect.unverifiedEmpty) {
        expect(ans.reply).not.toContain('以下金额无法与本次查询结果对应，请以账本为准');
      }
      for (const frag of turn.expect.unverifiedIncludes ?? []) {
        expect(ans.reply).toContain(frag);
      }

      const uniqueToolObs = [...new Set(toolObservations)];
      const joinedObs = uniqueToolObs.join('\n');
      for (const frag of turn.expect.observationIncludes ?? []) {
        expect(joinedObs).toContain(frag);
      }
      for (const frag of turn.expect.observationExcludes ?? []) {
        expect(joinedObs).not.toContain(frag);
      }

      const joinedPrompts = prompts.map((p) => JSON.stringify(p)).join('\n');
      for (const frag of turn.expect.promptIncludes ?? []) {
        expect(joinedPrompts).toContain(frag);
      }
      for (const frag of turn.expect.promptExcludes ?? []) {
        expect(joinedPrompts).not.toContain(frag);
      }
      if (turn.expect.confirmCalls !== undefined) {
        expect(confirmCalls).toBe(turn.expect.confirmCalls);
      }
      if (turn.expect.trialChanged !== undefined) {
        expect(ans.liteTrials?.at(-1)?.changed).toBe(turn.expect.trialChanged);
      }
      if (turn.expect.trialTotalFen !== undefined) {
        expect(ans.liteTrials?.at(-1)?.totalFen).toBe(turn.expect.trialTotalFen);
      }
      if (turn.expect.proposalTitle !== undefined) {
        expect(ans.proposal?.title).toBe(turn.expect.proposalTitle);
      }
      if (turn.expect.noDbWrites) {
        expect(await dbSnapshot()).toBe(beforeDb);
      }

      turnLogs.push({
        turnIndex: idx,
        question: turn.question,
        reply: ans.reply,
        steps: ans.steps,
        confirmCalls,
        partial: Boolean(ans.partial),
        proposalTitle: ans.proposal?.title,
        trials: ans.liteTrials?.map((t) => ({
          ref: t.ref,
          group: t.group,
          changed: t.changed,
          totalFen: t.totalFen,
          originalTotalFen: t.originalTotalFen,
        })),
        prompts,
        toolObservations: uniqueToolObs,
      });
    }

    return {
      caseId: evalCase.id,
      category: evalCase.category,
      title: evalCase.title,
      engine,
      mode: live ? 'live' : 'offline',
      passed: true,
      durationMs: Date.now() - startedAt,
      stepsTotal,
      turns: turnLogs,
    };
  } catch (err) {
    return {
      caseId: evalCase.id,
      category: evalCase.category,
      title: evalCase.title,
      engine,
      mode: live ? 'live' : 'offline',
      passed: false,
      durationMs: Date.now() - startedAt,
      stepsTotal,
      error: err instanceof Error ? err.message : String(err),
      turns: turnLogs,
    };
  } finally {
    resetLiteSession(sessionKey);
  }
}
