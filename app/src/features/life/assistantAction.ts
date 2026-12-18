import type { ActionInput } from '../../core/actionProposal';
import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { formatFenCny } from '../../core/money';
import {
  MANUAL_PLAN_SESSION, commitAction, inferAction, listAssistantPlans, rankAssistantBills, undoAction,
  type ActionReceipt, type AssistantEdit, type AssistantPlan,
} from '../../core/repo/assistantActionRepo';
import { dayKey } from '../../core/repo/entryRepo';
import {
  listWishes, pickableBills, suggestWishCategory, wishCategories, wishTotals,
  type Wish, type WishBill,
} from '../../core/repo/wishRepo';
import { openDateWheel } from '../../shared/dateTimeWheel';
import { closeSheet, openSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';
import { confirmDialog } from '../shell/dialog';
import { billLine } from './wishSheets';
import './wishes.css';
import './assistantAction.css';

const kinds={finish:'完成心愿',link:'关联账单',create:'记心愿',plan:'存安排'};
type Kind=keyof typeof kinds;
const buttons=Object.keys(kinds) as Kind[];
const label=(w:Wish)=>w.category+' · '+w.title;
const last=new WeakMap<AbortSignal,ActionReceipt>();

function total(bills:WishBill[]) {
  const {expense,income,transfers,loans}=wishTotals(bills,new Map(bills.map(b=>[b.id,b])));
  return [expense!==null&&'净支出 '+formatFenCny(expense),income!==null&&'收入 '+formatFenCny(income),
    transfers>0&&'转账 '+transfers+' 笔',loans>0&&'借贷 '+loans+' 笔'].filter(Boolean).join(' · ');
}

function actionBill(b:WishBill, checked:boolean, pinned=false) {
  const d=new Date(b.occurredAt);
  const time=[d.getHours(),d.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':');
  return `<button class="ws-bill" data-action-bill="${b.id}" aria-pressed="${checked}" ${pinned?'disabled':''}>
    ${billLine({...b,date:b.date+' '+time})}${pinned?'<small>原有</small>':'<span class="ws-mark"></span>'}</button>`;
}

/** 模型只能预填文字。候选原件、本机安排和实际账单始终由本机取得，提交入口仅存在于此面板。 */
export async function openAssistantAction(input:ActionInput):Promise<void> {
  if(input.signal?.aborted) return;
  const session=input.sessionKey??'chat:new';
  let closed=false, busy=false;
  const scope=input.signal??new AbortController().signal;
  const stop=()=>{if(!closed) closeSheet()};
  const controller=new AbortController();
  let root!:HTMLElement;
  const get=<T extends HTMLElement=HTMLButtonElement>(selector:string)=>root.querySelector<T>(selector)!;
  const at=(key:string)=>get('[data-action-'+key+']');
  openSheet({ariaLabel:'拾光代办',onClose(){
    closed=true; controller.abort(); input.signal?.removeEventListener('abort',stop);
  },render(el){
    el.innerHTML=`<div class="sheet-head"><h3>拾光代办</h3><button class="ws-action" data-action-plans hidden>我的安排</button>
      <button data-action-close aria-label="关闭代办" class="icon-btn">${iconHtml('ic-close',18)}</button></div>
      <div class="sheet-scroll ws-form action-form"><p class="sub">正在读取本机记录…</p></div>
      <div class="action-footer"></div>`;
    root=el;
    at('close').onclick=closeSheet;
    input.signal?.addEventListener('abort',stop,{once:true});
  }});
  const form=get<HTMLElement>('.action-form');
  const footer=get<HTMLElement>('.action-footer');
  const [wishes,plans]=await Promise.all([
    listWishes().then(rows=>rows.filter(w=>!w.archived)).catch(()=>undefined),
    listAssistantPlans().catch(()=>undefined),
  ]);
  if(closed) return;
  if(!wishes||!plans) {form.textContent='读取记录失败，请重新打开';return}
  const seed=inferAction(input,wishes);
  const entries=plans;
  let kind:Kind=Object.hasOwn(kinds,seed.kind)?seed.kind:'finish';
  let wish=seed.wish;
  let original:AssistantPlan|undefined;
  let title=seed.title, category=suggestWishCategory(input.text);
  const planNote=(input.note||(!input.title&&input.text.length>160?input.text:'')).slice(0,10000);
  let date=seed.date, note=seed.note, visitId:string|undefined;
  let choose=false, showingPlans=false;
  const requestLink=!!input.query || /账单|关联|挂上|那笔|花费/.test(input.text);
  let expanded=requestLink;
  let query=input.query??'', onDay=!!date, limit=8;
  let bills:WishBill[]|undefined, generation=0;
  const selected=new Map<number,WishBill>();
  const targetList=()=>wishes.filter(w=>kind==='link'||w.planned);
  const active=()=>kind==='link'||kind==='finish';
  const requiresBills=()=>active()&&(kind==='link'||expanded||!!wish?.bills.length);
  function currentVisit() {
    if(!wish) return;
    return wish.visits.find(v=>v.id===visitId&&!v.free);
  }
  function billSet():WishBill[] {
    if(kind!=='finish'||!wish) return [...selected.values()];
    const ids=new Set(wish.bills.map(r=>r.id));
    return [...(bills??[]).filter(b=>ids.has(b.id)),...selected.values()];
  }
  function summary() {
    const save=at('commit');
    if(!save || busy) return;
    const all=billSet();
    let blocked=active()?!wish:!title.trim();
    let text=kind==='create'?'加入心愿清单':kind==='plan'?'保存在本机，不计入已发生的记录':'不新增账单';
    if(active()) {
      const need=requiresBills();
      blocked ||= choose || (need&&!bills);
      if(kind==='finish') {
        blocked ||= !wish?.planned || date>dayKey(Date.now());
        if(wish&&!wish.planned) text='这条心愿已完成，可为已有体验关联账单';
        else if(date>dayKey(Date.now())) text='实际日期不能晚于今天';
        else if(bills && all.length!==selected.size+(wish?.bills.length??0)) {
          text='原账单已失效，请先在心愿详情核对'; blocked=true;
        } else if(!all.length) text='新增一次体验，不新增账单';
      } else {
        blocked ||= !selected.size || !(visitId?currentVisit():wish?.planned);
      }
      if(all.length && !blocked) {
        try {text=all.length+' 笔 · '+total(all)+' · 不新增账单'}
        catch {text='合计超出金额范围，请减少选择';blocked=true}
      }
    }
    save.textContent=kind==='finish'?'确认完成':kind==='link'?'确认关联':original&&kind==='plan'?'保存修改':'确认保存';
    if(kind==='finish'&&requestLink&&!all.length&&!blocked) save.textContent='暂不关联，确认完成';
    save.disabled=blocked;
    const subject=wish && active() && !blocked ? wish.title : '';
    const heading=subject ? '<b class="action-subject">'+esc((kind==='finish'&&date?date+' · ':'')+subject)+'</b>' : '';
    at('summary').innerHTML=heading+esc(text);
  }
  function showBills(){
    const list=get<HTMLElement>('[data-action-bills]');
    if(!list||!bills||!active()) return;
    const refs=kind==='finish'?wish?.bills??[]:[];
    const pinned=new Set(refs.map(r=>r.id));
    const terms=query.trim().toLowerCase().split(/\s+/);
    const hits=bills.filter(b=>!pinned.has(b.id)&&!selected.has(b.id)&&(!onDay||!date||b.date===date)
      && terms.every(q=>[b.kind,b.label,b.detail,b.date,formatFenCny(b.amount)].join(' ').toLowerCase().includes(q)));
    const picked=billSet().map(b=>actionBill(b,true,pinned.has(b.id))).join('');
    list.innerHTML=picked+(expanded||kind==='link'?
      hits.slice(0,limit).map(b=>actionBill(b,false)).join('')+
      (hits.length>limit?`<button class="ws-action" data-action-more>查看更多 · 还有 ${hits.length-limit} 笔</button>`:'')+
      (!hits.length&&!picked?'<p class="sub">没有可选账单，可更换日期或搜索条件。</p>':''):'');
    list.onclick=e=>{
      const btn=(e.target as HTMLElement).closest('button');
      if(!btn||btn.disabled||busy) return;
      if(btn.hasAttribute('data-action-more')) limit+=12;
      else {
        const id=Number(btn.dataset.actionBill);
        const item=bills?.find(b=>b.id===id);
        if(!item||pinned.has(id)) return;
        if(!selected.delete(id)) selected.set(id,item);
      }
      showBills();
      if(btn.dataset.actionBill) get('[data-action-bill="'+btn.dataset.actionBill+'"]')?.focus({preventScroll:true});
    };
    summary();
  }
  function drawBills(){
    const container=get<HTMLElement>('[data-action-picker]');
    if(!container) return;
    const visible=expanded||kind==='link';
    container.innerHTML=`<div class="ws-between"><b>关联已有账单</b>${kind==='finish'?
      `<button data-action-expand class="ws-action">${visible?'收起可选账单':'选择账单'}</button>`:''}</div>
      ${visible?`<div class="action-search"><input class="ws-input" type="search" data-action-query placeholder="搜备注、分类、金额" aria-label="查找账单" value="${esc(query)}">
      ${date?`<button class="chip ${onDay?'active':''}" aria-pressed="${onDay}" data-action-day>${onDay?'仅当天':'全部日期'}</button>`:''}</div>`:''}
      <div data-action-bills>${requiresBills()?'正在读取账单…':''}</div>`;
    if(at('expand')) at('expand').onclick=()=>{expanded=!expanded;drawBills()};
    if(at('query')) at('query').oninput=e=>{query=(e.target as HTMLInputElement).value;limit=8;showBills()};
    if(at('day')) at('day').onclick=()=>{onDay=!onDay;limit=8;drawBills()};
    if(!requiresBills()||bills) {showBills();summary();return}
    const version=++generation;
    summary();
    void pickableBills(kind==='finish'?wish?.bills??[]:[]).then(rows=>{
      if(closed||generation!==version) return;
      bills=rankAssistantBills(rows,input.text);
      showBills();
    }).catch(()=>{
      if(!closed&&generation===version) at('bills').textContent='读取账单失败，请重新打开';
    });
  }

  function resetChoice(w?:Wish){
    selected.clear(); bills=undefined; limit=8;
    wish=w;choose=false;
    const candidates=w?.visits.filter(v=>!v.free)??[];
    visitId=!w?.planned&&candidates.length===1?candidates[0].id:undefined;
  }
  function drawTargets(){
    const target=get<HTMLElement>('[data-action-targets]');
    if(!target) return;
    const q=get<HTMLInputElement>('[data-action-find]').value.trim().toLowerCase();
    const items=targetList().map((w,i)=>({w,i})).filter(({w})=>label(w).toLowerCase().includes(q));
    target.innerHTML=items.map(({w,i})=>`<button class="ws-bill" data-action-target="${i}"><span class="ws-copy">
      <strong>${esc(w.title)}</strong><small>${esc(w.category)} · ${w.planned?'想做':'已完成'}${w.who?' · '+esc(w.who)+' 推荐':''}</small></span>
      ${iconHtml('ic-right',16)}</button>`).join('')||'<p class="sub">没有找到可选的心愿</p>';
    target.onclick=e=>{
      const btn=(e.target as HTMLElement).closest<HTMLButtonElement>('[data-action-target]');
      if(!btn||busy) return;
      resetChoice(targetList()[Number(btn.dataset.actionTarget)]);
      draw();
    };
  }
  function chooseDate(){
    const [year,month,day]=(date||dayKey(Date.now())).split('-').map(Number);
    document.body.appendChild(openDateWheel({initial:{year,month,day},onConfirm:d=>{
      if(closed) return;
      const picked=dayKey(new Date(d.year,d.month-1,d.day).getTime());
      if(kind==='finish' && picked>dayKey(Date.now())){showToast('实际日期不能晚于今天');return}
      date=picked; onDay=true; draw();
    }}));
  }

  function draft():AssistantEdit{
    if(kind==='create') return {kind,title,category,who:'',note};
    if(kind==='plan') return {kind,title,date,note,sessionKey:original?.sessionKey??session,original};
    if(!wish) throw new Error('请先选择一条心愿');
    if(kind==='link') return {kind,wish,visitId,bills:billSet()};
    return {kind,wish,bills:billSet(),date,note};
  }
  async function reverse(receipt:ActionReceipt){
    if(busy||closed) return;
    busy=true;
    try {
      await undoAction(receipt);
      last.delete(scope);
      if(!closed) closeSheet();
      showToast('已撤销本次操作');
      input.onSaved?.('已撤销本次操作');
    } catch(e) {
      busy=false;
      showToast(e instanceof Error?e.message:'撤销失败，请核对原件');
    }
  }

  async function save(edit:AssistantEdit) {
    if(busy||closed) return;
    busy=true;
    form.inert=true;
    at('commit').disabled=true;
    const subject=edit.kind==='create'||edit.kind==='plan'?edit.title.trim()
      :edit.kind==='removePlan'?edit.original.title:edit.wish.title;
    let receipt:ActionReceipt;
    try { receipt=await commitAction(edit,controller.signal) }
    catch(e) {
      if(closed)return;
      form.inert=false;
      busy=false;
      summary();
      const stale=e instanceof Error&&/变化|删除|关联到别处|修改/.test(e.message);
      at('summary').textContent=e instanceof Error?e.message:'未保存，请重试';
      if(stale){
        form.inert=true;
        at('commit').disabled=false;
        at('commit').textContent='重新读取并核对';
        at('commit').onclick=()=>{void openAssistantAction({...input,kind,date,note,title:subject})};
      }
      return;
    }
    last.set(scope,receipt);
    busy=false;
    if(!closed) {
      generation++;
      at('plans').hidden=true;
      form.inert=false;
      form.innerHTML=`<div class="action-receipt" role="status"><b>${esc(receipt.message)}</b><p>${esc(subject)}</p></div>`;
      footer.innerHTML='<div class="btn-row"><button class="btn ghost" data-action-undo>撤销本次操作</button><button class="btn primary" data-action-done>完成</button></div>';
      at('done').onclick=closeSheet;
      at('undo').onclick=()=>void reverse(receipt);
      at('done').focus({preventScroll:true});
    }
    input.onSaved?.(receipt.message);
  }

  function showPlans() {
    if(busy||closed) return;
    showingPlans=!showingPlans;
    if(!showingPlans){draw();return}
    generation++;
    at('plans').textContent='返回';
    form.innerHTML=entries.map((p,i)=>`<button class="ws-bill" data-action-edit="${i}"><span class="ws-copy">
      <strong>${esc(p.title)}</strong><small>${p.sessionKey===session?'本次会话':p.sessionKey===MANUAL_PLAN_SESSION?'我的安排':'其他会话'} · ${p.date||'日期待定'}${p.note?' · '+esc(p.note):''}</small>
      </span>${iconHtml('ic-right',16)}</button>`).join('');
    footer.innerHTML='';
    form.querySelectorAll<HTMLButtonElement>('[data-action-edit]').forEach(btn=>btn.onclick=()=>{
      original=entries[Number(btn.dataset.actionEdit)];
      showingPlans=false;kind='plan';title=original.title;date=original.date;note=original.note;draw();
    });
  }
  function draw(){
    if(closed||busy) return;
    generation++;
    at('plans').hidden=!entries.length;
    at('plans').onclick=showPlans;
    at('plans').textContent='我的安排';
    const previous=last.get(scope);
    const targets=targetList();
    const visits=kind==='link'&&wish?wish.visits.filter(v=>!v.free):[];
    const picking=active()&&choose;
    form.innerHTML=`<div class="seg action-tabs" role="group" aria-label="代办操作">${buttons.map(k=>
      `<button class="${k===kind?'active':''}" aria-pressed="${k===kind}" data-action-kind="${k}">${kinds[k]}</button>`).join('')}</div>
      ${active()?`<div class="field"><span>心愿</span><button class="pick-trigger" data-action-wish>${wish?esc(label(wish)):'选择一条心愿'}</button></div>`:
        `<label>${kind==='plan'?'安排标题':'心愿名称'}<input class="ws-input" maxlength="160" data-action-title value="${esc(title)}"></label>`}
      ${picking?`<input type="search" data-action-find aria-label="查找心愿" placeholder="搜心愿名称或分类" class="ws-input"><div data-action-targets></div>`:
        active()&&!wish?`<p class="sub">${targets.length?'请选择要操作的心愿':'没有可用心愿，可先记心愿'}</p>`:
        `${kind==='link'&&wish?.visits.length?`<div class="action-visit"><b>关联到</b>
          ${wish.planned?'<button class="chip" data-action-visit="">想做的心愿</button>':''}
          ${visits.map((v,i)=>`<button class="chip" data-action-visit="${v.id}">${v.date||'日期未记'} · 第 ${visits.length-i} 次${v.text?' · '+esc(v.text):''}</button>`).join('')}
          ${!visits.length&&!wish.planned?'<span class="sub">这条心愿只有免费体验，请更换心愿</span>':''}</div>`:''}
        ${kind==='create'?`<div class="ws-choices" role="group" aria-label="心愿分类">${wishCategories.map(c=>
          `<button class="chip" data-action-category="${c}">${c}</button>`).join('')}</div>`:
        `<div class="field"><span>${kind==='finish'?'实际日期':kind==='link'?'账单日期':'安排日期'}</span>
          <button class="pick-trigger" data-action-date>${date||'暂不填写'}</button>${date?'<button class="ws-action" data-action-clear>清除</button>':''}</div>`}
        ${kind==='link'?'':`<textarea rows="${kind==='plan'?5:2}" class="ws-input" data-action-note maxlength="${kind==='plan'?10000:1000}"
          aria-label="备注" placeholder="${kind==='plan'?'安排内容':kind==='finish'?'这次体验如何？（选填）':'备注（选填）'}">${esc(note)}</textarea>`}
        ${active()?'<div data-action-picker></div>':''}
        ${kind==='plan'&&original?'<button data-action-remove class="ws-delete">删除这份安排</button>':''}`}
      ${previous?`<button class="ws-action" data-action-prev>撤销上次代办 · ${esc(previous.message)}</button>`:''}`;
    form.scrollTop=0;
    footer.innerHTML='<p class="sub" data-action-summary role="status"></p><button class="btn primary" data-action-commit disabled>确认</button>';
    if(previous) at('prev').onclick=()=>void reverse(previous);
    form.querySelectorAll<HTMLButtonElement>('[data-action-kind]').forEach((btn,i)=>btn.onclick=()=>{
      if(kind===buttons[i]) return;
      kind=buttons[i]; resetChoice(seed.wish); title=seed.title;original=undefined;
      note=kind==='plan'?planNote:seed.note;
      date=seed.date;onDay=!!date; draw();
    });
    if(at('title')) at('title').oninput=e=>{title=(e.target as HTMLInputElement).value;summary()};
    if(at('note')) at('note').oninput=e=>{note=(e.target as HTMLTextAreaElement).value};
    if(at('wish')) at('wish').onclick=()=>{choose=!choose;draw()};
    if(at('find')) {at('find').oninput=drawTargets;drawTargets()}
    if(at('date')) at('date').onclick=chooseDate;
    if(at('clear')) at('clear').onclick=()=>{date='';onDay=false;draw()};
    form.querySelectorAll<HTMLButtonElement>('[data-action-visit]').forEach(b=>{
      const chosen=visitId===(b.dataset.actionVisit||undefined);
      b.setAttribute('aria-pressed',String(chosen));
      b.classList.toggle('active',chosen);
      b.onclick=()=>{visitId=b.dataset.actionVisit||undefined;draw()};
    });
    form.querySelectorAll<HTMLButtonElement>('[data-action-category]').forEach((b,i)=>{
      b.setAttribute('aria-pressed',String(category===wishCategories[i]));
      b.classList.toggle('active',category===wishCategories[i]);
      b.onclick=()=>{category=wishCategories[i];draw()};
    });
    if(at('remove')) at('remove').onclick=async()=>{
      const before=original;
      if(!before || busy) return;
      const ok=await confirmDialog({title:'删除这份安排？',message:before.title,okText:'删除',danger:true});
      if(ok&&!closed) await save({kind:'removePlan',original:before});
    };
    at('commit').onclick=()=>void save(draft());
    drawBills();
    summary();
  }
  resetChoice(seed.wish);
  if(kind==='finish'&&wish&&!wish.planned) kind='link';
  if(kind==='plan') note=planNote;
  draw();
}
