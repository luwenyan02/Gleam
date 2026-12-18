"""测试连接后自动判断工具能力，保留不同模型各自的结果。本机虚构数据和拦截的模型回复。"""
from compat_model import mode_key
import json
import os
import re
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from test_ai_key_settings import open_settings
from test_ai_provider_profiles import configure
from test_browser_usability import assert_usable

URL = os.environ.get('GLEAM_E2E_URL', 'http://127.0.0.1:4617/')
OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/native-tools'
BASE = 'https://fixture-model.invalid/v1'
MODEL = 'fixture-unlisted-model'
KEY = 'fixture-native-tools-key'


def run(page, width):
    requests, unexpected, errors = [], [], []
    page.set_default_timeout(7000)
    page.on('pageerror', lambda error: errors.append(str(error)))
    state = 'unsupported'
    model = MODEL

    def mode(name):
        return page.evaluate('key => sessionStorage.getItem(key)', mode_key(BASE, name))

    def intercept(route):
        req = route.request
        if urlsplit(req.url).netloc == urlsplit(URL).netloc:
            return route.continue_()
        if req.url != BASE + '/chat/completions' or req.method != 'POST':
            unexpected.append(req.url)
            return route.abort()
        body = req.post_data_json
        requests.append(body)
        assert req.headers['authorization'] == 'Bearer ' + KEY
        assert body['model'] == model
        assert 'PRIVATE' not in req.post_data and KEY not in req.post_data
        if not body.get('tools'):
            assert body['messages'] == [{'role': 'user', 'content': '只回复两个字符：OK'}]
            if state == 'bad-key':
                return route.fulfill(status=401, json={'error': {'code': 'invalid_api_key'}})
            return route.fulfill(json={'choices': [{'message': {'content': 'OK'}}]})
        assert state in ('unsupported', 'invalid', 'success')
        assert len(body['messages']) == 1 and len(body['tools']) == 1
        assert body['tools'][0]['function']['name'] == 'gleam_probe'
        value = re.search('[a-f0-9-]{36}', body['messages'][0]['content'])[0]
        if state == 'unsupported':
            return route.fulfill(status=400, json={'error': {'code': 'unsupported_parameter',
                'param': 'tools', 'message': 'This model does not support tools'}})
        if state == 'invalid':
            value = 'wrong'
        call = {'type': 'function', 'id': 'probe',
                'function': {'name': 'gleam_probe', 'arguments': json.dumps({'value': value})}}
        return route.fulfill(json={'choices': [{'message': {'tool_calls': [call]}, 'finish_reason': 'tool_calls'}]})

    page.route('**/*', intercept)
    page.goto(URL)
    page.locator('#fab').wait_for()
    page.evaluate("""async () => {
        const db = await new Promise(r=>{const q=indexedDB.open('GleamDB');q.onsuccess=()=>r(q.result)});
        const tx=db.transaction('lifeNotes','readwrite');
        tx.objectStore('lifeNotes').put({id:9876,kind:'diary',title:'PRIVATE_NOTE',body:'PRIVATE_TEXT',
          occurredAt:1,createdAt:1,updatedAt:1,deletedAt:0});
        await new Promise(r=>tx.oncomplete=r);db.close();
    }""")
    open_settings(page)
    configure(page, BASE, MODEL, KEY)
    card = page.locator('#sp-ai-settings section[aria-label="AI 记账"]')
    test = card.locator('[data-act="ai-test"]')
    expect(card.locator('#ai-thres')).to_be_visible()
    expect(card.locator('[data-act="ai-models"]')).to_be_enabled()
    expect(card.locator('[data-settings-detail="agent-tools"], #ai-agent-lite, [data-act="ai-test-tools"]')).to_have_count(0)
    for text in ('识别达到阈值且分类、账户完整时自动入账。', '精简智能体', '原生模式', '兼容模式', '当前标签页'):
        expect(card).not_to_contain_text(text)
    assert not requests and not mode(model)

    # 双击也只测试一次。模型不支持工具时，已验证的平台配置照常保存。
    test.evaluate('button => { button.click(); button.click(); }')
    expect(page.locator('#toast')).to_contain_text('连接成功')
    expect(test).to_be_enabled()
    assert len(requests) == 2 and mode(model) == 'json'
    assert_usable(page, '#sp-ai-settings section[aria-label="AI 记账"]')
    assert KEY not in card.inner_html()
    test.scroll_into_view_if_needed()
    expect(page.locator('#toast')).to_have_css('opacity', '0')
    page.screenshot(path=str(OUT / f'active-{width}.png'), animations='disabled')

    # 普通连接失败不启动额外探测，旧结果不被认证错误覆盖。
    state = 'bad-key'
    test.click()
    expect(page.locator('#toast')).to_contain_text('401')
    expect(test).to_be_enabled()
    assert len(requests) == 3 and mode(model) == 'json'

    # 探测回执必须匹配随机值，失败时也不影响普通连接。
    state = 'invalid'
    test.click()
    expect(page.locator('#toast')).to_contain_text('连接成功')
    expect(test).to_be_enabled()
    assert len(requests) == 5 and mode(model) == 'json'

    state = 'success'
    model = 'fixture-another-model'
    card.locator('#ai-model').fill(model)
    card.locator('#ai-model').press('Tab')
    expect(card.locator('#ai-model-pick')).to_have_text(model)
    assert len(requests) == 5 and not mode(model)
    test.click()
    expect(page.locator('#toast')).to_contain_text('连接成功')
    expect(test).to_be_enabled()
    assert len(requests) == 7 and mode(model) == 'native' and mode(MODEL) == 'json'
    page.reload()
    page.locator('#fab').wait_for()
    open_settings(page)
    expect(card.locator('#ai-model-pick')).to_have_text(model)
    assert len(requests) == 7 and mode(model) == 'native' and mode(MODEL) == 'json'
    if width == 390:
        # 服务端升级后可在原按钮重新确认，已有的降级记录不能永久锁死。
        model = MODEL
        card.locator('#ai-model').fill(model)
        card.locator('#ai-model').press('Tab')
        expect(card.locator('#ai-model-pick')).to_have_text(model)
        test.click()
        expect(page.locator('#toast')).to_contain_text('连接成功')
        expect(test).to_be_enabled()
        assert len(requests) == 9 and mode(model) == 'native'
    assert not errors and not unexpected, (errors, unexpected)


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for width in (360, 390, 430, 1280):
            ctx = browser.new_context(viewport={'width': width, 'height': 844}, reduced_motion='reduce',
                                      color_scheme='dark' if width == 390 else 'light', service_workers='block')
            run(ctx.new_page(), width)
            ctx.close()
            print('PASS native tools', width, flush=True)
        browser.close()
