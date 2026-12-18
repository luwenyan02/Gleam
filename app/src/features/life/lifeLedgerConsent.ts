import {restoreToolMode} from '../../core/aiChatOptions';
import { allowsLedgerTools } from '../../core/repo/ledgerAgent';
import { dayKey } from '../../core/repo/entryRepo';
import { openPickList } from '../../shared/pickList';
import { formatFen } from '../../core/money';
import { esc } from '../../core/esc';
import { monthKey, shiftMonthKey } from '../../core/period';
import { getLifeAiDestination } from '../../core/repo/lifeAiRepo';
import { approveLifeLedgerReview, getLifeLedgerReview, isAggregateLedgerMode, windowScope, lifeLedgerReviewText, suggestLifeLedgerScope, recentLifeLedgerScope, type LifeLedgerGrant, type LifeLedgerReview, type LifeLedgerScope, lifeLedgerReviewCount } from '../../core/repo/lifeLedgerContextRepo';
import { getSetting, setSetting } from '../../core/repo/settingsRepo';
import { openMonthWheel } from '../../shared/dateTimeWheel';
import { closeSheet, openSheet } from '../shell/sheet';

// 年度的完整逐月明细较长。先展示本次问题、准确日期与总计，展开即可核对全部待发内容。
function renderLedgerPreview(el: HTMLElement, review: LifeLedgerReview): void {
  const { summary, question } = review;
  const text = lifeLedgerReviewText(review);
  if (!summary.analysis || !isAggregateLedgerMode(summary.analysis.kind)) {
    el.textContent = text;
    return;
  }
  el.innerHTML = `<div class="life-ledger-year-preview">
    <p>${esc(question)}</p>
    <small>${esc(summary.range.label)}</small>
    <div><span>净支出</span><b>¥${formatFen(summary.totals.expenseFen)}</b></div>
    ${summary.income ? `<div><span>收入</span><b>¥${formatFen(summary.income.incomeFen)}</b></div>` : ''}
    <details><summary>核对发送内容 · 分类及 ${summary.analysis.periods.length} 个月汇总</summary><p>${esc(text)}</p></details>
  </div>`;
}

export interface ConfirmedLifeLedger {
  ledgerGrant: LifeLedgerGrant;
  review: LifeLedgerReview;
  expectedDestination: { baseUrl: string; model: string };
}

/** 月份与汇总始终先在设备上预览；本次确认不成为后续请求的长期授权。 */
export async function confirmLifeLedgerAi(question: string, signal: AbortSignal, options: { scope?: LifeLedgerScope; onScopeChange?: (scope: LifeLedgerScope) => void } = {}): Promise<ConfirmedLifeLedger | false> {
  const [destination, initialScope, enabled] = await Promise.all([
    getLifeAiDestination(), options.scope ? Promise.resolve({ ...options.scope }) : suggestLifeLedgerScope(question), getSetting('life.aiEnabled'),
  ]);
  await restoreToolMode(destination);
  if (signal.aborted) return false;
  if (!document.getElementById('sheet')) return false;
  return new Promise(resolve => {
    let settled = false;
    let scope = initialScope;
    const agent = allowsLedgerTools(destination);
    let windowLength = scope.months ?? 4;
    const thisMonth = dayKey(Date.now()).slice(0,7);
    const previousMonth = shiftMonthKey(thisMonth,-1);
    const moveTo = (month:string) => {
      scope = scope.analysis === 'window' ? windowScope(month,windowLength,scope.includeIncome) : {...scope,month};
    };
    let review: LifeLedgerReview | undefined;
    let version = 0;
    let picker: HTMLElement | undefined;
    const finish = (result: ConfirmedLifeLedger | false, close = true) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      picker?.querySelector<HTMLElement>('.dw-mask')?.click();
      if (close) closeSheet();
      resolve(result);
    };
    const abort = () => finish(false);
    signal.addEventListener('abort', abort, { once: true });
    openSheet({ ariaLabel: '账本分析范围', onClose: () => finish(false, false), render(el) {
      el.innerHTML = `<div class="sheet-head"><h3>账本分析范围</h3><button class="icon-btn" data-ledger-close aria-label="关闭账本分析">×</button></div>
        <div class="sheet-scroll life-ledger-review">
          <div class="life-ledger-month"><button class="icon-btn" data-ledger-prev aria-label="上个月">‹</button><button class="pick-trigger" data-ledger-month aria-label="选择分析月份"></button><button class="icon-btn" data-ledger-next aria-label="下个月">›</button></div>
          <div class="life-ledger-period" role="group" aria-label="统计范围"><button class="chip" data-ledger-period="calendar">自然月</button><button class="chip" data-ledger-period="accounting">财务月</button><button class="chip" data-ledger-period="recent">近30天</button></div>
          <div class="life-ledger-period life-ledger-modes" role="group" aria-label="分析方式"><button class="chip" data-ledger-analysis="month">单月分类</button><button class="chip" data-ledger-analysis="compare">对比上月</button><button class="chip" data-ledger-analysis="trend">近 6 月</button><button class="chip" data-ledger-analysis="year">年初至所选月</button><button class="chip" data-ledger-analysis="rollingYear">近 12 个月</button><button class="chip" data-window-size aria-label="连续月份数"></button></div>
          <div class="life-ledger-window">
            <label class="lc-check"><input type="checkbox" data-ledger-income ${scope.includeIncome ? 'checked' : ''}>同时包含收入汇总</label>
            <label class="lc-check" data-window-controls hidden><input type="checkbox" data-window-full>只看完整月</label>
          </div>
          <p class="sub" data-ledger-scope-help></p>
          <div class="life-ledger-preview" data-ledger-preview aria-live="polite">正在本机汇总…</div>
          <p class="life-ledger-destination">服务：${esc(destination.baseUrl)}<br>模型：${esc(destination.model)}</p>
          <p class="sub" data-agent-info></p>
          <p class="sub">只发送上面的问题和汇总，适用服务方的数据处理规则。重试或重新回答需再次确认。</p>
          <p class="sub" data-ledger-error role="status"></p>
        </div>
        <div class="life-ledger-actions"><button class="btn ghost" data-ledger-cancel>先不发送</button><button class="btn primary" data-ledger-approve disabled>${enabled ? '同意并发送' : '启用 AI 并发送'}</button></div>`;
      const preview = el.querySelector<HTMLElement>('[data-ledger-preview]')!;
      const error = el.querySelector<HTMLElement>('[data-ledger-error]')!;
      const approve = el.querySelector<HTMLButtonElement>('[data-ledger-approve]')!;
      el.querySelector('[data-agent-info]')!.textContent = agent
        ? '模型可分步查阅以上汇总，最多请求 5 次。不联网搜索，不发送逐笔明细。'
        : '当前接口使用单次汇总分析，不调用本机工具或联网搜索。';
      const size = el.querySelector<HTMLButtonElement>('[data-window-size]')!;
      const full = el.querySelector<HTMLInputElement>('[data-window-full]')!;
      const controls = el.querySelector<HTMLElement>('[data-window-controls]')!;
      const refresh = async () => {
        const currentVersion = ++version;
        options.onScopeChange?.({ ...scope });
        review = undefined; approve.disabled = true; error.textContent = ''; preview.textContent = '正在本机汇总…';
        controls.hidden = scope.analysis !== 'window';
        size.hidden = scope.period !== 'calendar';
        size.textContent = scope.analysis === 'window' ? '近 ' + windowLength + ' 个月' : '自选月数';
        size.setAttribute('aria-pressed', String(scope.analysis === 'window'));
        size.classList.toggle('active',scope.analysis === 'window');
        full.checked = scope.analysis === 'window' && scope.month < thisMonth;
        full.disabled = scope.analysis !== 'window' || ![previousMonth,thisMonth].includes(scope.month);
        el.querySelector<HTMLElement>('[data-ledger-month]')!.textContent = scope.month.replace('-', ' 年 ') + ' 月';
        el.querySelector<HTMLElement>('.life-ledger-month')!.hidden = scope.period === 'recent';
        el.querySelector<HTMLElement>('.life-ledger-modes')!.hidden = scope.period === 'recent';
        el.querySelector<HTMLElement>('[data-ledger-scope-help]')!.textContent = scope.period === 'recent'
          ? '最近 30 个自然日，具体日期见下方范围。'
          : scope.analysis === 'window' ? '连续 ' + windowLength + ' 个自然月。' + (scope.through ? '本月截至 ' + scope.through + '，与完整月份分开看。' : '含所选截止月。')
          : scope.analysis === 'year' ? '从所选年份的 1 月到所选月份，按自然月汇总。'
          : scope.analysis === 'rollingYear' ? '含所选月份，向前共 12 个自然月。'
          : '以所选月份为截止月。自然月从 1 日开始；财务月使用设置中的月起始日。';
        el.querySelectorAll<HTMLButtonElement>('[data-ledger-period]').forEach(button => {
          const selected = button.dataset.ledgerPeriod === scope.period;
          button.classList.toggle('active', selected); button.setAttribute('aria-pressed', String(selected));
        });
        el.querySelectorAll<HTMLButtonElement>('[data-ledger-analysis]').forEach(button => {
          if (button.dataset.ledgerAnalysis === 'year' || button.dataset.ledgerAnalysis === 'rollingYear') {
            button.hidden = scope.period !== 'calendar';
          }
          const selected = button.dataset.ledgerAnalysis === (scope.analysis ?? 'month');
          button.classList.toggle('active', selected); button.setAttribute('aria-pressed', String(selected));
        });
        try {
          const next = await getLifeLedgerReview(question, scope);
          if (settled || signal.aborted || currentVersion !== version) return;
          review = next;
          renderLedgerPreview(preview, next);
          const count = lifeLedgerReviewCount(next);
          approve.disabled = count === 0;
          if (!count) error.textContent = '所选范围暂无账单，不会发送 AI 请求。可以切换范围查看。';
        } catch (reason) { if (!settled && currentVersion === version) { preview.textContent = ''; error.textContent = reason instanceof Error ? reason.message : '账本汇总暂时不可用'; } }
      };
      size.onclick = () => openPickList({
        container:el,title:'选择连续月份数',selected:windowLength,
        items:Array.from({length:11},(_,i)=>({value:i+2,label:'近 '+(i+2)+' 个月'})),
        onPick(value) {
          if (settled) return;
          windowLength = Number(value);
          scope = windowScope(scope.month,windowLength,scope.includeIncome);
          void refresh();
        },
      });
      full.onchange = () => { moveTo(full.checked ? previousMonth : thisMonth); void refresh(); };
      el.querySelectorAll('[data-ledger-close],[data-ledger-cancel]').forEach(button => button.addEventListener('click', () => finish(false)));
      el.querySelector('[data-ledger-prev]')!.addEventListener('click', () => { moveTo(shiftMonthKey(scope.month,-1)); void refresh(); });
      el.querySelector('[data-ledger-next]')!.addEventListener('click', () => { moveTo(shiftMonthKey(scope.month,1)); void refresh(); });
      el.querySelector('[data-ledger-month]')!.addEventListener('click', () => {
        const [year, month] = scope.month.split('-').map(Number);
        picker = openMonthWheel({ title: '分析月份', initial: { year, month }, onCancel: () => { picker = undefined; }, onConfirm: result => {
          picker = undefined;
          if (settled) return;
          moveTo(monthKey(result.year,result.month-1)); void refresh();
        } });
        document.body.appendChild(picker);
      });
      el.querySelectorAll<HTMLButtonElement>('[data-ledger-period]').forEach(button => button.addEventListener('click', () => {
        const period = button.dataset.ledgerPeriod as LifeLedgerScope['period'];
        if (period === scope.period) return;
        if (period === 'recent') scope = recentLifeLedgerScope(Date.now(), scope.includeIncome);
        else {
          const { endDate: _old, ...monthly } = scope;
          if (isAggregateLedgerMode(monthly.analysis)) {
            delete monthly.analysis; delete monthly.months; delete monthly.through;
          }
          scope = { ...monthly, period };
        }
        void refresh();
      }));
      el.querySelectorAll<HTMLButtonElement>('[data-ledger-analysis]').forEach(button => button.addEventListener('click', () => {
        const { analysis: _old, months: _months, through: _through, ...base } = scope;
        const mode = button.dataset.ledgerAnalysis;
        if (scope.period === 'recent' || (scope.period !== 'calendar' && (mode === 'year' || mode === 'rollingYear'))) return;
        scope = mode === 'month' ? base : { ...base, analysis: mode as LifeLedgerScope['analysis'] };
        void refresh();
      }));
      el.querySelector<HTMLInputElement>('[data-ledger-income]')!.onchange = event => {
        scope = { ...scope, includeIncome: (event.target as HTMLInputElement).checked }; void refresh();
      };
      approve.onclick = async () => {
        if (!review || approve.disabled || settled || signal.aborted) return;
        const selected = review;
        approve.disabled = true;
        try {
          if (!enabled) await setSetting('life.aiEnabled', true);
          if (settled || signal.aborted) return;
          finish({ ledgerGrant: approveLifeLedgerReview(selected, destination, {agent}), review: selected, expectedDestination: destination });
        } catch { if (!settled) { error.textContent = '暂时无法启用 AI，请重试'; approve.disabled = false; } }
      };
      void refresh();
    } });
  });
}
