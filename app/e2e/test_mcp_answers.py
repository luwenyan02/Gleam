"""本机能力说明、跨服务查询与仅重试总结。虚构数据，所有模型及 MCP 请求均由本机拦截。"""
import json
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from test_chat_resume import wait_for_draft
from test_life_ai import URL, open_life
from test_life_browse import seed

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/mcp-answers'
MODEL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
MCP = 'https://tide.invalid/mcp'
TOOL = {
    'name': 'tide_times', 'description': '查询港口潮汐',
    'inputSchema': {'type': 'object', 'properties': {'港口': {'type': 'string'}}, 'required': ['港口']},
}
RESULT = {'港口': '纸船港', '潮汐': [{'时刻': '14:12', '潮位': '1.82 米'}, {'时刻': '20:18', '潮位': '0.32 米'}]}
QUESTION = '帮我用潮汐站查询纸船港的潮汐'
FINAL = '纸船港 14:12 的潮位高于 20:18。'


def run(browser, width):
    dark = width == 390
    stop_summary = width == 430
    ctx = browser.new_context(viewport={'width': width, 'height': 862}, color_scheme='dark' if dark else 'light',
                              has_touch=width < 500, is_mobile=width < 500, reduced_motion='reduce', service_workers='block')
    page = ctx.new_page()
    page.set_default_timeout(8000)
    errors, outgoing, methods, model = [], [], [], []
    held, discovery = [], []
    page.on('pageerror', lambda e: errors.append(str(e)))

    def intercept(route):
        req = route.request
        if urlsplit(req.url)[:2] == urlsplit(URL)[:2] and req.method == 'GET':
            return route.continue_()
        outgoing.append(req.method)
        headers = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=headers)
        if req.url not in (MCP, MODEL) or req.method != 'POST':
            errors.append('非预期外部请求')
            return route.abort()
        body = req.post_data_json
        assert 'PRIVATE_' not in req.post_data
        if req.url == MCP:
            assert 'authorization' not in req.headers
            method = body['method']
            methods.append(method)
            if method == 'initialize':
                result = {'protocolVersion': body['params']['protocolVersion'], 'capabilities': {'tools': {}},
                          'serverInfo': {'name': 'demo', 'version': '1'}}
            elif method == 'notifications/initialized':
                return route.fulfill(status=202, headers=headers)
            elif method == 'tools/list':
                result = {'tools': [TOOL]}
            else:
                assert method == 'tools/call' and body['params']['name'] == TOOL['name']
                assert body['params']['arguments'] == {'港口': '纸船港'}
                result = {'structuredContent': RESULT}
            return route.fulfill(headers=headers, json={'jsonrpc': '2.0', 'id': body['id'], 'result': result})

        if len(discovery)<(1 if offline else 2):
            assert not methods and not model and 'tide.invalid' not in req.post_data
            assert 'tide_times' not in req.post_data
            discovery.append(body)
            mode='show' if not offline and len(discovery)==1 else 'plan'
            args={'mode':mode,'service':'潮汐站'}
            call={'id':'catalog-1','type':'function','function':{'name':'discover','arguments':json.dumps(args)}}
            return route.fulfill(headers=headers,json={'choices':[{'message':{'tool_calls':[call]},'finish_reason':'tool_calls'}]})
        model.append(body)
        assert 'tide.invalid' not in req.post_data
        if len(model) == 1:
            tool, = [t['function'] for t in body['tools'] if TOOL['name'] in t['function']['description']]
            answer = {'tool_calls': [{'id': 'tide-1', 'type': 'function', 'function': {
                'name': tool['name'], 'arguments': json.dumps({'港口': '纸船港'}, ensure_ascii=False)}}]}
        elif len(model) == 2:
            assert '1.82' in req.post_data
            if stop_summary:
                held.append(route)
                return
            return route.fulfill(status=503, headers=headers, json={'error': 'PRIVATE_MODEL_DEBUG'})
        else:
            assert len(model) == 3 and not body.get('tools')
            assert all('tool_calls' not in m for m in body['messages'])
            assert QUESTION in req.post_data and '1.82' in req.post_data
            answer = {'content': FINAL}
        reason = 'tool_calls' if 'tool_calls' in answer else 'stop'
        route.fulfill(headers=headers, json={'choices': [{'message': answer, 'finish_reason': reason}]})

    ctx.route('**/*', intercept)
    chat = page.locator('#sp-life-chat')
    sheet = page.locator('#sheet.open')
    reply = chat.locator('.assistant .chat-message-text').last

    def send(text):
        chat.locator('#life-chat-input').fill(text)
        chat.locator('[data-life-chat-send]').click()

    def approve(text):
        expect(sheet).to_contain_text(text)
        sheet.locator('[data-task-yes]').click()

    def check_consent():
        preview = sheet.locator('.task-review > pre')
        expect(preview).to_contain_text('1.82 米')
        expect(preview).to_be_visible()
        assert not any(token in preview.inner_text() for token in ('{', '}', '"潮汐"'))
        raw = sheet.locator('details:not([open]) pre')
        expect(raw).to_contain_text('1.82 米')
        expect(raw).to_be_hidden()
        return raw.text_content()

    def capture(label):
        page.wait_for_timeout(350)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
        assert chat.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
        if dark:
            expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
        page.screenshot(path=OUT / f'{label}-{width}.png', animations='disabled')

    try:
        open_life(page)
        offline = width == 360
        seed(page, not offline, 'dark' if dark else 'light', 2)
        page.evaluate("""async ([url,tool]) => {
          const db = await new Promise(done => { const q = indexedDB.open('GleamDB'); q.onsuccess = () => done(q.result); });
          const tx = db.transaction('settings','readwrite');
          const service = {id:crypto.randomUUID(),name:'潮汐站',url,auth:'none',enabled:true,verified:true,
                           tools:[{...tool,enabled:true}]};
          tx.objectStore('settings').put({key:'life.extensions',value:{services:[service],skills:[]},updatedAt:1});
          await new Promise(done => tx.oncomplete = done);
          db.close();
        }""", [MCP, TOOL])
        page.locator('[data-life-chat]').click()
        if offline:
            ctx.set_offline(True)
            assert page.evaluate("!navigator.onLine && !sessionStorage.getItem('gleam-secret:ai.apiKey')")
            send('仅在本机，浏览可用目录')
            expect(reply).to_contain_text('没有联网')
            chat.locator('[data-offline-catalog]').click()
            sheet.locator('[data-catalog-kind]').select_option('tool')
            catalog=sheet.locator('[data-local-catalog]')
            expect(catalog).not_to_contain_text('**')
        else:
            send('已经添加潮汐站mcp。帮我看看这个mcp能给我干啥')
            catalog=reply
        expect(catalog).to_contain_text(TOOL['description'])
        expect(catalog).to_contain_text('可以问')
        expect(catalog).to_contain_text('〈港口〉')
        expect(catalog).to_contain_text('未调用外部服务')
        expect(catalog).not_to_contain_text('tide.invalid')
        capture('catalog')
        assert not methods and not model and not errors
        if offline:
            assert not outgoing
            sheet.locator('[data-task-close]').click()
            ctx.set_offline(False)
            seed(page, True, 'light', 2)
        send(QUESTION)
        approve('把这些能力交给模型选择')
        approve('仅本次调用')
        check_consent()
        assert len(model) == 1
        with page.expect_request(lambda req: req.url == MODEL and req.method == 'POST'):
            approve('交给模型')
        if stop_summary:
            chat.locator('[data-life-chat-stop]').click()
            held.pop().abort()
        expect(reply).to_contain_text('已停止' if stop_summary else '模型服务暂时不可用')
        retry = chat.locator('[data-task-retry]')
        expect(retry).to_be_enabled()
        receipt = chat.locator('[data-task-receipt]')
        expect(receipt.locator('details[open]')).to_have_count(0)
        preview = receipt.locator('.task-preview')
        expect(preview).to_be_visible()
        expect(preview).to_contain_text('1.82 米')
        assert '纸船港' in preview.inner_text() and '14:12' in preview.inner_text()
        capture('partial')
        receipt.locator('summary').first.click()
        details = receipt.locator('details[open]')
        expect(details).to_contain_text('潮汐站')
        assert '1.82' in details.inner_text() and '20:18' in details.inner_text()
        assert not any(s in chat.inner_text() for s in ('{"港口"', '"潮汐"', 'PRIVATE_MODEL_DEBUG'))
        assert receipt.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
        assert retry.evaluate('el => el.offsetWidth >= 44 && el.offsetHeight >= 44')
        capture('evidence')

        retry.click()
        check_consent()
        expect(sheet.locator('.task-review > pre')).to_contain_text(QUESTION)
        capture('consent')
        sheet.locator('[data-task-no]').click()
        expect(retry).to_be_enabled()
        assert len(model) == 2
        retry.click()
        approved = check_consent()
        approve('重新总结')
        expect(reply).to_contain_text(FINAL)
        sent, = [m['content'] for m in model[2]['messages'] if m['role'] == 'user']
        assert sent.encode('utf-8') == approved.encode('utf-8')
        expect(retry).to_have_count(0)
        capture('summary')

        draft = wait_for_draft(page, lambda d: d.get('messages') and d['messages'][-1]['content'] == FINAL)
        assert len(draft['messages']) == 4
        stored = json.dumps(draft, ensure_ascii=False)
        assert not any(token in stored for token in ('暂时不可用', '已停止', '1.82', 'PRIVATE_MODEL_DEBUG'))
        page.reload()
        page.locator('#fab').wait_for()
        page.locator('[data-page="page-life"]').click()
        page.locator('[data-life-chat]').click()
        expect(chat.locator('.assistant')).to_have_count(2)
        expect(reply).to_contain_text(FINAL)
        expect(chat).not_to_contain_text('1.82')
        expect(chat).not_to_contain_text('暂时不可用')
        expect(receipt).to_have_count(0)
        expect(retry).to_have_count(0)
        assert methods == ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'], methods
        assert len(model) == 3 and not errors, errors
        print('PASS 本机工具介绍、授权预览、部分结果、取消与重试总结、刷新历史', width, flush=True)
    finally:
        ctx.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for width in (360, 390, 430, 1280):
            run(browser, width)
        browser.close()
