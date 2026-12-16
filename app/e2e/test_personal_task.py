"""端到端验证任务、服务、连续追问。仅虚构资料，阻断实际外发。"""
import json
from agent_scope import choose_scope
from datetime import datetime, timezone
from urllib.parse import urlsplit
from playwright.sync_api import expect, sync_playwright
from test_life_browse import seed, WISH, DIARY
from test_life_ai import open_life, URL, OUT

SERVICES = ['https://first.invalid/mcp', 'https://second.invalid/mcp']
TOOL = {'name':'times', 'description':'查询时段', 'inputSchema':{'type':'object','properties':{'title':{'type':'string'}},'required':['title']}}
def run(browser, width):
    ctx = browser.new_context(viewport={'width':width, 'height':862}, timezone_id='Asia/Shanghai',
                              service_workers='block', reduced_motion='reduce', has_touch=width < 500, is_mobile=width < 500)
    p = ctx.new_page()
    p.set_default_timeout(11000)
    p.clock.set_fixed_time(datetime(2026, 12, 14, 6, tzinfo=timezone.utc))
    calls, model, errors = [], [], []
    p.on('pageerror',lambda e:errors.append(str(e)))
    def tool(name,args,idx):
        return {'type':'function','id':f'run-{idx}','function':{'name':name,'arguments':json.dumps(args, ensure_ascii=False)}}
    def fake(route):
        req=route.request
        if urlsplit(req.url)[:2]==urlsplit(URL)[:2] and req.method=='GET':return route.continue_()
        headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*'}
        if req.method=='OPTIONS':return route.fulfill(status=204,headers=headers)
        data=req.post_data_json
        if req.url in SERVICES:
            assert 'authorization' not in req.headers and 'PRIVATE_' not in req.post_data
            method=data['method']
            if method=='initialize':
                answer={'protocolVersion':data['params']['protocolVersion'],'capabilities':{'tools':{}},'serverInfo':{'name':'fake','version':'1'}}
            elif method=='notifications/initialized':return route.fulfill(status=202,headers=headers)
            elif method=='tools/list':answer={'tools':[TOOL]}
            else:
                assert method=='tools/call'
                calls.append((req.url,data['params']['arguments']))
                answer={'content':[{'type':'text','text':'周日下午' if req.url==SERVICES[0] else '周日上午'}]}
            return route.fulfill(headers=headers,json={'jsonrpc':'2.0','id':data['id'],'result':answer})
        if 'dashscope.aliyuncs.com' not in req.url:
            errors.append('unexpected request');return route.abort()
        assert 'PRIVATE_' not in req.post_data and 'first.invalid' not in req.post_data and 'enable_search' not in data
        model.append(data)
        index=len(model)
        if index==1:
            assert '演示服务1' not in req.post_data and '选时间' not in str(data.get('tools'))
            reply={'tool_calls':[tool('discover',{'mode':'plan','kind':'skill'},0)]}
        elif index==2:
            reply={'tool_calls':[tool('use_skill',{'index':1},1)]}
        elif index==3:
            reply={'tool_calls':[tool('query_life',{'from':'all','to':'2026-12-14','terms':[],'sources':['wish'],'mode':'browse'},2)]}
        elif index==4:
            assert WISH in json.dumps(data,ensure_ascii=False)
            reply={'tool_calls':[tool('mcp_1',{'title':WISH},3),tool('mcp_2',{'title':WISH},4)]}
        elif index==5:
            assert all(t in json.dumps(data,ensure_ascii=False) for t in ['周日下午','周日上午'])
            reply={'content':'两个时段不同，可以选周日上午。'}
        elif index==6:
            reply={'tool_calls':[tool('discover',{'mode':'show','service':'演示服务2'},9)]}
        elif index==7:
            assert all(item['function']['name']!='query_habits' for item in data['tools'])
            reply={'tool_calls':[tool('open_records',{},11)]}
        elif index==8:
            assert any(item['function']['name']=='query_habits' for item in data['tools'])
            reply={'tool_calls':[tool('query_habits',{'from':'2026-11-01','to':'2026-11-30','terms':[]},5)]}
        elif index==9:
            assert '拓印研习' not in json.dumps(data,ensure_ascii=False)
            reply={'tool_calls':[tool('recall_previous',{'sources':['ledger'],'item':1},10)]}
        elif index==10:
            assert '拓印研习' in json.dumps(data,ensure_ascii=False)
            assert all(t['function']['name']!='query_habits' for t in data['tools'])
            ledger=next(t['function'] for t in data['tools'] if t['function']['name']=='query_ledger')
            assert 'subject' in ledger['parameters']['properties']['queries']['items']['required']
            reply={'tool_calls':[tool('query_ledger',{'queries':[{'from':'2026-11-01','to':'2026-11-30','types':['expense'],'subject':'拓印研习','where':[]}]},6)]}
        elif index==11:
            reply={'tool_calls':[tool('prepare_action',{'kind':'create','title':'试学拓印'},7)]}
        else:
            errors.append('unexpected model turn');return route.abort()
        route.fulfill(headers=headers,json={'choices':[{'message':reply,'finish_reason':'tool_calls' if 'tool_calls' in reply else 'stop'}]})
    ctx.route('**/*',fake)
    chat=p.locator('#sp-life-chat')
    bottom=p.locator('#sheet.open')
    def approve(fragment):
        expect(bottom).to_contain_text(fragment, timeout=9000)
        bottom.locator('[data-task-yes]').click()
    def send(text):
        chat.locator('#life-chat-input').fill(text)
        chat.locator('[data-life-chat-send]').click()
    def capture(name):
        p.wait_for_timeout(330)
        assert p.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
        p.screenshot(path=OUT/f'personal-{name}-{width}.png',animations='disabled')
    try:
        open_life(p)
        seed(p,True,'dark' if width==390 else 'light',2)
        p.evaluate('''async ([urls,tool])=>{
          const db=await new Promise(r=>{const q=indexedDB.open('GleamDB');q.onsuccess=()=>r(q.result)});
          const tx=db.transaction(['settings','habits','habitChecks'],'readwrite');
          const stamp={createdAt:1,updatedAt:1};
          tx.objectStore('habits').put({id:99,name:'拓印研习',sortOrder:0,...stamp});
          tx.objectStore('habitChecks').put({id:99,habitId:99,day:'2026-11-28',checkAt:1,...stamp});
          const services=urls.map((url,i)=>({id:crypto.randomUUID(),name:'演示服务'+(i+1),auth:'none',enabled:true,verified:true,
            url,tools:[{...tool,enabled:true}]}));
          const skills=[{id:crypto.randomUUID(),name:'选时间',description:'查询空闲',instructions:'先核对两个来源',enabled:true,version:1,
            bindings:services.map(s=>({serviceId:s.id,toolName:tool.name})),history:[]}];
          tx.objectStore('settings').put({key:'life.extensions',value:{services,skills},updatedAt:1});
          await new Promise(r=>tx.oncomplete=r);db.close();
        }''',[SERVICES,TOOL])
        p.locator('[data-life-chat]').click()
        capture('welcome')
        send('帮我结合心愿选时间，查查两个来源有哪些时段？')
        approve('把这些能力交给模型选择')
        approve('本次使用')
        approve('仅本次读取')
        expect(bottom).to_contain_text('同意并继续')
        assert not calls and len(model)==3
        approve('同意并继续')
        expect(bottom).to_contain_text(SERVICES[0])
        capture('scope')
        for url in SERVICES:
            approve(url)
            approve('交给模型')
        expect(chat).to_contain_text('两个时段不同')
        assert calls==[(url,{'title':WISH}) for url in SERVICES]
        chat.locator('[data-task-receipt] summary').click()
        expect(chat.locator('[data-task-receipt]')).to_contain_text('演示服务2')
        capture('receipt')
        choose_scope(p,'life')
        send('日记列表')
        expect(chat).to_contain_text(DIARY)
        choose_scope(p,'life')
        send('刚才第一条心愿花了多少钱？')
        expect(chat.locator('.assistant').last).to_contain_text('52.99')
        assert len(model)==5
        send('演示服务2能做什么？')
        expect(chat.locator('.assistant').last).to_contain_text('查询时段')
        chat.locator('[data-chat-task]').click()
        bottom.locator('[data-task-general]').click()
        send('那帮我查询演示服务2的开放时段')
        expect(bottom).to_contain_text('开始任务')
        expect(bottom).not_to_contain_text('帮我结合心愿选时间')
        bottom.locator('[data-task-no]').click()
        expect(chat).to_contain_text('已取消')
        assert len(model)==6
        send('上个月我坚持打卡的习惯有哪些？')
        approve('仅本次读取')
        expect(bottom).to_contain_text('习惯打卡')
        bottom.locator('[data-task-no]').click()
        expect(chat).to_contain_text('没有发送这组数据')
        assert len(model)==8 and not errors,errors
        send('刚才第一项花了多少钱？')
        expect(bottom).to_contain_text('拓印研习')
        approve('引用一次')
        expect(bottom).to_contain_text('拓印研习')
        approve('仅本次读取')
        expect(bottom).to_contain_text('同意并继续')
        bottom.locator('[data-task-no]').click()
        expect(chat.locator('.assistant').last).to_contain_text('没有发送这组数据')
        choose_scope(p,'life')
        send('之前第一项花了多少钱？')
        expect(bottom).to_contain_text('哪组结果')
        capture('groups')
        bottom.locator('.task-option').filter(has_text='心愿').last.click()
        expect(chat.locator('.assistant').last).to_contain_text('52.99')
        chat.locator('[data-chat-task]').click()
        bottom.locator('[data-task-general]').click()
        send('新建一个试学拓印的心愿')
        approve('开始任务')
        expect(chat.locator('.assistant').last).to_contain_text('核对代办')
        chat.locator('[data-task-plan]').last.click()
        expect(bottom.locator('[data-action-title]')).to_have_value('试学拓印')
        assert len(model)==11 and not errors,errors
        print('PASS 综合任务、同名跨服务、隔轮追问、拒绝外发',width,flush=True)
    except Exception:
        print(errors,chat.locator('#life-chat-status').all_text_contents(),bottom.all_inner_texts()[0:1].__str__()[:250],flush=True)
        capture('error')
        raise
    finally:ctx.close()

if __name__=='__main__':
    OUT.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch()
        for width in (360,390,430,1280):run(browser,width)
        browser.close()
