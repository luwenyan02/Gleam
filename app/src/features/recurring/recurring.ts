/**
 * 拾光 · 周期账（features/recurring，PRD 4.9）
 * 汇总卡（每月固定支出 + 启用数）+ 规则列表（启停开关、点行编辑）+
 * 新建/编辑规则抽屉（频率日/周/月/年、多入账日、入账时确认金额）。
 * 到期入账由 core/scheduler 补跑；amountConfirm 规则经 onPendingConfirm
 * 接到本模块，呈现「待确认」卡与确认抽屉（入账前可修改金额）。
 * 视觉结构与原型 index.html #page-cycle（L869-890）一致。
 */
import './recurring.css';
import { iconHtml } from '../../assets/icons';
import { esc } from '../../core/esc';
import { on } from '../../core/store';
import { formatFen, formatFenCny, parseYuanToFen } from '../../core/money';
import {
  addRule, updateRule, setRuleEnabled, deleteRule, listRules, ruleSummary, confirmPendingOccurrence,
  recurringRuleType, skipNextOccurrence, hasInitialCatchUp, previewInitialCatchUp, applyInitialCatchUp,
  type NewRecurringRule, type PendingConfirm,
} from '../../core/repo/recurringRepo';
import { listAccounts } from '../../core/repo/accountRepo';
import { listCategories, listExpenseTree } from '../../core/repo/categoryRepo';
import { catchUpRecurringRules, onPendingConfirm } from '../../core/scheduler';
import { getSetting } from '../../core/repo/settingsRepo';
import { registerSubpage } from '../shell/router';
import { openSheet, closeSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';
import { confirmDialog } from '../shell/dialog';
import type { Account, CategoryKind, RecurringRule, RecurFreq } from '../../core/types';
import { openPickList, type PickListItem } from '../../shared/pickList';
import { openDateWheel } from '../../shared/dateTimeWheel';
import { categoryDisplayMap } from '../../core/categoryIcons';

/* ── 模块状态 ── */
let body: HTMLElement | undefined;
/** 并发刷新令牌 */
let refreshToken = 0;
/** 抽屉监听器控制（#sheet 为复用容器，重开前废止上一次绑定） */
let sheetAbort: AbortController | undefined;
/**
 * 待确认入账队列（amountConfirm 规则到期项）。
 * [M3 修复] 已持久化：scheduler 产生时写入 settings（'recurring.pendingConfirms'），
 * 入账后经 savePendingConfirms 回写移除，刷新页面启动时由 scheduler 回放。
 */
const pendingQueue: PendingConfirm[] = [];
const checkingBackfill = new Set<number>();

function sheetSignal(): AbortSignal {
  sheetAbort?.abort();
  sheetAbort = new AbortController();
  return sheetAbort.signal;
}

const DOW = ['日', '一', '二', '三', '四', '五', '六'];
const FREQS: { value: RecurFreq; label: string }[] = [
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
  { value: 'yearly', label: '每年' },
];

/** 频率与入账日的可读文案，如「每月5、20日」 */
function dateLabel(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function freqText(rule: Pick<RecurringRule, 'freq' | 'days'>): string {
  const days = rule.days;
  switch (rule.freq) {
    case 'daily': return '每天';
    case 'weekly': return `每周${(days.length ? days : [1]).map((d) => DOW[d] ?? '?').join('、')}`;
    case 'monthly': return `每月${(days.length ? days : [1]).join('、')}日`;
    case 'yearly': return `每年${(days.length ? days : [101]).map((v) => `${Math.floor(v / 100)}月${v % 100}日`).join('、')}`;
  }
}

/** 'M月D日' */
function mdText(ts: number): string {
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 元字符串（无千分位，供 input 初值） */
function yuanValue(fen: number): string {
  return formatFen(fen).replace(/,/g, '');
}

/* ── 页面渲染 ── */

async function refresh(): Promise<void> {
  const el = body;
  if (!el?.isConnected) return;
  const token = ++refreshToken;
  const [summary, rules, accounts, tree, incomeCategories, pending] = await Promise.all([
    ruleSummary(), listRules(), listAccounts(), listExpenseTree(), listCategories('income'), getSetting('recurring.pendingConfirms'),
  ]);
  if (token !== refreshToken || !el.isConnected) return;

  pendingQueue.splice(0, pendingQueue.length, ...pending);
  const acctName = new Map<number, string>(accounts.map((a) => [a.id, a.name]));
  const categories = categoryDisplayMap([...tree.flatMap(group => [group.parent, ...group.children]), ...incomeCategories]);

  /* 待确认卡（amountConfirm 规则到期，scheduler 分发） */
  const pendingHtml = pendingQueue.length ? `
    <section class="card" aria-label="待确认入账">
      <h3 class="card-title">待确认入账（${pendingQueue.length} 笔）</h3>
      <p class="sub" style="margin-bottom:12px">到期后核对金额再入账</p>
      <button class="btn primary" data-act="pending">去确认</button>
    </section>` : '';

  /* 汇总卡 */
  const sumHtml = `
    <section class="card cycle-sum" aria-label="周期账汇总">
      <div class="rc-sum-grid">
        <div><p class="label">每月固定支出</p><p class="big num expense">${formatFenCny(summary.monthlyTotal)}</p></div>
        <div><p class="label">每月固定收入</p><p class="big num income">${formatFenCny(summary.monthlyIncomeTotal)}</p></div>
      </div>
      <p class="sub">已启用 ${summary.enabledCount} 项</p>
    </section>`;

  /* 规则列表 */
  const rowsHtml = rules.map((r) => {
    const type = recurringRuleType(r);
    const meta = [
      type === 'income' ? '收入' : '支出',
      freqText(r),
      esc(acctName.get(r.accountId) ?? '账户已删除'),
      r.enabled ? (r.amountConfirm ? `下次 ${mdText(r.nextRunAt)} 确认金额` : `下次 ${mdText(r.nextRunAt)}`) : '已暂停',
      (r.interval ?? 1) > 1 ? `每${r.interval}${r.freq === 'weekly' ? '周' : r.freq === 'monthly' ? '月' : r.freq === 'yearly' ? '年' : '天'}` : '',
      r.endDate ? `${dateLabel(r.endDate)} 止` : '',
      r.transferToAccountId ? `转账到 ${esc(acctName.get(r.transferToAccountId) ?? '账户已删除')}` : '',
    ].filter(Boolean).map((part) => `<span class="rc-meta-item">${part}</span>`).join(' · ');
    return `
      <div class="row" data-id="${r.id}" role="button" tabindex="0">
        <span class="e-ic${r.enabled ? '' : ' neutral'}">${iconHtml(categories.get(r.categoryId)?.icon ?? 'ic-repeat')}</span>
        <div class="e-main">
          <p class="e-title">${esc(r.name)} <span class="e-sub rc-amount ${type}">· ${r.amountConfirm ? '约 ' : ''}${type === 'income' ? '+' : '−'}${formatFenCny(r.amount)}</span></p>
          <p class="e-meta">${meta}</p>
        </div>
        <button class="chip" data-skip="${r.id}" aria-label="跳过${esc(r.name)}本期">跳过本期</button>
        <button class="switch${r.enabled ? ' on' : ''}" data-toggle="${r.id}" role="switch" aria-checked="${r.enabled}" aria-label="${esc(r.name)}周期账开关"></button>
      </div>`;
  }).join('');
  const listHtml = rules.length ? `
    <section class="card list" aria-label="周期账列表">${rowsHtml}</section>
    <p class="tiny" style="text-align:center">点记录可编辑</p>` : `
    <section class="card" aria-label="周期账列表">
      <div class="rc-empty">
        <p class="sub">工资、房租可按期入账</p>
        <button class="btn primary" data-act="new">新建周期账</button>
      </div>
    </section>`;

  const legacy = rules.filter(rule => hasInitialCatchUp(rule));
  const backfillHtml = legacy.length ? `<section class="card" aria-label="旧周期账补记">
    <h3 class="card-title">检查漏记</h3>
    <p class="tiny">核对并补记漏记期次</p>
    ${legacy.map(rule => `<div class="field"><span>${esc(rule.name)}</span><button class="chip" data-backfill="${rule.id}" ${checkingBackfill.has(rule.id) ? 'disabled' : ''}>检查补记</button></div>`).join('')}
  </section>` : '';
  el.innerHTML = pendingHtml + backfillHtml + sumHtml + listHtml;
}

async function checkInitialBackfill(ruleId: number): Promise<void> {
  if (checkingBackfill.has(ruleId)) return;
  checkingBackfill.add(ruleId);
  const button = body?.querySelector<HTMLButtonElement>(`[data-backfill="${ruleId}"]`);
  if (button) button.disabled = true;
  let applied = false;
  try {
    const preview = await previewInitialCatchUp(ruleId);
    if (preview.dates.length) {
      const dates = preview.dates.length <= 8 ? preview.dates.map(dateLabel).join('、')
        : `${dateLabel(preview.dates[0])} 至 ${dateLabel(preview.dates.at(-1)!)}`;
      const confirmation = preview.rule.amountConfirm;
      const ok = await confirmDialog({
        title: `补记「${preview.rule.name}」？`,
        message: `${dates}，${preview.dates.length} 笔，${confirmation ? '约 ' : ''}${formatFenCny(preview.dates.length * preview.rule.amount)}。${confirmation ? '加入待确认，核对金额后入账。' : '按各期原日期入账。'}${preview.skipped ? `另有 ${preview.skipped} 期疑似已记或已处理，已跳过。` : ''}${preview.more ? '本次核对400期，完成后可继续检查。' : ''}`,
        okText: confirmation ? '加入待确认' : '补记入账',
      });
      if (!ok) return;
    }
    const result = await applyInitialCatchUp(preview);
    applied = true;
    await catchUpRecurringRules();
    showToast(result.booked ? `已补记 ${result.booked} 笔${preview.more ? '，可继续检查余下期次' : ''}`
      : result.pending.length ? `${result.pending.length} 笔已加入待确认`
        : preview.more ? '本批无须补记，可继续检查余下期次' : '未发现需要补记的期次');
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    checkingBackfill.delete(ruleId);
    if (button?.isConnected) button.disabled = false;
    if (applied) {
      await refresh();
      body?.querySelector<HTMLElement>(`[data-id="${ruleId}"]`)?.focus();
    }
  }
}

/* ── 新建 / 编辑规则抽屉 ── */

export function recurringFormLabelsHtml(opts: {
  type: CategoryKind;
  transferLabel: string;
  categoryLabel: string;
  accountLabel: string;
}): string {
  return `
          <div class="field"><span>周期转账到</span><button class="pick-btn rc-control" id="rc-transfer" aria-label="周期转账目标账户">${esc(opts.transferLabel)}</button></div>
          <div class="field"><span>分类</span><button class="pick-btn rc-control" id="rc-cat" aria-label="${opts.type === 'income' ? '收入' : '支出'}分类">${esc(opts.categoryLabel)}</button></div>
          <div class="field"><span>入账账户</span><button class="pick-btn rc-control" id="rc-acct" aria-label="入账账户">${esc(opts.accountLabel)}</button></div>`;
}

async function openRuleForm(rule?: RecurringRule): Promise<void> {
  const [accounts, tree, incomeCategories] = await Promise.all([
    listAccounts(false), listExpenseTree(), listCategories('income'),
  ]);
  if (!accounts.length) {
    showToast('请先在账户页添加一个账户');
    return;
  }
  /* 表单局部状态 */
  let type: CategoryKind = recurringRuleType({ type: rule?.type });
  let freq: RecurFreq = rule?.freq ?? 'monthly';
  let amountConfirm = rule?.amountConfirm ?? false;
  let interval = Math.max(1, rule?.interval ?? 1);
  let startDate: number | undefined = rule?.startDate;
  let endDate: number | undefined = rule?.endDate;
  let transferToAccountId: number | undefined = rule?.transferToAccountId;
  const weeklyDays = new Set<number>(rule?.freq === 'weekly' ? rule.days : [1]);

  /* pickList 选项与闭包选中值 */
  const expenseCatItems: PickListItem[] = [];
  for (const g of tree) {
    expenseCatItems.push({ value: g.parent.id, label: `${g.parent.name}（大类）`, group: g.parent.name });
    for (const c of g.children) expenseCatItems.push({ value: c.id, label: c.name, group: g.parent.name });
  }
  const incomeCatItems: PickListItem[] = incomeCategories.map((category) => ({
    value: category.id,
    label: category.name,
  }));
  const catItems = (): PickListItem[] => type === 'income' ? incomeCatItems : expenseCatItems;
  const defaultCatId = (): number | undefined => Number(catItems()[0]?.value) || undefined;
  const categoryKind = new Map<number, CategoryKind>();
  for (const item of expenseCatItems) categoryKind.set(Number(item.value), 'expense');
  for (const item of incomeCatItems) categoryKind.set(Number(item.value), 'income');
  const acctItems: PickListItem[] = accounts.map((a: Account) => ({ value: a.id, label: a.name }));
  let selectedCatId: number | undefined = rule?.categoryId != null && categoryKind.get(rule.categoryId) === type
    ? rule.categoryId
    : defaultCatId();
  let selectedAcctId: number | undefined = rule?.accountId ?? accounts[0]?.id;
  const catBtnLabel = (id?: number): string => {
    for (const g of tree) {
      if (g.parent.id === id) return `${g.parent.name}（大类）`;
      for (const c of g.children) if (c.id === id) return c.name;
    }
    const income = incomeCategories.find((category) => category.id === id);
    if (income) return income.name;
    return '请选择分类';
  };
  const acctBtnLabel = (id?: number): string => accounts.find((a) => a.id === id)?.name ?? '请选择账户';

  /** 入账日控件（随频率切换重绘） */
  const daysField = (): string => {
    switch (freq) {
      case 'daily':
        return '<div class="field"><span>入账日</span><span class="rc-control rc-daily">每天 09:00</span></div>';
      case 'weekly':
        return `
          <div class="field rc-weekly-field"><span>入账日</span><div class="chip-group" id="rc-dow">
            ${DOW.map((t, i) => `<button class="chip${weeklyDays.has(i) ? ' active' : ''}" type="button" data-dow="${i}">周${t}</button>`).join('')}
          </div></div>`;
      case 'monthly':
        return `
          <div class="field"><span>入账日</span><input class="note num rc-control" id="rc-dom" inputmode="numeric" aria-label="每月入账日" aria-description="1至31，多个用逗号分隔，超出当月天数时按月底入账" placeholder="日期，如 5,20" value="${rule?.freq === 'monthly' ? rule.days.join(',') : ''}"></div>`;
      case 'yearly':
        return `
          <div class="field"><span>入账日</span><input class="note num rc-control" id="rc-mmdd" inputmode="numeric" aria-label="每年入账日" aria-description="月日四位数字，例如0101表示1月1日，多个用逗号分隔" placeholder="月日，如 0101,0615" value="${rule?.freq === 'yearly' ? rule.days.map((v) => String(v).padStart(4, '0')).join(',') : ''}"></div>`;
    }
  };

  openSheet({
    ariaLabel: rule ? '编辑周期账' : '新建周期账',
    onClose: () => sheetAbort?.abort(),
    render(el) {
      el.innerHTML = `
        <div class="sheet-head">
          <p class="sheet-title">${rule ? '编辑周期账' : '新建周期账'}</p>
          <button class="icon-btn" data-act="close" aria-label="关闭">${iconHtml('ic-close')}</button>
        </div>
        <div class="sheet-scroll">
          <div class="field"><span>类型</span><div class="chip-group rc-choice" id="rc-type">
            <button class="chip${type === 'expense' ? ' active' : ''}" type="button" data-type="expense">支出</button>
            <button class="chip${type === 'income' ? ' active' : ''}" type="button" data-type="income">收入</button>
          </div></div>
          <div class="field"><span>名称</span><input class="note rc-control" id="rc-name" placeholder="如 房租" maxlength="20" value="${esc(rule?.name ?? '')}"></div>
          <div class="field"><span>金额（元）</span><input class="note num rc-control" id="rc-amount" inputmode="decimal" placeholder="0.00" value="${rule ? yuanValue(rule.amount) : ''}"></div>
          <div class="field"><span>入账时确认金额</span><button class="switch${amountConfirm ? ' on' : ''}" id="rc-confirm" role="switch" aria-checked="${amountConfirm}" aria-label="入账时确认金额"></button></div>
          <p class="tiny rc-help">开启后，到期核对金额再入账</p>
          <div class="field"><span>频率</span><div class="chip-group" id="rc-freq">
            ${FREQS.map((f) => `<button class="chip${freq === f.value ? ' active' : ''}" type="button" data-freq="${f.value}">${f.label}</button>`).join('')}
          </div></div>
          <div id="rc-days">${daysField()}</div>
          <div class="field"><span>每几${freq === 'weekly' ? '周' : freq === 'monthly' ? '月' : freq === 'yearly' ? '年' : '天'}</span><input class="note num rc-control" id="rc-interval" inputmode="numeric" style="max-width:90px;text-align:right" value="${interval}"></div>
          <div class="field"><span>开始日期</span><button class="pick-btn rc-control" id="rc-start" aria-label="生效开始日期">${startDate ? dateLabel(startDate) : '立即生效'}</button></div>
          <div class="field"><span>结束日期</span><button class="pick-btn rc-control" id="rc-end" aria-label="生效结束日期">${endDate ? dateLabel(endDate) : '长期有效'}</button></div>
          ${recurringFormLabelsHtml({
            type,
            transferLabel: transferToAccountId ? acctBtnLabel(transferToAccountId) : '不转账',
            categoryLabel: catBtnLabel(selectedCatId),
            accountLabel: acctBtnLabel(selectedAcctId),
          })}
          <button class="btn primary" data-act="save" style="margin-top:14px">${rule ? '保存修改' : '创建周期账'}</button>
          ${rule ? '<button class="btn ghost" data-act="del" style="margin-top:10px;color:var(--over)">删除此周期账</button>' : ''}
        </div>`;

      el.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        const typeBtn = target.closest<HTMLElement>('[data-type]');
        if (typeBtn) {
          const nextType = typeBtn.dataset.type as CategoryKind;
          if (nextType !== type) {
            type = nextType;
            selectedCatId = defaultCatId();
            el.querySelectorAll('[data-type]').forEach((button) => button.classList.toggle('active', button === typeBtn));
            const catBtn = el.querySelector<HTMLButtonElement>('#rc-cat')!;
            catBtn.textContent = catBtnLabel(selectedCatId);
            catBtn.setAttribute('aria-label', `${type === 'income' ? '收入' : '支出'}分类`);
          }
          return;
        }
        if (target.closest('#rc-confirm')) {
          amountConfirm = !amountConfirm;
          const sw = el.querySelector('#rc-confirm')!;
          sw.classList.toggle('on', amountConfirm);
          sw.setAttribute('aria-checked', String(amountConfirm));
          return;
        }
        if (target.closest('#rc-cat')) {
          const items = catItems();
          if (!items.length) {
            showToast(`暂无${type === 'income' ? '收入' : '支出'}分类，请先添加`);
            return;
          }
          openPickList({
            container: el,
            title: '选择分类',
            items,
            selected: selectedCatId,
            onPick(value, label) {
              selectedCatId = Number(value);
              el.querySelector('#rc-cat')!.textContent = label;
            },
          });
          return;
        }
        if (target.closest('#rc-start') || target.closest('#rc-end')) {
          const which = target.closest('#rc-start') ? 'start' : 'end';
          const initial = which === 'start' ? startDate ?? Date.now() : endDate ?? Date.now();
          const d = new Date(initial);
          const panel = openDateWheel({
            initial: { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() },
            onConfirm: r => {
              const ts = new Date(r.year, r.month - 1, r.day, 9).getTime();
              if (which === 'start') startDate = ts; else endDate = ts;
              el.querySelector<HTMLButtonElement>(which === 'start' ? '#rc-start' : '#rc-end')!.textContent = dateLabel(ts);
            },
          });
          document.body.appendChild(panel);
          return;
        }
        if (target.closest('#rc-transfer')) {
          openPickList({
            container: el,
            title: '周期转账目标账户',
            items: [{ value: 'none', label: '不转账（按收支入账）' }, ...acctItems],
            selected: transferToAccountId ?? 'none',
            onPick(value, label) {
              transferToAccountId = value === 'none' ? undefined : Number(value);
              el.querySelector<HTMLButtonElement>('#rc-transfer')!.textContent = transferToAccountId ? label : '不转账';
            },
          });
          return;
        }
        if (target.closest('#rc-acct')) {
          openPickList({
            container: el,
            title: '选择账户',
            items: acctItems,
            selected: selectedAcctId,
            onPick(value, label) {
              selectedAcctId = Number(value);
              el.querySelector('#rc-acct')!.textContent = label;
            },
          });
          return;
        }
        const freqBtn = target.closest<HTMLElement>('[data-freq]');
        if (freqBtn) {
          freq = freqBtn.dataset.freq as RecurFreq;
          el.querySelectorAll('[data-freq]').forEach((b) => b.classList.toggle('active', b === freqBtn));
          el.querySelector('#rc-days')!.innerHTML = daysField();
          return;
        }
        const dowBtn = target.closest<HTMLElement>('[data-dow]');
        if (dowBtn) {
          const d = Number(dowBtn.dataset.dow);
          if (weeklyDays.has(d)) weeklyDays.delete(d);
          else weeklyDays.add(d);
          dowBtn.classList.toggle('active', weeklyDays.has(d));
          return;
        }
        const act = target.closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'close') closeSheet();
        else if (act === 'save') void save();
        else if (act === 'del' && rule) void remove(rule);
      }, { signal: sheetSignal() });

      /** 解析入账日；非法时抛 Error（消息直接 toast 给用户） */
      function parseDays(): number[] {
        if (freq === 'daily') return [];
        if (freq === 'weekly') {
          if (!weeklyDays.size) throw new Error('每周至少选择一个入账日');
          return [...weeklyDays].sort((a, b) => a - b);
        }
        const raw = el.querySelector<HTMLInputElement>(freq === 'monthly' ? '#rc-dom' : '#rc-mmdd')!.value.trim();
        if (!raw) throw new Error('请填写入账日');
        const parts = raw.split(/[,，、\s]+/).filter(Boolean);
        const days = parts.map((p) => {
          const n = Number(p.replace(/-/g, ''));
          if (freq === 'monthly') {
            if (!Number.isInteger(n) || n < 1 || n > 31) throw new Error(`入账日「${p}」应为 1-31`);
            return n;
          }
          const mm = Math.floor(n / 100);
          const dd = n % 100;
          if (!Number.isInteger(n) || mm < 1 || mm > 12 || dd < 1 || dd > 31) throw new Error(`入账日「${p}」应为月日各两位，如 0615`);
          return n;
        });
        return [...new Set(days)].sort((a, b) => a - b);
      }

      let saving = false;
      let savedRuleId = rule?.id;
      async function save(): Promise<void> {
        if (saving) return;
        saving = true;
        const saveButton = el.querySelector<HTMLButtonElement>('[data-act="save"]')!;
        saveButton.disabled = true;
        let savedThisAttempt = false;
        try {
          const name = el.querySelector<HTMLInputElement>('#rc-name')!.value.trim();
          if (!name) throw new Error('请填写名称');
          const amount = parseYuanToFen(el.querySelector<HTMLInputElement>('#rc-amount')!.value.trim());
          if (amount <= 0) throw new Error('金额需大于 0');
          const days = parseDays();
          if (!selectedCatId) throw new Error('请选择分类');
          if (!selectedAcctId) throw new Error('请选择账户');
          const categoryId = selectedCatId;
          const accountId = selectedAcctId;
          const intervalRaw = Number(el.querySelector<HTMLInputElement>('#rc-interval')!.value.trim() || '1');
          if (!Number.isInteger(intervalRaw) || intervalRaw < 1 || intervalRaw > 99) throw new Error('周期间隔应为 1-99 的整数');
          interval = intervalRaw;
          if (startDate != null && endDate != null && endDate < startDate) throw new Error('结束日期不能早于开始日期');
          if (transferToAccountId != null && transferToAccountId === accountId) throw new Error('转账目标不能与入账账户相同');
          const input: NewRecurringRule = {
            name, type, amount, amountConfirm, freq, days, categoryId, accountId,
            enabled: rule?.enabled ?? true,
            interval,
            startDate,
            endDate,
            transferToAccountId,
          };
          if (savedRuleId != null) await updateRule(savedRuleId, input);
          else savedRuleId = await addRule(input);
          savedThisAttempt = true;
          const result = await catchUpRecurringRules();
          // 旧保存完成时，新打开的草稿可能已经复用同一个抽屉。
          if (el.contains(saveButton)) closeSheet();
          showToast(result.booked ? `已保存 · ${result.booked} 笔已入账`
            : result.pending.length ? `已保存 · ${result.pending.length} 笔待确认`
              : rule ? '周期账已更新' : `已创建 · ${freqText({ freq, days })}${amountConfirm ? '确认金额' : '自动入账'}`);
          void refresh();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          showToast(savedThisAttempt ? `规则已保存，入账未完成：${message}` : message);
          if (savedThisAttempt) saveButton.textContent = '保存并重试';
          void refresh();
        } finally {
          saving = false;
          saveButton.disabled = false;
        }
      }

      async function remove(r: RecurringRule): Promise<void> {
        const ok = await confirmDialog({
          title: `删除「${r.name}」？`,
          message: '规则删除后不再入账，已入账的账单不受影响。',
          okText: '删除',
          danger: true,
        });
        if (!ok) return;
        await deleteRule(r.id);
        pendingQueue.splice(0, pendingQueue.length, ...pendingQueue.filter((item) => item.ruleId !== r.id));
        closeSheet();
        showToast('周期账已删除');
        void refresh();
      }
    },
  });
}

/* ── 待确认入账抽屉 ── */

async function openPendingSheet(): Promise<void> {
  if (!pendingQueue.length) return;
  const [accounts] = await Promise.all([listAccounts()]);
  const acctName = new Map<number, string>(accounts.map((a) => [a.id, a.name]));

  openSheet({
    ariaLabel: '待确认入账',
    onClose: () => sheetAbort?.abort(),
    render(el) {
      let booking = false;
      let snapshot = pendingQueue.slice();
      const rowKey = (ruleId: number, dueAt: number) => `${ruleId}:${dueAt}`;
      const draw = (): void => {
        snapshot = pendingQueue.slice();
        el.innerHTML = `
          <div class="sheet-head">
            <p class="sheet-title">待确认入账（${snapshot.length} 笔）</p>
            <button class="icon-btn" data-act="close" aria-label="关闭">${iconHtml('ic-close')}</button>
          </div>
          <div class="sheet-scroll">
            <p class="tiny" style="padding:0 0 6px">核对金额后入账</p>
            ${snapshot.map((p, i) => {
              const key = rowKey(p.ruleId, p.dueAt);
              return `
              <div class="field">
                <span>${esc(p.name)}<i class="rc-due">${p.transferToAccountId != null ? '转账' : p.type === 'income' ? '收入' : '支出'} · ${mdText(p.dueAt)} 到期 · ${esc(acctName.get(p.accountId) ?? '账户已删除')}${p.transferToAccountId != null ? ` → ${esc(acctName.get(p.transferToAccountId) ?? '账户已删除')}` : ''}</i></span>
                <input class="note num" data-amt="${i}" data-amt-key="${key}" inputmode="decimal" style="max-width:110px;margin-bottom:0;text-align:right" value="${yuanValue(p.amount)}" aria-label="${esc(p.name)}入账金额（元）">
                <button class="chip" data-book="${i}" data-pending-key="${key}">入账</button>
              </div>`;
            }).join('')}
            <button class="btn primary" data-act="book-all" style="margin-top:14px">全部按上方金额入账</button>
          </div>`;
      };
      draw();

      const setBooking = (value: boolean): void => {
        booking = value;
        for (const button of el.querySelectorAll<HTMLButtonElement>('[data-book], [data-act="book-all"]')) {
          button.disabled = value;
        }
      };

      const runBooking = async (task: () => Promise<void>): Promise<void> => {
        if (booking) return;
        setBooking(true);
        try {
          await task();
        } finally {
          setBooking(false);
        }
      };

      /** 按稳定的 (ruleId, dueAt) 入账一笔，避免后台刷新导致数组下标错位 */
      async function bookByKey(key: string): Promise<boolean> {
        const p = snapshot.find((item) => rowKey(item.ruleId, item.dueAt) === key);
        if (!p) return false;
        const input = el.querySelector<HTMLInputElement>(`[data-amt-key="${key}"]`);
        if (!input) return false;
        try {
          const amount = parseYuanToFen(input.value.trim());
          if (amount <= 0) throw new Error(`「${p.name}」金额需大于 0`);
          const result = await confirmPendingOccurrence(p.ruleId, p.dueAt, amount);
          pendingQueue.splice(0, pendingQueue.length, ...result.pending);
          return true;
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err));
          return false;
        }
      }

      const finishIfEmpty = (): void => {
        if (!pendingQueue.length) {
          closeSheet();
          showToast('待确认周期账已全部入账');
        } else {
          draw();
        }
        void refresh();
      };

      el.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        const bookBtn = target.closest<HTMLElement>('[data-book]');
        if (bookBtn?.dataset.pendingKey) {
          const key = bookBtn.dataset.pendingKey;
          void runBooking(async () => {
            const ok = await bookByKey(key);
            if (ok) finishIfEmpty();
          });
          return;
        }
        const act = target.closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'close') closeSheet();
        else if (act === 'book-all') {
          void runBooking(async () => {
            const keys = snapshot.map((item) => rowKey(item.ruleId, item.dueAt));
            for (const key of keys) await bookByKey(key);
            finishIfEmpty();
          });
        }
      }, { signal: sheetSignal() });
    },
  });
}

/* ── 装配 ── */

/** 注册周期账子页（覆盖 shell 占位 sp-recurring），main.ts 调用一次 */
export function initRecurring(): void {
  registerSubpage('sp-recurring', {
    title: '周期账',
    render(el) {
      body = el;
      // 「+ 新建」挂到子页头部（router 只渲染返回与标题，与原型 L874 一致）
      const head = el.closest('.subpage')?.querySelector('.sub-head');
      if (head && !head.querySelector('[data-rc-add]')) {
        const btn = document.createElement('button');
        btn.className = 'icon-btn';
        btn.style.marginLeft = 'auto';
        btn.dataset.rcAdd = '';
        btn.setAttribute('aria-label', '新建周期账');
        btn.innerHTML = iconHtml('ic-plus');
        btn.addEventListener('click', () => void openRuleForm());
        head.appendChild(btn);
      }
      el.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        const backfill = target.closest<HTMLElement>('[data-backfill]');
        if (backfill) { void checkInitialBackfill(Number(backfill.dataset.backfill)); return; }
        const sw = target.closest<HTMLElement>('[data-toggle]');
        if (sw) {
          const enable = sw.getAttribute('aria-checked') !== 'true';
          void setRuleEnabled(Number(sw.dataset.toggle), enable).then(() => {
            showToast(enable ? '已启用，从下一期开始入账' : '已暂停，期间到期不入账');
            void refresh();
          });
          return;
        }
        const skip = target.closest<HTMLElement>('[data-skip]');
        if (skip) {
          void (async () => {
            const ok = await confirmDialog({ title: '跳过本期？', message: '下一期顺延到再下一期，本期不再生成账单或待确认项。', okText: '跳过' });
            if (!ok) return;
            await skipNextOccurrence(Number(skip.dataset.skip));
            showToast('已跳过本期');
            void refresh();
          })();
          return;
        }
        if (target.closest('[data-act="new"]')) { void openRuleForm(); return; }
        if (target.closest('[data-act="pending"]')) { void openPendingSheet(); return; }
        const row = target.closest<HTMLElement>('[data-id]');
        if (row) {
          void listRules().then((rules) => {
            const rule = rules.find((r) => r.id === Number(row.dataset.id));
            if (rule) void openRuleForm(rule);
          });
        }
      });
      void refresh();
    },
    onShow() { void refresh(); },
  });

  // 待确认入账：scheduler 补跑分发（注册即回放启动时缓存的项，见 scheduler M2-C 修复）
  onPendingConfirm((items) => {
    pendingQueue.push(...items);
    showToast(`${items.length} 笔周期账待确认入账 · 到周期账页处理`);
    void refresh();
  });

  // 账户/分类改名影响列表展示；规则本身无独立事件，写操作后手动 refresh
  on('accounts-changed', () => void refresh());
  on('categories-changed', () => void refresh());
}
