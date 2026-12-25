import { parseActionProposal, proposalSchema, type ActionProposal } from '../../actionProposal';
import { copiesPrivateText } from '../../repo/agentFacts';
import { AiConfigError, requestAiChat } from '../../repo/aiRepo';
import type { TaskData } from '../../repo/taskData';
import { isStructuredReply } from '../../taskPresentation';
import type { ChatWebSearch } from '../../types';
import { LiteToolError, type LiteTool } from '../loop';
import type { ToolsContext } from './context';

/** 扩展联网防泄漏检查：覆盖日记、心愿、记忆、账单、习惯名称（>=3字）与安排标题，避免短专有名词旁路泄露到搜索服务。 */
function copiesLitePrivateText(question: string, query: string, records: readonly TaskData[]): boolean {
  const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f\ufeff]/gu, '');
  const q = norm(query);
  if (!q) return false;
  const userQ = norm(question);
  const leaked = (raw: unknown, minLen = 6): boolean => {
    if (typeof raw !== 'string') return false;
    const frag = norm(raw);
    return frag.length >= minLen && !userQ.includes(frag) && q.includes(frag);
  };
  for (const r of records) {
    if (r.subjects?.length) {
      for (const subject of r.subjects) {
        if (leaked(subject, 3)) return true;
      }
    }
    if (r.life?.result?.rows) {
      for (const row of r.life.result.rows) {
        if (leaked(row.title, 3) || leaked(row.detail, row.source === 'memory' ? 4 : 6)) return true;
      }
    }
    if (r.ledger?.results) {
      for (const res of r.ledger.results) {
        for (const row of res.rows ?? []) {
          if (leaked(row.clue?.merchant, 3) || leaked(row.clue?.snippet, 6) || leaked(row.label, 6)) return true;
        }
      }
    }
    if (r.sourceIds?.includes('plans') && r.payload && typeof r.payload === 'object') {
      const items = (r.payload as { items?: Array<{ title?: unknown; note?: unknown }> }).items;
      if (Array.isArray(items)) {
        for (const item of items) {
          if (leaked(item?.title, 3) || leaked(item?.note, 6)) return true;
        }
      }
    }
    if (r.sourceIds?.includes('habits') && r.payload && typeof r.payload === 'object') {
      const items = (r.payload as { items?: Array<{ name?: unknown }> }).items;
      if (Array.isArray(items)) {
        for (const item of items) {
          if (leaked(item?.name, 3)) return true;
        }
      }
    }
  }
  return false;
}

export function createExternalTools(ctx: ToolsContext): { draftAction: LiteTool; webSearch: LiteTool } {
  const draftAction: LiteTool = {
    schema: {
      ...proposalSchema,
      function: {
        ...proposalSchema.function,
        name: 'draft_action',
      },
    },
    sources: () => [],
    async run(args) {
      let proposal: ActionProposal;
      try {
        proposal = parseActionProposal(args);
      } catch (err) {
        throw new LiteToolError(err instanceof Error ? err.message : '代办草稿参数无效');
      }
      ctx.onProposal?.(proposal);
      return { drafted: true, proposal };
    },
  };

  const webSearch: LiteTool = {
    schema: {
      type: 'function',
      function: {
        name: 'web_search',
        description:
          '联网检索公开实时信息（如天气、新闻、百科、公开票价/路线等）。仅填写简洁的公开检索词，严禁包含账单、日记、个人记忆或任何本机隐私原文。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['query'],
          properties: {
            query: {
              type: 'string',
              minLength: 1,
              maxLength: 600,
              description: '公开检索词（必要时包含城市、日期或主题，不含任何个人隐私内容）',
            },
          },
        },
      },
    },
    sources: () => [],
    external: true,
    async run(args, signal) {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query || query.length > 600) {
        throw new LiteToolError('搜索条件无效，请提供简洁的公开检索词。');
      }
      const allPrivate: TaskData[] = [...(ctx.privateRecords ?? []), ...ctx.records];
      if (copiesPrivateText(query, ctx.memory, allPrivate) || copiesLitePrivateText(ctx.question, query, allPrivate)) {
        throw new LiteToolError('检索词包含本机私人原文，已阻止联网发送。请改用不含个人隐私的公开检索词。');
      }

      let state: ChatWebSearch | undefined;
      const handleSearch = (next: ChatWebSearch) => {
        state = structuredClone(next);
        ctx.latestSearch = state;
        ctx.onSearch?.(state);
      };

      let text: string;
      try {
        text = ctx.searchFn
          ? await ctx.searchFn(query, signal, handleSearch)
          : await requestAiChat({
              expectedDestination: ctx.destination,
              signal,
              privateContent: true,
              requireComplete: true,
              beforeSend: ctx.check,
              searchRequired: true,
              onSearch: handleSearch,
              messages: [{ role: 'user', content: query }],
            });
      } catch (err) {
        if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) throw err;
        if (err instanceof AiConfigError) throw err;
        handleSearch({ status: 'failed', sources: [] });
        throw new LiteToolError(err instanceof Error && err.message ? err.message : '本次联网请求失败，请重试');
      }

      if (state?.status === 'searched' && text.trim() && !isStructuredReply(text)) {
        return {
          source: '联网检索',
          status: 'searched',
          content: text.slice(0, 6000),
          partial: text.length > 6000,
          sources: state.sources.map((s) => ({ title: s.title, url: s.url })),
        };
      }
      if (state?.status === 'unknown' && text.trim() && !isStructuredReply(text)) {
        return {
          source: '联网检索',
          status: 'unknown',
          content: text.slice(0, 6000),
          partial: text.length > 6000,
          note: '服务端未返回检索计数，请结合返回内容谨慎说明，切勿编造未返回的信息。',
        };
      }
      return {
        source: '联网检索',
        status: state?.status ?? 'not-used',
        searched: false,
        note: '本次未获得可核对的联网检索结果，请如实告知用户暂时无法核实实时信息，不要编造。',
      };
    },
  };

  return { draftAction, webSearch };
}
