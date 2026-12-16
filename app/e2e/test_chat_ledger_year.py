"""年度消费原话、整段合计和逐月核对。仅虚构数据，拦截所有外部请求。"""
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from agent_scope import choose_scope
from test_life_ai import URL, configure, open_life
from test_chat_ledger_analysis import (
    MONTHS, NETS, assert_evidence, assert_read_only, assert_scope, close_evidence,
    evidence, idle, ledger_snapshot, ready, result, seed, summary,
)

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/chat-ledger-year'
QUESTION = '那你帮我分析下我这一年的消费情况吧。'


def capture(page, width, name, selector):
    page.wait_for_timeout(320)
    root = page.locator(selector)
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
    assert root.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
    assert root.locator('button:visible, summary:visible').evaluate_all('''items => items.every(item =>
        item.offsetWidth >= 44 && item.offsetHeight >= 44 && item.scrollWidth <= item.clientWidth + 1)''')
    page.screenshot(path=str(OUT / f'{name}-{width}.png'), animations='disabled')


def run(page, width):
    payloads, errors = [], []

    def intercept(route):
        req = route.request
        if urlsplit(req.url).netloc == urlsplit(URL).netloc:
            route.continue_()
        elif req.url == 'https://life-ai.invalid/v1/chat/completions' and req.method == 'POST':
            payloads.append(req.post_data_json)
            route.fulfill(json={'choices': [{'message': {'content': '这是模拟分析。'}}]})
        else:
            errors.append(req.method + ' ' + urlsplit(req.url).netloc)
            route.abort()

    page.route('**/*', intercept)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.clock.set_fixed_time(datetime(2026, 6, 30, 4, tzinfo=timezone.utc))
    open_life(page)
    configure(page)
    seed(page)
    # 自然年与过去 12 个月应区分，截止月以外的未来流水不得混入。
    page.evaluate('''async () => {
      window.__ledgerFixtureWrite = true;
      const db = await new Promise(resolve => {const r = indexedDB.open('GleamDB');r.onsuccess=()=>resolve(r.result);});
      const tx=db.transaction('entries','readwrite'), store=tx.objectStore('entries');
      for (const [id,year] of [[91901,2025],[91902,2026]]) store.put({id,type:'expense',amount:50000,
        categoryId:99102,accountId:99109,occurredAt:new Date(year,6,1).getTime(),reimburseStatus:'none',
        deletedAt:0,createdAt:1,updatedAt:1,note:'RAW_LEDGER_NOTE_MUST_STAY_LOCAL'});
      await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error)});
      db.close();window.__ledgerFixtureWrite=false;
    }''')
    snapshot = ledger_snapshot(page)
    if width == 390:
        page.evaluate("document.documentElement.style.setProperty('--seed-type', '1.3')")
    page.locator('[data-life-chat]').click()
    choose_scope(page, 'report')
    page.locator('#life-chat-input').fill(QUESTION)
    page.locator('[data-life-chat-send]').click()
    page.locator('#sheet.open [data-ledger-preview], .life-chat-bubble.assistant').first.wait_for()
    assert not payloads, '年度问题没有先打开本机预览，已落入普通聊天'
    assert_scope(page, '2026-06', 'year')
    expect(page.locator('[data-ledger-preview]')).to_contain_text('1,730.00')
    capture(page, width, 'year', '#sheet.open')
    details = page.locator('[data-ledger-preview] details')
    details.locator('summary').click()
    for month in MONTHS:
        assert month in details.inner_text()
    details.locator('summary').click()
    assert not payloads

    page.locator('[data-ledger-analysis="rollingYear"]').click()
    assert_scope(page, '2026-06', 'rollingYear')
    expect(page.locator('[data-ledger-preview]')).to_contain_text('2,230.00')
    page.locator('[data-ledger-period="accounting"]').click()
    assert_scope(page, '2026-06', 'month', 'accounting')
    page.locator('[data-ledger-period="calendar"]').click()
    page.locator('[data-ledger-analysis="year"]').click()
    page.locator('[data-ledger-prev]').click()
    assert_scope(page, '2026-05', 'year')
    expect(page.locator('[data-ledger-preview]')).to_contain_text('1,290.00')
    page.locator('[data-ledger-next]').click()
    ready(page, 'year')
    page.locator('[data-ledger-cancel]').click()
    idle(page)
    assert not payloads
    page.locator('[data-life-chat-retry]').click()
    assert_scope(page, '2026-06', 'year')
    page.locator('[data-ledger-approve]').click()
    idle(page)
    assert len(payloads) == 1 and not payloads[0].get('tools')
    data = summary(payloads[0])
    assert data['scope']['analysis'] == 'year' and 'income' not in data
    assert data['totals']['expenseFen'] == sum(NETS)
    assert [m['scope']['month'] for m in data['analysis']['periods']] == MONTHS
    card = result(page)
    expect(card.locator('[data-month="total"]:not([data-category-index])')).to_contain_text('1,730.00')
    capture(page, width, 'result', '[data-ledger-result]')
    evidence(page, 'total')
    food = {str(91001 + m * 100) for m in range(1, 7)} | {'91505', '91604'}
    fares = {str(91002 + m * 100) for m in range(1, 7)}
    assert_evidence(page, food | fares, '1,730.00')
    close_evidence(page)
    evidence(page, 'total', category=0)
    assert_evidence(page, food, '1,430.00')
    close_evidence(page)
    card.locator('[data-ledger-months] summary').click()
    evidence(page, '2026-06')
    assert_evidence(page, {'91601','91602','91604'}, '440.00')
    close_evidence(page)
    assert len(payloads) == 1

    page.locator('[data-chat-regenerate]').click()
    assert_scope(page, '2026-06', 'year')
    page.locator('[data-ledger-analysis="rollingYear"]').click()
    page.locator('[data-ledger-income]').check()
    assert_scope(page, '2026-06', 'rollingYear', income=True)
    page.locator('[data-ledger-approve]').click()
    idle(page)
    assert len(payloads) == 2
    full = summary(payloads[-1])
    assert full['scope']['analysis'] == 'rollingYear'
    assert full['totals']['expenseFen'] == 223000 and full['income']['incomeFen'] == 480000
    assert len(full['analysis']['periods']) == 12
    evidence(page, 'total', kind='income')
    assert_evidence(page, {str(91003 + m * 100) for m in range(1, 7)}, '4,800.00')
    close_evidence(page)
    assert len(payloads) == 2 and not errors, errors
    assert_read_only(page, snapshot)


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            for width in (360, 390, 400, 430, 1280):
                context = browser.new_context(viewport={'width': width, 'height': 890}, timezone_id='Asia/Shanghai',
                    color_scheme='dark' if width == 390 else 'light', service_workers='block',
                    has_touch=width < 500, device_scale_factor=3 if width == 400 else 1)
                try:
                    page = context.new_page()
                    page.set_default_timeout(10000)
                    run(page, width)
                    print('PASS annual ledger review', width, flush=True)
                finally:
                    context.close()
        finally:
            browser.close()
