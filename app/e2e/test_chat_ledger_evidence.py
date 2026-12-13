"""仅使用本地虚构数据，拦截所有模型请求。覆盖原结果复核、误命中、待核实和明细授权。"""
import json
from datetime import datetime, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from test_life_ai import open_life, read_rows, configure

OUT=Path(__file__).parents[2]/'.tmp/tests/e2e/chat-ledger-evidence'
OUT.mkdir(parents=True,exist_ok=True)
FIRST='理发记录呢。'
FOLLOW='分析下这些数据里面，有不是理发的数据吧？'


def run(browser,width,theme):
    ctx=browser.new_context(viewport=dict(width=width,height=825),timezone_id='Asia/Shanghai',
                            color_scheme=theme,service_workers='block',reduced_motion='reduce')
    p=ctx.new_page()
    p.clock.set_fixed_time(datetime(2026,11,30,8,tzinfo=timezone.utc))
    p.set_default_timeout(6500)
    errors,calls=[],[]
    p.on('pageerror',lambda e:errors.append(str(e)))

    def intercept(route):
        data=route.request.post_data_json
        calls.append(data)
        payload=json.dumps(data,ensure_ascii=False)
        assert 'PRIVATE' not in payload and '18800001234' not in payload
        if route.request.url.endswith('/responses'):
            assert '虾馆' not in payload and '理发' not in payload and '误匹配' not in payload
            reply='明白，我们换个话题。'
            events=[{'type':'response.output_text.delta','delta':reply},
                    {'type':'response.completed','response':{'status':'completed','output':[
                        {'type':'message','role':'assistant','content':[{'type':'output_text','text':reply}]}]}}]
            return route.fulfill(content_type='text/event-stream',body=''.join('data: '+json.dumps(e)+'\n\n' for e in events))
        assert route.request.url.endswith('/chat/completions')
        assert 'enable_search' not in payload and 'web_search' not in payload
        content=json.loads(data['messages'][-1]['content'])
        if data.get('tools'):
            assert '虾馆' not in payload
            plan={'from':'all','to':content['today'],'types':['expense'],
                  'where':[{'field':'any','op':'contains','values':['理发','美发','沙龙']}]}
            message={'role':'assistant','content':None,'tool_calls':[{'id':'x','type':'function','function':{
                'name':'query_ledger','arguments':json.dumps({'queries':[plan]},ensure_ascii=False)}}]}
        elif 'groups' in content:
            assert 'amountFen' not in payload and len(content['groups'])==3
            assert FIRST in content['context']
            results=[]
            for g in content['groups']:
                note=g.get('snippet','')
                decision={'key':g['key'],'verdict':'keep'}
                if '虾馆' in note:
                    assert g['count']==2 and g['term']=='沙龙' and g['category']=='餐饮'
                    decision.update(verdict='exclude',reason='餐饮店名跨词命中，疑似餐费')
                if '待定' in note:
                    decision.update(verdict='unsure',reason='只有名称，用途不明')
                results.append(decision)
            message={'role':'assistant','content':json.dumps({'items':list(reversed(results))})}
        elif 'rows' in content['queries'][0]:
            assert len(content['queries'][0]['rows'])==143
            assert '虾馆' in payload
            message={'role':'assistant','content':'明细中有两笔疑似餐费。'}
        else:
            assert '虾馆' not in payload
            message={'role':'assistant','content':'共 143 笔候选。'}
        route.fulfill(json={'choices':[{'message':message}]})

    p.route('https://**/*',intercept)
    open_life(p)
    configure(p)
    p.evaluate("""theme=>new Promise(resolve=>{
      document.documentElement.dataset.theme=theme;
      const r=indexedDB.open('GleamDB');r.onsuccess=()=>{
        const db=r.result,tx=db.transaction(['entries','categories','settings'],'readwrite');
        for(const [key,value] of [['ai.baseUrl','https://dashscope.aliyuncs.com/compatible-mode/v1'],['ai.model','qwen4-max']])
          tx.objectStore('settings').put({key,value});
        for(const [id,name] of [[903,'美发服务'],[904,'餐饮']])
          tx.objectStore('categories').put({id,name,kind:'expense',icon:'',sortOrder:1,createdAt:2,updatedAt:2});
        for(let i=1;i<=143;i++){
          const note=i<141?'PRIVATE_UNMATCHED':i===141?'沙龙待定 18800001234':'小长沙龙虾馆；收付款人：PRIVATE_PERSON';
          tx.objectStore('entries').put({id:9100+i,amount:i===142?5500:i===143?7900:1800,note,type:'expense',
            accountId:1,categoryId:i<141?903:904,deletedAt:0,reimburseStatus:'none',createdAt:i,updatedAt:i,
            occurredAt:new Date(2026,10,20-i,12).getTime()});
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

    def capture(label,selector):
        p.wait_for_timeout(330)
        assert p.locator(selector).last.evaluate('e=>e.scrollWidth<=e.clientWidth+1')
        assert p.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
        p.screenshot(path=OUT/f'{width}-{label}.png')

    sheet=p.locator('#sheet.open')
    try:
        send(FIRST)
        expect(sheet.locator('[data-query-mode="summary"]')).to_have_attribute('aria-pressed','true')
        expect(sheet.locator('[data-query-preview]')).not_to_contain_text('虾馆')
        sheet.locator('[data-query-approve]').click()
        expect(done(1)).to_contain_text('143 笔')
        assert len(calls)==2
        send(FOLLOW)
        expect(sheet.locator('[data-query-mode="audit"]')).to_have_attribute('aria-pressed','true')
        expect(sheet).to_contain_text('3 组')
        expect(sheet).to_contain_text('143')
        assert len(calls)==2
        capture('audit','#sheet.open .sheet-scroll')
        sheet.locator('[data-query-preview] .life-ledger-year-preview > details > summary').click()
        expect(sheet.locator('[data-query-clues]')).to_contain_text('小长沙龙虾馆')
        expect(sheet.locator('[data-query-clues]')).to_contain_text('命中「沙龙」')
        expect(sheet.locator('[data-query-clues]')).to_contain_text('2 条')
        capture('preview','#sheet.open .sheet-scroll')
        expect(sheet).not_to_contain_text('PRIVATE')
        expect(sheet).not_to_contain_text('amountFen')
        sheet.locator('[data-query-approve]').click()
        expect(done(2)).to_contain_text('141 笔')
        expect(done(2)).to_contain_text('2,538.00')
        assert len(calls)==3
        audit=p.locator('[data-query-audit]')
        expect(audit.locator('[data-decision="exclude"] [data-query-hit]')).to_have_count(2)
        expect(audit.locator('[data-decision="unsure"] [data-query-hit]')).to_have_count(1)
        expect(audit).to_contain_text('餐饮店名跨词命中')
        expect(audit).to_contain_text('55.00')
        expect(audit).to_contain_text('79.00')
        capture('result','[data-query-audit]')
        audit.locator('[data-decision="exclude"] [data-query-hit]').last.click()
        expect(p.locator('#sp-entry-view')).to_contain_text('小长沙龙虾馆')
        p.locator('#sp-entry-view [data-act="back"]').click()
        p.locator('#sp-entry-view').wait_for(state='detached')
        audit.locator('[data-decision="keep"] summary').click()
        audit.locator('[data-more-query]').click()
        expect(audit.locator('[data-decision="keep"] [data-query-hit]')).to_have_count(10)
        send('列一下这些记录的日期和商家')
        expect(sheet.locator('[data-query-mode="detail"]')).to_have_attribute('aria-pressed','true')
        assert len(calls)==3
        sheet.locator('[data-query-mode="summary"]').click()
        expect(sheet).not_to_contain_text('虾馆')
        sheet.locator('[data-query-mode="detail"]').click()
        capture('detail','#sheet.open .sheet-scroll')
        sheet.locator('[data-query-approve]').click()
        expect(done(3)).to_contain_text('疑似餐费')
        assert len(calls)==4
        expect(p.locator('[data-query-results]').last).to_contain_text('本轮已授权逐笔分析')
        p.locator('#life-chat-input').fill('未发送草稿 PRIVATE')
        p.locator('[data-audit-previous]').last.click()
        expect(sheet.locator('[data-query-mode="audit"]')).to_have_attribute('aria-pressed','true')
        sheet.locator('[data-query-close]').click()
        p.locator('[data-life-chat-stop]').wait_for(state='hidden')
        expect(p.locator('#life-chat-input')).to_have_value('未发送草稿 PRIVATE')
        assert len(calls)==4
        send('换个话题，聊聊运动')
        expect(done(4)).to_contain_text('换个话题')
        assert len(calls)==5 and read_rows(p,'entries')==before
        assert not errors,errors
        print('PASS 智能复核与明细授权',width,theme,flush=True)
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
