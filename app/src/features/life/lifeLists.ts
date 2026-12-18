import { iconHtml } from '../../assets/icons';
import { openSubpage, registerSubpage } from '../shell/router';
import { renderPlans } from './assistantPlans';
import { renderWishes } from './wishes';
import './lifeLists.css';

export interface ListPane {
  body: HTMLElement;
  search: HTMLButtonElement;
  add: HTMLButtonElement;
  notice: HTMLElement;
}

const views = [
  { id: 'plans', label: '待办', action: '新建待办', render: renderPlans },
  { id: 'wishes', label: '心愿', action: '记心愿', render: renderWishes },
] as const;
type ListId = typeof views[number]['id'];
let lastView: ListId | undefined;

// 共用一次导航。首次打开时优先显示已有待办，此后沿用这次使用中最后选择的清单。
export function openLifeLists(hasPlans: boolean): void {
  registerSubpage('sp-life-lists', {
    title: '待办与心愿',
    render(body) { renderLists(body, lastView ?? (hasPlans ? 'plans' : 'wishes')); },
  });
  openSubpage('sp-life-lists');
}

function renderLists(host: HTMLElement, initial: ListId): void {
  const header = host.closest('.subpage')!.querySelector<HTMLElement>('.sub-head')!;
  header.querySelector('h2')!.innerHTML = `<span class="ls-tabs" role="tablist" aria-label="我的清单">
    ${views.map(v => `<button role="tab" data-list-tab="${v.id}" id="ls-tab-${v.id}" aria-controls="ls-${v.id}">${v.label}</button>`).join('')}
  </span>`;
  host.className = 'ls-views';
  const panels = views.map(view => {
    const tab = header.querySelector<HTMLButtonElement>(`[data-list-tab="${view.id}"]`)!;
    const panel = document.createElement('section');
    panel.id = 'ls-' + view.id;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    panel.innerHTML = '<div class="sub-body"></div><div class="ws-notice" role="status" hidden></div>';
    host.append(panel);
    const actions = document.createElement('div');
    actions.className = 'ls-actions';
    const prefix = view.id === 'plans' ? 'plan' : 'wish';
    actions.innerHTML = `<button class="icon-btn ls-search" data-${prefix}-search aria-label="搜索${view.label}" aria-expanded="false">${iconHtml('ic-search', 19)}</button>
      <button class="icon-btn ls-add" data-${prefix}-add aria-label="${view.action}" title="${view.action}">${iconHtml('ic-plus', 21)}</button>`;
    header.append(actions);
    return { view, tab, panel, actions, mounted: false };
  });

  // 按需挂载，切换时保留各自的查询、筛选、草稿、滚动位置和撤销时限。
  function select(id: ListId) {
    for (const item of panels) {
      const active = item.view.id === id;
      item.tab.setAttribute('aria-selected', String(active));
      item.tab.tabIndex = active ? 0 : -1;
      item.panel.hidden = item.actions.hidden = !active;
      if (active && !item.mounted) {
        item.mounted = true;
        item.view.render({
          body: item.panel.querySelector<HTMLElement>('.sub-body')!,
          notice: item.panel.querySelector<HTMLElement>('.ws-notice')!,
          search: item.actions.querySelector<HTMLButtonElement>('.ls-search')!,
          add: item.actions.querySelector<HTMLButtonElement>('.ls-add')!,
        });
      }
    }
  }
  for (const { tab, view } of panels) {
    tab.onclick = () => { lastView = view.id; select(view.id); };
    tab.onkeydown = event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? panels[0] : event.key === 'End' ? panels[1]
        : panels.find(p => p.tab !== tab)!;
      next.tab.click();
      next.tab.focus();
    };
  }
  select(initial);
}
