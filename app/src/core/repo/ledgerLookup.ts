import { db } from '../db';
import { typeName } from '../entryAmount';
import { runReadTool, type ReadTool } from '../agentHarness';
import { formatFenCny } from '../money';
import type { LedgerLookupPlan } from '../ledgerLookupPlan';
import { dayKey } from './entryRepo';
import { listEntryTagLinks } from './tagRepo';

export { planLedgerLookup, type LedgerLookupPlan } from '../ledgerLookupPlan';

interface LookupHit {
  id: number;
  createdAt: number;
  updatedAt: number;
  date: string;
  kind: string;
  label: string;
  amount: number;
  match: 'direct' | 'possible' | 'refund';
}
export interface LedgerLookupResult {
  plan: LedgerLookupPlan;
  hits: LookupHit[];
  reply: string;
}
const normalize = (s:string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g,'');
const synonyms = [
  ['暖气费','供暖费','供热费','取暖费','采暖费','暖费','供暖缴费','采暖缴费','取暖缴费','暖气缴费'],
  ['物业费','物业管理费','物管费'],['燃气费','天然气费','煤气费'],['房租','租房费','房屋租金'],
  ['宽带费','宽带缴费','网费'],['打车','出租车','网约车'],['停车费','停车缴费','泊车费'],
];
const uncertain = /未交|未缴|待交|待缴|还没|没交|没缴|下次交|不用交|预估|预计|待付|未付|计划|不是|不含/;

function termsFor(keyword:string) {
  const term = normalize(keyword);
  const heat = /^(?:暖气|供暖|供热|取暖|采暖)费?$/.test(term);
  const terms = heat ? synonyms[0] : synonyms.find(list=>list.includes(term)) ?? [term];
  const related = heat ? ['热力','供热','供暖','取暖','采暖','暖气缴款'] :
    term.endsWith('费') && term.length>=3 ? [term.slice(0,-1)] : [];
  return {term,terms,related};
}

/** 所有字段仅供本机匹配。原备注、账户、交易 ID 和命中列表都不进聊天正文或远端工具表。 */
async function search(plan: LedgerLookupPlan, signal?: AbortSignal): Promise<LookupHit[]> {
  const {from,to,type} = plan;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from>=to || to-from>367*86400000 ||
      !plan.keyword.trim() || plan.keyword.length>40) throw new Error('请指定一个有效的查询时段和关键词');
  const {term,terms,related} = termsFor(plan.keyword);
  return db.transaction('r',[db.entries,db.categories,db.merchants,db.tags,db.entryTags,db.accounts],async()=>{
    const entries = await db.entries.where('[deletedAt+occurredAt]').between([0,from],[0,to],true,false).reverse().toArray();
    signal?.throwIfAborted();
    const rows = entries.filter(e=>type==='all' || e.type===type);
    if (!rows.length) return [];
    const [categories,merchants,tags,links,accounts] = await Promise.all([
      db.categories.toArray(),db.merchants.toArray(),db.tags.toArray(),listEntryTagLinks(rows.map(r=>r.id)),db.accounts.toArray(),
    ]);
    const tagNames = new Map(tags.map(t=>[t.id,t.name]));
    const names = new Map<number,string[]>();
    for (const link of links) {
      const list = names.get(link.entryId) ?? [];
      list.push(tagNames.get(link.tagId) ?? '');
      names.set(link.entryId,list);
    }
    const cats = new Map(categories.map(c=>[c.id,c]));
    const shops = new Map(merchants.map(m=>[m.id,m.name]));
    const accts = new Map(accounts.map(a=>[a.id,a.name]));
    const direct = new Set<number>();
    const hits: LookupHit[] = [];
    for (const e of rows) {
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(e.amount) || e.amount===0) continue;
      const cat = cats.get(e.categoryId ?? -1);
      const fields = [cat?.name,cats.get(cat?.parentId ?? -1)?.name,shops.get(e.merchantId ?? -1),
        ...(names.get(e.id) ?? []),e.note,accts.get(e.accountId ?? -1),accts.get(e.fromAccountId ?? -1),
        accts.get(e.toAccountId ?? -1)].filter((s): s is string=>!!s).map(s=>({text:s,normalized:normalize(s)}));
      const exact = fields.find(f=>f.normalized===term || terms.some(t=>f.normalized.includes(t)));
      const nearby = exact ?? fields.find(f=>related.some(term=>f.normalized.includes(term)));
      if (!nearby) continue;
      const refund = e.type==='expense' && (e.refundFlag || e.amount<0);
      const possible = !exact || uncertain.test(e.note ?? '') || e.reconcileTargetBalance!=null;
      const match = refund ? 'refund' : possible ? 'possible' : 'direct';
      if (match==='direct') direct.add(e.id);
      hits.push({id:e.id,createdAt:e.createdAt,updatedAt:e.updatedAt,date:dayKey(e.occurredAt),amount:e.amount,
        kind:typeName(e),label:nearby.text.slice(0,60),match});
    }
    // 部分退款可能没有任何关键字，仍能从原账关系核实，且不能算作又付了一次。
    const seen = new Set(hits.map(h=>h.id));
    for (const e of rows) {
      if (e.refundFlag && e.refundOfEntryId && direct.has(e.refundOfEntryId) && !seen.has(e.id)) {
        hits.push({id:e.id,createdAt:e.createdAt,updatedAt:e.updatedAt,date:dayKey(e.occurredAt),amount:e.amount,
          kind:typeName(e),label:'关联原支出',match:'refund'});
      }
    }
    const priority = {direct:0,refund:1,possible:2};
    return hits.sort((a,b)=>priority[a.match]-priority[b.match] || b.date.localeCompare(a.date));
  });
}

function sum(hits: LookupHit[], refund=false) {
  const amount = hits.reduce((total,h)=>total+(refund ? Math.abs(h.amount) : h.amount),0);
  if (!Number.isSafeInteger(amount)) throw new Error('金额超出范围，请缩小查找范围');
  return formatFenCny(amount);
}

function report(plan: LedgerLookupPlan, hits: LookupHit[]) {
  const direct = hits.filter(h=>h.match==='direct');
  const possible = hits.filter(h=>h.match==='possible');
  const refunds = hits.filter(h=>h.match==='refund');
  const name = {all:'账单',expense:'支出',income:'收入',transfer:'转账',loan:'借贷'}[plan.type];
  const period = dayKey(plan.from)+' 至 '+dayKey(plan.to-1);
  const count = direct.length;
  const subject = `「${plan.keyword}」相关${name}`;
  const detail = !count ? '' : count===1 ? `，记在 ${direct[0].date}，金额 ${sum(direct)}` :
    plan.type==='all' || plan.type==='loan' ? '' : `，合计 ${sum(direct)}`;
  const lines = [
    count ? `找到 ${count} 笔${subject}${detail}。` : `未找到明确匹配「${plan.keyword}」的${name}记录。`,
    refunds.length ? `另有 ${refunds.length} 笔退款，合计 ${sum(refunds,true)}。` : '',
    possible.length ? `有 ${possible.length} 笔可能相关，已单列供你核对。` : '',
    count ? '' : '有些交易可能没记在拾光里，可以换个关键词再查。',
  ];
  return lines.join('')+'\n\n拾光本机账本 · '+period;
}

/** 范围由本轮用户请求确定。复用 Harness 的只读执行、参数校验与取消，不向模型开放逐笔结果。 */
export async function lookupLedgerEntries(plan:LedgerLookupPlan,signal?:AbortSignal,onStep?:(label:string)=>void):Promise<LedgerLookupResult> {
  const tool: ReadTool<LookupHit[]> = {
    name:'ledger_search',description:'按当前问题查找本机账单',label:'查找本机账单',fields:{},
    read:()=>search(plan,signal),
  };
  const hits = await runReadTool(tool,{},signal,onStep);
  return {plan,hits,reply:report(plan,hits)};
}

export async function checkLookupHit(result:LedgerLookupResult,hit:LookupHit) {
  const rows = await search(result.plan);
  if (JSON.stringify(rows)!==JSON.stringify(result.hits) || !result.hits.includes(hit)) {
    throw new Error('账本已变化，请重新查找后核对');
  }
}
