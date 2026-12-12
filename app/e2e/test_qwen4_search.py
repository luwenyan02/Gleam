"""百炼文字搜索回归。仅使用拦截的合成 SSE，不接触真实服务和本机账本。"""
import json
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from test_browser_usability import assert_usable
from test_chat_web_search import BRIDGE, assert_no_search_info, finish
from test_life_ai import URL, configure, open_life, read_rows

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/qwen4-search'
BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
QUESTION = '先帮我查查今天的天气情况'
PRIVATE = '我喜欢在北京的胡同散步，暗号是橙舟。'


def send(page, question):
    page.locator('#life-chat-input').fill(question)
    page.locator('[data-life-chat-send]').click()


def request(page, count):
    page.wait_for_function('count => window.__searchRequests.length >= count', arg=count)
    calls = page.evaluate('window.__searchRequests')
    assert len(calls) == count, '每轮只允许发一次请求'
    payload = calls[-1]
    assert payload['body']['model'] == 'qwen4-max'
    assert payload['body']['stream'] is True
    body = json.dumps(payload['body'], ensure_ascii=False)
    assert '橙舟' not in body and '虚构周末散步' not in body
    return payload


def finish_weather(page, answer):
    # 模型结束正文后，计量会单独抵达。将计量 JSON 再拆成两个网络分块。
    page.evaluate(r'''text => {
      const emit = value => window.__searchController.enqueue(new TextEncoder().encode(value));
      emit('data: ' + JSON.stringify({choices:[{index:0,delta:{content:text}}]}) + '\n\n');
      emit('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
      emit('data: {"choices":[],"usage":{"x_tools":{"sea');
    }''', answer)
    expect(page.locator('[data-life-chat-stop]')).to_be_visible()
    assert_no_search_info(page)
    page.evaluate(r'''() => {
      window.__searchController.enqueue(new TextEncoder().encode('rch":{"count":1}}}}\n\ndata: [DONE]\n\n'));
      window.__searchController.close();
    }''')
    expect(page.locator('[data-life-chat-stop]')).to_be_hidden()
    expect(page.locator('.assistant .chat-message-text').last).to_have_text(answer)
    stored = next(d for d in read_rows(page, 'lifeDrafts') if d['messages'] and d['messages'][-1]['content'] == answer)
    assert stored['messages'][-1]['search']['status'] == 'searched'
    assert not stored['messages'][-1].get('memoryContext')
    assert_no_search_info(page)


def run(browser, width):
    context = browser.new_context(viewport={'width': width, 'height': 850}, service_workers='block',
                                  reduced_motion='reduce', timezone_id='Asia/Shanghai',
                                  color_scheme='dark' if width == 390 else 'light',
                                  device_scale_factor=3 if width == 400 else 1, has_touch=width < 500)
    external, errors = [], []

    def intercept(route):
        if urlsplit(route.request.url).netloc == urlsplit(URL).netloc:
            route.continue_()
        else:
            external.append(route.request.url)
            route.abort()

    context.route('**/*', intercept)
    page = context.new_page()
    page.set_default_timeout(10000)
    page.add_init_script(BRIDGE)
    page.on('pageerror', lambda error: errors.append(str(error)))
    try:
        open_life(page)
        configure(page)
        page.evaluate('''async ([base, text]) => {
          const db = await new Promise(resolve => {
            const r = indexedDB.open('GleamDB'); r.onsuccess = () => resolve(r.result);
          });
          const tx = db.transaction('settings', 'readwrite');
          const memory = {id: crypto.randomUUID(), text, updatedAt: Date.now()};
          for (const [key, value] of [['ai.baseUrl', base], ['ai.model', 'qwen4-max'],
               ['life.personalMemories', [memory]]]) tx.objectStore('settings').put({key, value});
          await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
          db.close();
        }''', [BASE, PRIVATE])
        if width == 390:
            page.evaluate('document.documentElement.style.setProperty("--seed-type", "1.3")')
        page.locator('[data-life-chat]').click()
        send(page, QUESTION)
        page.wait_for_function("window.__searchRequests.length || document.querySelector('.assistant .chat-message-text')")
        calls = page.evaluate('window.__searchRequests')
        if calls:
            payload = calls[0]
            reason = '未接入联网搜索' if '未接入联网搜索' in json.dumps(payload['body'], ensure_ascii=False) else '提前发送'
            raise AssertionError(f'缺少城市时应在本机追问，实际为 {payload["url"]} {reason}')
        expect(page.locator('.assistant .chat-message-text')).to_have_text('你想查哪个城市的天气？')
        expect(page.locator('[data-life-chat-stop]')).to_be_hidden()
        assert_no_search_info(page)

        send(page, '北京')
        payload = request(page, 1)
        assert payload['url'] == BASE + '/chat/completions'
        body = payload['body']
        assert body['enable_search'] is True and body['search_options']['forced_search'] is True
        assert body['include_tool_usage'] is True and body['stream_options']['include_usage'] is True
        assert 'tools' not in body
        query = json.dumps([m['content'] for m in body['messages'] if m['role'] == 'user'], ensure_ascii=False)
        assert all(word in query for word in ('北京', '今天', '天气')), query
        finish_weather(page, '北京合成预报，今天晴。')
        assert_usable(page, '#sp-life-chat')
        page.screenshot(path=str(OUT / f'weather-{width}.png'), animations='disabled')

        send(page, '帮我查查北京今天的天气情况。')
        direct = request(page, 2)
        assert direct['url'] == BASE + '/chat/completions'
        assert direct['body']['enable_search'] and direct['body']['search_options']['forced_search']
        assert '北京合成预报' not in json.dumps(direct['body']['messages'], ensure_ascii=False)
        finish_weather(page, '北京合成预报，上午晴。')

        send(page, '云是怎样形成的？')
        regular = request(page, 3)
        assert regular['url'] == BASE + '/responses'
        assert regular['body']['reasoning']['effort'] == 'low'
        assert regular['body']['tools'] == [{'type': 'web_search'}] and regular['body']['store'] is False
        finish(page, '水蒸气冷凝成小水滴。', searched=False)
        expect(page.locator('.assistant .chat-message-text').last).to_have_text('水蒸气冷凝成小水滴。')
        assert_no_search_info(page)
        assert page.evaluate('window.__searchRequests.length') == 3
        assert not external and not errors, (external, errors)
        print('PASS qwen4-max weather, split search usage, ordinary search and privacy', width, flush=True)
    finally:
        context.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            for viewport in (360, 390, 400, 430, 1280):
                run(browser, viewport)
        finally:
            browser.close()
