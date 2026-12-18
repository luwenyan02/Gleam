"""兼容协议下虚构技能和绑定工具的逐次授权。模型与 MCP 请求均由 Playwright 在本机拦截。"""
import json
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from compat_model import action, dictionary, observations, use_compatible
from test_life_ai import URL, open_life, read_rows
from test_life_browse import seed
from test_mcp_answers import MODEL

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/discovery-flow'
MCP = 'https://plants.invalid/mcp'
INSTRUCTIONS = '按花架查询花材，优先采用浅色。'
ANSWER = '临水架可用的花材是白风铃。'


def assets(page):
    config, = [s for s in read_rows(page, 'settings') if s['key'] == 'life.extensions']
    return config, read_rows(page, 'entries'), read_rows(page, 'lifeNotes')


def run(browser, width):
    theme = 'dark' if width == 390 else 'light'
    ctx = browser.new_context(viewport={'width': width, 'height': 862}, color_scheme=theme,
                              timezone_id='Asia/Shanghai', service_workers='block', reduced_motion='reduce',
                              has_touch=width < 500, is_mobile=width < 500)
    use_compatible(ctx)
    page = ctx.new_page()
    page.clock.set_fixed_time(datetime(2026, 12, 15, 6, tzinfo=timezone.utc))
    page.set_default_timeout(8000)
    errors, model, methods, held = [], [], [], []
    actions, approved = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    field = f'zone_{width}'
    tool = {'name': f'list_{width}', 'description': '查询可用花材',
            'inputSchema': {'type': 'object', 'properties': {field: {'type': 'string'}}, 'required': [field]}}
    args = {field: '临水架'}
    index = 2 if width in (360, 390) else 1

    def message():
        turn = len(model)
        if turn == 1:
            name, params = 'discover', {'mode': 'show', 'service': '溪岸花棚'}
        elif turn == 2:
            name, params = 'discover', {'mode': 'observe', 'kind': 'skill', 'name': '配色备忘'}
        elif turn == 3:
            name, params = 'use_skill', {'index': index}
        elif turn == 4:
            name, = [t['代号'] for t in dictionary(model[-1]) if tool['name'] in t['用途']]
            params = args
        else:
            assert turn == 5
            return {'content': ANSWER}
        assert name in {t['代号'] for t in dictionary(model[-1])}
        reply = action(name, params)
        actions.append(json.loads(reply['content']))
        return reply

    def intercept(route):
        req = route.request
        if urlsplit(req.url)[:2] == urlsplit(URL)[:2] and req.method == 'GET':
            return route.continue_()
        headers = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*'}
        if req.url in (MODEL, MCP) and req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=headers)
        try:
            assert req.method == 'POST' and req.url in (MODEL, MCP)
            body = req.post_data_json
            assert 'PRIVATE_' not in req.post_data
            if req.url == MODEL:
                assert MCP not in req.post_data
                model.append(body)
                if width == 412 and len(model) == 3:
                    held.append(route)
                    return
                reply = message()
                return route.fulfill(headers=headers, json={'choices': [{'message': reply, 'finish_reason': 'stop'}]})
            assert 'authorization' not in req.headers and INSTRUCTIONS not in req.post_data
            method = body['method']
            methods.append(method)
            if method == 'initialize':
                result = {'protocolVersion': body['params']['protocolVersion'], 'capabilities': {'tools': {}},
                          'serverInfo': {'name': 'demo', 'version': '1'}}
            elif method == 'notifications/initialized':
                return route.fulfill(status=202, headers=headers)
            elif method == 'tools/list':
                result = {'tools': [tool]}
            else:
                assert method == 'tools/call' and body['params']['name'] == tool['name']
                assert body['params']['arguments'] == args
                result = {'structuredContent': {'花材': '白风铃'}}
            return route.fulfill(headers=headers, json={'jsonrpc': '2.0', 'id': body['id'], 'result': result})
        except Exception as error:
            errors.append(repr(error))
            return route.abort()

    ctx.route('**/*', intercept)
    chat = page.locator('#sp-life-chat')
    sheet = page.locator('#sheet.open')
    raw = sheet.locator('.task-review details pre')
    reply = chat.locator('.assistant .chat-message-text').last

    def send(text):
        chat.locator('#life-chat-input').fill(text)
        chat.locator('[data-life-chat-send]').click()

    def capture(stage, visible):
        page.wait_for_timeout(380)
        expect(visible).to_be_in_viewport(ratio=0.99)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
        assert visible.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
        page.screenshot(path=OUT / f'{stage}-{width}.png', animations='disabled')

    def finish(text, turns, called=False, visible=reply):
        expect(visible).to_contain_text(text)
        expect(sheet).to_have_count(0)
        expect(chat.locator('[data-life-chat-stop]')).to_be_hidden()
        capture('result', visible)
        assert not errors, errors
        assert len(model) == turns
        assert methods == (['initialize', 'notifications/initialized', 'tools/list', 'tools/call'] if called else [])
        for turn, body in enumerate(model, 1):
            # 兼容协议没有调用 ID，逐对核对第二个问题的动作和已核准观察。
            count = max(0, turn - 2)
            assert observations(body) == approved[:count]
            history = body['messages'][-2 * count:]
            for i in range(count):
                request, response = history[2 * i:2 * i + 2]
                assert request['role'] == 'assistant' and json.loads(request['content']) == actions[i + 1]
                assert response['role'] == 'user' and json.loads(response['content']) == {'observation': approved[i]}
            tools = {t['代号'] for t in dictionary(body)}
            assert not tools.intersection({'find_tools', 'recommend'})
            if turn <= 3:
                assert 'discover' in tools and ('use_skill' in tools) == (turn == 3)
                assert not any(t.startswith('mcp_') for t in tools)
                assert INSTRUCTIONS not in str(body) and tool['name'] not in str(dictionary(body))
        assert assets(page) == before
        transcript = chat.inner_text()
        assert not any(key in transcript for key in ('PRIVATE_', INSTRUCTIONS, '{"花材"', MCP))
        print('PASS 目录与技能授权', width, text, '拦截模型请求', turns, '服务调用', methods.count('tools/call'),
              '每轮工具数', [len(dictionary(m)) for m in model], flush=True)

    try:
        open_life(page)
        seed(page, True, theme, 1)
        page.evaluate("""async ([url,tool,instructions,index]) => {
          const db = await new Promise(done => { const q = indexedDB.open('GleamDB'); q.onsuccess = () => done(q.result); });
          const tx = db.transaction('settings','readwrite');
          const service = {id:crypto.randomUUID(),name:'溪岸花棚',url,auth:'none',enabled:true,verified:true,
                           tools:[{...tool,enabled:true}]};
          const unbound = {...service,id:crypto.randomUUID(),name:'另一处花棚',url:'https://other.invalid/mcp',
                           tools:[{...tool,description:'PRIVATE_unbound',enabled:true}]};
          const services = index === 1 ? [service,unbound] : [unbound,service];
          const skill = {id:crypto.randomUUID(),name:'配色备忘',description:'按花材搭配',instructions,enabled:true,
                         version:1,history:[],bindings:[{serviceId:service.id,toolName:tool.name}]};
          const other = {...skill,id:crypto.randomUUID(),name:'别的技能',instructions:'PRIVATE_unused',bindings:[]};
          const skills = index === 1 ? [skill,other] : [other,skill];
          tx.objectStore('settings').put({key:'life.extensions',value:{services,skills},updatedAt:1});
          await new Promise(done => tx.oncomplete = done);
          db.close();
        }""", [MCP, tool, INSTRUCTIONS, index])
        before = assets(page)
        page.locator('[data-life-chat]').click()
        send('溪岸花棚有哪些功能，怎么提问？')
        for text in (tool['description'], f'〈{field}〉', '可以问', '未调用外部服务'):
            expect(reply).to_contain_text(text)
        capture('catalog', reply)
        assert not methods and len(model) == 1
        assert tool['name'] not in str(model[0]) and '配色备忘' not in str(model[0])
        send('按配色备忘的做法查一下临水架有哪些花材。')
        expect(sheet).to_contain_text('配色备忘')
        assert INSTRUCTIONS not in raw.text_content() and len(model) == 2 and not methods
        catalog = json.loads(raw.text_content())
        if width == 375:
            sheet.locator('[data-task-no]').click()
            return finish('按花材搭配', 2)
        with page.expect_request(lambda r: r.url == MODEL and r.method == 'POST') as request:
            sheet.locator('[data-task-yes]').click()
        payload = request.value.post_data_json
        offered = {t['代号']: t['参数约束'] for t in dictionary(payload)}
        assert 'use_skill' in offered, f'核准目录后未能直接申请技能，实际工具 {list(offered)}'
        assert offered['use_skill']['properties']['index']['enum'] == [index]
        observed, = observations(payload)
        item, = observed['items']
        assert item['name'] == '配色备忘' and item['id'] == f'skill_{index}' and item in catalog['items']
        approved.append(observed)
        if width == 412:
            chat.locator('[data-life-chat-stop]').click()
            held.pop().abort()
            return finish('已停止', 3, visible=chat.locator('#life-chat-status'))
        expect(sheet).to_contain_text('本次使用')
        skill = json.loads(raw.text_content())
        assert INSTRUCTIONS in skill['selected']['steps'] and len(model) == 3 and not methods
        assert len(skill['externalTools']) == 1 and 'PRIVATE_' not in str(skill)
        if width == 360:
            sheet.locator('[data-task-no]').click()
            return finish('未使用此技能', 3)
        sheet.locator('[data-task-yes]').click()
        expect(sheet).to_contain_text('仅本次调用')
        expect(sheet).to_contain_text(MCP)
        assert len(model) == 4 and not methods and json.loads(raw.text_content()) == args
        approved.append(skill['selected'])
        assert observations(model[-1]) == approved
        external, = [t['function'] for t in skill['externalTools']]
        assert [t for t in dictionary(model[-1]) if t['代号'].startswith('mcp_')] == [
            {'代号': external['name'], '用途': external['description'], '参数约束': external['parameters']}]
        sheet.locator('[data-task-yes]').click()
        expect(sheet).to_contain_text('交给模型')
        expect(sheet.locator('.task-review > pre')).to_contain_text('白风铃')
        expect(raw).to_be_hidden()
        result = raw.text_content()
        assert len(model) == 4 and '白风铃' not in str(model)
        if width == 430:
            sheet.locator('[data-task-no]').click()
            return finish('未回传给模型', 4, True)
        sheet.locator('[data-task-yes]').click()
        expect(reply).to_contain_text(ANSWER)
        received = observations(model[-1])[-1]
        assert received['content'] == result
        approved.append(received)
        finish(ANSWER, 5, True)
    finally:
        ctx.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for width in (360, 375, 390, 412, 430, 1280):
            run(browser, width)
        browser.close()
