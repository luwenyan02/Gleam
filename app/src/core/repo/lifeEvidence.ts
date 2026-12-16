import { connectionFor, type Connection, type KeepsakeQuery } from './keepsakeQuery';
import { getHiddenKeepsakeKeys, isKeepsakeCurrent, keepsakeKey } from './keepsakeRepo';
import { db } from '../db';
import { typeName } from '../entryAmount';
import { withoutPersonalContext } from '../lifeFragments';
import { formatFenCny } from '../money';
import { currentMemories } from '../memoryRecall';
import type { Entry, LifeNote } from '../types';
import { dayKey } from './entryRepo';
import { quantityUnits } from './agentQuantities';
import { listPersonalMemories } from './personalMemoryRepo';
import { getSetting } from './settingsRepo';
import { getWishBills, listWishes, wishTotals, type BillRef, type Visit } from './wishRepo';

export type LifeSource = 'diary'|'memory'|'wish'|'ledger';
export type LifeRelation = 'match'|'linked'|'sameDay';
export type LifeFocus = {source:'wish'|'diary'|'memory'; id:number|string; visitId?:string; pendingOnly?:true};
export interface LifePlan {
  from:string;
  to:string;
  terms:string[];
  exclude?:string[];
  sources:LifeSource[];
  /** 明确浏览时允许空主题。联查以命中的生活记录为起点，按真实关联补账单。 */
  mode?:'browse'|'linked';
  noteKind?:'diary'|'photo';
}
interface Evidence {
  ref:number;
  source:LifeSource;
  date:string;
  kind:string;
  relation:LifeRelation;
  related:number[];
  connection?:Connection;
  amountFen?:number;
}
export interface LifeRow extends Evidence {
  id:number|string;
  visitId?:string;
  recommender?:string;
  free?:boolean;
  /** 仅供本机展示，原支出已扣除退款和报销。多笔合计使用 result.totals。 */
  netFen?:number;
  title:string;
  detail:string;
  createdAt:number;
  updatedAt:number;
}
interface ModelItem extends Evidence { excerpt:string; category?:string }
export interface LifeResult {
  plan:LifePlan;
  anchors?:number[];
  focus?:LifeFocus;
  keepsake?:KeepsakeQuery;
  rows:LifeRow[];
  totals?:ReturnType<typeof wishTotals>;
  model:{summary:string;items:ModelItem[];omitted:number};
  memoryOff:boolean;
}

type Field = [name:string,text?:string];
interface Candidate {
  row:LifeRow;
  matches:boolean;
  links:Candidate[];
  clue?:Field;
  term?:string;
  category?:string;
  billRefs?:BillRef[];
}
const modelLimit=20;
const scanLimit=50_000;
const compact=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f\ufeff]/gu,'');
const validDay=(s:string)=>/^\d{4}-\d\d-\d\d$/.test(s) && dayKey(+new Date(s+'T00:00:00'))===s;
function validFocus(plan:LifePlan,focus:LifeFocus){
  if(focus.pendingOnly!==undefined && (focus.pendingOnly!==true || !plan.mode || focus.source!=='wish' || focus.visitId!=null)) return false;
  if(!plan.sources.includes(focus.source) || (!plan.mode && !plan.sources.includes('ledger'))) return false;
  if(focus.source==='diary') return typeof focus.id==='number' && Number.isSafeInteger(focus.id) && focus.id>0 && focus.visitId==null;
  if(typeof focus.id!=='string' || !focus.id) return false;
  if(focus.source==='memory') return plan.mode==='browse' && focus.visitId==null;
  return focus.source==='wish' && (focus.visitId==null || (typeof focus.visitId==='string' && !!focus.visitId));
}
function range(plan:LifePlan, anchors?:readonly number[], focus?:LifeFocus){
  const {from,to,sources,terms,exclude=[],mode,noteKind}=plan;
  if(!validDay(to) || (from!=='all' && (!validDay(from)||from>to))
    || !sources.some(s=>s!=='ledger') || sources.some(s=>!['diary','memory','wish','ledger'].includes(s))
    || (anchors && (!sources.includes('ledger') || !anchors.length || anchors.length>scanLimit
      || anchors.some(id=>!Number.isSafeInteger(id)||id<1)))
    || (mode!==undefined && (anchors || (mode!=='browse' && mode!=='linked')
      || (mode==='linked' ? !sources.includes('ledger') || !sources.some(s=>s==='wish'||s==='diary') : sources.includes('ledger'))))
    || (noteKind!==undefined && (!mode || !sources.includes('diary') || (noteKind!=='diary' && noteKind!=='photo')))
    || (focus && (anchors || !validFocus(plan,focus)))
    || (!terms.length && from==='all' && !anchors && !focus && !mode)
    || [terms,exclude].some(words=>words.length>12 || words.some(t=>!compact(t)||t.length>32))) {
    throw new Error('请检查检索条件和日期范围');
  }
  const end=new Date(to+'T00:00:00');
  end.setDate(end.getDate()+1);
  return {start:from==='all'?Number.MIN_SAFE_INTEGER:+new Date(from+'T00:00:00'),end:+end};
}
class StaleKeepsake extends Error { constructor(){super('回忆已变化或不可用，请返回重新选择');} }
function checkCount(n:number){
  if(n>scanLimit) throw new Error('记录超过 5 万条，请缩小日期范围');
}

/** 只检查业务白名单内的文字。排除命中时，真实关联也不能把它重新带回。 */
function matcher(plan:LifePlan){
  const terms=plan.terms.map(compact), exclude=plan.exclude?.map(compact);
  return (fields:Field[])=>{
    let clue:Field|undefined, term:string|undefined;
    for(const field of fields){
      if(!field[1]) continue;
      const text=compact(field[1]);
      if(exclude?.some(t=>text.includes(t))) return;
      if(!clue){
        term=terms.find(t=>text.includes(t));
        if(term) clue=field;
      }
    }
    return {matches:!terms.length || !!term,clue:clue??fields.find(f=>f[1]),term};
  };
}

/** 短摘录只取一个命中字段。敏感文本、姓名字段、标识串与数字不用于外部分析。 */
function diaryText(text:string){
  return text.normalize('NFKC').replace(/\s+/gu,'').replace(/,/g,'，').replace(/;/g,'；').replace(/!/g,'！').replace(/\?/g,'？');
}

function masked(text:string,names:string[],diary=false){
  const normalized=compact(text);
  if(names.some(name=>normalized.includes(name))) return '';
  if(withoutPersonalContext(text) || /电话|邮箱|账号|账户|姓名|联系人|推荐人|收款人|付款人|地址|微信|订单|单号|编号|证件|车牌|银行卡|住址|病史|密码|我叫|我的名字|[〇零一二三四五六七八九]{5}/u.test(normalized)) return '';
  const normalizedText=diary?diaryText(text):text.normalize('NFKC').replace(/\s+/gu,'').replace(/,/g,'，');
  const hide=diary?/[^\p{Script=Han}。，、！？；·《》“”「」『』]+/gu:/[^\p{Script=Han}。，、！？；]+/gu;
  return normalizedText.replace(hide,'…').replace(/^…+|…+$/gu,'');
}

function excerpt(c:Candidate,names:string[],limit=26){
  const [field,raw]=c.clue??['',''];
  const fallback=c.term?field+'命中检索词':'';
  if(!raw || field==='推荐人' || field==='商家') return fallback;
  const text=masked(raw,names,c.row.source==='diary');
  const index=c.term?text.indexOf(c.term):0;
  const size=Math.min(limit,text.length-1);
  if(index<0 || size<Math.max(5,c.term?.length??0)) return fallback;
  let start=Math.max(0,index-Math.min(8,size-(c.term?.length??0)));
  // 短文尾句只差几个字时，从前面的分句边界开始。长度、命中词和否定语义仍受原限制。
  if(c.row.source==='diary'&&text.length>size&&text.length-size<=size/2){
    const edge=[...text.matchAll(/[。，！？；]/gu)].find(m=>m.index!+1>=text.length-size&&m.index!+1<=size/2);
    // 无检索词时保留完整首句。如果只能容下分句，再选择能保留更多完整内容的一侧。
    const prefix=text.slice(0,size);
    const head=Math.max(...[...prefix.matchAll(/[。，！？；]/gu)].map(m=>m.index!+1),0);
    const keepHead=!c.term&&edge&&(/[。！？]/.test(text.slice(0,edge.index!+1))||head>=text.length-edge.index!-1);
    if(edge&&!keepHead&&(!c.term||edge.index!<index)&&!(text.length-size===1&&text.slice(0,edge.index).includes('…')))start=edge.index!+1;
  }
  // 截掉否定词会反转语义。不能保留上下文时，仅说明命中了哪一个字段。
  if(/不|没|未|无|否|别|非|取消|放弃/.test(text.slice(0,start)+text.slice(start+size))) return fallback;
  const tail=text.slice(start+size);
  return field+' · '+(start?'…':'')+text.slice(start,start+size)+(tail&&!/^[。！？]$/.test(tail)?'…':'');
}

interface ConcealedNumber {value:number;position:number;offset:number}

/** 仅定位已展示的正文。分句内有歧义、敏感内容、混合编码、过长或边界截断的数字均不绑定。
 * position 是原脱敏正文中的位置，offset 是本次节选里的位置，均不交给模型。 */
export function concealedNumbers(row:LifeRow,item:ModelItem,rows:LifeRow[]):ConcealedNumber[]{
  if(row.source!=='diary'||item.source!==row.source||item.ref!==row.ref||
    !item.excerpt.startsWith('正文 · ')||row.detail.length>=100)return [];
  const raw=diaryText(row.detail);
  if(!/^[\p{Script=Han}。，、！？；·《》“”「」『』\d]+$/u.test(raw)||/\d\s+\d/u.test(row.detail.normalize('NFKC'))||
    /\d[。，、！？；·《》“”「」『』]+\d/u.test(raw))return [];
  const values=raw.match(/\d+/g);
  if(!values||values.some(n=>!/^[1-9]\d{0,2}$/.test(n)))return [];
  const safe=masked(row.detail,recommenders(rows),true);
  if(!safe||safe!==raw.replace(/\d+/g,'…'))return [];
  const shown=item.excerpt.slice('正文 · '.length);
  const left=shown.startsWith('…'),right=shown.endsWith('…');
  const visible=shown.replace(/^…|…$/g,'');
  const start=!left?0:!right?safe.length-visible.length:safe.indexOf(visible);
  if(!visible||start<0||!safe.startsWith(visible,start)||left&&right&&start!==safe.lastIndexOf(visible))return [];

  const result:ConcealedNumber[]=[];
  let index=0;
  for(const clause of safe.matchAll(/[^。，！？；]+/gu)){
    const positions=[...clause[0].matchAll(/…/g)];
    if(positions.length===1){
      const position=clause.index!+positions[0].index!;
      const local=position-start;
      if(local>0&&local<visible.length-1)
        result.push({value:Number(values[index]),position,offset:local+Number(left)});
    }
    index+=positions.length;
  }
  return result;
}

/** 只允许已脱敏且完整可见分句中的短字母数字标记。不得从命中提示、标题、被屏蔽的正文或截断的标记还原。 */
export function concealedCodes(row:LifeRow,item:ModelItem,rows:LifeRow[]){
  if(row.source!=='diary'||item.source!==row.source||item.ref!==row.ref||
    !item.excerpt.startsWith('正文 · ')||row.detail.length>=100)return [];
  const raw=diaryText(row.detail);
  if(!/^[\p{Script=Han}。，、！？；·《》“”「」『』A-Za-z0-9]+$/u.test(raw)||
    /[A-Za-z0-9]\s+[A-Za-z0-9]/u.test(row.detail.normalize('NFKC')))return [];
  const safe=masked(row.detail,recommenders(rows),true);
  if(!safe||safe!==raw.replace(/[A-Za-z0-9]+/g,'…'))return [];
  const shown=item.excerpt.slice('正文 · '.length);
  const left=Number(shown.startsWith('…')), visible=shown.slice(left).replace(/…$/,'');
  const start=left?safe.indexOf(visible):0;
  if(!visible||start<0||!safe.startsWith(visible,start)||left&&start!==safe.lastIndexOf(visible))return [];
  const tokens=raw.match(/[A-Za-z0-9]+/g)??[];
  let i=0;
  return [...safe.matchAll(/[^。，！？；]+/gu)].flatMap(clause=>{
    const marks=[...clause[0].matchAll(/…/g)],value=tokens[i];
    i+=marks.length;
    if(marks.length!==1||!/[A-Za-z]/.test(value)||!/[0-9]/.test(value)||value.length>10||
      !/\p{Script=Han}/u.test(clause[0])||clause.index!<start)return [];
    const position=clause.index!+marks[0].index!,offset=position-start+left;
    if(shown[offset]!=='…'||!shown.slice(left).startsWith(clause[0],clause.index!-start))return [];
    return [{value,position,offset}];
  });
}

/** 单项心愿只产生一个可核验的本机操作数。多项、多个值、体验和带私人上下文的字段均不猜选。 */
export function wishQuantity(result:LifeResult){
  const [row]=result.rows;
  if(result.rows.length!==1||row.source!=='wish'||row.visitId||row.recommender||row.relation!=='match'||
    !result.plan.terms.length&&!result.focus||row.detail.length>=100||row.title.length>100)return;
  const fields=[row.title,row.detail].filter(Boolean);
  if(fields.some(text=>!masked(text,[])||/\d\s+\d/u.test(text.normalize('NFKC'))))return;
  const raw=fields.map(diaryText).join('。');
  if(!/^[\p{Script=Han}。，、！？；\d]+$/u.test(raw)||raw.match(/\d+/g)?.length!==1)return;
  const match=raw.match(/\d+/)!;
  if(!/^(?:0|[1-9]\d{0,2})$/.test(match[0])||/[第约近负半]$/u.test(raw.slice(0,match.index)))return;
  const tail=raw.slice(match.index!+match[0].length);
  const unit=quantityUnits.find(u=>tail.startsWith(u));
  if(!unit)return;
  // “个”可作为复合时间单位的前缀。无法分离完整单位、存在近似数或余数时不提供精确操作数。
  const rest=tail.slice(unit.length);
  if(unit==='个'&&rest&&!/^[。，、！？；]/u.test(rest)||/^(?:左右|上下|半|多|余)/u.test(rest))return;
  return {value:Number(match[0]),unit};
}

const recommenders=(rows:LifeRow[])=>[...new Set(rows.map(row=>compact(row.recommender??'')).filter(Boolean))];

/** 综合任务可带回安全的心愿名称，仍只使用已获准展示的摘录及其对应行。 */
export function taskLifeProjection(result:LifeResult){
  const names=recommenders(result.rows);
  const items=result.model.items.map(item=>{
    const row=result.rows[item.ref-1];
    // 精确到一天、只有一条且没有关键词时，允许在结果核对页展示较长的脱敏分句。
    // 只处理已可见的正文字段。不能补回被过滤、仅命中标题、或用户没有选中的内容。
    const plan=result.plan;
    if(item.source==='diary'&&row?.source==='diary'&&result.rows.length===1&&
      plan.mode==='browse'&&!plan.terms.length&&plan.from===plan.to&&item.excerpt.startsWith('正文 · ')){
      const text=masked(row.detail,names,true);
      if(text.length>26&&text.length<=49){
        const fragment=excerpt({row,clue:['正文',row.detail],matches:true,links:[]},names,48);
        if(fragment.length>item.excerpt.length)return {...item,excerpt:fragment};
      }
    }
    if(item.source!=='wish')return (item.source==='diary'||item.source==='memory')&&
      (!item.excerpt||item.excerpt.endsWith('命中检索词'))?{...item,matchOnly:true}:item;
    const title=row?.source==='wish' && masked(row.title,names).slice(0,100);
    return title?{...item,title}:item;
  });
  return {...result.model,items,memoryOff:result.memoryOff};
}

function projection(candidates:Candidate[],summary:string){
  const names=recommenders(candidates.map(c=>c.row));
  const items:ModelItem[]=candidates.slice(0,modelLimit).map(c=>{
    // 独立列出允许的字段，不展开本机行。行号仅对本轮有效。
    const {ref,source,date,kind,relation,related,amountFen,connection}=c.row;
    const category=c.category && masked(c.category,names).slice(0,16);
    const clues=[c.row.recommender?'有推荐人（仅本机可见）':'',c.row.free?'没有花钱':'',excerpt(c,names)];
    return {ref,source,date,kind,relation,...(connection?{connection}:{}),related:related.filter(n=>n<=modelLimit),excerpt:clues.filter(Boolean).join(' · '),
      ...(amountFen!=null?{amountFen}:{}),...(category?{category}:{})};
  });
  return {items,summary,omitted:candidates.length-items.length};
}

function summarize(rows:LifeRow[],focus?:LifeFocus, net?:number|null,mode?:LifePlan['mode']){
  if(!rows.length) return '在所选来源和时间范围内没有找到匹配记录。';
  const diary=rows.filter(r=>r.source==='diary' && r.kind!=='照片记录'), memories=rows.filter(r=>r.source==='memory');
  const photos=rows.filter(r=>r.kind==='照片记录');
  // 再次计划和多次体验均有各自的依据，心愿数按原件计。
  const wishCount=mode?new Set(rows.filter(r=>r.source==='wish').map(r=>r.id)).size:0;
  const wishes=rows.filter(r=>r.source==='wish'&&!r.visitId), visits=rows.filter(r=>r.visitId);
  const undated=visits.filter(r=>!r.date).length;
  const bills=rows.filter(r=>r.source==='ledger');
  const parts=[
    diary.length?'日记 '+diary.length+' 篇（'+new Set(diary.map(r=>r.date)).size+' 天）':'',
    photos.length?'照片记录 '+photos.length+' 条':'',
    memories.length?'个人记忆 '+memories.length+' 条（按更新日）':'',
    wishCount?'心愿 '+wishCount+' 个（按心愿去重）':'',
    wishes.length?'待完成心愿 '+wishes.length+' 条（按创建日）':'',
    visits.length?'已完成体验 '+visits.length+' 条'+(undated?'（'+undated+' 条日期不详）':''):'',
  ].filter(Boolean);
  if(bills.length){
    const linked=bills.filter(r=>r.relation==='linked'), same=bills.filter(r=>r.relation==='sameDay');
    parts.push('账单 '+bills.length+' 笔，其中明确关联 '+linked.length+' 笔'+(same.length?'，仅同日线索 '+same.length+' 笔':''));
    const expenses=linked.filter(r=>r.kind==='支出');
    if(net!=null) parts.push('本次关联账单净支出 '+formatFenCny(net)+'（按账本退款和报销口径）');
    else if(expenses.length){
      const amount=expenses.reduce((a,r)=>a+r.amountFen!,0);
      if(!Number.isSafeInteger(amount)) throw new Error('金额超出计算范围，请缩小日期范围');
      parts.push('明确关联的支出原额合计 '+formatFenCny(amount)+'（未扣退款或报销）');
    }
  }
  if((mode==='linked'||(focus && !mode)) && !bills.length) parts.push(rows.some(r=>r.connection==='引用的回忆' && r.free)
    ?'这次体验已标记为没有花钱':'所选时段内没有明确关联的账单');
  return parts.join('，')+'。'+(bills.length?'账单不能用来推算活动次数。':'');
}

export function localLifeAnswer(result:LifeResult):string {
  const hint=!result.keepsake && result.rows.some(r=>r.recommender)?'可在本机心愿来源查看推荐人。':'';
  return result.model.summary+hint+(result.memoryOff?'自动使用记忆已关闭，本次没有检索个人记忆。':'');
}

/** 仅在用户指定账单来源时取数。锚定上轮时先按主键取原账，绝不退回全表检索。 */
async function readBills(period:ReturnType<typeof range>,match:ReturnType<typeof matcher>,anchors?:number[],noteId?:number){
  const {start,end}=period;
  const records=anchors?await db.entries.bulkGet(anchors)
    :noteId?await db.entries.where('lifeNoteId').equals(noteId).limit(scanLimit+1).toArray()
    :await db.entries.where('[deletedAt+occurredAt]').between([0,start],[0,end],true,false).limit(scanLimit+1).toArray();
  checkCount(records.length);
  const entries=records.filter((e):e is Entry=>!!e && e.deletedAt===0 && e.occurredAt>=start && e.occurredAt<end && Number.isSafeInteger(e.amount));
  const bills=new Map<number,Candidate>(), byDiary=new Map<number,Candidate[]>();
  if(!entries.length) return {bills,byDiary};
  const ids=(values:(number|undefined)[])=>[...new Set(values.filter((v):v is number=>v!=null))];
  const [categories,merchants,links]=await Promise.all([
    db.categories.bulkGet(ids(entries.map(e=>e.categoryId))),
    db.merchants.bulkGet(ids(entries.map(e=>e.merchantId))),
    db.entryTags.where('entryId').anyOf(entries.map(e=>e.id)).toArray(),
  ]);
  const parents=await db.categories.bulkGet(ids(categories.map(c=>c?.parentId)));
  const tagNames=await db.tags.bulkGet(ids(links.map(l=>l.tagId)));
  const cats=new Map([...categories,...parents].map(c=>[c?.id,c]));
  const shops=new Map(merchants.map(m=>[m?.id,m?.name]));
  const tags=new Map(tagNames.map(t=>[t?.id,t?.name]));
  const byEntry=new Map<number,Field[]>();
  for(const link of links){
    const list=byEntry.get(link.entryId)??[];
    list.push(['标签',tags.get(link.tagId)]);
    byEntry.set(link.entryId,list);
  }
  for(const e of entries){
    const {id,createdAt,updatedAt}=e;
    const category=cats.get(e.categoryId), merchant=shops.get(e.merchantId);
    const hit=match([['备注',e.note],['商家',merchant],['分类',category?.name],
      ['分类',cats.get(category?.parentId)?.name],...byEntry.get(id)??[]]);
    if(!hit) continue;
    const kind=typeName(e), title=e.note||merchant||category?.name||kind;
    const row:LifeRow={ref:0,source:'ledger',id,createdAt,updatedAt,date:dayKey(e.occurredAt),kind,title:title.slice(0,90),
      detail:[merchant,category?.name].filter(s=>s&&s!==title).join(' · '),amountFen:e.amount,related:[],relation:'match'};
    const bill:Candidate={...hit,row,links:[],category:category?.name};
    bills.set(id,bill);
    if(e.lifeNoteId){
      const list=byDiary.get(e.lifeNoteId)??[];
      list.push(bill);
      byDiary.set(e.lifeNoteId,list);
    }
  }
  return {bills,byDiary};
}

/** 等生活记录匹配完成才读账单。日记用反向索引，心愿用带创建时间的原账引用。 */
async function attachBills(records:Candidate[],period:ReturnType<typeof range>,match:ReturnType<typeof matcher>){
  const noteIds=records.filter(c=>c.row.source==='diary').map(c=>Number(c.row.id));
  const ids=new Set(noteIds.length
    ? await db.entries.where('lifeNoteId').anyOf(noteIds).limit(scanLimit+1).primaryKeys() : []);
  for(const c of records) for(const ref of c.billRefs??[]) ids.add(ref.id);
  if(!ids.size) return wishTotals([],new Map());
  checkCount(ids.size);
  const {bills,byDiary}=await readBills(period,match,[...ids]);
  const linked=new Set<Candidate>();
  for(const c of records){
    const links=c.row.source==='diary' ? byDiary.get(Number(c.row.id))??[] : resolveRefs(c.billRefs??[],bills);
    for(const b of links){
      b.links.push(c);
      c.links.push(b);
      linked.add(b);
    }
  }
  const refs=[...linked].map(({row})=>({id:Number(row.id),createdAt:row.createdAt}));
  const amounts=await getWishBills(refs);
  for(const {row} of linked){
    const bill=amounts.get(Number(row.id));
    if(bill?.type==='expense') row.netFen=bill.fen;
  }
  return wishTotals(refs,amounts);
}

function resolveRefs(refs:BillRef[],bills:Map<number,Candidate>):Candidate[]{
  return refs.map(r=>{
    const b=bills.get(r.id);
    return b?.row.createdAt===r.createdAt?b:undefined;
  }).filter((b):b is Candidate=>!!b);
}

/** 同日仅标注已匹配账单，不用于查找其他记录。追问指定账单或原件时只认真实关联。 */
function references(candidates:Candidate[],sameDay:boolean,byDate=false){
  // 本机清单与联查按相同顺序列出，主题检索优先保留成对的关联依据。
  candidates.sort((a,b)=>{
    const date=b.row.date.localeCompare(a.row.date);
    if(byDate) return date || b.row.createdAt-a.row.createdAt;
    return Number(b.row.connection==='引用的回忆')-Number(a.row.connection==='引用的回忆')
      || Number(!!b.links.length)-Number(!!a.links.length) || date;
  });
  const selected=[...new Set(candidates.flatMap(c=>[c,...c.links]))];
  const byDay=new Map<string,number[]>();
  selected.forEach(({row,links},i)=>{
    row.ref=i+1;
    if(links.length) row.relation='linked';
    if(sameDay && row.date && (row.source==='diary'||row.visitId)){
      const list=byDay.get(row.date)??[];
      list.push(row.ref);
      byDay.set(row.date,list);
    }
  });
  for(const {row,links} of selected){
    if(links.length) row.related=links.map(l=>l.row.ref).sort((a,b)=>a-b);
    else if(row.source==='ledger' && byDay.has(row.date)){
      row.relation='sameDay';
      row.related=byDay.get(row.date)!.slice(0,modelLimit);
    }
  }
  return selected;
}

export async function searchLife(input:LifePlan, previous?:readonly number[], target?:LifeFocus, selected?:KeepsakeQuery):Promise<LifeResult>{
  const keepsake=selected && structuredClone(selected);
  const item=keepsake?.item;
  const connection=keepsake && connectionFor(keepsake);
  const expand=keepsake?.related;
  const plan=structuredClone(input), anchors=previous && [...new Set(previous)];
  const focus=target && {source:target.source,id:target.id,...(target.visitId!=null?{visitId:target.visitId}:{}),
    ...(target.pendingOnly!==undefined?{pendingOnly:target.pendingOnly}:{})};
  const period=range(plan,anchors,focus), match=matcher(plan);
  if(item && (plan.mode || !focus || anchors || item.source!==focus.source || item.id!==focus.id || item.visitId!==focus.visitId))
    throw new Error('回忆与查询范围不一致');
  const use=(s:LifeSource)=>plan.sources.includes(s) && (!focus || expand || focus.source===s || s==='ledger');
  const linked=plan.mode==='linked';
  const tables=[db.settings,...(item||linked?[db.accounts]:[]),...(item||use('diary')?[db.lifeNotes]:[]),
    ...(use('ledger')?[db.entries,db.categories,db.merchants,db.entryTags,db.tags]:[])];
  return db.transaction('r',tables,async()=>{
    if(item && !await isKeepsakeCurrent(item)) throw new StaleKeepsake();
    // 从聊天直接找往事和从回忆联查共用隐藏范围，旧结果也须重新校验。
    const hidden=await getHiddenKeepsakeKeys();
    const wishes=use('wish')?(await listWishes()).filter(w=>!w.archived && (!focus || expand || w.id===focus.id)):[];
    const focusRefs=focus?.source==='wish'
      ?wishes.filter(w=>w.id===focus.id).flatMap(w=>focus.visitId ? w.visits.find(v=>v.id===focus.visitId)?.bills??[] : w.bills)
      :undefined;
    const noteId=focus?.source==='diary'?Number(focus.id):undefined;
    const {bills,byDiary}=use('ledger') && !linked?await readBills(period,match,focusRefs?.map(b=>b.id)??anchors,noteId)
      :{bills:new Map<number,Candidate>(),byDiary:new Map<number,Candidate[]>()};
    if(item){
      // 导入或恢复备份后，旧账单编号可能复用。不能从失效的引用跳到另一条日记。
      const refs=new Map(item.bills.map(b=>[b.id,b.createdAt]));
      for(const [id,b] of bills) if(refs.get(id)!==b.row.createdAt) bills.delete(id);
      for(const [id,links] of byDiary) byDiary.set(id,links.filter(b=>bills.has(Number(b.row.id))));
    }
    const candidates:Candidate[]=[];
    const include=(date:string)=>plan.to>=date && (plan.from==='all'||date>=plan.from);
    function add(info:Omit<LifeRow,'ref'|'relation'|'related'>,fields:Field[],links:Candidate[]=[],billRefs?:BillRef[]){
      if(anchors && !links.length) return;
      if(hidden.size && (info.source==='wish'||info.source==='diary')
        && hidden.has(keepsakeKey(info.source,info.id,info.createdAt,info.visitId))) return;
      const reason=connection?.(info,fields);
      if(connection && !reason && !links.length) return;
      const hit=match(fields);
      if(!hit || (!hit.matches && !links.length)) return;
      const row:LifeRow={...info,...(reason?{connection:reason}:{}),ref:0,relation:'match',related:[]};
      const candidate:Candidate={...hit,row,links,billRefs};
      for(const bill of links) bill.links.push(candidate);
      candidates.push(candidate);
    }
    if(use('diary')){
      let scanned=0;
      const diary=(n?:LifeNote)=>{
        checkCount(++scanned);
        if(!n || n.aiExcluded || n.deletedAt!==0) return;
        if(n.kind!=='diary' && !(n.kind==='photo' && (plan.mode || (item?.source==='diary' && item.id===n.id)))) return;
        if(plan.noteKind && plan.noteKind!==n.kind) return;
        if(plan.mode && (!include(dayKey(n.occurredAt)) || !(n.title?.trim() || n.body?.trim() || n.tags?.length || n.photoRefs?.length))) return;
        const {id,createdAt,updatedAt}=n;
        const fields:Field[]=[['正文',n.body],['标题',n.title]];
        for(const t of n.tags??[]) fields.push(['标签',t]);
        add({source:'diary',id,createdAt,updatedAt,date:dayKey(n.occurredAt),kind:n.kind==='photo'?'照片记录':'日记',
          title:n.title?.slice(0,80)||(n.kind==='photo'?'照片记录':'日记'),detail:(n.body||n.tags?.join('、')||'').slice(0,100)},fields,byDiary.get(id));
      };
      if(noteId && !expand) diary(await db.lifeNotes.get(noteId));
      else if(anchors) (await db.lifeNotes.bulkGet([...byDiary.keys()])).forEach(diary);
      else await db.lifeNotes.where('[deletedAt+occurredAt]').between([0,period.start],[0,period.end],true,false).each(diary);
    }
    if(use('wish')){
      for(const w of wishes){
        const {id,createdAt,updatedAt,title}=w;
        const collect=(visit?:Visit)=>{
          // 不把勾选日期当作实际体验日期。追问上轮账单时，日期筛选针对原账。
          const date=visit?visit.date:dayKey(createdAt);
          if(focus && !expand && (!plan.mode || focus.visitId || focus.pendingOnly) && visit?.id!==focus.visitId) return;
          if((!focus || expand || plan.mode) && !anchors && (!include(date)||(!date && dayKey(visit!.markedAt)>plan.to))) return;
          const free=visit?.free?'没有花钱':'';
          const detail=[w.who?'推荐人：'+w.who:'',free,visit?visit.text:w.note].filter(Boolean).join(' · ');
          const fields:Field[]=[['感受',visit?.text],['心愿',title],['说明',w.note],['分类',w.category],['推荐人',w.who]];
          const refs=visit?.bills??w.bills;
          add({source:'wish',id,createdAt,updatedAt,title,date,kind:visit?'已完成体验':'待完成心愿',
            ...(visit?{visitId:visit.id,free:visit.free}:{}),...(w.who?{recommender:w.who}:{}),
            detail:detail.slice(0,100)},fields,linked?[]:resolveRefs(refs,bills),linked?refs:undefined);
        };
        if(w.planned) collect();
        w.visits.forEach(collect);
      }
    }
    const memories=use('memory') && !anchors;
    const memoryOff=memories && await getSetting('life.autoRecall')!==true;
    if(memories && !memoryOff){
      for(const {id,text,updatedAt} of currentMemories(await listPersonalMemories())){
        if(focus?.source==='memory' && focus.id!==id) continue;
        const date=dayKey(updatedAt);
        if(include(date)) add({source:'memory',id,date,createdAt:updatedAt,updatedAt,kind:'个人记忆',
          title:'个人记忆',detail:text},[['记忆',text]]);
      }
    }
    if(linked){
      const totals=await attachBills(candidates,period,match);
      const selected=references(candidates,false,!plan.terms.length);
      const rows=selected.map(c=>c.row);
      return {plan,...(focus?{focus}:{}),rows,memoryOff,totals,
        model:projection(selected,summarize(rows,focus,totals.expense,plan.mode))};
    }
    // 仅当原账或它直接关联的一端命中时，保留这笔账及两端。另一端的其他账单不随之纳入。
    const selectedBills=new Set([...bills.values()].filter(b=>(!focus && b.matches)||b.links.some(c=>c.matches)));
    const matched=candidates.filter(c=>{
      c.links=c.links.filter(b=>selectedBills.has(b));
      return c.matches||c.links.length>0;
    });
    const selected=references([...matched,...selectedBills],!anchors && !focus,plan.mode==='browse');
    const rows=selected.map(c=>c.row);
    if(item && !rows.some(r=>r.connection==='引用的回忆')) throw new StaleKeepsake();
    // 原账证据保留单笔原额，回答的消费合计与年度报告使用同一账本口径。
    const net=item && wishTotals(item.bills,await getWishBills(item.bills)).expense;
    return {plan,...(anchors?{anchors}:{}),...(focus?{focus}:{}),...(keepsake?{keepsake}:{}),rows,memoryOff,model:projection(selected,summarize(rows,focus,net,plan.mode))};
  });
}

/** 重新读取原件和关联，不把旧行或旧授权当作事实。 */
export async function isLifeResultCurrent(result:LifeResult):Promise<boolean>{
  const fresh=await searchLife(result.plan,result.anchors,result.focus,result.keepsake).catch(error=>{
    if(error instanceof StaleKeepsake) return undefined;
    throw error;
  });
  return JSON.stringify(fresh)===JSON.stringify(result);
}

export async function isLifeRowCurrent(result:LifeResult,row:LifeRow):Promise<boolean>{
  return JSON.stringify(row)===JSON.stringify(result.rows[row.ref-1]) && isLifeResultCurrent(result);
}
