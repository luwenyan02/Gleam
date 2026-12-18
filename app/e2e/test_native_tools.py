"""原生工具能力由用户主动核验。本机虚构数据和拦截的模型回复。"""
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
    state = 'ordinary'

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
        assert body['model'] == MODEL
        if state == 'ordinary':
            assert not body.get('tools')
            return route.fulfill(json={'choices': [{'message': {'content': 'OK'}}]})
        assert state in ('invalid', 'success')
        assert 'PRIVATE' not in req.post_data and KEY not in req.post_data
        assert len(body['messages']) == 1 and len(body['tools']) == 1
        assert body['tools'][0]['function']['name'] == 'gleam_probe'
        value = re.search('[a-f0-9-]{36}', body['messages'][0]['content'])[0]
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
    block = page.locator('[data-settings-detail="agent-tools"]')
    summary = block.locator('summary')
    test = block.locator('[data-act="ai-test-tools"]')
    expect(summary).to_contain_text('兼容模式')
    expect(test).to_be_hidden()
    summary.click()
    expect(block).to_contain_text(MODEL)
    expect(block.locator('[data-probe-endpoint]')).to_have_attribute('data-probe-endpoint', BASE + '/chat/completions')
    expect(block).to_contain_text('当前标签页')
    assert not requests
    page.locator('[data-act="ai-test"]').click()
    expect(page.locator('#toast')).to_contain_text('连接成功')
    expect(test).to_be_enabled()
    expect(summary).to_contain_text('兼容模式')
    assert len(requests) == 1
    state = 'invalid'
    test.click()
    expect(page.locator('#toast')).to_contain_text('未通过')
    expect(test).to_be_enabled()
    expect(summary).to_contain_text('兼容模式')
    assert len(requests) == 2
    state = 'success'
    test.click()
    expect(summary).to_contain_text('原生模式')
    assert len(requests) == 3
    assert_usable(page, '[data-settings-detail="agent-tools"]')
    assert summary.bounding_box()['height'] >= 44
    assert KEY not in block.inner_html()
    block.scroll_into_view_if_needed()
    expect(page.locator('#toast')).to_have_css('opacity', '0')
    page.screenshot(path=str(OUT / f'active-{width}.png'), animations='disabled')
    block.locator('[data-act="ai-tools-off"]').click()
    expect(summary).to_contain_text('兼容模式')
    assert len(requests) == 3
    test.click()
    expect(summary).to_contain_text('原生模式')
    assert len(requests) == 4
    page.reload()
    page.locator('#fab').wait_for()
    open_settings(page)
    expect(summary).to_contain_text('原生模式')
    summary.click()
    block.locator('[data-act="ai-tools-off"]').click()
    expect(summary).to_contain_text('兼容模式')
    page.reload()
    page.locator('#fab').wait_for()
    open_settings(page)
    expect(summary).to_contain_text('兼容模式')
    assert len(requests) == 4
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
