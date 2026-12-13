import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LifeResult } from '../src/core/repo/lifeEvidence';
import type { SheetOptions } from '../src/features/shell/sheet';
import { chooseLifeFocus, confirmLifeSearch, lifeResultsHtml } from '../src/features/life/lifeEvidenceView';

const sheet = vi.hoisted(() => ({ open: vi.fn(), close: vi.fn() }));
vi.mock('../src/features/shell/sheet', () => ({ openSheet: sheet.open, closeSheet: sheet.close }));
vi.mock('../src/features/life/lifeNotePreview', () => ({openLifeNotePreview: vi.fn()}));
vi.mock('../src/features/life/wishes', () => ({openWish: vi.fn()}));
vi.mock('../src/features/detail/entrySwipe', () => ({openEntryDetail: vi.fn()}));

const target = { question: '查陶艺 <课>', model: 'test-model', baseUrl: 'https://life.invalid/v1' };
function sample():LifeResult {
  const item = { ref:1, source:'diary' as const, kind:'日记', date:'2026-08-07',
    related:[], relation:'match' as const };
  return {
    plan:{ from:'2026-07-01', to:'2026-12-13', terms:['陶艺'], exclude:['<排除词>'], sources:['diary'] },
    rows:[{ ...item, id:413, title:'本机标题', detail:'本机原文', createdAt:1, updatedAt:2 }],
    model:{ summary:'日记 1 条', items:[{ ...item, excerpt:'陶艺 <线索>' }], omitted:0 },
    memoryOff:false,
  };
}

const controls = new Map<string, { onclick?: (event?:unknown) => void }>();
const mount = {
  innerHTML:'',
  querySelector(selector:string) {
    if (!controls.has(selector)) controls.set(selector, {});
    return controls.get(selector)!;
  },
};
beforeEach(() => {
  controls.clear();
  mount.innerHTML = '';
  vi.stubGlobal('document', {getElementById: () => mount});
  sheet.open.mockImplementation((opts:SheetOptions) => {
    sheet.close.mockImplementation(() => opts.onClose?.());
    opts.render(mount as unknown as HTMLElement);
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

it('确认抽屉显示接收方和可核对的问题与摘要，不暴露原件，转义检索词和模型线索', async () => {
  const response = confirmLifeSearch(sample(), new AbortController().signal, target);
  const html = mount.innerHTML;
  expect(html).toContain('test-model');
  expect(html).toContain('https://life.invalid/v1');
  expect(html).toContain('查陶艺 &lt;课&gt;');
  expect(html).toContain('陶艺 &lt;线索&gt;');
  expect(html).toContain('&lt;排除词&gt;');
  expect(html).not.toMatch(/本机标题|本机原文|<线索>|<排除词>|<课>/);
  mount.querySelector('[data-life-approve]').onclick!();
  await expect(response).resolves.toBe('analyze');
});

it('仅在本机查看无需同意分析，空结果不能授权发送', async () => {
  const empty = sample();
  empty.rows = [];
  empty.memoryOff = true;
  empty.plan.sources.push('memory');
  empty.model = { summary:'没有找到',items:[],omitted:0 };
  const response = confirmLifeSearch(empty, new AbortController().signal, target);
  expect(mount.innerHTML).toContain('没有找到');
  expect(mount.innerHTML).toContain('记忆');
  expect(mount.innerHTML).not.toContain('data-life-approve');
  mount.querySelector('[data-life-local]').onclick!();
  await expect(response).resolves.toBe('local');
  expect(lifeResultsHtml(empty, 1, false)).toBe('');
});

it('返回、请求中断或预先中断均取消授权，之后点击不能改变结果', async () => {
  const controller = new AbortController();
  const response = confirmLifeSearch(sample(), controller.signal, target);
  controller.abort();
  mount.querySelector('[data-life-approve]').onclick!();
  await expect(response).resolves.toBe(false);
  await expect(confirmLifeSearch(sample(), controller.signal, target)).resolves.toBe(false);
  const dismissed = confirmLifeSearch(sample(),new AbortController().signal,target);
  sheet.close();
  await expect(dismissed).resolves.toBe(false);
});

it('聊天中先显示范围，复核前不把本机原件放入页面，发送时不能展开', () => {
  const html = lifeResultsHtml(sample(), 7, true);
  expect(html).toContain('2026-07-01');
  expect(html).toContain('2026-12-13');
  expect(html).toContain('陶艺');
  expect(html).toContain('&lt;排除词&gt;');
  expect(html).not.toMatch(/本机标题|本机原文|<排除词>/);
  expect(html).toMatch(/<button[^>]*disabled/);
});

it('账单追问只显示关联范围，不能用账单日冒充体验日，也不能把原账标识放入预览', async () => {
  const linked = sample();
  linked.anchors = [9087112];
  linked.plan.sources = ['wish','ledger'];
  linked.plan.terms = [];
  delete linked.plan.exclude;
  linked.model.summary = '已完成体验 1 条，账单 1 笔';
  linked.model.items = [
    {ref:1,source:'wish',date:'',kind:'已完成体验',relation:'linked',excerpt:'陶艺',related:[2]},
    {ref:2,source:'ledger',date:'2026-08-07',kind:'支出',relation:'linked',excerpt:'课程',related:[1],amountFen:6800},
  ];
  linked.rows = linked.model.items.map(({excerpt,...item})=>({
    ...item, id:item.source==='ledger'?9087112:'local-wish-id', title:excerpt, detail:'', createdAt:1, updatedAt:2,
  }));
  const response = confirmLifeSearch(linked,new AbortController().signal,target);
  expect(mount.innerHTML).toContain('上轮账单');
  expect(mount.innerHTML).toContain('体验日期不详');
  expect(mount.innerHTML).toContain('已关联 [2]');
  expect(mount.innerHTML).toContain('¥68.00');
  expect(mount.innerHTML).not.toContain('9087112');
  expect(lifeResultsHtml(linked,3,false)).toContain('上轮账单');
  mount.querySelector('[data-life-local]').onclick!();
  await expect(response).resolves.toBe('local');
});

function choices() {
  const result = sample(), diary = result.rows[0];
  result.plan.sources = ['diary','memory','wish','ledger'];
  result.rows.push(
    {...diary,ref:2,id:'private-memory',source:'memory',title:'记忆内容',detail:'记忆原文'},
    {...diary,ref:3,id:27,source:'ledger',title:'原账备注',detail:'账单内容',amountFen:2000},
    {...diary,ref:4,id:'private-wish',source:'wish',kind:'已完成体验',title:'手作 <茶杯>',
      visitId:'private-visit',detail:'推荐人：小橙 · 青釉',date:'2026-11-08'},
  );
  return result;
}

it('追问时只供选择上轮日记或心愿，可凭日期、推荐人和副行区分同名体验', async () => {
  const result = choices();
  const pending = chooseLifeFocus(result,new AbortController().signal);
  expect(mount.innerHTML).toContain('本机标题');
  expect(mount.innerHTML).toContain('手作 &lt;茶杯&gt;');
  expect(mount.innerHTML).toContain('推荐人：小橙 · 青釉');
  expect(mount.innerHTML).toContain('2026-11-08');
  expect(mount.innerHTML).not.toMatch(/记忆内容|原账备注|private-|<茶杯>/);
  const pick = (ref:number) => mount.querySelector('[data-life-focus-list]').onclick!({
    target:{closest:()=>({dataset:{lifeFocus:String(ref)}})},
  });
  pick(2);
  pick(4);
  await expect(pending).resolves.toBe(result.rows[3]);
});

it('取消选择或没有候选时不默认挑一项，不合并全部结果', async () => {
  const controller = new AbortController();
  const pending = chooseLifeFocus(choices(),controller.signal);
  controller.abort();
  await expect(pending).resolves.toBe(false);
  const noOptions = choices();
  noOptions.rows = noOptions.rows.slice(1,3);
  await expect(chooseLifeFocus(noOptions,new AbortController().signal)).resolves.toBe(false);
});

it('选定单条记录的确认和结果都标明仅限直接关联，不显示本机标识', async () => {
  const result = choices();
  result.focus = {source:'wish',id:'private-wish',visitId:'private-visit'};
  const pending = confirmLifeSearch(result,new AbortController().signal,target);
  for (const html of [mount.innerHTML,lifeResultsHtml(result,1,false)]) {
    expect(html).toContain('直接关联');
    expect(html).not.toContain('private-');
  }
  mount.querySelector('[data-life-local]').onclick!();
  await pending;
});

it('普通聊天经核对的结果直接提示本机记录名，未确认和账单、记忆原文不在提示内',()=>{
  const data=choices();
  const unconfirmed=lifeResultsHtml(data,1,false);
  const confirmed=lifeResultsHtml(data,1,false,true);
  expect(unconfirmed).not.toContain('本机标题');
  expect(confirmed).toContain('本机标题');
  expect(confirmed).toContain('手作 &lt;茶杯&gt;');
  expect(confirmed).not.toMatch(/<茶杯>|原账备注|记忆原文|private-/);
});
