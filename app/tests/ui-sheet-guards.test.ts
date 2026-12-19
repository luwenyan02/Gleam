import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sheetRender: undefined as ((el: HTMLElement) => void) | undefined,
  sheetClose: vi.fn(),
  toast: vi.fn(),
  overlayBack: undefined as (() => void) | undefined,
  overlayRelease: vi.fn(),
  manageOverlay: vi.fn(),
  listAccounts: vi.fn(),
  addAccount: vi.fn(),
  updateAccount: vi.fn(),
  reconcileAccount: vi.fn(),
  previewReconcileAccount: vi.fn(),
  listEntries: vi.fn(),
  listCreditStatementSummaries: vi.fn(),
  addCreditStatement: vi.fn(),
  updateCreditStatement: vi.fn(),
  createAndLinkCreditPayment: vi.fn(),
  linkExistingCreditPayment: vi.fn(),
  deleteCategory: vi.fn(),
}));

vi.mock('../src/features/shell/sheet', () => ({
  openSheet: (opts: { render: (el: HTMLElement) => void }) => { mocks.sheetRender = opts.render; },
  closeSheet: (...args: unknown[]) => mocks.sheetClose(...args),
}));
vi.mock('../src/features/shell/toast', () => ({
  showToast: (...args: unknown[]) => mocks.toast(...args),
}));
vi.mock('../src/features/shell/router', () => ({
  registerPage: vi.fn(),
  registerSubpage: vi.fn(),
  openSubpage: vi.fn(),
  SUBPAGE_CLOSE_EVENT: 'subpage-close',
}));
vi.mock('../src/features/shell/shell', () => ({
  setFabAction: vi.fn(),
}));
vi.mock('../src/shared/overlay', () => ({
  manageOverlay: (...args: unknown[]) => {
    mocks.manageOverlay(...args);
    mocks.overlayBack = args[1] as () => void;
    return mocks.overlayRelease;
  },
}));
vi.mock('../src/core/repo/accountRepo', () => ({
  listAccounts: (...args: unknown[]) => mocks.listAccounts(...args),
  listAccountsByGroup: vi.fn().mockResolvedValue({}),
  getAccount: vi.fn(),
  addAccount: (...args: unknown[]) => mocks.addAccount(...args),
  updateAccount: (...args: unknown[]) => mocks.updateAccount(...args),
  deleteAccount: vi.fn(),
  setAccountHidden: vi.fn(),
  setAccountCountInNetWorth: vi.fn(),
  reorderAccountWithinGroup: vi.fn(),
  creditLimitStatus: vi.fn(),
  previewReconcileAccount: (...args: unknown[]) => mocks.previewReconcileAccount(...args),
  reconcileAccount: (...args: unknown[]) => mocks.reconcileAccount(...args),
}));
vi.mock('../src/core/repo/entryRepo', () => ({
  listEntries: (...args: unknown[]) => mocks.listEntries(...args),
  listTransfersToAccount: (...args: unknown[]) => mocks.listEntries(...args),
  getEntry: vi.fn(),
  getEntryTagIds: vi.fn(),
  dayKey: vi.fn(),
}));
vi.mock('../src/core/repo/creditRepo', () => ({
  addCreditStatement: (...args: unknown[]) => mocks.addCreditStatement(...args),
  updateCreditStatement: (...args: unknown[]) => mocks.updateCreditStatement(...args),
  deleteCreditStatement: vi.fn(),
  getCreditStatementSummary: vi.fn(),
  listCreditStatementSummaries: (...args: unknown[]) => mocks.listCreditStatementSummaries(...args),
  createAndLinkCreditPayment: (...args: unknown[]) => mocks.createAndLinkCreditPayment(...args),
  linkExistingCreditPayment: (...args: unknown[]) => mocks.linkExistingCreditPayment(...args),
  unlinkCreditPayment: vi.fn(),
}));
vi.mock('../src/core/repo/categoryRepo', () => ({
  addCategory: vi.fn(),
  updateCategory: vi.fn(),
  moveCategory: vi.fn(),
  deleteCategory: (...args: unknown[]) => mocks.deleteCategory(...args),
  listCategories: vi.fn().mockResolvedValue([]),
  listExpenseTree: vi.fn().mockResolvedValue([]),
}));

import * as creditMod from '../src/features/credit/credit';
import * as accountMod from '../src/features/account/account';
import * as entrySheetMod from '../src/features/entry/entrySheet';
import * as categoryMod from '../src/features/category/category';

class MiniNode {
  id = '';
  tag = 'div';
  value = '';
  textContent = '';
  isConnected = true;
  disabled = false;
  hidden = false;
  className = '';
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  classes = new Set<string>();
  children: MiniNode[] = [];
  parent: MiniNode | null = null;
  listeners = new Map<string, Array<(e: any) => void>>();
  _innerHTML = '';

  classList = {
    add: (...names: string[]) => names.forEach((n) => this.classes.add(n)),
    remove: (...names: string[]) => names.forEach((n) => this.classes.delete(n)),
    toggle: (name: string, force?: boolean) => {
      const next = force ?? !this.classes.has(name);
      if (next) this.classes.add(name); else this.classes.delete(name);
      return next;
    },
    contains: (name: string) => this.classes.has(name),
  };

  get innerHTML(): string { return this._innerHTML; }
  set innerHTML(html: string) { this._innerHTML = html; }

  setAttribute(name: string, val: string) { this.attrs.set(name, val); }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  focus() {}
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  appendChild(child: MiniNode) {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  addEventListener(type: string, fn: (e: any) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  dispatch(type: string, event: any) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  closest(selector: string): MiniNode | null {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parent;
    }
    return null;
  }
  matches(selector: string): boolean {
    if (selector === '[data-act]') return 'act' in this.dataset;
    if (selector === '[data-entry]') return 'entry' in this.dataset;
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const m = /^\[data-act="([^"]+)"\]$/.exec(selector);
    if (m) return this.dataset.act === m[1];
    return selector === this.tag;
  }
  nodes = new Map<string, MiniNode>();
  querySelector(selector: string): MiniNode | null {
    if (!this.nodes.has(selector)) {
      const node = new MiniNode();
      if (selector === 'input') node.tag = 'input';
      if (selector === 'button') node.tag = 'button';
      if (selector.startsWith('#')) node.id = selector.slice(1);
      const m = /^\[data-act="([^"]+)"\]$/.exec(selector);
      if (m) node.dataset.act = m[1]!;
      this.nodes.set(selector, node);
    }
    return this.nodes.get(selector)!;
  }
  querySelectorAll(selector: string): MiniNode[] {
    const node = this.nodes.get(selector);
    return node ? [node] : [];
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sheetRender = undefined;
  mocks.overlayBack = undefined;
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1; });
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      const node = new MiniNode();
      node.tag = tag;
      return node;
    },
    body: new MiniNode(),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('UI 交互防重与返回栈热修', () => {
  it('信用卡账单到期提醒开关具备 data-act 且点击可切换为关闭并保存', async () => {
    const openStatementSheet = (creditMod as unknown as {
      openCreditStatementSheet?: (card: any) => void;
    }).openCreditStatementSheet;
    expect(typeof openStatementSheet).toBe('function');

    mocks.addCreditStatement.mockResolvedValueOnce(1);
    openStatementSheet!({ id: 9, name: '测试卡', group: 'credit', balance: -1000, billingDay: 5, repayDay: 20 });
    const el = new MiniNode();
    mocks.sheetRender!(el as unknown as HTMLElement);

    expect(el.innerHTML).toContain('id="cr-rem"');
    expect(el.innerHTML).toMatch(/id="cr-rem"[^>]*data-act="rem"|data-act="rem"[^>]*id="cr-rem"/);

    const remBtn = new MiniNode();
    remBtn.id = 'cr-rem';
    remBtn.dataset.act = 'rem';
    remBtn.classes.add('on');
    el.dispatch('click', { target: remBtn });
    expect(remBtn.classList.contains('on')).toBe(false);
    expect(remBtn.getAttribute('aria-checked')).toBe('false');

    el.querySelector('#cr-due-amt')!.value = '120.00';
    el.querySelector('#cr-note')!.value = '';
    const saveBtn = new MiniNode();
    saveBtn.dataset.act = 'save';
    el.dispatch('click', { target: saveBtn });
    await flush();

    expect(mocks.addCreditStatement).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 9,
      amountDue: 12000,
      reminderEnabled: false,
    }));
  });

  it('信用卡记还款按钮连续双击时仅提交一次转账', async () => {
    const openPaySheet = (creditMod as unknown as {
      openCreditPaySheet?: (summary: any, cards: Map<number, any>) => void;
    }).openCreditPaySheet;
    expect(typeof openPaySheet).toBe('function');

    mocks.listAccounts.mockResolvedValue([{ id: 1, name: '储蓄卡', group: 'debit', balance: 100000, hidden: false }]);
    let resolvePay!: (v: { entryId: number; unallocatedAmount: number }) => void;
    mocks.createAndLinkCreditPayment.mockImplementation(() => new Promise((r) => { resolvePay = r; }));

    const card = { id: 9, name: '测试卡', group: 'credit', balance: -50000 };
    openPaySheet!({ statement: { id: 11, accountId: 9 }, remaining: 50000 }, new Map([[9, card]]));
    const el = new MiniNode();
    mocks.sheetRender!(el as unknown as HTMLElement);
    await flush();

    el.querySelector('#cr-amount')!.value = '500.00';
    const saveBtn = el.querySelector('[data-act="save"]')!;
    el.dispatch('click', { target: saveBtn });
    el.dispatch('click', { target: saveBtn });
    await flush();

    expect(mocks.createAndLinkCreditPayment).toHaveBeenCalledTimes(1);
    expect(saveBtn.disabled).toBe(true);
    resolvePay({ entryId: 99, unallocatedAmount: 0 });
    await flush();
    expect(mocks.sheetClose).toHaveBeenCalledTimes(1);
  });

  it('信用卡关联已有转账在已还清（remaining=0）时拦截，不发送 0 元关联', async () => {
    const openLinkSheet = (creditMod as unknown as {
      openCreditLinkSheet?: (summary: any, cards: Map<number, any>) => void;
    }).openCreditLinkSheet;
    expect(typeof openLinkSheet).toBe('function');

    mocks.listEntries.mockResolvedValue([{ id: 77, type: 'transfer', toAccountId: 9, amount: 5000, occurredAt: Date.now(), deletedAt: 0 }]);
    mocks.listCreditStatementSummaries.mockResolvedValue([]);

    const card = { id: 9, name: '测试卡', group: 'credit', balance: 0 };
    openLinkSheet!({ statement: { id: 11, accountId: 9 }, remaining: 0 }, new Map([[9, card]]));
    const el = new MiniNode();
    mocks.sheetRender!(el as unknown as HTMLElement);
    await flush();

    const pickBtn = new MiniNode();
    pickBtn.dataset.act = 'pick';
    pickBtn.dataset.entry = '77';
    pickBtn.dataset.amt = '5000';
    el.dispatch('click', { target: pickBtn });
    await flush();

    expect(mocks.linkExistingCreditPayment).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalled();
  });

  it('账户新增与对账表单连续双击时仅提交一次', async () => {
    let resolveAdd!: (id: number) => void;
    mocks.addAccount.mockImplementation(() => new Promise((r) => { resolveAdd = r; }));
    await accountMod.openAccountForm();
    const formEl = new MiniNode();
    mocks.sheetRender!(formEl as unknown as HTMLElement);
    formEl.querySelector('#af-name')!.value = '防重账户';
    formEl.querySelector('#af-note')!.value = '';
    formEl.querySelector('#af-bill')!.value = '';
    formEl.querySelector('#af-repay')!.value = '';
    formEl.querySelector('#af-limit')!.value = '';
    formEl.querySelector('#af-balance')!.value = '100';
    const saveBtn = formEl.querySelector('[data-act="save"]')!;
    formEl.dispatch('click', { target: saveBtn });
    formEl.dispatch('click', { target: saveBtn });
    await flush();
    expect(mocks.addAccount).toHaveBeenCalledTimes(1);
    expect(saveBtn.disabled).toBe(true);
    resolveAdd(10);
    await flush();

    const openReconcile = (accountMod as unknown as {
      openAccountReconcileSheet?: (acct: any) => void;
    }).openAccountReconcileSheet;
    expect(typeof openReconcile).toBe('function');
    let resolveRec!: (id: number | undefined) => void;
    mocks.reconcileAccount.mockImplementation(() => new Promise((r) => { resolveRec = r; }));
    mocks.previewReconcileAccount.mockResolvedValue({ currentBalance: 10000, targetBalance: 12000, difference: 2000 });
    openReconcile!({ id: 10, name: '防重账户', group: 'cash', balance: 10000 });
    const recEl = new MiniNode();
    mocks.sheetRender!(recEl as unknown as HTMLElement);
    recEl.querySelector('#rc-target')!.value = '120';
    const recSave = recEl.querySelector('[data-act="save"]')!;
    recEl.dispatch('click', { target: recSave });
    recEl.dispatch('click', { target: recSave });
    await flush();
    expect(mocks.reconcileAccount).toHaveBeenCalledTimes(1);
    expect(recSave.disabled).toBe(true);
    resolveRec(101);
    await flush();
  });

  it('entrySheet showCreateInput 注册 manageOverlay 支持返回键关闭并防重提交', async () => {
    const showCreateInput = (entrySheetMod as unknown as {
      showCreateInput?: (placeholder: string, onCreate: (name: string) => Promise<number>, host?: HTMLElement) => Promise<number | undefined>;
    }).showCreateInput;
    expect(typeof showCreateInput).toBe('function');

    const host = new MiniNode();
    const pBack = showCreateInput!('输入新标签', async () => 1, host as unknown as HTMLElement);
    expect(mocks.manageOverlay).toHaveBeenCalledTimes(1);
    mocks.overlayBack!();
    expect(await pBack).toBeUndefined();
    expect(mocks.overlayRelease).toHaveBeenCalledTimes(1);

    let resolveCreate!: (id: number) => void;
    const onCreate = vi.fn(() => new Promise<number>((r) => { resolveCreate = r; }));
    const pCreate = showCreateInput!('输入新标签', onCreate, host as unknown as HTMLElement);
    const mask = host.children[host.children.length - 1]!;
    const panel = mask.children[0]!;
    const input = panel.querySelector('input')!;
    const btn = panel.querySelector('button')!;
    input.value = '出差';
    btn.dispatch('click', {});
    btn.dispatch('click', {});
    input.dispatch('keydown', { key: 'Enter', preventDefault() {} });
    await flush();
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(btn.disabled).toBe(true);
    resolveCreate(42);
    expect(await pCreate).toBe(42);
  });

  it('分类删除错误提示要求指定转移目标分类时触发转移流程判断', () => {
    const needsTransfer = (categoryMod as unknown as {
      deleteCategoryNeedsTransfer?: (message: string) => boolean;
    }).deleteCategoryNeedsTransfer;
    expect(typeof needsTransfer).toBe('function');
    expect(needsTransfer!('该分类仍有 2 处账单、周期账、模板或子预算引用，须指定转移目标分类')).toBe(true);
    expect(needsTransfer!('该分类仍被待确认周期账引用，须指定转移目标分类')).toBe(true);
    expect(needsTransfer!('请先移动或删除该大类下的小类')).toBe(false);
  });
});
