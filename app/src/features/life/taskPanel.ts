import {scopes,type Scope} from '../../core/agentTurn';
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

export type TaskMode={scope?:Scope;id?:string;name:string};
export type TaskChoice=TaskMode|'catalog'|'draft'|'action'|'settings'|'normal';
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
export async function taskMenu(signal:AbortSignal,hasMode:boolean){
  const {skills}=await getExtensions();
  const active=skills.filter(s=>s.enabled);
  const limited=Object.entries(scopes).map(([scope,name])=>({scope:scope as Scope,name}));
  const options:TaskChoice[]=[{name:'综合任务'},'catalog','action','draft','settings',...active.map(({id,name})=>({id,name}))];
  if(hasMode)options.push('normal');
  return panel<TaskChoice>('交给拾光',signal,`<div class="sheet-scroll task-options">
    ${option('综合任务','让拾光分步查询、比较或做安排','spark','data-task-general')}
    ${option('本机能力目录','查看技能、服务、工具和数据来源，完全离线','idea','data-agent-catalog')}
    ${option('确认与代办','完成心愿、关联账单或保存安排','check','data-assistant-action')}
    ${option('把做法存成技能','根据输入或最近一次问答起草，可修改','bookmark','data-task-draft')}
    ${option('能力扩展','管理个人技能和 MCP 服务','settings','data-task-settings')}
    ${active.length?'<h4>本次指定技能</h4>':''}
    ${active.map(s=>option(s.name,s.description,'idea','data-task-select')).join('')}
    <h4>指定本次范围</h4>
    <div class="agent-scopes">${limited.map(x=>`<button class="chip" data-agent-scope="${x.scope}">${x.name}</button>`).join('')}</div>
    ${hasMode?option('取消本次指定','回到普通对话','chat'):''}</div>`,(el,finish)=>{
    el.querySelectorAll<HTMLButtonElement>('[data-agent-scope]').forEach((b,i)=>b.onclick=()=>finish(limited[i]));
    el.querySelectorAll<HTMLButtonElement>('.task-option').forEach((b,i)=>b.onclick=()=>finish(options[i]));
  });
}

export async function chooseTaskGroup(labels:string[],signal:AbortSignal){
  return panel<number>('你指的是哪组结果？',signal,`<div class="sheet-scroll task-options">${labels.map((label,i)=>option(label,'第 '+(labels.length-i)+' 组','bookmark')).join('')}</div>`,
    (el,done)=>el.querySelectorAll<HTMLButtonElement>('.task-option').forEach((button,i)=>button.onclick=()=>done(i)));
}

export interface Consent {
  summary?:string;title:string;target:string;content:string;description:string;accept:string;decline:string;
}
const plainCatalog=(value:string)=>value.replace(/^- [*]{2}(.+?)[*]{2}　/gm,'• $1　');
export function reviewTask(info:Consent,signal:AbortSignal){
  const structured=isStructuredReply(info.content);
  const preview=info.summary?plainCatalog(info.summary):structured?readableResult(info.content):undefined;
  return panel<'yes'|'no'>(info.title,signal,`<div class="sheet-scroll task-review"><p>${esc(info.description)}</p>
    <div class="task-dest">${esc(info.target)}</div>
    ${preview?`<pre>${esc(preview)}</pre>`:''}
    <details ${preview?'':'open'}><summary>${preview?'核对发送原文':'核对本次内容'}</summary><pre dir="ltr">${esc(info.content)}</pre></details></div>
    <div class="task-buttons"><button class="btn ghost" data-task-no>${esc(info.decline)}</button>
    <button class="btn primary" data-task-yes>${esc(info.accept)}</button></div>`,(el,done)=>{
      el.querySelector<HTMLButtonElement>('[data-task-yes]')!.onclick=()=>done('yes');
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
