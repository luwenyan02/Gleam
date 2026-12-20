import type { Destination } from '../repo/readPlanner';
import { destinationKey } from './consent';
import type { LiteSource } from './loop';

export interface ToolRecordMeta {
  toolName: string;
  sourceKeys: LiteSource[];
  verify?: (signal?: AbortSignal) => Promise<void>;
  summaryText?: string;
}

interface StoredTurn {
  turnCursor: number;
  destKey: string;
  messages: Array<Record<string, unknown>>;
  toolMeta: Record<string, ToolRecordMeta & { stale?: boolean; compressed?: boolean }>;
}

const MEMORY_PREFIX_RE = /^\[参考个人记忆：([\s\S]*?)\]\n\n/;
const SWITCH_MODEL_ASSISTANT_PLACEHOLDER =
  '[该轮已由先前模型完成答复；因已切换模型，涉及本机资料的内容未传递给当前模型。除非用户本轮明确要求重新查询，否则无需重复调用工具重查]';

export interface LiteTranscript {
  appendTurn(
    turnCursor: number,
    destination: Destination,
    turnMessages: Array<Record<string, unknown>>,
    toolMeta: Record<string, ToolRecordMeta>,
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
  ): Array<Record<string, unknown>>;
  getValidToolValues(destination: Destination): Array<{ tool: string; args: unknown; value: unknown }>;
  hasTurns(): boolean;
  clear(): void;
}

export function createLiteTranscript(): LiteTranscript {
  const turns: StoredTurn[] = [];

  return {
    hasTurns() {
      return turns.length > 0;
    },
    appendTurn(turnCursor, destination, turnMessages, toolMeta) {
      const copiedMeta: StoredTurn['toolMeta'] = {};
      for (const [id, meta] of Object.entries(toolMeta)) {
        copiedMeta[id] = { ...meta };
      }
      turns.push({
        turnCursor,
        destKey: destinationKey(destination),
        messages: structuredClone(turnMessages),
        toolMeta: copiedMeta,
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
            : '[此轮引用的本机资料已变更或不再允许 AI 读取，原回复内容已移除]';

        for (let j = info.startIndex; j < turns.length; j++) {
          const t = turns[j];
          if (t.destKey !== destKey) continue;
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

    buildRequestMessages(systemPrompt, currentTurnMessages, destination, maxChars = 60_000) {
      const currentKey = destinationKey(destination);
      const historyMsgs: Array<{ msg: Record<string, unknown>; turn?: StoredTurn }> = [];
      const destExposedLocalData = new Set<string>();

      for (const turn of turns) {
        const turnUsedLocalData =
          Object.values(turn.toolMeta).some(
            (meta) => meta.sourceKeys.length > 0 || meta.toolName === 'ledger_trial' || meta.stale,
          ) || turn.messages.some((m) => m.role === 'user' && typeof m.content === 'string' && MEMORY_PREFIX_RE.test(m.content));
        if (turnUsedLocalData) destExposedLocalData.add(turn.destKey);

        if (turn.destKey === currentKey) {
          for (const m of turn.messages) historyMsgs.push({ msg: structuredClone(m), turn });
        } else {
          // 跨模型端点绝不携带旧模型的工具结果及曾引用本机资料模型的助手气泡原文。
          const hideAssistant = destExposedLocalData.has(turn.destKey);
          for (const m of turn.messages) {
            if (m.role === 'user') {
              const cloned = structuredClone(m);
              if (typeof cloned.content === 'string' && MEMORY_PREFIX_RE.test(cloned.content)) {
                cloned.content = cloned.content.replace(MEMORY_PREFIX_RE, '');
              }
              historyMsgs.push({ msg: cloned });
            } else if (m.role === 'assistant' && !Array.isArray(m.tool_calls) && typeof m.content === 'string' && m.content) {
              historyMsgs.push({
                msg: hideAssistant ? { role: 'assistant', content: SWITCH_MODEL_ASSISTANT_PLACEHOLDER } : structuredClone(m),
              });
            }
          }
        }
      }

      const out: Array<Record<string, unknown>> = [
        { role: 'system', content: systemPrompt },
        ...historyMsgs.map((h) => h.msg),
        ...structuredClone(currentTurnMessages),
      ];

      if (JSON.stringify(out).length <= maxChars) return out;

      const compressedKeys = new Set<string>();
      for (const item of historyMsgs) {
        if (item.msg.role !== 'tool' || typeof item.msg.tool_call_id !== 'string' || !item.turn) continue;
        const meta = item.turn.toolMeta[item.msg.tool_call_id];
        const key = `${item.turn.turnCursor}:${item.msg.tool_call_id}`;
        if (!meta || meta.stale || compressedKeys.has(key)) continue;
        item.msg.content =
          meta.summaryText ?? JSON.stringify({ compressed: true, tool: meta.toolName, note: '历史结果已压缩以节省上下文' });
        compressedKeys.add(key);
        if (JSON.stringify(out).length <= maxChars) break;
      }

      return out;
    },

    getValidToolValues(destination) {
      const currentKey = destinationKey(destination);
      const values: Array<{ tool: string; args: unknown; value: unknown }> = [];
      for (const turn of turns) {
        if (turn.destKey !== currentKey) continue;
        for (const msg of turn.messages) {
          if (msg.role !== 'tool' || typeof msg.tool_call_id !== 'string' || typeof msg.content !== 'string') continue;
          const meta = turn.toolMeta[msg.tool_call_id];
          if (!meta || meta.stale) continue;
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
