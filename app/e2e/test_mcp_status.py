"""MCP 接入状态查询与旧版未完成消息重试。仅写入隔离浏览器中的虚构配置。"""
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from test_chat_resume import wait_for_draft
from test_life_ai import URL, open_life
from test_life_browse import seed

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/mcp-status'
QUESTION = '帮我看看我添加了mcp服务吗？'
MODEL = 'deepseek-v4.1-flash-1017'


def setup(page, legacy):
    open_life(page)
    seed(page, True, 'dark' if page.viewport_size['width']==390 else 'light', 2)
    page.evaluate("""async ([model,legacy,question]) => {
      const db = await new Promise(done => { const q = indexedDB.open('GleamDB'); q.onsuccess = () => done(q.result); });
      const tx = db.transaction(['settings','lifeDrafts'],'readwrite');
      const tools = ['潮时','潮位','潮差','水温','流向','流速','港口'].map((label,i) => ({
        name:'tide_' + i, description:'查询' + label, enabled:true, inputSchema:{type:'object',properties:{}}
      }));
      const service = {id:crypto.randomUUID(),name:'潮汐站',url:'https://tide.invalid/mcp',auth:'none',enabled:true,verified:true,tools};
      tx.objectStore('settings').put({key:'ai.model',value:model,updatedAt:Date.now()});
      tx.objectStore('settings').put({key:'life.extensions',value:{services:[service],skills:[]},updatedAt:Date.now()});
      // 旧版输入原句后，授权框尚未确认时刷新，实际保存的未完成草稿。
      if (legacy) {
        const now = Date.now();
        tx.objectStore('lifeDrafts').put({
          key:'chat:new',title:'',body:'',occurredAt:now,existingPhotoRefs:[],photos:[],aiExcluded:false,
          messages:[{role:'user',content:question,unanswered:true}],
          chatUpdatedAt:now,chatOrder:now,chatTitle:question,chatNoteId:0
        });
      }
      await new Promise(done => tx.oncomplete = done);
      db.close();
    }""", [MODEL, legacy, QUESTION])
    if legacy:
        page.reload()
        page.locator('#fab').wait_for()
        page.locator('[data-page="page-life"]').click()
    page.locator('[data-life-chat]').click()


def run(browser, width, legacy):
    mobile = width < 500
    ctx = browser.new_context(viewport={'width': width, 'height': 862}, is_mobile=mobile, has_touch=mobile,
                              reduced_motion='reduce', service_workers='block')
    page = ctx.new_page()
    page.set_default_timeout(8000)
    errors, outgoing, model, native = [], [], [], []
    page.on('pageerror', lambda error: errors.append(str(error)))

    def intercept(route):
        req = route.request
        if urlsplit(req.url)[:2] == urlsplit(URL)[:2] and req.method == 'GET':
            return route.continue_()
        if req.url=='https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions':
            headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*'}
            if req.method=='OPTIONS':return route.fulfill(status=204,headers=headers)
            assert req.method=='POST' and 'tide.invalid' not in req.post_data
            assert 'PRIVATE_' not in req.post_data
            # 模拟只接受文本的接口。首次原生请求明确拒绝 tools，后续必须复用检测结果。
            if 'tools' in req.post_data_json:
                assert not native and not model and '潮汐站' not in req.post_data
                native.append([tool['function']['name'] for tool in req.post_data_json['tools']])
                assert 'query_ledger' in native[0] and 'discover' not in native[0]
                return route.fulfill(status=400,headers=headers,json={'error':{'code':'unsupported_parameter','param':'tools'}})
            assert 'discover' in req.post_data
            model.append(req.post_data_json)
            if len(model)<=2: assert '潮汐站' not in req.post_data
            call={'name':'discover','args':{'mode':'show','kind':'service'}}
            return route.fulfill(headers=headers,json={'choices':[{'finish_reason':'stop','message':{'content':json.dumps(call)}}]})
        outgoing.append(req.method)
        route.abort()

    ctx.route('**/*', intercept)
    chat = page.locator('#sp-life-chat')
    sheet = page.locator('#sheet.open')
    retry = chat.locator('[data-life-chat-retry]')
    answers = chat.locator('.assistant .chat-message-text')

    def send():
        chat.locator('#life-chat-input').fill(QUESTION)
        chat.locator('[data-life-chat-send]').click()

    def check(label, count, previous=0):
        page.wait_for_selector('#sp-life-chat .assistant .chat-message-text, #sheet.open')
        expect(sheet).to_have_count(0)
        # 重新回答前后可能同文，先等这次替换落盘，避免在上一条答复上断言。
        saved = wait_for_draft(page, lambda d: len(d['messages']) == 2 * count
                               and d['messages'][-1].get('repliedAt', 0) > previous)
        assert saved['messages'][-2]['content'] == QUESTION
        assert not saved['messages'][-2].get('unanswered')
        expect(answers).to_have_count(count)
        expect(answers.last).to_contain_text('潮汐站')
        expect(answers.last).to_contain_text(re.compile(r'已(?:经)?(?:添加|接入|配置|连接)'))
        expect(answers.last).to_contain_text('7')
        expect(answers.last).not_to_contain_text('tide.invalid')
        expect(chat.locator('.life-chat-failed')).to_have_count(0)
        expect(retry).to_have_count(0)
        expect(chat.locator('[data-chat-regenerate]')).to_be_enabled()
        expect(sheet).to_have_count(0)
        assert not outgoing and not errors, (outgoing, errors)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
        assert chat.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
        page.screenshot(path=OUT / f'{label}-{width}.png', animations='disabled')
        return saved['messages'][-1]['repliedAt']

    try:
        setup(page, legacy)
        expect(chat.locator('[data-agent-dest]')).to_contain_text(MODEL)
        expect(chat.locator('[data-agent-dest]')).to_contain_text('阿里百炼')
        if legacy:
            expect(chat.locator('.user .chat-message-text')).to_have_text(QUESTION)
            expect(chat.locator('.life-chat-failed')).to_contain_text('未完成')
            retry.click()
            check('retry', 1)
        else:
            send()
            previous = check('status', 1)
            chat.locator('[data-chat-regenerate]').click()
            check('regenerate', 1, previous)
            chat.locator('[data-chat-task]').click()
            sheet.locator('[data-task-general]').click()
            expect(chat.locator('[data-task-mode]')).to_be_visible()
            expect(sheet).to_have_count(0)
            send()
            sheet.locator('[data-task-yes]').click()
            check('manual', 2)
        assert len(native)==1 and len(model)==(1 if legacy else 3)
        ctx.set_offline(True)
        chat.locator('[data-chat-task]').click()
        sheet.locator('[data-task-more] > summary').click()
        sheet.locator('[data-agent-catalog]').click()
        sheet.locator('[data-catalog-kind]').select_option('service')
        expect(sheet.locator('[data-local-catalog]')).to_contain_text('潮汐站')
        sheet.locator('[data-catalog-kind]').select_option('tool')
        expect(sheet.locator('[data-local-catalog]')).to_contain_text('查询潮时')
        sheet.locator('[data-task-close]').click()
        assert len(model)==(1 if legacy else 3) and not outgoing and not errors
        print('PASS MCP 本机状态', '旧草稿重试' if legacy else '普通、重新回答和手动任务', width, flush=True)
    finally:
        ctx.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for width in (360, 390, 430, 1280):
            for legacy in (False, True):
                run(browser, width, legacy)
        browser.close()
