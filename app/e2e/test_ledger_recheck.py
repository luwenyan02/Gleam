"""虚构账本，绕开真实模型。试算、原件核对和追问不发网络请求。"""
import json
from datetime import datetime, timezone
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from agent_scope import choose_scope
from test_life_ai import configure, open_life, read_rows

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/ledger-recheck'
QUESTION = '查账，最近三个完整月的木工支出按月汇总'
PLAN = {'from': '2026-09-01', 'to': '2026-11-30', 'types': ['expense'], 'groupBy': 'month',
        'where': [{'field': 'any', 'op': 'contains', 'values': ['木工']}]}


def seed(page, theme):
    page.evaluate("""theme => new Promise((resolve, reject) => {
      document.documentElement.dataset.theme=theme;
      const r=indexedDB.open('GleamDB');
      r.onsuccess=()=>{
        const db=r.result,tx=db.transaction(['entries','merchants','settings','categories'],'readwrite');
        for (const [key,value] of [['ai.baseUrl','https://dashscope.aliyuncs.com/compatible-mode/v1'],['ai.model','qwen4-max']])
          tx.objectStore('settings').put({key,value});
        tx.objectStore('categories').put({id:7300,name:'木工',kind:'expense',icon:'',sortOrder:1,createdAt:1,updatedAt:1});
        tx.objectStore('merchants').put({id:7200,name:'木工路咖啡 PRIVATE',createdAt:1,updatedAt:1});
        const put=(id,m,d,amount,extra={})=>tx.objectStore('entries').put({
          id,amount,type:'expense',occurredAt:+new Date(2026,m-1,d,12),accountId:1,deletedAt:0,
          categoryId:7300,reimburseStatus:'none',createdAt:id,updatedAt:id,...extra});
        put(7001,9,6,9001,{note:'报名 PRIVATE'});
        put(7002,10,18,12000);
        put(7003,10,19,2000,{refundFlag:true,refundOfEntryId:7002,categoryId:undefined});
        put(7004,11,15,9000);
        put(7005,11,20,16800,{note:'代付工具费 PRIVATE'});
        put(7006,11,27,6000,{merchantId:7200,categoryId:undefined});
        tx.oncomplete=()=>{db.close();resolve()};
        tx.onabort=()=>reject(tx.error);
      };
    })""", theme)


def run(browser, width, theme):
    ctx = browser.new_context(viewport=dict(width=width, height=844), color_scheme=theme,
                              timezone_id='Asia/Shanghai', service_workers='block', reduced_motion='reduce')
    p = ctx.new_page()
    p.set_default_timeout(9000)
    p.clock.set_fixed_time(datetime(2026, 12, 13, 7, tzinfo=timezone.utc))
    errors, calls = [], []
    p.on('pageerror', lambda e: errors.append(str(e)))

    def intercept(route):
        data = route.request.post_data_json
        assert 'PRIVATE' not in json.dumps(data)
        calls.append(data.get('tools', [{}])[0].get('function', {}).get('name'))
        envelope = {'id': 'p1', 'type': 'function', 'function': {
            'name': 'query_ledger', 'arguments': json.dumps({'queries': [PLAN]})}}
        route.fulfill(json={'choices': [{'message': {'role': 'assistant', 'content': None, 'tool_calls': [envelope]}}]})

    def send(question, scope='trial'):
        choose_scope(p, scope)
        p.locator('#life-chat-input').fill(question)
        p.locator('[data-life-chat-send]').click()

    def capture(name, target):
        target.evaluate("e=>e.scrollIntoView({block:'start'})")
        p.wait_for_timeout(360)
        assert p.evaluate('document.documentElement.scrollWidth <= innerWidth+1')
        assert target.evaluate('e=>e.scrollWidth <= e.clientWidth+1')
        tiny = target.locator('button').evaluate_all("""buttons=>buttons.filter(e=>{
          const b=e.getBoundingClientRect();return b.width>0&&(b.width<43||b.height<43);
        }).map(e=>e.outerHTML)""")
        assert not tiny, tiny
        p.screenshot(path=OUT / f'{width}-{name}.png', animations='disabled')

    p.route('https://**/*', intercept)
    try:
        open_life(p)
        configure(p)
        seed(p, theme)
        initial = read_rows(p, 'entries')
        p.locator('[data-life-chat]').click()
        send(QUESTION, 'ledger')
        sheet = p.locator('#sheet.open')
        expect(sheet.locator('[data-query-preview]')).to_contain_text('508.01')
        sheet.locator('[data-query-local]').click()
        p.locator('[data-trial-start]').click()
        card = p.locator('[data-query-results]').last
        summary = card.locator('[data-trial-summary]')
        rows = card.locator('[data-trial-list]')
        expect(summary).to_contain_text('2 条需核实')
        rows.locator('[data-trial-tab="unsure"]').click()
        expect(rows.locator('.trial-line')).to_have_count(2)
        expect(rows).to_contain_text('仅商家命中')
        expect(rows).to_contain_text('疑似代付')
        capture('candidates', rows)
        rows.locator('[data-trial-toggle="0"]').click()
        expect(summary).to_contain_text('448.01')
        rows.locator('[data-trial-toggle="1"]').click()
        expect(summary).to_contain_text('280.01')
        rows.locator('[data-trial-tab="all"]').click()
        rows.locator('[data-trial-toggle="4"]').click()
        expect(summary).to_contain_text('180.01')
        expect(rows.locator('.trial-line.removed')).to_have_count(4)
        bars = card.locator('[data-finance-bar=trend]')
        expect(bars).to_have_count(2)
        expect(bars.first).to_contain_text('90.01')
        capture('chart', card)
        bars.first.click()
        expect(sheet.locator('[data-finance-detail]')).to_contain_text('90.01')
        sheet.locator('[data-finance-row]').click()
        expect(p.locator('#sp-entry-view')).to_contain_text('报名 PRIVATE')
        p.locator('#sp-entry-view [data-act=back]').click()
        p.locator('#sp-entry-view').wait_for(state='detached')
        rows.locator('[data-trial-tab="removed"]').click()
        rows.locator('[data-trial-toggle="3"]').click()
        expect(summary).to_contain_text('280.01')
        expect(rows.locator('.trial-line.removed')).to_have_count(2)
        rows.locator('[data-trial-reset]').click()
        expect(summary).to_contain_text('508.01')
        send('这些里面有没有算错的？')
        expect(p.locator('.assistant .chat-message-text')).to_have_count(2)
        expect(summary).to_contain_text('核对 6 条')
        send('第5笔不算')
        expect(p.locator('.assistant .chat-message-text')).to_have_count(3)
        expect(summary).to_contain_text('408.01')
        send('恢复第4笔')
        expect(p.locator('.assistant .chat-message-text')).to_have_count(4)
        expect(summary).to_contain_text('508.01')
        expect(p.locator('.assistant .chat-message-text').last).not_to_contain_text('PRIVATE')
        rows.locator('[data-trial-origin="1"]').click()
        expect(p.locator('#sp-entry-view')).to_contain_text('代付工具费')
        p.locator('#sp-entry-view [data-act=back]').click()
        p.locator('#sp-entry-view').wait_for(state='detached')
        send('这笔不算')
        expect(p.locator('.assistant .chat-message-text')).to_have_count(5)
        expect(summary).to_contain_text('340.01')
        assert initial == read_rows(p, 'entries')
        assert 'PRIVATE' not in json.dumps(read_rows(p, 'lifeDrafts'), ensure_ascii=False)
        p.evaluate("""()=>new Promise(resolve=>{
          const r=indexedDB.open('GleamDB');
          r.onsuccess=()=>{
            const db=r.result,tx=db.transaction('entries','readwrite');tx.objectStore('entries').delete(7002);
            tx.oncomplete=()=>{db.close();resolve()};
          };
        })""")
        rows.locator('[data-trial-toggle="1"]').click()
        expect(card.locator('[data-trial-error]')).to_contain_text('变化')
        assert calls == ['query_ledger'], calls
        assert not errors, errors
        print('PASS 原清单与关联退款、逐项试算、追问及原单更正保护', width, theme, flush=True)
    except Exception:
        p.screenshot(path=OUT / f'{width}-error.png')
        print('errors', errors, 'calls', calls, p.locator('#life-chat-status').all_text_contents(), flush=True)
        raise
    finally:
        ctx.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        b = pw.chromium.launch()
        for size, color in [(360, 'light'), (390, 'dark'), (430, 'light'), (1280, 'light')]:
            run(b, size, color)
        b.close()
