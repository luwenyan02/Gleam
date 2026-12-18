/** 拾光代办只保存用户核对的本机安排或心愿。模型只能提供草稿，不接收数据库标识、执行权限或撤销凭据。 */
import { liveQuery } from 'dexie';
import { isActionDay as validDay, type ActionInput } from '../actionProposal';
import { db, now } from '../db';
import { dayKey } from './entryRepo';
import {
  createWish, deleteWish, findWishTarget, getWishBills, listWishes, updateWish, wishTotals,
  type Wish, type WishBill, type WishDraft,
} from './wishRepo';

export const PLAN_KEY = 'life.assistantPlans';
export const MANUAL_PLAN_SESSION = 'life:plans';
export interface AssistantPlan {
  id:string;
  sessionKey:string;
  title:string;
  date:string;
  note:string;
  updatedAt:number;
}
export type AssistantEdit =
  | ({kind:'plan'; original?:AssistantPlan} & Omit<AssistantPlan,'id'|'updatedAt'>)
  | {kind:'removePlan'; original:AssistantPlan}
  | ({kind:'create'} & WishDraft)
  | {kind:'link'; wish:Wish; visitId?:string; bills:WishBill[]}
  | {kind:'finish'; wish:Wish; bills:WishBill[]; date:string; note:string};

const matches=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const normalized=(s:string)=>s.trim().normalize('NFKC').toLowerCase();
function inferDay(text:string, base:Date) {
  const m=/(?:^|[^\d])(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})(?:日|号)?(?!\d)/.exec(text);
  if (m) {
    const date=[m[1]||base.getFullYear(),m[2].padStart(2,'0'),m[3].padStart(2,'0')].join('-');
    return validDay(date) ? date : '';
  }
  const days=[/前天|前日/,/昨天|昨日|昨晚|昨早/,/今天|今日|今早|今晚/,/明天|明日|明晚|明早/,/后天|后日/];
  const offsets=days.flatMap((re,i)=>re.test(text)?[i]:[]);
  if(offsets.length!==1) return '';
  const [offset]=offsets;
  const time=new Date(base);
  return dayKey(time.setDate(time.getDate()+offset-2));
}

/** 用共同文字线索排序。所有来源、金额和类型都保留，选择仍由用户完成。 */
export function rankAssistantBills(bills:WishBill[],text:string):WishBill[] {
  const input=normalized(text).slice(0,240);
  const pairs=new Set<string>();
  for(let i=1;i<input.length;i++) {
    const pair=input.slice(i-1,i+1);
    if(/^[\p{L}\p{N}]{2}$/u.test(pair)&&!/^\d+$/.test(pair)) pairs.add(pair);
  }
  if(!pairs.size) return bills;
  return bills.map(b=>{
    const content=normalized(b.kind+' '+b.label+' '+b.detail);
    let score=0;
    for(const pair of pairs) if(content.includes(pair)) score++;
    return {b,score};
  }).sort((a,b)=>b.score-a.score).map(item=>item.b);
}

/** 仅预填，具体执行对象一定从当前本机列表重新选择。 */
export function inferAction(input:ActionInput, wishes:Wish[], base=new Date()) {
  const text=input.text.trim();
  const kind=input.kind ?? (/新建心愿|加到心愿|加入心愿|记(?:一?个|下)?心愿/.test(text) ? 'create'
    : /完成|已(?:经)?[去看读]|体验过|去过|去了/.test(text) ? 'finish'
    : /关联|挂上|挂到|绑到/.test(text) ? 'link'
    : /计划|安排|行程/.test(text) ? 'plan' : 'finish');
  const needle=normalized(input.title||text);
  const candidates=wishes.filter(w=>!w.archived && needle.includes(normalized(w.title)));
  const exact=candidates.filter(w=>normalized(w.title)===needle);
  const wish=exact.length===1 ? exact[0] : candidates.length===1 ? candidates[0] : undefined;
  const date=input.date ? validDay(input.date) ? input.date : '' : inferDay(text,base);
  const raw=text.replace(/^.*?(?:新建心愿|记(?:一?个|下)?心愿|保存安排|保存计划)[：:，,\s]*/,'')
    .replace(/[，,\s]*(?:加入|加到)心愿(?:清单)?[。！!]?$/,'');
  return {kind,wish,date,title:(input.title||raw).slice(0,160),note:(input.note??'').slice(0,1000)};
}

function checkPlans(value:unknown):asserts value is AssistantPlan[] {
  const clean=(s:string,max:number)=>typeof s==='string' && s.length<=max && s===s.trim()
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/u.test(s);
  const ids=new Set<string>();
  if (!Array.isArray(value)) throw new Error('安排清单格式无效');
  for(const p of value as AssistantPlan[]) {
    if (!p || Object.keys(p).length!==6 || !clean(p.title,160) || !p.title || !clean(p.note,10000)
      || !(p.date==='' || validDay(p.date)) || !clean(p.sessionKey,160) || !clean(p.id,36)
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(p.id)
      || ids.has(p.id) || !Number.isSafeInteger(p.updatedAt) || p.updatedAt<=0) {
      throw new Error('安排内容或日期无效，请核对');
    }
    ids.add(p.id);
  }
}

export function validateAssistantPlans(settings:unknown[]) {
  const rows=settings.filter((row):row is {value:unknown} => (row as {key?:unknown})?.key===PLAN_KEY);
  if(rows.length>1) throw new Error('安排清单重复');
  if(rows.length) {
    const row=rows[0] as {value:unknown;updatedAt:number};
    if(Object.keys(row).length!==3 || !Number.isSafeInteger(row.updatedAt)) throw new Error('安排清单格式无效');
    checkPlans(row.value);
  }
}

export async function listAssistantPlans():Promise<AssistantPlan[]> {
  const p=await db.settings.get(PLAN_KEY);
  if(!p) return [];
  checkPlans(p.value);
  return p.value;
}
export function observeAssistantPlans() {
  return liveQuery(() => listAssistantPlans());
}
async function replacePlan(before?:AssistantPlan, after?:AssistantPlan) {
  const rows=await listAssistantPlans();
  if(before&&!matches(before,rows.find(r=>r.id===before.id))) throw new Error('安排已变化，请重新打开核对');
  const rest=rows.filter(r=>r.id!==before?.id);
  if(after) {
    if(rest.some(p=>p.sessionKey===after.sessionKey && p.date===after.date && normalized(p.title)===normalized(after.title)
      && p.note===after.note)) throw new Error('这份安排已保存');
    rest.unshift(after);
  }
  checkPlans(rest);
  if(rest.length) await db.settings.put({key:PLAN_KEY,value:rest,updatedAt:now()});
  else await db.settings.delete(PLAN_KEY);
}

export interface ActionReceipt { readonly message:string }
type Change = { type:'wish'; previous?:Wish; saved:Wish } | { type:'plan'; previous?:AssistantPlan; saved?:AssistantPlan };
const reversals=new WeakMap<ActionReceipt,Change>();
async function apply(edit:AssistantEdit):Promise<{message:string;change:Change}> {
  switch(edit.kind) {
    case 'plan': {
      const previous=edit.original;
      const saved={title:edit.title.trim(),note:edit.note.trim(),date:edit.date,sessionKey:edit.sessionKey,
        id:previous?.id??crypto.randomUUID(),updatedAt:Math.max(now(),(previous?.updatedAt??0)+1)};
      await replacePlan(previous,saved);
      return {message:previous?'已更新安排':'已保存安排',change:{type:'plan',previous,saved}};
    }
    case 'removePlan':
      if(!edit.original) throw new Error('请选择要删除的安排');
      await replacePlan(edit.original);
      return {message:'已删除安排',change:{type:'plan',previous:edit.original}};
    case 'create': {
      const saved=await createWish({title:edit.title,category:edit.category,note:edit.note,who:edit.who});
      return {message:'已记入心愿清单',change:{type:'wish',saved}};
    }
    case 'finish':
    case 'link': break;
    default: throw new Error('不支持此操作');
  }
  const items=await listWishes();
  const w=items.find(i=>i.id===edit.wish.id);
  if(!w || w.archived || !matches(w,edit.wish)) throw new Error('心愿已变化，请重新核对');
  const {bills}=edit;
  const fresh=await getWishBills(bills);
  if (fresh.size!==bills.length || bills.some(b=>!matches(b,fresh.get(b.id)))) {
    throw new Error('账单已修改或删除，请重新选择');
  }
  const old=new Set(edit.kind==='finish'?w.bills.map(b=>b.id):[]);
  if (edit.kind==='finish' && w.bills.some(b=>fresh.get(b.id)?.createdAt!==b.createdAt)) {
    throw new Error('请先核对原心愿关联的账单');
  }
  const additions=bills.filter(b=>!old.has(b.id));
  if(additions.some(b=>findWishTarget(items,b))) throw new Error('账单已关联到别处，请重新选择');
  const refs=additions.map(({id,createdAt})=>({id,createdAt}));
  wishTotals(bills,fresh);
  let saved:Wish;
  if(edit.kind==='finish') {
    if(!w.planned) throw new Error('这条心愿已完成');
    if(edit.date && (!validDay(edit.date) || edit.date>dayKey(now()))) throw new Error('请核对实际日期');
    const visit={id:crypto.randomUUID(),markedAt:now(),date:edit.date,text:edit.note.trim(),free:false,bills:[...w.bills,...refs]};
    saved=await updateWish(w,{planned:false,bills:[],visits:[visit,...w.visits]});
  } else {
    if(!refs.length) throw new Error('请选择要关联的账单');
    const v=w.visits.find(i=>i.id===edit.visitId);
    if(edit.visitId ? !v || v.free : !w.planned) throw new Error('请选择有效的关联位置');
    saved=await updateWish(w,v ? {visits:w.visits.map(i=>i===v?{...i,bills:[...i.bills,...refs]}:i)}
      : {bills:[...w.bills,...refs]});
  }
  const message=edit.kind==='finish'?'心愿已完成':'已更新心愿';
  return {message:message+(refs.length?'，新关联 '+refs.length+' 笔已有账单':''),change:{type:'wish',previous:w,saved}};
}

/** 凭据仅在本次页面有效。等事务提交后才生成回执，取消或失败均不保留指令。 */
export async function commitAction(draft:AssistantEdit,signal?:AbortSignal):Promise<ActionReceipt> {
  const edit=structuredClone(draft);
  const result=await db.transaction('rw',db.settings,db.entries,db.categories,db.accounts,db.merchants,async()=>{
    signal?.throwIfAborted();
    const saved=await apply(edit);
    signal?.throwIfAborted();
    return saved;
  });
  const receipt=Object.freeze({message:result.message});
  reversals.set(receipt,result.change);
  return receipt;
}

export async function undoAction(receipt:ActionReceipt) {
  const change=reversals.get(receipt);
  if(!change) throw new Error('这次操作已撤销或失效');
  await db.transaction('rw',db.settings,db.entries,async()=>{
    if(reversals.get(receipt)!==change) throw new Error('这次操作已撤销');
    if(change.type==='plan') return replacePlan(change.saved,change.previous);
    const {previous,saved}=change;
    if(!previous) return deleteWish(saved);
    await updateWish(saved,{bills:previous.bills,planned:previous.planned,visits:previous.visits});
  });
  reversals.delete(receipt);
}
