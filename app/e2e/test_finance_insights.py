"""虚构账单和模拟千问。图表、变化与异常明细只在本机查看。"""
import json
import re
from datetime import datetime, timezone
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from agent_scope import choose_scope
from test_life_ai import configure, open_life, read_rows


OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/finance-insights'
FIRST = '查账，按月对比最近四个月的支出，有什么异常？'
FOLLOW = '去掉旅游还涨吗？'
LARGE = '查账，八月份的消费按分类对比'
PERIOD = {'from': '2026-09-01', 'to': '2026-12-13', 'types': ['expense'], 'groupBy': 'month', 'where': []}
EXCLUDE = {'field': 'any', 'op': 'excludes', 'values': ['旅游']}


def seed(page, theme):
    page.evaluate("""theme => new Promise((resolve, reject) => {
      document.documentElement.dataset.theme = theme;
      const r = indexedDB.open('GleamDB');
      r.onsuccess = () => {
        const db = r.result, tx = db.transaction(['settings','categories','entries'], 'readwrite');
        for (const [key,value] of [['ai.baseUrl','https://dashscope.aliyuncs.com/compatible-mode/v1'],['ai.model','qwen4-max']])
          tx.objectStore('settings').put({key,value});
        for (const [id,name] of [[9301,'工作简餐'],[9302,'旅游'],[9303,'自行车维修与零件更换']])
          tx.objectStore('categories').put({id,name,kind:'expense',icon:'',sortOrder:1,createdAt:1,updatedAt:1});
        const add = (id,month,day,categoryId,amount,note='PRIVATE') =>
          tx.objectStore('entries').put({id,note,amount,categoryId,type:'expense',accountId:1,deletedAt:0,
            reimburseStatus:'none',createdAt:id,updatedAt:id,occurredAt:+new Date(2026,month-1,day,12)});
        // 每月五笔简餐、一笔旅游。12 月仅统计到 13 日，不拿半个月与整月相比。
        for (const [m,meal,travel] of [[9,60000,20000],[10,64000,40000],[11,60000,210000],[12,26000,15000]]) {
          for (let d=1; d<=5; d++) add(9400+m*10+d,m,d,9301,meal);
          add(9400+m*10+6,m,10,9302,travel,m===11?'湖畔民宿 PRIVATE':'PRIVATE');
        }
        // 八月第一笔排在默认 300 条明细之外，仍能从分类点开原账。
        add(9600,8,1,9303,1234,'更换车铃 PRIVATE');
        for (let i=1; i<=300; i++) add(9600+i,8,2+i%28,9301,1000);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    })""", theme)


def run(browser, width, theme):
    ctx = browser.new_context(viewport=dict(width=width, height=844), timezone_id='Asia/Shanghai',
                              color_scheme=theme, service_workers='block', reduced_motion='reduce')
    page = ctx.new_page()
    page.clock.set_fixed_time(datetime(2026, 12, 13, 6, tzinfo=timezone.utc))
    page.set_default_timeout(6500)
    errors, calls = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))

    def intercept(route):
        assert route.request.url == 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
        data = route.request.post_data_json
        payload = json.dumps(data, ensure_ascii=False)
        assert not any(s in payload for s in ('PRIVATE', '工作简餐', '自行车维修', 'web_search', 'enable_search'))
        req = json.loads(data['messages'][-1]['content'])
        calls.append(req['question'])
        if data.get('tools'):
            assert [t['function']['name'] for t in data['tools']] == ['query_ledger']
            assert 'queries' not in req and 'summary' not in req
            plan = PERIOD
            if req['question'] == FOLLOW:
                assert req['context'] == [FIRST]
                assert all(req['previousPlan'][0][k] == v for k, v in PERIOD.items())
                plan = {'inherit': 1, 'andWhere': [EXCLUDE]}
            elif req['question'] == LARGE:
                plan = {**PERIOD, 'from': '2026-08-01', 'to': '2026-08-31', 'groupBy': 'category'}
            message = {'role': 'assistant', 'content': None, 'tool_calls': [{'id': 'q', 'type': 'function',
                       'function': {'name': 'query_ledger', 'arguments': json.dumps({'queries': [plan]})}}]}
        else:
            assert req['question'] == FOLLOW
            query, = req['queries']
            assert set(query) == {'plan', 'summary'}
            assert query['plan']['where'] == [EXCLUDE]
            assert query['summary']['expenseFen'] == 1050000
            assert query['summary']['comparison']['delta'] == -20000
            assert [(g['key'], g['expenseFen']) for g in query['summary']['groups']] == [
                ('2026-09', 300000), ('2026-10', 320000), ('2026-11', 300000), ('2026-12', 130000)]
            message = {'role': 'assistant', 'content': '去掉旅游后，十一月比十月少花了 200 元。'}
        route.fulfill(json={'choices': [{'message': message}]})

    def send(text):
        choose_scope(page, 'ledger')
        page.locator('#life-chat-input').fill(text)
        page.locator('[data-life-chat-send]').click()

    def done(n):
        expect(page.locator('.assistant .chat-message-text')).to_have_count(n)
        page.locator('[data-life-chat-stop]').wait_for(state='hidden')
        expect(page.locator('[data-finance]')).to_have_count(n)
        return page.locator('[data-finance]').last

    def capture(name, target):
        target.evaluate("e=>e.scrollIntoView({block:'start'})")
        page.wait_for_timeout(350)
        assert target.evaluate('e=>e.scrollWidth<=e.clientWidth+1'), name
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'), name
        tiny = target.locator('button,summary').evaluate_all("""els => els.filter(e => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && (r.width < 44 || r.height < 44);
        }).map(e => e.outerHTML)""")
        assert not tiny, tiny
        page.screenshot(path=OUT / f'{width}-{name}.png', animations='disabled')

    def open_bill(note):
        detail.locator('[data-finance-row]').click()
        expect(page.locator('#sp-entry-view')).to_contain_text(note)
        page.locator('#sp-entry-view [data-act="back"]').click()
        page.locator('#sp-entry-view').wait_for(state='detached')

    page.route('https://**/*', intercept)
    sheet = page.locator('#sheet.open')
    preview = sheet.locator('[data-query-preview]')
    detail = sheet.locator('[data-finance-detail]')
    try:
        open_life(page)
        configure(page)
        seed(page, theme)
        before = read_rows(page, 'entries')
        page.locator('[data-life-chat]').click()
        send(FIRST)
        expect(preview).to_contain_text('13,350.00')
        sheet.locator('[data-query-local]').click()
        chart = done(1)
        trend = chart.locator('[data-finance-bar=trend]')
        expect(trend).to_have_count(4)
        for i, value in enumerate(['3,200.00', '3,600.00', '5,100.00', '1,450.00']):
            expect(trend.nth(i)).to_contain_text(value)
        expect(trend.last).to_contain_text('至13日')
        expect(chart.locator('[data-finance-change]')).to_contain_text('增加 ¥1,500.00')
        expect(chart.locator('[data-finance-period=previous]')).to_contain_text('2026-10')
        expect(chart.locator('[data-finance-period=current]')).to_contain_text('2026-11')
        capture('trend', chart)
        trend.first.click()
        expect(detail.locator('[data-finance-row]')).to_have_count(6)
        expect(detail).to_contain_text('2026-09')
        expect(detail).not_to_contain_text('2026-10')
        sheet.locator('[data-finance-close]').click()
        chart.locator('[data-finance-period=current]').click()
        expect(detail.locator('[data-finance-row]')).to_have_count(6)
        expect(detail).to_contain_text('旅游')
        sheet.locator('[data-finance-close]').click()
        chart.locator('[data-finance-contribution]').filter(has_text='工作简餐').click()
        expect(detail).to_contain_text('2026-10')
        expect(detail).to_contain_text('2026-11')
        expect(detail).to_contain_text('3,200.00')
        expect(detail).to_contain_text('3,000.00')
        capture('comparison', detail)
        sheet.locator('[data-finance-close]').click()
        chart.locator('[data-finance-mode=breakdown]').click()
        bars = chart.locator('[data-finance-bar=breakdown]')
        expect(bars).to_have_count(2)
        expect(bars.filter(has_text='工作简餐')).to_contain_text('10,500.00')
        assert bars.first.evaluate("e=>getComputedStyle(e.querySelector('.finance-pair')).display==='flex'")
        capture('categories', chart)
        bars.filter(has_text='旅游').click()
        expect(detail.locator('[data-finance-row]')).to_have_count(4)
        expect(detail).to_contain_text('2,850.00')
        sheet.locator('[data-finance-close]').click()
        chart.locator('[data-finance-mode=trend]').click()
        expect(trend.first).to_be_visible()
        anomaly = chart.locator('[data-finance-anomaly]').filter(has_text='2,100.00')
        expect(anomaly).to_contain_text('中位数')
        capture('anomaly', anomaly)
        anomaly.click()
        expect(detail.locator('[data-finance-row]')).to_have_count(1)
        capture('detail', detail)
        open_bill('湖畔民宿 PRIVATE')
        assert calls == [FIRST]

        send(FOLLOW)
        expect(preview).to_contain_text('10,500.00')
        expect(preview).to_contain_text('旅游')
        expect(sheet.locator('[data-query-mode=summary]')).to_have_attribute('aria-pressed', 'true')
        assert calls == [FIRST, FOLLOW]
        sheet.locator('[data-query-approve]').click()
        filtered = done(2)
        expect(page.locator('.assistant .chat-message-text').last).to_contain_text('十一月比十月少花了 200 元')
        expect(filtered.locator('[data-finance-change]')).to_contain_text('减少 ¥200.00')
        expect(filtered.locator('[data-finance-bar=trend]').nth(2)).to_contain_text('3,000.00')
        expect(filtered.locator('[data-finance-bar=trend]').last).to_contain_text('1,300.00')
        expect(filtered.locator('[data-finance-anomaly]')).to_have_count(0)
        capture('excluded', filtered)
        assert calls == [FIRST, FOLLOW, FOLLOW]

        send(LARGE)
        expect(preview).to_contain_text('3,012.34')
        sheet.locator('[data-query-local]').click()
        large = done(3)
        large.locator('[data-finance-mode=trend]').click()
        expect(large.locator('[data-finance-bar=trend]').last).to_have_attribute('aria-label', re.compile('2026-08-29'))
        capture('daily', large)
        large.get_by_role('button', name='上一页').click()
        large.get_by_role('button', name='上一页').click()
        expect(large.locator('[data-finance-bar=trend]').first).to_have_attribute('aria-label', re.compile('2026-08-01'))
        large.locator('[data-finance-mode=breakdown]').click()
        large.locator('[data-finance-bar=breakdown]').filter(has_text='工作简餐').click()
        expect(detail.locator('[data-finance-row]')).to_have_count(30)
        detail.locator('[data-finance-more]').click()
        expect(detail.locator('[data-finance-row]')).to_have_count(60)
        sheet.locator('[data-finance-close]').click()
        large.locator('[data-finance-bar=breakdown]').filter(has_text='自行车维修').click()
        open_bill('更换车铃 PRIVATE')
        send(FIRST)
        sheet.locator('[data-query-close]').click()
        page.locator('[data-life-chat-stop]').wait_for(state='hidden')
        expect(page.locator('[data-chat-cancelled]')).to_contain_text('未发送本机查询结果')
        assert calls == [FIRST, FOLLOW, FOLLOW, LARGE, FIRST]
        assert read_rows(page, 'entries') == before
        drafts = json.dumps(read_rows(page, 'lifeDrafts'), ensure_ascii=False)
        assert not any(s in drafts for s in ('PRIVATE', '工作简餐', '自行车维修', '"insights"'))

        # 模拟另一页面在抽屉已打开时更正了第 301 笔。不得再打开旧依据。
        large.locator('[data-finance-mode=breakdown]').click()
        large.locator('[data-finance-bar=breakdown]').filter(has_text='自行车维修').click()
        expect(detail.locator('[data-finance-row]')).to_have_count(1)
        page.evaluate("""() => new Promise(resolve => {
          const r=indexedDB.open('GleamDB');
          r.onsuccess=()=>{
            const db=r.result,tx=db.transaction('entries','readwrite'),store=tx.objectStore('entries');
            const row=store.get(9600);
            row.onsuccess=()=>store.put({...row.result,amount:1235,updatedAt:9999});
            tx.oncomplete=()=>{db.close();resolve()};
          };
        })""")
        detail.locator('[data-finance-row]').click()
        expect(detail).to_contain_text('变化')
        expect(detail.locator('[data-finance-row]')).to_have_count(0)
        expect(page.locator('#sp-entry-view')).to_have_count(0)
        sheet.locator('[data-finance-close]').click()
        expect(page.locator('#sheet [data-finance-detail]')).to_have_count(0)
        assert calls == [FIRST, FOLLOW, FOLLOW, LARGE, FIRST]
        page.reload()
        page.locator('#fab').wait_for()
        page.locator('[data-page="page-life"]').click()
        page.locator('[data-life-chat]').click()
        expect(page.locator('.assistant .chat-message-text')).to_have_count(3)
        expect(page.locator('[data-finance]')).to_have_count(0)
        assert not errors, errors
        print('PASS 财务图表、对比、异常核对与本机隐私', width, theme, flush=True)
    except Exception:
        page.screenshot(path=OUT / f'{width}-error.png')
        print('errors', errors, 'calls', calls, page.locator('#life-chat-status').all_text_contents(), flush=True)
        raise
    finally:
        ctx.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for width, theme in [(360, 'light'), (390, 'dark'), (430, 'light'), (1280, 'light')]:
            run(browser, width, theme)
        browser.close()
