"""千问分步分析，所有请求在浏览器拦截。"""
import json
from datetime import datetime,timezone
from pathlib import Path
from playwright.sync_api import sync_playwright,expect
from agent_scope import choose_scope
from test_life_ai import open_life,configure
from test_chat_ledger_analysis import seed,ledger_snapshot,assert_read_only,ready,result,idle,NETS

OUT=Path(__file__).parents[2]/'.tmp/tests/e2e/ledger-agent'
OUT.mkdir(parents=True,exist_ok=True)
BASE='https://dashscope.aliyuncs.com/compatible-mode/v1'
QUESTION='帮我分析一下我最近4个月的财务情况。'

def run(browser,width):
    ctx=browser.new_context(viewport={'width':width,'height':870},timezone_id='Asia/Shanghai',
                            service_workers='block',color_scheme='dark' if width==400 else 'light')
    page=ctx.new_page()
    page.set_default_timeout(7500)
    page.clock.set_fixed_time(datetime(2026,6,13,4,tzinfo=timezone.utc))
    errors,calls=[],[]
    page.on('pageerror',lambda e:errors.append(str(e)))
    def intercept(route):
        if route.request.url!=BASE+'/chat/completions':
            errors.append(route.request.url.split('?')[0])
            return route.abort()
        calls.append(route.request.post_data_json)
        n=len(calls)
        if n<4:
            tool,args=[('ledger_months',{}),('ledger_compare',{'from':'2026-04','to':'2026-05'}),('ledger_categories',{'month':'2026-05'})][n-1]
            message={'role':'assistant','content':None,'tool_calls':[{'id':'call_'+str(n),'type':'function',
                'function':{'name':tool,'arguments':json.dumps(args)}}]}
        else:
            message={'role':'assistant','content':'5 月比 4 月多花 90 元。6 月仅统计到 13 日，单独看。'}
        route.fulfill(json={'choices':[{'message':message}]})
    page.route('https://**/*',intercept)
    open_life(page)
    configure(page)
    page.evaluate("""base => new Promise(resolve=>{
        const r=indexedDB.open('GleamDB');r.onsuccess=()=>{
          const db=r.result,tx=db.transaction('settings','readwrite');
          for (const [key,value] of [['ai.baseUrl',base],['ai.model','qwen4-max']]) tx.objectStore('settings').put({key,value});
          tx.oncomplete=()=>{db.close();resolve()};
        };
    })""",BASE)
    seed(page)
    before=ledger_snapshot(page)
    page.locator('[data-life-chat]').click()
    choose_scope(page, 'report')
    page.locator('#life-chat-input').fill(QUESTION)
    page.locator('[data-life-chat-send]').click()
    ready(page)
    expect(page.locator('[data-agent-info]')).to_contain_text('分步')
    expect(page.locator('[data-window-size]')).to_have_text('近 4 个月')
    expect(page.locator('[data-ledger-scope-help]')).to_contain_text('2026-06-13')
    expect(page.locator('[data-ledger-preview]')).to_contain_text('1,380.00')
    for length in (2,12,4):
        page.locator('[data-window-size]').click()
        page.locator('.picker-item[data-value="'+str(length)+'"]').click()
        page.locator('.picker-mask').wait_for(state='detached')
        ready(page)
        expect(page.locator('[data-window-size]')).to_have_text('近 '+str(length)+' 个月')
    page.locator('[data-window-full]').check()
    ready(page)
    expect(page.locator('[data-ledger-month]')).to_contain_text('2026 年 05 月')
    expect(page.locator('[data-ledger-preview]')).to_contain_text('1,140.00')
    page.locator('[data-window-full]').uncheck()
    ready(page)
    assert not calls
    page.wait_for_timeout(350)
    assert page.locator('#sheet .sheet-scroll').evaluate('el=>el.scrollWidth<=el.clientWidth+1')
    page.locator('#sheet .sheet-scroll').evaluate('el=>el.scrollTop=0')
    page.screenshot(path=OUT/f'{width}-preview.png')
    page.locator('[data-ledger-approve]').click()
    idle(page)
    expect(result(page)).to_contain_text('1,380.00')
    expect(result(page)).to_contain_text('逐月核对 · 4 个月')
    expect(page.locator('.assistant .chat-message-text').last).to_contain_text('90 元')
    expect(page.locator('.life-ledger-change')).to_have_count(0)
    expect(result(page).locator('[data-ledger-steps]')).to_contain_text('核对逐月变化')
    expect(result(page).locator('[data-ledger-steps]')).to_contain_text('比较两个完整月')
    expect(result(page).locator('[data-ledger-steps]')).to_contain_text('查看支出分类')
    assert len(calls)==4
    assert all(not r.get('enable_search') and r['model']=='qwen4-max' for r in calls)
    assert not any(key in json.dumps(calls) for key in ['RAW_LEDGER_NOTE','RAW_ACCOUNT_NAME','web_search','2026-02','ledgerAnalysis','merchantId'])
    assert [i['expenseFen'] for i in json.loads(calls[1]['messages'][-1]['content'])]==NETS[2:]
    assert json.loads(calls[2]['messages'][-1]['content'])['expenseChangeFen']==9000
    assert json.loads(calls[3]['messages'][-1]['content'])['month']=='2026-05'
    result(page).locator('[data-ledger-steps] summary').click()
    page.wait_for_timeout(300)
    page.screenshot(path=OUT/f'{width}-steps.png')
    result(page).locator('[data-ledger-months] summary').click()
    expect(result(page)).to_contain_text('2026-03')
    page.wait_for_timeout(320)
    page.screenshot(path=OUT/f'{width}-result.png')
    assert_read_only(page,before)
    assert not errors,errors
    ctx.close()
    print('PASS Qwen read-only agent',width,flush=True)

if __name__=='__main__':
    with sync_playwright() as pw:
        browser=pw.chromium.launch()
        for width in [360,390,400,430,1280]:
            run(browser,width)
        browser.close()
