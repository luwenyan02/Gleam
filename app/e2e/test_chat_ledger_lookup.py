"""仅用虚构账单。在断网状态下用原句查找、核对和追问，再检查普通续聊请求。"""
import json
from datetime import datetime, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from test_life_ai import open_life, read_rows, configure

OUT = Path(__file__).parents[2]/'.tmp/tests/e2e/chat-ledger-lookup'
OUT.mkdir(parents=True,exist_ok=True)
QUESTION = '帮我查一下我12月份有没有交暖气费的记录'


def run(browser,width,theme):
    ctx=browser.new_context(viewport=dict(width=width,height=825),timezone_id='Asia/Shanghai',
                            color_scheme=theme,service_workers='block',reduced_motion='reduce')
    p=ctx.new_page()
    p.clock.set_fixed_time(datetime(2026,12,13,6,tzinfo=timezone.utc))
    p.set_default_timeout(5500)
    errors, payloads=[], []
    p.on('pageerror',lambda error:errors.append(str(error)))

    def intercept(route):
        payloads.append(route.request.post_data_json)
        assert route.request.url.endswith('/responses')
        reply='聊一聊旅行吧。'
        events=[{'type':'response.output_text.delta','delta':reply},
                {'type':'response.completed','response':{'status':'completed','output':[
                    {'type':'message','role':'assistant','content':[{'type':'output_text','text':reply}]}]}}]
        route.fulfill(content_type='text/event-stream',body=''.join('data: '+json.dumps(event)+'\n\n' for event in events))

    p.route('https://**/*',intercept)
    open_life(p)
    configure(p)
    p.evaluate("""theme=>new Promise(resolve=>{
      document.documentElement.dataset.theme=theme;
      const r=indexedDB.open('GleamDB');r.onsuccess=()=>{
        const db=r.result,tx=db.transaction(['entries','merchants','settings'],'readwrite');
        for(const [key,value] of [['ai.baseUrl','https://dashscope.aliyuncs.com/compatible-mode/v1'],['ai.model','qwen4-max']])
          tx.objectStore('settings').put({key,value});
        tx.objectStore('merchants').put({id:8909,name:'演示热力公司',useCount:1,createdAt:1,updatedAt:1});
        for(const [id,m,amount,note] of [[8801,12,160000,'北区采暖费 · 私有备注'],[8802,11,35000,'供暖费'],
          [8803,12,9700,'维护服务'],[8804,12,12500,'暖气费'],[8805,11,2200,'水费']]){
          tx.objectStore('entries').put({id,amount,note,merchantId:id===8803?8909:undefined,type:'expense',
            accountId:1,categoryId:1,deletedAt:id===8804?1:0,reimburseStatus:'none',createdAt:id,updatedAt:id,
            occurredAt:new Date(2026,m-1,6,12).getTime()});
        }
        tx.oncomplete=()=>{db.close();resolve()};
      }
    })""",theme)
    before=read_rows(p,'entries')
    p.locator('[data-life-chat]').click()
    ctx.set_offline(True)

    def send(text,n):
        p.locator('#life-chat-input').fill(text)
        p.locator('[data-life-chat-send]').click()
        expect(p.locator('.assistant .chat-message-text')).to_have_count(n)
        p.locator('[data-life-chat-stop]').wait_for(state='hidden')
        return p.locator('.assistant .chat-message-text').last

    try:
        first=send(QUESTION,1)
        for text in ['1 笔','1,600.00','可能相关','2026-12-01','2026-12-13']:
            expect(first).to_contain_text(text)
        expect(p.locator('[data-local-hit]')).to_have_count(2)
        assert not payloads
        p.wait_for_timeout(350)
        p.screenshot(path=OUT/f'{width}-question.png')
        assert p.locator('[data-local-results]').evaluate('e=>e.scrollWidth<=e.clientWidth+1')
        p.locator('[data-local-hit]').first.click()
        expect(p.locator('#sp-entry-view')).to_contain_text('私有备注')
        p.locator('#sp-entry-view [data-act="back"]').click()
        p.locator('#sp-entry-view').wait_for(state='detached')
        expect(send('那11月呢？',2)).to_contain_text('350.00')
        expect(send('那水费呢？',3)).to_contain_text('22.00')
        expect(send('那物业费呢？',4)).to_contain_text('未找到')
        assert not payloads
        assert read_rows(p,'entries')==before
        drafts=[r for r in read_rows(p,'lifeDrafts') if r['key'].startswith('chat:') and r.get('messages')]
        assert drafts and all(m.get('localLedger') and m.get('ledgerAnalysis') for m in drafts[0]['messages'])
        serialized=json.dumps(drafts,ensure_ascii=False)
        assert '私有备注' not in serialized and '演示热力公司' not in serialized
        # 刷新前补一笔，旧对话只保留当时的文本。重新回答必须重读账本。
        p.evaluate('''()=>new Promise(resolve=>{
          const r=indexedDB.open('GleamDB');r.onsuccess=()=>{
            const db=r.result,tx=db.transaction('entries','readwrite');
            tx.objectStore('entries').put({id:8899,type:'expense',amount:8700,note:'物业管理费',
              occurredAt:new Date(2026,10,18,10).getTime(),createdAt:9,updatedAt:9,deletedAt:0,reimburseStatus:'none'});
            tx.oncomplete=()=>{db.close();resolve()};
          }
        })''')
        ctx.set_offline(False)
        p.reload()
        p.locator('[data-page="page-life"]').click()
        p.locator('[data-life-chat]').click()
        p.locator('[data-chat-regenerate]').click()
        expect(p.locator('[data-local-results]')).to_have_count(1)
        expect(p.locator('.assistant .chat-message-text').last).to_contain_text('87.00')
        assert not payloads
        expect(send('聊一聊旅行吧',5)).to_contain_text('旅行')
        assert len(payloads)==1
        request=json.dumps(payloads,ensure_ascii=False)
        assert not any(t in request for t in ['1,600.00','暖气','私有备注','热力公司','物业费','350.00','87.00','2026-12-01'])
        assert not errors,errors
        print('PASS 本机查账、追问、回查原账、刷新重查、普通续聊隔离', width,flush=True)
    except Exception:
        p.screenshot(path=OUT/f'{width}-fail.png')
        print(errors, p.locator('#life-chat-status').all_text_contents(),len(payloads),flush=True)
        raise
    finally:
        ctx.close()


if __name__=='__main__':
    with sync_playwright() as pw:
        browser=pw.chromium.launch()
        for width,theme in [(360,'light'),(390,'dark'),(430,'light'),(1280,'light')]:
            run(browser,width,theme)
        browser.close()
