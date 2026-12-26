import type { ReviewChoiceOption } from '../../core/repo/taskAgent';
import {scopes,type Scope} from '../../core/agentTurn';
import {sendableSources, type SendWindow} from '../../core/agentLite/sessionSend';
import type {LiteSource} from '../../core/agentLite/loop';
import {discover} from '../../core/agentCatalog';
import {loadCatalog} from '../../core/repo/agentRegistry';
import {getLifeAiDestination} from '../../core/repo/lifeAiRepo';
import { iconHtml } from '../../assets/icons';
import { isStructuredReply,readableResult } from '../../core/taskPresentation';
import { esc } from '../../core/esc';
import { getExtensions } from '../../core/repo/extensionRepo';
import { currentLocation,openNavigation } from '../../core/deviceTools';
import { closeSheet,openSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';
import { chatIcon } from './chatIcons';
import './taskPanel.css';

export type TaskMode={scope?:Scope;id?:string;sources?:LiteSource[];name:string};
export type TaskChoice=(TaskMode & {sendRange?:'today'|'month'|'all'})|'catalog'|'draft'|'action'|'settings'|'normal';
export interface TaskMenuOptions{
  hasMode:boolean;selectedSources?:readonly LiteSource[];includePlans?:boolean;
  target?:string;autoWindow?:SendWindow;memoryOff?:boolean;autoSources?:readonly LiteSource[];revoke?:(source:LiteSource)=>void;
}
const DATA_SOURCE_OPTIONS:ReadonlyArray<{id:LiteSource;label:string}>=[
  {id:'ledger',label:'账单'},
  {id:'wish',label:'心愿'},
  {id:'diary',label:'日记'},
  {id:'habits',label:'打卡'},
  {id:'plans',label:'待办'},
  {id:'memory',label:'记忆'},
];
const head=(title:string)=>`<div class="sheet-head"><h3>${esc(title)}</h3><button class="icon-btn" data-task-close aria-label="关闭">${iconHtml('ic-close')}</button></div>`;
function panel<T>(title:string,signal:AbortSignal,body:string,bind:(el:HTMLElement,finish:(choice:T)=>void)=>void):Promise<T|false>{
  if(signal.aborted)return Promise.resolve(false);
  return new Promise(resolve=>{
    let ended=false;
    const end=(answer:T|false,close=true)=>{
      if(ended)return;
      ended=true;signal.removeEventListener('abort',cancel);
      if(close)closeSheet();
      resolve(signal.aborted?false:answer);
    };
    const cancel=()=>end(false);
    signal.addEventListener('abort',cancel,{once:true});
    openSheet({ariaLabel:title,onClose:()=>end(false,false),render(el){
      el.innerHTML=head(title)+body;
      el.querySelector<HTMLButtonElement>('[data-task-close]')!.onclick=cancel;
      bind(el,c=>end(c));
    }});
  });
}
function option(label:string,detail:string,icon:Parameters<typeof chatIcon>[0],attr=''){
  return `<button type="button" class="task-option" ${attr}>${chatIcon(icon)}<span><b>${esc(label)}</b><small>${esc(detail)}</small></span>${iconHtml('ic-right',16)}</button>`;
}
export function autoSendFieldSummary(selected: ReadonlySet<LiteSource>): string {
  const parts: string[] = [];
  if (selected.has('ledger')) parts.push('账单可发汇总、商家、账户名和脱敏备注');
  if (selected.has('habits')) parts.push('打卡可发逐日日期');
  if (selected.has('plans')) parts.push('待办可发备注正文');
  return parts.length ? `${parts.join('；')}。` : '';
}

export async function taskMenu(signal:AbortSignal,options:boolean|TaskMenuOptions){
  const opts=typeof options==='boolean'?{hasMode:options}:options;
  const hasMode=opts.hasMode;
  const {skills}=await getExtensions();
  const active=skills.filter(s=>s.enabled);
  const limited=Object.entries(scopes).map(([scope,name])=>({scope:scope as Scope,name}));
  const sourceChoices=DATA_SOURCE_OPTIONS.filter(s=>s.id!=='plans'||opts.includePlans);
  const initialSelected=(opts.selectedSources??[]).filter(id=>sourceChoices.some(s=>s.id===id));
  const selected=new Set<LiteSource>(initialSelected);
  const hadSelectedSources=initialSelected.length>0;
  const activeSend = sourceChoices.filter(s=>opts.autoSources?.includes(s.id));
  const period=opts.autoWindow;
  const windowLabel=period && activeSend.some(s=>s.id==='ledger'||s.id==='habits')
    ? (period.from==='all'?'截至 '+period.to:period.from===period.to?period.to:period.from+' 至 '+period.to) : '';
  const canSend=(s:LiteSource)=>sendableSources.includes(s)&&!(s==='memory'&&opts.memoryOff);
  return panel<TaskChoice>('交给拾光',signal,`<div class="sheet-scroll task-options">
    <div class="task-sec-head">
      <h4>限定本次资料范围</h4>
      <small class="task-sec-hint">可多选，不选则自动判断</small>
    </div>
    <div class="scope-chips" role="group" aria-label="限定本次资料范围">
      ${sourceChoices.map(src=>`<button type="button" class="chip scope-chip${selected.has(src.id)?' active':''}" data-scope-source="${src.id}" aria-pressed="${selected.has(src.id)}">${src.label}</button>`).join('')}
    </div>
    <div class="scope-send" data-send-section hidden>
      <label><input type="checkbox" data-session-send>本会话允许读取并自动发送所选资料</label>
      <div data-send-options hidden>
        <small data-send-recipient></small>
        <label data-send-dates>账单与打卡
          <select data-send-range aria-label="账单与打卡的授权时间">
            <option value="today">今天</option><option value="month" selected>本月至今</option><option value="all">全部历史</option>
          </select>
        </label>
        <small data-send-fields></small>
        <small>日记、逐笔金额仍需单独确认。</small>
      </div>
    </div>
    <div class="scope-bar">
      <span class="scope-summary" data-scope-summary></span>
      <button type="button" class="btn primary scope-apply" data-scope-apply></button>
    </div>
    ${activeSend.length?`<div class="scope-active" data-send-active><h4>本会话自动发送 · 点按撤回</h4>
      ${windowLabel?`<small>账单与打卡 · ${esc(windowLabel)}</small>`:''}
      ${activeSend.map(s=>`<button type="button" class="chip" data-send-remove="${s.id}" aria-label="撤回${s.label}自动发送">${s.label} ×</button>`).join('')}</div>`:''}
    <h4>快捷操作</h4>
    ${option('拾光代办','完成心愿、关联账单或保存日程安排','check','data-assistant-action')}
    ${option('综合分析任务','使用个人技能和 MCP 服务分析资料','spark','data-task-general')}
    ${active.length?'<h4>我的技能</h4>':''}
    ${active.map(s=>option(s.name,s.description,'idea',`data-task-select="${esc(s.id)}"`)).join('')}
    ${hasMode?option('恢复默认对话','取消本次范围或任务限定','chat','data-task-reset'):''}
    <details class="task-more" data-task-more>
      <summary>更多工具与专项模式</summary>
      <div class="task-more-body">
        <div class="task-subhead">专项模式（单选直达）</div>
        <div class="agent-scopes">${limited.map(x=>`<button type="button" class="chip" data-agent-scope="${x.scope}">${x.name}</button>`).join('')}</div>
        <div class="task-subhead">技能与扩展</div>
        ${option('能力扩展','管理个人技能和外部 MCP 服务','settings','data-task-settings')}
        ${option('把做法存成技能','根据当前输入或问答起草可复用技能','bookmark','data-task-draft')}
        ${option('本机能力目录','离线查看全部工具与数据来源','idea','data-agent-catalog')}
      </div>
    </details></div>`,(el,finish)=>{
    const summaryEl=el.querySelector<HTMLElement>('[data-scope-summary]')!;
    const applyBtn=el.querySelector<HTMLButtonElement>('[data-scope-apply]')!;
    const toggle=el.querySelector<HTMLInputElement>('[data-session-send]')!;
    const range=el.querySelector<HTMLSelectElement>('[data-send-range]')!;
    const syncScopeBar=()=>{
      const ordered=sourceChoices.filter(s=>selected.has(s.id));
      const eligible=ordered.filter(s=>canSend(s.id));
      const available=!!opts.target&&eligible.length>0;
      const hasActiveSend=!!el.querySelector('[data-send-remove]');
      el.querySelector<HTMLElement>('[data-send-section]')!.hidden=!available;
      if(!available)toggle.checked=false;
      el.querySelector<HTMLElement>('[data-send-options]')!.hidden=!toggle.checked;
      el.querySelector<HTMLElement>('[data-send-dates]')!.hidden=!selected.has('ledger')&&!selected.has('habits');
      const fieldsText=autoSendFieldSummary(selected);
      const fieldsEl=el.querySelector<HTMLElement>('[data-send-fields]')!;
      fieldsEl.hidden=!fieldsText;
      fieldsEl.textContent=fieldsText;
      el.querySelector<HTMLElement>('[data-send-recipient]')!.textContent='发给 '+opts.target;
      if(toggle.checked){
        applyBtn.disabled=false;
        summaryEl.textContent='自动发送：'+eligible.map(s=>s.label).join('、');
        applyBtn.textContent='确认授权';
      }else if(ordered.length){
        summaryEl.textContent='仅读：'+ordered.map(s=>s.label).join('、')+
          (hasActiveSend?'（将关闭自动发送）':'');
        applyBtn.disabled=false;
        applyBtn.textContent=`确定范围（${ordered.length}）`;
      }else if(hadSelectedSources){
        summaryEl.textContent=hasActiveSend?'已清空，确认后恢复自动判断并关闭自动发送':'已清空，确认后恢复自动判断';
        applyBtn.disabled=false;
        applyBtn.textContent='恢复自动';
      }else{
        summaryEl.textContent='未限定（由拾光自动判断）';
        applyBtn.disabled=true;
        applyBtn.textContent='确定范围';
      }
    };
    toggle.onchange=syncScopeBar;
    el.querySelectorAll<HTMLButtonElement>('[data-send-remove]').forEach(btn=>btn.onclick=()=>{
      opts.revoke?.(btn.dataset.sendRemove as LiteSource);
      btn.remove();
      if(!el.querySelector('[data-send-remove]'))el.querySelector('[data-send-active]')?.remove();
      if(!el.querySelector('[data-send-remove=ledger],[data-send-remove=habits]'))el.querySelector('[data-send-active] small')?.remove();
      toggle.checked=false;
      syncScopeBar();
    });
    el.querySelectorAll<HTMLButtonElement>('[data-scope-source]').forEach(btn=>{
      btn.onclick=()=>{
        const id=btn.dataset.scopeSource as LiteSource;
        toggle.checked=false;
        const on=!selected.has(id);
        if(on)selected.add(id);else selected.delete(id);
        btn.classList.toggle('active',on);
        btn.setAttribute('aria-pressed',String(on));
        syncScopeBar();
      };
    });
    applyBtn.onclick=()=>{
      const ordered=sourceChoices.filter(s=>selected.has(s.id));
      if(ordered.length)finish({sources:ordered.map(s=>s.id),name:ordered.map(s=>s.label).join('、'),
        ...(toggle.checked?{sendRange:range.value==='all'?'all':range.value==='today'?'today':'month'}:{})});
      else if(hadSelectedSources)finish('normal');
    };
    syncScopeBar();

    el.querySelector<HTMLButtonElement>('[data-assistant-action]')!.onclick=()=>finish('action');
    el.querySelector<HTMLButtonElement>('[data-task-general]')!.onclick=()=>finish({name:'综合任务'});
    el.querySelector<HTMLButtonElement>('[data-task-settings]')!.onclick=()=>finish('settings');
    el.querySelector<HTMLButtonElement>('[data-task-draft]')!.onclick=()=>finish('draft');
    el.querySelector<HTMLButtonElement>('[data-agent-catalog]')!.onclick=()=>finish('catalog');
    el.querySelector<HTMLButtonElement>('[data-task-reset]')?.addEventListener('click',()=>finish('normal'));
    el.querySelectorAll<HTMLButtonElement>('[data-task-select]').forEach((b,i)=>b.onclick=()=>finish({id:active[i].id,name:active[i].name}));
    el.querySelectorAll<HTMLButtonElement>('[data-agent-scope]').forEach((b,i)=>b.onclick=()=>finish(limited[i]));
  });
}

export async function chooseTaskGroup(labels:string[],signal:AbortSignal){
  return panel<number>('你指的是哪组结果？',signal,`<div class="sheet-scroll task-options">${labels.map((label,i)=>option(label,'第 '+(labels.length-i)+' 组','bookmark')).join('')}</div>`,
    (el,done)=>el.querySelectorAll<HTMLButtonElement>('.task-option').forEach((button,i)=>button.onclick=()=>done(i)));
}

export interface Consent {
  summary?:string;title:string;target:string;content:string;description:string;accept:string;decline:string;
  choices?:ReviewChoiceOption[];
  onChoose?:(choiceId:string)=>void;
}
const plainCatalog=(value:string)=>value.replace(/^- [*]{2}(.+?)[*]{2}　/gm,'• $1　');
export function reviewTask(info:Consent,signal:AbortSignal){
  const choices=info.choices&&info.choices.length>1?info.choices:undefined;
  const activeChoice=choices?.[0];
  const initialSummary=activeChoice?activeChoice.summary:info.summary;
  const initialContent=activeChoice?activeChoice.content:info.content;
  const initialAccept=activeChoice?activeChoice.acceptLabel:info.accept;
  const content=initialContent.trim();
  const structured=content?isStructuredReply(content):false;
  const preview=initialSummary?plainCatalog(initialSummary):structured?readableResult(content):undefined;
  const desc=info.description.trim();
  const compact=!content&&!preview&&!choices;
  const choicesHtml=choices
    ? `<div class="task-review-choices" role="group" aria-label="选择发送范围">${choices
        .map((c,i)=>`<button type="button" class="chip task-choice-btn${i===0?' active':''}" data-task-choice="${esc(c.id)}" aria-pressed="${i===0}">${esc(c.label)}</button>`)
        .join('')}</div>`
    : '';
  const body=compact
    ? `<div class="sheet-scroll task-review task-review-compact"><div class="task-dest">${esc(info.target)}</div>${desc?`<p>${esc(desc)}</p>`:''}</div>`
    : `<div class="sheet-scroll task-review">${desc?`<p>${esc(desc)}</p>`:''}
    <div class="task-dest">${esc(info.target)}</div>
    ${choicesHtml}
    ${preview?`<pre data-task-preview>${esc(preview)}</pre>`:''}
    ${content?`<details ${preview?'':'open'}><summary>${preview?'核对发送原文':'核对本次内容'}</summary><pre dir="ltr" data-task-raw>${esc(initialContent)}</pre></details>`:''}</div>`;
  return panel<'yes'|'no'>(info.title,signal,`${body}
    <div class="task-buttons"><button class="btn ghost" data-task-no>${esc(info.decline)}</button>
    <button class="btn primary" data-task-yes>${esc(initialAccept)}</button></div>`,(el,done)=>{
      const yesBtn=el.querySelector<HTMLButtonElement>('[data-task-yes]')!;
      const previewEl=el.querySelector<HTMLElement>('[data-task-preview]');
      const rawEl=el.querySelector<HTMLElement>('[data-task-raw]');
      if(choices){
        const choiceBtns=[...el.querySelectorAll<HTMLButtonElement>('[data-task-choice]')];
        choiceBtns.forEach(btn=>{
          btn.onclick=()=>{
            const opt=choices.find(c=>c.id===btn.dataset.taskChoice);
            if(!opt)return;
            info.onChoose?.(opt.id);
            choiceBtns.forEach(b=>{
              const on=b===btn;
              b.classList.toggle('active',on);
              b.setAttribute('aria-pressed',String(on));
            });
            if(previewEl)previewEl.textContent=plainCatalog(opt.summary);
            if(rawEl)rawEl.textContent=opt.content;
            yesBtn.textContent=opt.acceptLabel;
          };
        });
      }
      yesBtn.onclick=()=>done('yes');
      el.querySelector<HTMLButtonElement>('[data-task-no]')!.onclick=()=>done('no');
    });
}

export type Origin={place:string;lat?:number;lng?:number};
export async function chooseOrigin(signal:AbortSignal){
  const controller=new AbortController();
  try{
    return await panel<Origin>('从哪里出发？',signal,`<div class="sheet-scroll task-review"><p>仅用于这一次任务。取得位置后，发送给路线服务前还会单独核对。</p>
      <label>手填地标<input type="text" placeholder="附近的车站、广场或街道" maxlength="80" data-task-place></label>
      <p data-place-message role="status"></p></div><div class="task-buttons"><button class="btn ghost" data-task-gps>仅本次定位</button><button class="btn primary" data-task-manual>使用地标</button></div>`,
      (el,done)=>{
        const input=el.querySelector<HTMLInputElement>('[data-task-place]')!;
        const message=el.querySelector<HTMLElement>('[data-place-message]')!;
        el.querySelector<HTMLButtonElement>('[data-task-manual]')!.onclick=()=>{
          if(input.value.trim())done({place:input.value.trim()});
          else {message.textContent='请填写出发地，或关闭跳过定位。';input.focus();}
        };
        const gps=el.querySelector<HTMLButtonElement>('[data-task-gps]')!;
        gps.onclick=async()=>{
          gps.disabled=true;message.textContent='正在获取位置…';
          try{
            const {latitude:lat,longitude:lng}=await currentLocation(controller.signal);
            done({place:lng+','+lat,lat,lng});
          }catch{message.textContent='暂时无法定位，可以手动填写地标。';gps.disabled=false;}
        };
      });
  }finally{controller.abort();}
}

export function showDirections(place:string){
  openSheet({ariaLabel:'打开导航',render(el){
    el.innerHTML=head('打开导航')+`<div class="sheet-scroll task-review"><p>将把以下目的地交给地图应用或 Apple 地图。没有地图应用时可以复制地址。</p>
      <label>目的地<input data-nav-place maxlength="240" value="${esc(place)}"></label></div>
      <div class="task-buttons"><button class="btn ghost" data-nav-copy>复制地址</button><button class="btn primary" data-nav-open>打开导航</button></div>`;
    const input=el.querySelector<HTMLInputElement>('[data-nav-place]')!;
    el.querySelector<HTMLButtonElement>('[data-task-close]')!.onclick=closeSheet;
    el.querySelector<HTMLButtonElement>('[data-nav-open]')!.onclick=()=>{
      try{openNavigation(input.value);}catch{showToast('请核对目的地');}
    };
    el.querySelector<HTMLButtonElement>('[data-nav-copy]')!.onclick=async()=>{
      try{await navigator.clipboard.writeText(input.value);showToast('已复制地址');}catch{input.select();}
    };
  }});
}

export async function browseCatalog(signal:AbortSignal){
  const catalog=await loadCatalog(await getExtensions(),await getLifeAiDestination().catch(()=>undefined));
  return panel('本机能力目录',signal,`<div class="sheet-scroll task-review">
    <select class="input" aria-label="查看能力类型" data-catalog-kind>
      <option value="all">全部能力</option><option value="skill">个人技能</option><option value="service">MCP 服务</option>
      <option value="tool">MCP 工具和示例</option><option value="builtin">内置工具</option><option value="resource">数据资源</option>
      <option value="device">设备能力</option><option value="proposal">草稿与提议</option><option value="search">联网搜索</option>
    </select>
    <input data-catalog-filter aria-label="筛选本机目录" maxlength="128" placeholder="按名称或用途筛选">
    <pre data-local-catalog></pre>
    <div class="task-buttons"><button class="btn ghost" data-prev>上一页</button><button class="btn ghost" data-next>下一页</button></div>
  </div>`,el=>{
    const textbox=el.querySelector<HTMLInputElement>('[data-catalog-filter]')!;
    const select=el.querySelector<HTMLSelectElement>('[data-catalog-kind]')!;
    const prev=el.querySelector<HTMLButtonElement>('[data-prev]')!,next=el.querySelector<HTMLButtonElement>('[data-next]')!;
    const show=(page=1)=>{
      const query=textbox.value.trim();
      const part=discover(catalog,{kind:select.value,page,...(query?{query}:{})});
      el.querySelector('[data-local-catalog]')!.textContent=plainCatalog(part.text);
      prev.disabled=page<=1;next.disabled=page>=part.pages;
      prev.onclick=()=>show(page-1);next.onclick=()=>show(page+1);
    };
    textbox.oninput=select.onchange=()=>show();
    show();
  });
}
