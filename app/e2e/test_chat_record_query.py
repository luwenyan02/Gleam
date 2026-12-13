"""开放式记录查询。虚构账单、打卡和日记，拦截所有模型请求。"""
import json
from datetime import datetime, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from test_life_ai import open_life, read_rows, configure

OUT = Path(__file__).parents[2]/'.tmp/tests/e2e/chat-record-query'
OUT.mkdir(parents=True,exist_ok=True)
FIRST='帮我分析一下我最近6个月的打球数据'
SECOND='在拾光APP中的记录啊'


def run(browser,width,theme):
    ctx=browser.new_context(viewport=dict(width=width,height=825),timezone_id='Asia/Shanghai',
                            color_scheme=theme,service_workers='block',reduced_motion='reduce')
    p=ctx.new_page()
    p.clock.set_fixed_time(datetime(2026,12,13,6,tzinfo=timezone.utc))
    p.set_default_timeout(6000)
    errors,calls=[],[]
    p.on('pageerror',lambda e:errors.append(str(e)))

    def intercept(route):
        data=route.request.post_data_json
        calls.append(data)
        payload=json.dumps(data,ensure_ascii=False)
        assert 'PRIVATE' not in payload
        if route.request.url.endswith('/responses'):
            assert '一起聊聊' in payload and '羽毛球' not in payload and '打球' not in payload
            reply='可以，聊点新鲜事。'
            events=[{'type':'response.output_text.delta','delta':reply},
                    {'type':'response.completed','response':{'status':'completed','output':[
                        {'type':'message','role':'assistant','content':[{'type':'output_text','text':reply}]}]}}]
            return route.fulfill(content_type='text/event-stream',body=''.join('data: '+json.dumps(e)+'\n\n' for e in events))
        assert route.request.url.endswith('/chat/completions')
        assert 'enable_search' not in payload and 'web_search' not in payload
        req=json.loads(data['messages'][-1]['content'])
        if data.get('tools'):
            assert [t['function']['name'] for t in data['tools']]==['query_records']
            assert 'queries' not in req
            question=req['question']
            if question==FIRST:
                assert req['window']=={'from':'2026-07-01','to':'2026-12-13'}
            if question==SECOND:
                assert req['context']==[FIRST]
            if '游泳' in question:
                assert req['previousPlan'][0]['from']=='2026-07-01'
            words=['游泳','泳池'] if '游泳' in question else ['打球','羽毛球','球馆']
            if '陶艺' in question:
                words=['陶艺']
            if '未命中' in question:
                words=['未命中项目']
            args={'from':'all' if '游泳' in question else '2026-07-01','to':'2026-12-13','terms':words}
            msg={'role':'assistant','content':None,'tool_calls':[{'id':'r','type':'function','function':{
                'name':'query_records','arguments':json.dumps(args,ensure_ascii=False)}}]}
        else:
            summary=req['queries'][0]['summary']
            assert summary['recordDays']==dict(ledger=1,habit=2,diary=1)
            assert summary['expenseFen']==3800 and 'rows' not in req['queries'][0]
            msg={'role':'assistant','content':'2 笔相关账单集中在 1 个记账日，打卡 2 天。'}
        route.fulfill(json={'choices':[{'message':msg}]})

    p.route('https://**/*',intercept)
    open_life(p)
    configure(p)
    p.evaluate("""theme=>new Promise(resolve=>{
      document.documentElement.dataset.theme=theme;
      const r=indexedDB.open('GleamDB');r.onsuccess=()=>{
        const db=r.result,tx=db.transaction(['entries','categories','habits','habitChecks','lifeNotes','settings'],'readwrite');
        const put=(name,x)=>tx.objectStore(name).put({createdAt:1,updatedAt:1,...x});
        for(const [key,value] of [['ai.baseUrl','https://dashscope.aliyuncs.com/compatible-mode/v1'],['ai.model','qwen4-max']])
          tx.objectStore('settings').put({key,value});
        const time=day=>+new Date(day+'T12:00:00');
        put('categories',{id:2231,name:'羽毛球',kind:'expense',icon:'',sortOrder:1});
        for(const [id,day,note,amount] of [[9101,'2026-07-01','PRIVATE',1600],[9102,'2026-07-01','打球 PRIVATE',2200],
          [9103,'2026-06-30','打球',9900],[9104,'2026-10-22','泳池',4500]]){
          put('entries',{id,amount,note,type:'expense',accountId:1,categoryId:id===9101?2231:1,
            deletedAt:0,reimburseStatus:'none',occurredAt:time(day)});
        }
        put('habits',{id:9101,name:'打球 PRIVATE_HABIT',sortOrder:1});
        for(const day of ['2026-07-01','2026-08-23']) put('habitChecks',{day,habitId:9101,checkAt:time(day)});
        for(const [id,day,body] of [[9101,'2026-08-05','去球馆 PRIVATE_DIARY'],[9102,'2026-12-13','打球'],[9103,'2026-08-04','陶艺 PRIVATE']])
          put('lifeNotes',{id,kind:'diary',body,deletedAt:0,aiExcluded:id===9102,occurredAt:time(day)});
        tx.oncomplete=()=>{db.close();resolve()};
      }
    })""",theme)
    before={name:read_rows(p,name) for name in ['entries','habits','habitChecks','lifeNotes']}
    p.locator('[data-life-chat]').click()

    def send(text):
        p.locator('#life-chat-input').fill(text)
        p.locator('[data-life-chat-send]').click()

    def done(n):
        expect(p.locator('.assistant .chat-message-text')).to_have_count(n)
        p.locator('[data-life-chat-stop]').wait_for(state='hidden')
        return p.locator('.assistant .chat-message-text').last

    def capture(label,selector):
        p.wait_for_timeout(350)
        target=p.locator(selector).last
        assert target.evaluate('e=>e.scrollWidth<=e.clientWidth+1')
        assert target.locator('button').evaluate_all("""els=>els.every(e=>{
          const r=e.getBoundingClientRect();return !r.width || (r.width>=43 && r.height>=43);
        })""")
        assert p.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
        p.screenshot(path=OUT/f'{width}-{label}.png',animations='disabled')

    sheet=p.locator('#sheet.open')
    preview=sheet.locator('[data-query-preview]')
    try:
        send(FIRST)
        expect(sheet).to_contain_text('拾光记录')
        expect(preview).to_contain_text('2026-07-01 至 2026-12-13')
        expect(preview).to_contain_text('38.00')
        expect(preview).to_contain_text('1 个记账日')
        expect(preview).to_contain_text('习惯打卡 2 天')
        expect(preview).to_contain_text('日记提及 1 天')
        expect(preview).not_to_contain_text('PRIVATE')
        assert len(calls)==1
        capture('preview','#sheet.open')
        preview.locator('.life-ledger-months summary').click()
        expect(preview.locator('.life-ledger-months')).to_contain_text('2026-09')
        expect(preview.locator('.life-ledger-months')).to_contain_text('打卡 1 天')
        capture('monthly','#sheet.open')
        preview.locator('.life-ledger-months summary').click()
        sheet.locator('[data-query-approve]').click()
        expect(done(1)).to_contain_text('打卡 2 天')
        capture('result','[data-query-results]')
        send(SECOND)
        expect(preview).to_contain_text('38.00')
        sheet.locator('[data-query-local]').click()
        expect(done(2)).to_contain_text('日记提及 1 天')
        send('那游泳呢？')
        expect(preview).to_contain_text('2026-07-01 至 2026-12-13')
        expect(preview).to_contain_text('45.00')
        expect(preview).not_to_contain_text('38.00')
        sheet.locator('[data-query-local]').click()
        expect(done(3)).to_contain_text('45.00')
        send('帮我看看今年的陶艺数据')
        expect(preview).to_contain_text('日记提及 1 天')
        expect(preview).to_contain_text('2026-01-01 至 2026-12-13')
        expect(sheet.locator('[data-query-mode="detail"]')).to_be_hidden()
        capture('diary','#sheet.open')
        sheet.locator('[data-query-local]').click()
        expect(done(4)).to_contain_text('日记提及 1 天')
        send('查拾光，最近6个月未命中项目')
        expect(done(5)).to_contain_text('没有找到')
        assert len(calls)==6
        send('换个话题，一起聊聊旅行')
        expect(done(6)).to_contain_text('新鲜事')
        assert len(calls)==7 and not errors,errors
        assert all(read_rows(p,k)==v for k,v in before.items())
        print('PASS 本机记录检索、换主题、只看本机、空状态和隐私',width,theme,flush=True)
    except Exception:
        p.screenshot(path=OUT/f'{width}-error.png')
        print('errors',errors,'requests',len(calls),p.locator('#life-chat-status').all_text_contents(),flush=True)
        raise
    finally:
        ctx.close()


if __name__=='__main__':
    with sync_playwright() as pw:
        browser=pw.chromium.launch()
        for width,theme in [(360,'light'),(390,'dark'),(430,'light'),(1280,'light')]:
            run(browser,width,theme)
        browser.close()
