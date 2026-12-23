import type { Destination } from '../repo/readPlanner';
import { destinationKey } from './consent';
import type { LiteSource } from './loop';

export interface ToolRecordMeta {
  toolName: string;
  sourceKeys: LiteSource[];
  verify?: (signal?: AbortSignal) => Promise<void>;
  summaryText?: string;
  hasSensitiveDetail?: boolean;
  verifiedTotals?: number[];
}

export interface TurnMeta {
  sources?: LiteSource[];
  periods?: Array<{ source: LiteSource; from: string; to: string }>;
  hadLocalOnly?: boolean;
  hadSensitiveDetail?: boolean;
  hadMemoryPrefix?: boolean;
}

export interface BuildRequestScope {
  inheritedSources?: Set<LiteSource>;
  allowedSources?: readonly LiteSource[];
}

interface StoredTurn {
  turnCursor: number;
  destKey: string;
  messages: Array<Record<string, unknown>>;
  toolMeta: Record<string, ToolRecordMeta & { stale?: boolean; compressed?: boolean }>;
  meta: {
    sources: LiteSource[];
    periods: Array<{ source: LiteSource; from: string; to: string }>;
    hadLocalOnly: boolean;
    hadSensitiveDetail: boolean;
    hadMemoryPrefix: boolean;
    invalidated: boolean;
    invalidatedReason?: string;
  };
}

const MEMORY_PREFIX_RE = /^\[参考个人记忆：([\s\S]*?)\]\n\n/;
const SWITCH_MODEL_ASSISTANT_PLACEHOLDER =
  '[该轮已由先前模型完成答复；因已切换模型，涉及本机资料的内容未传递给当前模型。除非用户本轮明确要求重新查询，否则无需重复调用工具重查]';
const LOCAL_ONLY_ASSISTANT_PLACEHOLDER =
  '[此轮结果仅在本机查看，未发给模型；如需模型分析请重新查询并核对发送]';
const DETAIL_STRIPPED_ASSISTANT_PLACEHOLDER =
  '[此轮曾涉及本机明细内容，未带入后续轮次；如需继续核对请重新查询]';
const SCOPE_RESTRICTED_ASSISTANT_PLACEHOLDER =
  '[此轮引用了本次限定范围之外的本机资料，原答复未带入本轮]';
const INVALIDATED_ASSISTANT_PLACEHOLDER =
  '[此轮引用的本机资料已变更或不再允许 AI 读取，原回复内容已移除]';

export interface LiteTranscript {
  appendTurn(
    turnCursor: number,
    destination: Destination,
    turnMessages: Array<Record<string, unknown>>,
    toolMeta: Record<string, ToolRecordMeta>,
    turnMeta?: TurnMeta,
  ): void;
  truncateFromTurn(turnCursor: number): void;
  revalidate(
    signal: AbortSignal,
    opts: {
      autoRecall: boolean;
      onInvalidate: (source: LiteSource) => void;
      verifyMemory?: (memoryText: string, signal: AbortSignal) => Promise<boolean>;
    },
  ): Promise<void>;
  buildRequestMessages(
    systemPrompt: string,
    currentTurnMessages: Array<Record<string, unknown>>,
    destination: Destination,
    maxChars?: number,
    currentScope?: BuildRequestScope,
  ): Array<Record<string, unknown>>;
  getValidToolValues(
    destination: Destination,
    currentScope?: BuildRequestScope,
    localTotals?: Set<number>,
  ): Array<{ tool: string; args: unknown; value: unknown }>;
  hasTurns(): boolean;
  clear(): void;
}

export function createLiteTranscript(): LiteTranscript {
  const turns: StoredTurn[] = [];

  return {
    hasTurns() {
      return turns.length > 0;
    },
    appendTurn(turnCursor, destination, turnMessages, toolMeta, turnMeta) {
      const copiedMeta: StoredTurn['toolMeta'] = {};
      const sourceSet = new Set<LiteSource>(turnMeta?.sources ?? []);
      let hadSensitiveDetail = Boolean(turnMeta?.hadSensitiveDetail);
      for (const [id, meta] of Object.entries(toolMeta)) {
        copiedMeta[id] = { ...meta, sourceKeys: [...meta.sourceKeys] };
        for (const src of meta.sourceKeys) sourceSet.add(src);
        if (meta.hasSensitiveDetail) hadSensitiveDetail = true;
      }
      const hadMemoryPrefix =
        Boolean(turnMeta?.hadMemoryPrefix) ||
        turnMessages.some((m) => m.role === 'user' && typeof m.content === 'string' && MEMORY_PREFIX_RE.test(m.content));
      turns.push({
        turnCursor,
        destKey: destinationKey(destination),
        messages: structuredClone(turnMessages),
        toolMeta: copiedMeta,
        meta: {
          sources: [...sourceSet],
          periods: turnMeta?.periods ? structuredClone(turnMeta.periods) : [],
          hadLocalOnly: Boolean(turnMeta?.hadLocalOnly),
          hadSensitiveDetail,
          hadMemoryPrefix,
          invalidated: false,
        },
      });
    },

    truncateFromTurn(turnCursor) {
      for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].turnCursor >= turnCursor) turns.splice(i, 1);
      }
    },

    async revalidate(signal, opts) {
      const newlyInvalidatedByDest = new Map<
        string,
        { startIndex: number; reasons: Set<'memory' | 'source'>; sources: Set<LiteSource> }
      >();
      const markInvalidated = (
        destKey: string,
        turnIdx: number,
        reason: 'memory' | 'source',
        sources: ReadonlyArray<LiteSource>,
      ) => {
        const existing = newlyInvalidatedByDest.get(destKey);
        if (!existing) {
          newlyInvalidatedByDest.set(destKey, {
            startIndex: turnIdx,
            reasons: new Set([reason]),
            sources: new Set(sources),
          });
          return;
        }
        if (turnIdx < existing.startIndex) existing.startIndex = turnIdx;
        existing.reasons.add(reason);
        for (const s of sources) existing.sources.add(s);
      };

      for (let turnIdx = 0; turnIdx < turns.length; turnIdx++) {
        const turn = turns[turnIdx];
        signal.throwIfAborted();
        for (const msg of turn.messages) {
          if (msg.role !== 'user' || typeof msg.content !== 'string') continue;
          const match = MEMORY_PREFIX_RE.exec(msg.content);
          if (!match) continue;
          const memoryValid =
            opts.autoRecall && (!opts.verifyMemory || (await opts.verifyMemory(match[1], signal)));
          signal.throwIfAborted();
          if (!memoryValid) {
            msg.content = msg.content.replace(MEMORY_PREFIX_RE, '');
            markInvalidated(turn.destKey, turnIdx, 'memory', ['memory']);
          }
        }
        for (const msg of turn.messages) {
          if (msg.role !== 'tool' || typeof msg.tool_call_id !== 'string') continue;
          const meta = turn.toolMeta[msg.tool_call_id];
          if (!meta || meta.stale) continue;
          if (!opts.autoRecall && meta.sourceKeys.includes('memory')) {
            meta.stale = true;
            meta.verify = undefined;
            msg.content = JSON.stringify({
              stale: true,
              source: 'memory',
              note: '个人记忆自动使用已关闭，已移除原内容',
            });
            opts.onInvalidate('memory');
            markInvalidated(turn.destKey, turnIdx, 'memory', ['memory']);
            continue;
          }
          if (meta.verify) {
            try {
              await meta.verify(signal);
            } catch {
              signal.throwIfAborted();
              meta.stale = true;
              meta.verify = undefined;
              msg.content = JSON.stringify({
                stale: true,
                source: meta.sourceKeys[0] ?? 'local',
                note: '原件已变更或不再允许 AI 读取，已移除原内容',
              });
              for (const src of meta.sourceKeys) opts.onInvalidate(src);
              markInvalidated(turn.destKey, turnIdx, 'source', meta.sourceKeys);
            }
          }
        }
      }

      for (const [destKey, info] of newlyInvalidatedByDest) {
        const hasSource = info.reasons.has('source');
        const hasMemory = info.reasons.has('memory');
        const redactedNote =
          hasSource && hasMemory
            ? '[此轮引用的本机资料已变更或个人记忆已关闭，原回复内容已移除]'
            : hasMemory
            ? '[此轮引用的个人记忆已关闭自动使用，原回复内容已移除]'
            : INVALIDATED_ASSISTANT_PLACEHOLDER;

        for (let j = info.startIndex; j < turns.length; j++) {
          const t = turns[j];
          if (t.destKey !== destKey) continue;
          t.meta.invalidated = true;
          t.meta.invalidatedReason = redactedNote;
          for (const msg of t.messages) {
            if (info.sources.has('ledger') && msg.role === 'tool' && typeof msg.tool_call_id === 'string') {
              const meta = t.toolMeta[msg.tool_call_id];
              if (meta && !meta.stale && meta.toolName === 'ledger_trial') {
                meta.stale = true;
                meta.verify = undefined;
                msg.content = JSON.stringify({
                  stale: true,
                  source: 'ledger',
                  note: '原账单已变更，旧试算结果已失效',
                });
              }
            }
            if (msg.role === 'assistant') {
              if (Array.isArray(msg.tool_calls)) {
                if (typeof msg.content === 'string' && msg.content) msg.content = '';
              } else if (typeof msg.content === 'string' && msg.content) {
                msg.content = redactedNote;
              }
            }
          }
        }
      }
    },

    buildRequestMessages(systemPrompt, currentTurnMessages, destination, maxChars = 60_000, currentScope) {
      const currentKey = destinationKey(destination);
      const allowedSet = currentScope?.allowedSources?.length
        ? new Set<LiteSource>(currentScope.allowedSources)
        : undefined;
      const historyMsgs: Array<Record<string, unknown>> = [];
      const provenance = new Map<number, StoredTurn>();
      const destExposedLocalData = new Set<string>();

      for (const turn of turns) {
        const turnUsedLocalData =
          turn.meta.sources.length > 0 ||
          Object.values(turn.toolMeta).some(
            (meta) => meta.sourceKeys.length > 0 || meta.toolName === 'ledger_trial' || meta.stale,
          ) ||
          turn.meta.hadMemoryPrefix ||
          turn.meta.hadLocalOnly;
        if (turnUsedLocalData) destExposedLocalData.add(turn.destKey);

        // 方案 B（按用户确认）：跨轮历史一律剥离旧 tool_calls（含原始参数）、旧 role:"tool" 载荷与旧记忆前缀；
        // 仅同模型、已获准且未含敏感明细/未仅本机/未失效/与当前范围兼容的纯汇总助手复述予以保留。
        for (const m of turn.messages) {
          if (m.role === 'tool') continue;
          if (m.role === 'assistant' && Array.isArray(m.tool_calls)) continue;

          if (m.role === 'user') {
            const cloned = structuredClone(m);
            if (typeof cloned.content === 'string' && MEMORY_PREFIX_RE.test(cloned.content)) {
              cloned.content = cloned.content.replace(MEMORY_PREFIX_RE, '');
            }
            historyMsgs.push(cloned);
            continue;
          }

          if (m.role === 'assistant' && typeof m.content === 'string' && m.content) {
            if (turn.destKey !== currentKey) {
              const hideAssistant = destExposedLocalData.has(turn.destKey);
              historyMsgs.push(
                hideAssistant ? { role: 'assistant', content: SWITCH_MODEL_ASSISTANT_PLACEHOLDER } : structuredClone(m),
              );
              continue;
            }
            if (!turnUsedLocalData && !turn.meta.invalidated) {
              historyMsgs.push(structuredClone(m));
              continue;
            }
            if (turn.meta.hadLocalOnly) {
              historyMsgs.push({ role: 'assistant', content: LOCAL_ONLY_ASSISTANT_PLACEHOLDER });
              continue;
            }
            if (turn.meta.invalidated) {
              historyMsgs.push({
                role: 'assistant',
                content: turn.meta.invalidatedReason ?? INVALIDATED_ASSISTANT_PLACEHOLDER,
              });
              continue;
            }
            if (turn.meta.hadSensitiveDetail) {
              historyMsgs.push({ role: 'assistant', content: DETAIL_STRIPPED_ASSISTANT_PLACEHOLDER });
              continue;
            }
            const outOfScope =
              allowedSet &&
              (turn.meta.sources.some((src) => !allowedSet.has(src)) ||
                (turn.meta.hadMemoryPrefix && !allowedSet.has('memory')));
            if (outOfScope) {
              historyMsgs.push({ role: 'assistant', content: SCOPE_RESTRICTED_ASSISTANT_PLACEHOLDER });
              continue;
            }
            provenance.set(historyMsgs.length, turn);
            historyMsgs.push(structuredClone(m));
          }
        }
      }

      const currentClone = structuredClone(currentTurnMessages);
      let startIdx = 0;
      const buildOut = () => [
        { role: 'system', content: systemPrompt },
        ...historyMsgs.slice(startIdx),
        ...currentClone,
      ];
      let out = buildOut();
      while (JSON.stringify(out).length > maxChars && startIdx < historyMsgs.length) {
        // 优先整对丢弃最早的历史问答，保证角色序列干净且不裁切当前轮内容
        startIdx += historyMsgs[startIdx]?.role === 'user' && historyMsgs[startIdx + 1]?.role === 'assistant' ? 2 : 1;
        out = buildOut();
      }
      // 仅继承实际放入上下文的助手回复来源。复述不会变成可跨范围复用的普通文字。
      for (const [index, turn] of provenance) {
        if (index < startIdx) continue;
        for (const src of turn.meta.sources) currentScope?.inheritedSources?.add(src);
        if (turn.meta.hadMemoryPrefix) currentScope?.inheritedSources?.add('memory');
      }
      return out;
    },

    getValidToolValues(destination, currentScope, localTotals) {
      const currentKey = destinationKey(destination);
      const allowedSet = currentScope?.allowedSources?.length
        ? new Set<LiteSource>(currentScope.allowedSources)
        : undefined;
      const values: Array<{ tool: string; args: unknown; value: unknown }> = [];
      for (const turn of turns) {
        if (turn.destKey !== currentKey) continue;
        if (turn.meta.hadLocalOnly || turn.meta.invalidated) continue;
        if (allowedSet && turn.meta.sources.some((src) => !allowedSet.has(src))) continue;
        if (turn.meta.hadSensitiveDetail) {
          // 本机对照允许使用仍有效的已确认合计。该集合不参与请求构建，也不含逐笔行。
          for (const meta of Object.values(turn.toolMeta)) {
            if (meta.stale || !meta.verify) continue;
            for(const amount of meta.verifiedTotals ?? []) localTotals?.add(amount);
          }
          continue;
        }
        for (const msg of turn.messages) {
          if (msg.role !== 'tool' || typeof msg.tool_call_id !== 'string' || typeof msg.content !== 'string') continue;
          const meta = turn.toolMeta[msg.tool_call_id];
          if (!meta || meta.stale || meta.hasSensitiveDetail) continue;
          try {
            values.push({ tool: meta.toolName, args: {}, value: JSON.parse(msg.content) });
          } catch {
            // ignore unparseable historical placeholder
          }
        }
      }
      return values;
    },

    clear() {
      turns.length = 0;
    },
  };
}
