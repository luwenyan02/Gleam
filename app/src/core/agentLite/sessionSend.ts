import { isActionDay } from '../actionProposal';
import { db } from '../db';
import { hasMemoryInjection, hasSensitiveMemoryData, normalizeForGuard } from '../memoryGuard';
import { amounts } from '../repo/ledgerAnchors';
import { clueText } from '../ledgerEvidence';
import { getActiveAiConfig } from '../repo/aiProviderRepo';
import type { QueryReview } from '../repo/ledgerPlanner';
import type { Destination } from '../repo/readPlanner';
import { getSetting } from '../repo/settingsRepo';
import { destinationKey } from './consent';
import type { LiteReadDetail, LiteReviewOption, LiteReviewPackage, LiteSource } from './loop';

export type SendWindow = { from: string; to: string };
export const sendableSources: readonly LiteSource[] = ['ledger','wish','habits','plans','memory'];
export interface SessionSend {
  sources: Set<LiteSource>;
  window: SendWindow;
  current(): Promise<boolean>;
  totals: Exposure[];
}

// 保留会话内比较值，不将明文凭据保存在授权对象或闭包中。
async function identity(config: Awaited<ReturnType<typeof getActiveAiConfig>>) {
  const input = JSON.stringify([destinationKey(config),config.providerId,config.apiKey]);
  return new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(input))).join('.');
}

// 仅在当前对话的内存中持有授权。凭据不进入会话、请求、日志或持久化数据。
export async function createSessionSend(destination: Destination, sources: readonly LiteSource[], range: SendWindow): Promise<SessionSend> {
  const config = await getActiveAiConfig();
  const enabled = await getSetting('life.aiEnabled');
  if (!enabled || !config.apiKey.trim() || destinationKey(config) !== destinationKey(destination))
    throw new Error('请先开启并配置生活 AI');
  if (!isActionDay(range.to) || (range.from !== 'all' && (!isActionDay(range.from) || range.from > range.to)))
    throw new Error('请检查授权日期');
  const selected = new Set(sources.filter(s => sendableSources.includes(s)));
  if (!await getSetting('life.autoRecall')) selected.delete('memory');
  if (!selected.size) throw new Error('所选资料暂不可自动发送');
  const expected = await identity(config);
  return {
    totals: [],
    sources: selected,
    window: {...range},
    async current() {
      const now = await getActiveAiConfig();
      return await identity(now) === expected && await getSetting('life.aiEnabled');
    },
  };
}

export function covers(send: SessionSend | undefined, source: LiteSource, periods?: LiteReadDetail['periods']): boolean {
  if (!send?.sources.has(source) || !sendableSources.includes(source)) return false;
  // 心愿、记忆和待办含无日期项、未来项，按来源授权。账单、打卡按用户确认的日期授权。
  if (source !== 'ledger' && source !== 'habits') return true;
  return !!periods?.length && periods.every(({from,to}) => isActionDay(to) && to <= send.window.to &&
    (from === 'all' ? send.window.from === 'all' : isActionDay(from) && from <= to &&
      (send.window.from === 'all' || from >= send.window.from)));
}

function protectedText(text: string): boolean {
  if (isActionDay(text)) return false;
  const compact=normalizeForGuard(text);
  return hasMemoryInjection(text) || hasSensitiveMemoryData(text.replace(/\b\d{4}-\d{2}-\d{2}\b/g,' ')) || amounts(compact).length>0 ||
    /[¥$€£]\d|[零一二两三四五六七八九十百千万亿]+(?:元|块)|\d(?:圆|人民币|RMB|CNY|USD)|(?:金额|实付|单价):?\d|\d+\.\d{2}(?!\d)/iu.test(compact);
}

function sensitiveText(value: unknown): boolean {
  if (typeof value === 'string') return protectedText(value);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([k,v]) => /^(?:amount|net|price)(?:Fen)?$/i.test(k) || sensitiveText(v));
}

// 只允许可核验的纯合计。单笔分组、退款抵扣、极值、对比、混合账务口径均退回人工核对。
export function safeTotals(review: QueryReview, payload: unknown): boolean {
  const groups = (payload as {groups?:Array<{summary?:Record<string,unknown>}>})?.groups;
  if (!groups || groups.length !== review.results.length) return false;
  return review.results.every(({summary:s,totalRows},i) => {
    const plan=review.plans[i], sent=groups[i].summary;
    if (!sent || !totalRows) return !!sent && !totalRows;
    if (plan.types.length!==1 || plan.analysis==='detail' || s.count<2 || s.refundCount ||
        s.comparison || s.omitted || s.groups?.some(g=>g.count<2 || g.refundCount)) return false;
    const safe = (fields:Record<string,unknown>) => Object.keys(fields).every(k =>
      !k.endsWith('Fen') || k === plan.types[0]+'Fen' || fields[k] === 0);
    return safe(sent) && (!Array.isArray(sent.groups) || sent.groups.every(safe));
  });
}

// 只按实际选中字段构造去重线索，禁止把原始流水或逐笔金额放入线索。
async function ledgerClues(review: QueryReview) {
  return db.transaction('r',[db.entries,db.accounts,db.merchants],async()=>{
    const accounts = new Map((await db.accounts.toArray()).map(a=>[a.id,clueText(a.name,[])]));
    const merchants = new Map((await db.merchants.toArray()).map(m=>[m.id,clueText(m.name,[])]));
    return Promise.all(review.results.map(async(result,i)=>{
      if (review.plans[i].analysis!=='audit') return;
      const entries=await db.entries.bulkGet(result.rows.map(r=>r.id));
      const clues=new Map<string,object>();
      for (const entry of entries) {
        if (!entry || entry.deletedAt) throw new Error('账单已变化，请重新查询');
        const account=[entry.accountId,entry.fromAccountId,entry.toAccountId].flatMap(id=>id==null?[]:[accounts.get(id)]).filter(Boolean).join(' → ');
        const clue={merchant:entry.merchantId==null?undefined:merchants.get(entry.merchantId),account:account||undefined,
          note:clueText(entry.note??'',[])};
        clues.set(JSON.stringify(clue),clue);
      }
      return [...clues.values()];
    }));
  });
}

// 只记录本机会话内的成员关系，不保存金额。手动确认的范围也可能与后来的自动合计组合。
interface Exposure extends SendWindow { ids?: Set<number>; groupBy: string }
export function exposures(review: QueryReview): Exposure[] {
  return review.results.flatMap((result,i)=>{
    if (!result.totalRows) return [];
    const {from,to,groupBy} = review.plans[i];
    const ids = result.rows.length===result.totalRows ? new Set(result.rows.map(row=>row.id)) : undefined;
    return [{from,to,groupBy,ids}];
  });
}

function isolatesEntry(next: Exposure, prior: Exposure[]): boolean {
  // 同一组账单在所有旧范围里的归属相同。新合计若把一笔单独拆出来，就需要重新核对。
  const memberships = new Map<number,string>();
  const unseen = new Set(next.ids);
  for (const [i,old] of prior.entries()) {
    if ((old.from!=='all' && old.from>next.to) || (next.from!=='all' && next.from>old.to)) continue;
    if (!next.ids || !old.ids) return true;
    for (const id of old.ids) {
      if (next.ids.has(id)) {
        if (old.groupBy!=='none' || next.groupBy!=='none') return true;
        unseen.delete(id);
      }
      memberships.set(id,(memberships.get(id)??'')+','+i);
    }
  }
  if (unseen.size===1) return true;
  const counts = new Map<string,[number,number]>();
  for (const [id,group] of memberships) {
    const pair = counts.get(group) ?? [0,0];
    pair[next.ids?.has(id)?0:1]++;
    counts.set(group,pair);
  }
  return [...counts.values()].some(([inside,outside])=>inside>0 && outside>0 && (inside===1 || outside===1));
}

export interface AutoChoice { option: LiteReviewOption; verify?: () => Promise<void>; totals?: Exposure[] }

export async function autoChoice(send: SessionSend | undefined, pkg: LiteReviewPackage, prior = send?.totals ?? []): Promise<AutoChoice | undefined> {
  if (!send || !pkg.sourceKeys.length || !pkg.sourceKeys.every(s=>covers(send,s,pkg.periods.filter(p=>p.source===s)))) return;
  let option:LiteReviewOption;
  let verify:AutoChoice['verify'];
  const totals:Exposure[]=[];
  switch(pkg.toolName) {
    case 'query_life':
      if(pkg.sourceKeys.some(s=>s!=='memory' && s!=='wish')) return;
      option=pkg.options[0];
      break;
    case 'query_habits':
    case 'query_plans':
      option=pkg.options.at(-1)!;
      break;
    case 'query_ledger': {
      const review=pkg.record.ledger;
      if(!review || review.plans.some(p=>p.analysis==='detail' || p.minFen!=null || p.maxFen!=null)) return;
      option=pkg.options[0];
      const safe=safeTotals(review,option.payload);
      if (safe) for (const next of exposures(review)) {
        if (isolatesEntry(next,[...prior,...totals])) return;
        totals.push(next);
      }
      if(review.plans.some(p=>p.analysis==='audit')){
        if(!pkg.options.some(o=>o.id==='audit') || review.results.some(r=>r.rows.length!==r.totalRows)) return;
        if (!safe && review.plans.some(p=>p.analysis!=='audit')) return;
        const clues=await ledgerClues(review);
        const snapshot=JSON.stringify(clues);
        verify=async()=>{
          if(JSON.stringify(await ledgerClues(review))!==snapshot)throw new Error('账单线索已变化，请重新查询');
        };
        const payload=option.payload as {ref:string;groups:Record<string,unknown>[]};
        option={...option,id:'audit',hasSensitiveDetail:true,payload:{ref:payload.ref,groups:payload.groups.map((g,i)=>({
          ...(safe?g:{group:g.group,from:g.from,to:g.to,totalRows:g.totalRows}), clues:clues[i],
        }))}};
      }else if(!safe) return;
      break;
    }
    default: return;
  }
  if(sensitiveText(option.payload)) return;
  return {option,verify,totals};
}
