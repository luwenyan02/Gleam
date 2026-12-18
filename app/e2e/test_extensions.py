"""个人技能和自定义 MCP。所有配置、服务和文档均虚构，外部请求由本机拦截。"""
import json
from playwright.sync_api import sync_playwright, expect
from test_life_ai import open_life, screenshot, read_rows, configure, OUT


def refine(page, width):
    errors, calls = [], []
    page.on('pageerror', lambda err: errors.append(str(err)))
    recipe = '先列出想读的书，再根据我的空闲时间给出建议'
    proposal = {'name': '按空闲时间选书', 'description': '有空想读点东西时', 'instructions': '查待读清单，再结合空闲时间推荐。'}

    def model(route):
        if route.request.method == 'OPTIONS':
            return route.fulfill(status=204, headers={'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*'})
        assert route.request.url == 'https://life-ai.invalid/v1/chat/completions'
        calls.append(route.request.post_data_json)
        result = {**proposal, 'enabled': True} if len(calls) == 1 else proposal
        route.fulfill(json={'choices': [{'message': {'content': json.dumps(result, ensure_ascii=False)}}]})

    page.route('https://**/*', model)
    open_life(page)
    page.locator('[data-life-chat]').click()
    page.locator('#life-chat-input').fill(recipe)
    page.locator('[data-chat-task]').click()
    sheet = page.locator('#sheet.open')
    sheet.locator('[data-task-more] > summary').click()
    sheet.locator('[data-task-draft]').click()
    refine_button = sheet.locator('[data-ext-refine]')
    expect(refine_button).to_have_text('帮我提炼')
    refine_button.click()
    expect(sheet.locator('[role=alert]')).to_contain_text('配置')
    expect(sheet.locator('#ext-instructions')).to_have_value(recipe)
    configure(page)
    sheet.locator('#ext-name').fill('虚构名称')
    sheet.get_by_text('参考资料（可选）').click()
    sheet.locator('#ext-references').fill('PRIVATE_DOC')
    sheet.locator('#ext-enabled').uncheck()
    refine_button.click()
    expect(sheet.locator('.task-dest')).to_contain_text('test-model')
    expect(sheet.locator('.task-review > pre')).to_contain_text(recipe)
    expect(sheet.locator('.task-review details pre')).to_be_hidden()
    expect(sheet).not_to_contain_text('PRIVATE_DOC')
    expect(sheet).not_to_contain_text('synthetic-test-key')
    assert not calls
    sheet.locator('[data-task-no]').click()
    expect(sheet.locator('#ext-name')).to_have_value('虚构名称')
    expect(sheet.locator('#ext-references')).to_have_value('PRIVATE_DOC')
    expect(sheet.locator('#ext-enabled')).not_to_be_checked()
    assert not calls
    refine_button.click()
    sheet.locator('[data-task-yes]').click()
    expect(sheet.locator('[role=alert]')).to_be_visible()
    expect(sheet.locator('#ext-name')).to_have_value('虚构名称')
    refine_button.click()
    sheet.locator('.task-review details summary').click()
    preview = sheet.locator('.task-review details pre').inner_text()
    assert json.loads(preview)['instructions'] == recipe
    sheet.locator('[data-task-yes]').click()
    expect(sheet.locator('#ext-name')).to_have_value(proposal['name'])
    expect(sheet.locator('#ext-description')).to_have_value(proposal['description'])
    expect(sheet.locator('#ext-instructions')).to_have_value(proposal['instructions'])
    expect(sheet.locator('#ext-enabled')).not_to_be_checked()
    assert len(calls) == 2
    for body in calls:
        assert body['messages'][-1]['content'] == preview and not body.get('enable_search') and 'tools' not in body
        assert 'PRIVATE_DOC' not in str(body) and 'synthetic-test-key' not in str(body)
    assert not any(row['key'] == 'life.extensions' for row in read_rows(page, 'settings'))
    screenshot(page, 'extension-refine', width, '#sheet')
    sheet.locator('[data-ext-undo]').click()
    expect(sheet.locator('#ext-instructions')).to_have_value(recipe)
    sheet.locator('[data-ext-discard]').click()
    expect(page.locator('#life-chat-input')).to_have_value(recipe)
    assert not errors, errors


def run(page, width):
    errors, requests = [], []
    page.on('pageerror', lambda err: errors.append(str(err)))
    endpoint = 'https://shore.invalid/mcp'
    key = 'fictional-credential'
    notice = '<img src=x onerror="throw Error()">'
    changed = False
    many = False

    def mock(route):
        req = route.request
        headers = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=headers)
        requests.append((req.url, req.headers.get('authorization')))
        if req.url not in (endpoint, 'https://reading.invalid/path/to/stream') or req.method != 'POST':
            return route.abort()
        body = req.post_data_json
        if body['method'] == 'notifications/initialized':
            return route.fulfill(status=202, headers=headers)
        if body['method'] == 'initialize':
            data = {'protocolVersion': body['params']['protocolVersion'], 'capabilities': {'tools': {}},
                    'serverInfo': {'name': 'test', 'version': '1'}}
        else:
            assert body['method'] == 'tools/list'
            data = {'tools': [{'name': 'find_depth', 'description': '读取水深' + ('与海浪' if changed else notice),
                               'inputSchema': {'type': 'object', 'properties': {'bay': {'type': 'string'}}}}]}
            if many:
                data['tools'].extend({'name': f'observe_{n}', 'description': '海湾资料' + str(n),
                                      'inputSchema': {'type': 'object'}} for n in range(15))
        route.fulfill(headers=headers, json={'jsonrpc': '2.0', 'id': body['id'], 'result': data})

    page.route('https://**/*', mock)
    open_life(page)
    page.locator('[data-life-chat]').click()
    page.locator('#life-chat-input').fill('虚构的聊天草稿')
    page.locator('[data-chat-settings]').click()
    entry = page.locator('#sp-ai-settings [data-extensions]')
    entry.click(timeout=4500)
    hub = page.locator('#sp-extensions')
    sheet = page.locator('#sheet.open')
    expect(hub).to_contain_text('新建技能')
    expect(hub).to_contain_text('导入 SKILL.md')
    hint = hub.locator('.ext-hint')
    expect(hint).to_contain_text('加密备份')
    expect(hint).to_contain_text('密钥需重填')
    intro = hub.locator('.ext-empty .sub')
    expect(intro).to_contain_text('聊天')
    fits_line = 'el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1'
    assert intro.evaluate(fits_line)
    hub.locator('[data-tab="services"]').click()
    expect(intro).to_contain_text('HTTPS')
    expect(intro).to_contain_text('只读工具')
    assert intro.evaluate(fits_line)
    hub.locator('[data-ext-new]').click()
    sheet.locator('#ext-name').fill('海湾观测站')
    sheet.locator('#ext-url').fill('http://shore.invalid/mcp')
    connect = sheet.locator('[data-ext-connect]')
    connect.click()
    expect(sheet.locator('[role="alert"]')).to_contain_text('HTTPS')
    assert not requests
    sheet.locator('#ext-url').fill(endpoint)
    sheet.locator('[data-ext-auth]').click()
    page.locator('.picker-item[data-value="bearer"]').click()
    sheet.locator('#ext-key').fill(key)
    expect(sheet.locator('[data-ext-status]')).to_contain_text('核验后才能调用')
    connect.click()
    tool = sheet.locator('[data-tool]')
    expect(tool).to_have_count(1)
    expect(tool).not_to_be_checked()
    expect(sheet).to_contain_text(notice)
    expect(sheet.locator('img')).to_have_count(0)
    tool.check()
    screenshot(page, 'extension-tools', width, '#sheet')
    sheet.locator('[data-ext-save]').click()
    service = hub.locator('[data-ext-edit]')
    expect(service).to_contain_text('海湾观测站')
    assert requests and all(item == (endpoint, f'Bearer {key}') for item in requests), requests
    assert key not in str(read_rows(page, 'settings'))
    count = len(requests)
    hub.locator('[data-tab="skills"]').click()

    def import_text(text):
        hub.locator('input[type="file"]').set_input_files(
            {'name': 'SKILL.md', 'mimeType': 'text/markdown', 'buffer': text.encode('utf8')})

    import_text('---\nname: 赶海清单\ndescription: 周末看看哪里适合赶海\n---\n先查心愿，再核对水深。')
    expect(sheet.locator('#ext-name')).to_have_value('赶海清单')
    expect(sheet.locator('#ext-instructions')).to_have_value('先查心愿，再核对水深。')
    expect(sheet.locator('.ext-note')).to_contain_text('未运行脚本')
    sheet.locator('[data-binding]').check()
    expect(sheet.locator('#ext-enabled')).not_to_be_checked()
    sheet.locator('[data-ext-map] summary').click()
    sheet.locator('[data-param]').fill('从地点提取海湾名称')
    screenshot(page, 'extension-import', width, '#sheet')
    sheet.locator('[data-ext-save]').click()
    skill = hub.locator('[data-ext-edit]')
    expect(skill).to_contain_text('赶海清单')
    skill.click()
    expect(sheet.locator('[data-binding]')).to_be_checked()
    sheet.locator('[data-ext-map] summary').click()
    expect(sheet.locator('[data-param]')).to_have_value('从地点提取海湾名称')
    sheet.locator('#ext-name').fill('更改后的技能')
    sheet.locator('[data-ext-save]').click()
    expect(skill).to_contain_text('更改后的技能')
    skill.click()
    sheet.locator('[data-ext-history] > summary').click()
    sheet.locator('[data-ext-rollback]').first.click()
    page.locator('#dialog-scrim [data-act="ok"]').click()
    expect(skill).to_contain_text('赶海清单')
    screenshot(page, 'extension-skills', width, '#sp-extensions')
    flip = hub.locator('[role="switch"]')
    state = flip.get_attribute('aria-checked')
    flip.click()
    expect(flip).to_have_attribute('aria-checked', 'false' if state == 'true' else 'true')
    hub.locator('[data-tab="services"]').click()
    expect(service).to_contain_text('海湾观测站')
    flip.click()
    expect(flip).to_have_attribute('aria-checked', 'false')
    flip.click()
    expect(flip).to_have_attribute('aria-checked', 'true')
    expect(service).to_contain_text('待核验')
    assert len(requests) == count
    service.click()
    expect(sheet.locator('#ext-key')).to_have_value('')
    changed = True
    connect.click()
    expect(sheet).to_contain_text('与海浪')
    expect(tool).not_to_be_checked()
    sheet.locator('#ext-url').fill('https://other.invalid/mcp')
    connect.click()
    expect(sheet.locator('[role="alert"]')).to_contain_text('密钥')
    assert all(req[0] == endpoint for req in requests)
    sheet.locator('[data-ext-cancel]').click()
    expect(service).to_be_focused()
    service.click()
    sheet.locator('[data-ext-delete]').click()
    page.locator('#dialog-scrim [data-act="ok"]').click()
    expect(service).to_have_count(0)
    hub.locator('[data-tab="skills"]').click()
    expect(skill).to_contain_text('待修复')
    skill.click()
    sheet.locator('[data-ext-delete]').click()
    page.locator('#dialog-scrim [data-act="ok"]').click()
    expect(skill).to_have_count(0)
    hub.locator('[data-act="back"]').click()
    expect(entry).to_be_focused()
    page.locator('#sp-ai-settings [data-act="back"]').click()
    expect(page.locator('#life-chat-input')).to_have_value('虚构的聊天草稿')
    if width == 390:
        # 从对话起草的技能保留原输入，保存后可以直接指定本次使用。
        count = len(requests)
        page.locator('[data-chat-task]').click()
        sheet.locator('[data-task-more] > summary').click()
        sheet.locator('[data-task-draft]').click()
        expect(sheet.locator('#ext-instructions')).to_have_value('虚构的聊天草稿')
        sheet.locator('#ext-name').fill('下周的船期')
        sheet.locator('#ext-description').fill('希望安排周末行程时')
        sheet.locator('[data-ext-save]').click()
        expect(sheet).to_have_count(0)
        expect(page.locator('#life-chat-input')).to_have_value('虚构的聊天草稿')
        page.locator('[data-chat-task]').click()
        expect(sheet.locator('[data-task-select]')).to_contain_text('下周的船期')
        sheet.locator('[data-task-more] > summary').click()
        sheet.locator('[data-task-settings]').click()
        hub.locator('[data-tab="services"]').click()
        hub.locator('[data-ext-new]').click()
        sheet.locator('#ext-name').fill('离线配置')
        sheet.locator('#ext-url').fill('https://reading.invalid/path/to/stream')
        sheet.locator('[data-ext-save]').click()
        expect(service).to_contain_text('待核验')
        assert len(requests) == count
        service.click()
        many = True
        connect.click()
        expect(tool).to_have_count(16)
        query = sheet.locator('[data-ext-filter]')
        query.fill('海湾资料13')
        expect(sheet.locator('[data-tool]:visible')).to_have_count(1)
        sheet.locator('[data-tool]:visible').check()
        query.fill('不存在的内容')
        expect(sheet.locator('[data-ext-empty]')).to_be_visible()
        query.clear()
        expect(sheet.locator('[data-tool]:checked')).to_have_count(1)
        assert all(k is None for _, k in requests[count:])
    assert not errors, errors


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for width in (360, 390, 430, 1280):
            context = browser.new_context(viewport={'width': width, 'height': 844}, reduced_motion='reduce',
                                          color_scheme='dark' if width == 390 else 'light', service_workers='block')
            run(context.new_page(), width)
            context.close()
            print(f'PASS extension settings {width}', flush=True)
        context = browser.new_context(viewport={'width': 390, 'height': 844}, reduced_motion='reduce',
                                      color_scheme='dark', service_workers='block')
        refine(context.new_page(), 390)
        context.close()
        print('PASS skill draft consent', flush=True)
        browser.close()
