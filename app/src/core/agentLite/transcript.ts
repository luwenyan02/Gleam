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
    opts: { autoRecall: boolean; onInvalidate: (source: LiteSource) => void },
  ): Promise<void>;
  buildRequestMessages(
    systemPrompt: string,
    currentTurnMessages: Array<Record<string, unknown>>,
    destination: Destination,
    maxChars?: number,
  ): Array<Record<string, unknown>>;
  getValidToolValues(destination: Destination): Array<{ tool: string; args: unknown; value: unknown }>;
  clear(): void;
}

export function createLiteTranscript(): LiteTranscript {
  const turns: StoredTurn[] = [];

  return {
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
      for (const turn of turns) {
        signal.throwIfAborted();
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
            }
          }
        }
      }
    },

    buildRequestMessages(systemPrompt, currentTurnMessages, destination, maxChars = 60_000) {
      const currentKey = destinationKey(destination);
      const historyMsgs: Array<{ msg: Record<string, unknown>; turn?: StoredTurn }> = [];

      for (const turn of turns) {
        if (turn.destKey === currentKey) {
          for (const m of turn.messages) historyMsgs.push({ msg: structuredClone(m), turn });
        } else {
          // 跨模型端点仅保留普通文字问答，绝不携带旧模型的工具调用或结果。
          for (const m of turn.messages) {
            if (m.role === 'user') historyMsgs.push({ msg: structuredClone(m) });
            else if (m.role === 'assistant' && !Array.isArray(m.tool_calls) && typeof m.content === 'string' && m.content) {
              historyMsgs.push({ msg: structuredClone(m) });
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
