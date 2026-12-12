"""仅用虚构对话验证聊天记忆，拦截所有外部请求。"""
import json
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from test_life_ai import URL, configure, open_life, read_rows

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/life-companion'
FACT = '我喜欢在北海公园拍荷花。'
QUESTION = '拍荷花时应该注意什么？'


def run(page, width):
    payloads, errors = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))

    def intercept(route):
        request = route.request
        url = urlsplit(request.url)
        if url.netloc == urlsplit(URL).netloc:
            route.continue_()
        elif request.url == 'https://life-ai.invalid/v1/chat/completions' and request.method == 'POST':
            payloads.append(request.post_data_json)
            reply = {'reply': '我喜欢在山里拍日落。', 'readyToSummarize': False}
            route.fulfill(json={'choices': [{'message': {'content': json.dumps(reply, ensure_ascii=False)}}]})
        else:
            errors.append(f'意外请求 {request.method} {url.netloc}')
            route.abort()

    page.route('**/*', intercept)
    open_life(page)
    configure(page)
    if width == 390:
        page.evaluate("document.documentElement.style.setProperty('--seed-type', '1.25')")
    page.locator('[data-life-chat]').click()
    memory = page.locator('[data-chat-memory]')
    expect(memory).to_be_visible()
    items = page.locator('[data-memory-item] p')
    remember = page.locator('[data-memory-toggle="life.autoRemember"]')
    recall = page.locator('[data-memory-toggle="life.autoRecall"]')
    close = page.locator('[data-memory-close]')
    messages = page.locator('#life-chat-messages')

    def send(turn, text, *, remembered=False, cancel_pick=False):
        if turn > 1:
            page.locator('[data-chat-start]').click()
            expect(messages.locator('.chat-welcome')).to_be_visible()
        assert len(payloads) == turn - 1, '本机记忆管理和新建会话不能调用 AI'
        if cancel_pick:
            memory.click()
            page.locator('[data-memory-pick]').click()
            page.locator('[data-chat-unpick]').click()
            expect(page.locator('[data-chat-unpick]')).to_be_hidden()
        page.locator('#life-chat-input').fill(text)
        page.locator('[data-life-chat-send]').click()
        expect(messages.locator('[data-chat-regenerate]')).to_be_enabled()
        assert len(payloads) == turn, '每次发送应只有一次请求'
        request = payloads[-1]
        assert [m['role'] for m in request['messages']] == ['system', 'user']
        content = request['messages'][-1]['content']
        if remembered:
            assert json.loads(content) == {'相关记忆': FACT, '当前消息': text}
            assert not request.get('tools')
            expect(messages).to_contain_text('已参考记忆')
        else:
            assert content == text
            expect(messages).not_to_contain_text('已参考记忆')
        if text != FACT:
            expect(messages).not_to_contain_text(FACT)

    # 首次完成回复后，只有用户的偏好被记住。关闭自动记忆不影响既有记忆的引用。
    send(1, FACT)
    page.locator('#toast.show').wait_for(state='hidden')
    assert page.locator('.chat-compose-tools').evaluate('el => el.scrollWidth <= el.clientWidth + 1')
    memory.click()
    expect(items).to_have_text([FACT])
    expect(remember).to_have_attribute('aria-checked', 'true')
    expect(recall).to_have_attribute('aria-checked', 'true')
    assert page.locator('.personal-memory').evaluate('el => el.scrollWidth <= el.clientWidth + 1')
    if width == 390:
        expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
    page.screenshot(path=str(OUT / f'memory-{width}.png'), animations='disabled')
    remember.click()
    expect(remember).to_have_attribute('aria-checked', 'false')
    close.click()
    send(2, '我喜欢每天在河边慢跑。')
    send(3, QUESTION, cancel_pick=True)
    send(4, QUESTION, remembered=True)

    memory.click()
    expect(items).to_have_text([FACT])
    expect(remember).to_have_attribute('aria-checked', 'false')
    recall.click()
    expect(recall).to_have_attribute('aria-checked', 'false')
    close.click()
    send(5, QUESTION)

    # 再次开启自动使用，取消删除保留记忆，确认删除后同题也不能带入。
    memory.click()
    expect(items).to_have_text([FACT])
    expect(recall).to_have_attribute('aria-checked', 'false')
    recall.click()
    expect(recall).to_have_attribute('aria-checked', 'true')
    page.locator('[data-memory-delete]').click()
    page.locator('#dialog-scrim [data-act="cancel"]').click()
    expect(items).to_have_text([FACT])
    page.locator('[data-memory-delete]').click()
    page.locator('#dialog-scrim [data-act="ok"]').click()
    expect(page.locator('[data-memory-count]')).to_have_text('还没有记忆')
    close.click()
    send(6, QUESTION)
    assert not any(row['key'] == 'life.personalMemories' for row in read_rows(page, 'settings'))
    assert len(payloads) == 6 and not errors, errors


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            for width in (360, 390, 400, 430, 1280):
                context = browser.new_context(viewport={'width': width, 'height': 890},
                                              timezone_id='Asia/Shanghai', service_workers='block',
                                              color_scheme='dark' if width == 390 else 'light',
                                              has_touch=width < 500, device_scale_factor=3 if width == 400 else 1)
                try:
                    page = context.new_page()
                    page.set_default_timeout(10000)
                    run(page, width)
                    print('PASS life companion', width, flush=True)
                finally:
                    context.close()
        finally:
            browser.close()
