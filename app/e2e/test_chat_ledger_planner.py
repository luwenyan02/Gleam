"""模拟百炼两阶段对话。任何真实联网、原始账单外发、取消后分析都应使测试失败。"""
import json
from datetime import datetime, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from test_life_ai import open_life, read_rows, configure

OUT = Path(__file__).parents[2]/'.tmp/tests/e2e/chat-ledger-planner'
OUT.mkdir(parents=True,exist_ok=True)
FIRST='在帮我看看有没有理发的记录'
SECOND='在拾光的记账数据中找找看'


def run(browser,width,theme):
    ctx=browser.new_context(viewport=dict(width=width,height=825),timezone_id='Asia/Shanghai',
                            color_scheme=theme,service_workers='block',reduced_motion='reduce')
    p=ctx.new_page()
    p.clock.set_fixed_time(datetime(2026,12,13,6,tzinfo=timezone.utc))
    p.set_default_timeout(5500)
    errors, payloads=[], []
    p.on('pageerror',lambda error:errors.append(str(error)))

    def intercept(route):
        data=route.request.post_data_json
        payloads.append(data)
        assert 'PRIVATE' not in json.dumps(data,ensure_ascii=False)
        if route.request.url.endswith('/responses'):
            assert '理发' not in json.dumps(data,ensure_ascii=False)
            reply='聊一聊旅行吧。'
            events=[{'type':'response.output_text.delta','delta':reply},
                    {'type':'response.completed','response':{'status':'completed','output':[
                        {'type':'message','role':'assistant','content':[{'type':'output_text','text':reply}]}]}}]
            route.fulfill(content_type='text/event-stream',body=''.join('data: '+json.dumps(e)+'\n\n' for e in events))
            return
        assert route.request.url.endswith('/chat/completions') and 'enable_search' not in data
        user=json.loads(data['messages'][-1]['content'])
        if data.get('tools'):
            assert data['tools'][0]['function']['name']=='query_ledger'
            assert 'summary' not in user and 'queries' not in user
            if user['question']==SECOND:
                assert user['context']==[FIRST]
                assert user['previousPlan'][0]['where'][0]['values'][0]=='理发'
            plan={'from':'all','to':user['today'],'types':['expense'],'groupBy':'month',
                  'where':[{'field':'any','op':'contains','values':['理发','剪头发','剪发','美发']}]}
            plans=[plan]
            if '穿线' in user['question']:
                plan['where']=[{'field':'note','op':'contains','values':['穿线']},
                               {'field':'note','op':'excludes','values':['代付']}]
                plan['minFen']=5001
                plans=[{**plan,'from':f'2026-{m}-01','to':f'2026-{m}-30'} for m in ['09','11']]
            if '找不到' in user['question']:
                plan['where'][0]['values']=['未命中虚构条件']
            message={'role':'assistant','content':None,'tool_calls':[{'id':'batch','type':'function','function':{
              'name':'query_ledger','arguments':json.dumps({'queries':plans},ensure_ascii=False)}}]}
        else:
            assert user['queries'][0]['summary']['expenseFen']==11000
            message={'role':'assistant','content':'共 2 笔，合计 110 元，平均间隔 30 天。'}
        route.fulfill(json={'choices':[{'message':message}]})

    p.route('https://**/*',intercept)
    open_life(p)
    configure(p)
    p.evaluate("""theme=>new Promise(resolve=>{
      document.documentElement.dataset.theme=theme;
      const r=indexedDB.open('GleamDB');r.onsuccess=()=>{
        const db=r.result,tx=db.transaction(['entries','merchants','settings'],'readwrite');
        for(const [key,value] of [['ai.baseUrl','https://dashscope.aliyuncs.com/compatible-mode/v1'],['ai.model','qwen4-max']])
          tx.objectStore('settings').put({key,value});
        tx.objectStore('merchants').put({id:8909,name:'青木美发 PRIVATE',useCount:1,createdAt:1,updatedAt:1});
        for(const [id,m,amount,note] of [[8801,11,5000,'剪头发 PRIVATE'],[8802,12,6000,'造型'],
          [8803,9,7200,'穿线'],[8804,11,9000,'穿线 代付'],[8805,11,8300,'穿线'],[8806,11,5000,'穿线']]){
          tx.objectStore('entries').put({id,amount,note,merchantId:id===8802?8909:undefined,type:'expense',
            accountId:1,categoryId:1,deletedAt:0,reimburseStatus:'none',createdAt:id,updatedAt:id,
            occurredAt:new Date(2026,m-1,6,12).getTime()});
        }
        tx.oncomplete=()=>{db.close();resolve()};
      }
    })""",theme)
    before=read_rows(p,'entries')
    p.locator('[data-life-chat]').click()

    def send(text):
        p.locator('#life-chat-input').fill(text)
        p.locator('[data-life-chat-send]').click()

    def done(n):
        expect(p.locator('.assistant .chat-message-text')).to_have_count(n)
        p.locator('[data-life-chat-stop]').wait_for(state='hidden')
        return p.locator('.assistant .chat-message-text').last

    try:
        send(FIRST)
        preview=p.locator('#sheet.open [data-query-preview]')
        expect(preview).to_contain_text('110.00')
        expect(preview).to_contain_text('剪头发')
        assert len(payloads)==1
        p.wait_for_timeout(330)
        p.screenshot(path=OUT/f'{width}-preview.png')
        assert preview.evaluate('e=>e.scrollWidth<=e.clientWidth+1')
        assert p.locator('[data-query-local]').bounding_box()['height']>=44
        preview.locator('.life-ledger-months summary').click()
        expect(preview.locator('.life-ledger-months')).to_contain_text('2026-11')
        preview.locator('.life-ledger-months summary').click()
        preview.locator('.life-ledger-year-preview > details summary').click()
        expect(preview.locator('.life-ledger-year-preview > details p')).to_contain_text('11000')
        expect(preview).not_to_contain_text('PRIVATE')
        assert preview.evaluate('e=>e.scrollWidth<=e.clientWidth+1')
        p.locator('[data-query-local]').click()
        expect(done(1)).to_contain_text('110.00')
        assert len(payloads)==1
        expect(p.locator('[data-query-hit]')).to_have_count(2)
        expect(p.locator('[data-query-hit]').first).to_contain_text('青木美发')
        expect(p.locator('[data-query-hit]').last).to_contain_text('剪头发')
        p.locator('[data-query-hit]').last.click()
        expect(p.locator('#sp-entry-view')).to_contain_text('剪头发 PRIVATE')
        p.locator('#sp-entry-view [data-act="back"]').click()
        p.locator('#sp-entry-view').wait_for(state='detached')
        send(SECOND)
        expect(preview).to_contain_text('110.00')
        assert len(payloads)==2
        p.locator('[data-query-approve]').click()
        expect(done(2)).to_contain_text('30 天')
        assert len(payloads)==3
        p.wait_for_timeout(330)
        p.screenshot(path=OUT/f'{width}-results.png')
        send('查账：对比9月和11月的球拍穿线，超过50元的，去掉代付')
        expect(preview).to_contain_text('72.00')
        expect(preview).to_contain_text('83.00')
        assert len(payloads)==4
        p.locator('[data-query-local]').click()
        expect(done(3)).not_to_contain_text('90.00')
        send('查账：找不到的项目')
        expect(done(4)).to_contain_text('没有找到')
        assert len(payloads)==5
        drafts=[r for r in read_rows(p,'lifeDrafts') if r['key'].startswith('chat:') and r.get('messages')]
        assert all(m.get('plannedLedger') and m.get('ledgerAnalysis') for m in drafts[0]['messages'])
        assert 'PRIVATE' not in json.dumps(drafts,ensure_ascii=False)
        p.reload()
        p.locator('#fab').wait_for()
        p.locator('[data-page="page-life"]').click()
        p.locator('[data-life-chat]').click()
        expect(p.locator('[data-query-hit]')).to_have_count(0)
        send('换个话题，聊聊旅行吧。')
        expect(done(5)).to_contain_text('聊一聊')
        assert len(payloads)==6
        send(FIRST)
        p.locator('#sheet.open [data-query-close]').click()
        p.locator('[data-life-chat-stop]').wait_for(state='hidden')
        assert len(payloads)==7
        assert read_rows(p,'entries')==before and not errors, errors
        print('智能查账通过',width,theme)
    except Exception:
        p.screenshot(path=OUT/f'{width}-error.png')
        print('errors',errors,'requests',len(payloads))
        raise
    finally:
        ctx.close()


if __name__=='__main__':
    with sync_playwright() as pw:
        browser=pw.chromium.launch()
        for width,theme in [(360,'light'),(390,'dark'),(430,'light'),(1280,'light')]:
            run(browser,width,theme)
        browser.close()
