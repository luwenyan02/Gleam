"""从虚构对话生成本机日记。仅模拟文字聊天，禁止向真实服务发请求。"""
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from test_life_ai import OUT, URL, configure, open_life, read_rows, screenshot

FIRST = '今天下班路上，我又遇到了那只小橘猫。'
REFUSED = '今天吃到了一份柠檬派。别写进日记。'
OFF = '今天回家时，我听见了远处的钟声。'
LAST = '傍晚我在公园看见了新开的桂花。'


def run(browser, width):
    context = browser.new_context(viewport={'width': width, 'height': 880}, service_workers='block',
                                  timezone_id='Asia/Shanghai', color_scheme='dark' if width == 390 else 'light')
    page = context.new_page()
    page.set_default_timeout(10000)
    errors, external, calls = [], [], []
    page.on('pageerror', lambda error: errors.append(str(error)))

    def intercept(route):
        request = route.request
        if urlsplit(request.url).netloc == urlsplit(URL).netloc:
            route.continue_()
        elif request.url == 'https://life-ai.invalid/v1/chat/completions' and request.method == 'POST':
            calls.append(request.post_data_json)
            # 故意让助手的回复也像经历，防止被当作用户原话。
            reply = f'今天我在山顶看见了第{len(calls)}朵白云。'
            route.fulfill(json={'choices': [{'message': {'content': reply}}]})
        else:
            external.append(request.url)
            route.abort()

    def send(text, turn):
        page.locator('#life-chat-input').fill(text)
        page.locator('[data-life-chat-send]').click()
        expect(page.locator('.assistant .chat-message-text').last).to_have_text(f'今天我在山顶看见了第{turn}朵白云。')
        expect(page.locator('[data-life-chat-send]')).to_be_visible()
        expect(page.locator('#dialog-scrim.show, #sheet.open')).to_have_count(0)
        assert len(calls) == turn, '自动写日记不能产生额外请求'

    def toggle_diary(enabled):
        page.locator('[data-chat-memory]').click()
        toggle = page.locator('#sheet.open [data-memory-toggle="life.autoDiary"]')
        expect(toggle).to_have_attribute('aria-checked', str(not enabled).lower())
        toggle.click()
        expect(toggle).to_have_attribute('aria-checked', str(enabled).lower())
        page.locator('[data-memory-close]').click()
        page.locator('#sheet.open').wait_for(state='hidden')
        assert next(s['value'] for s in read_rows(page, 'settings') if s['key'] == 'life.autoDiary') is enabled

    def new_notes():
        return [note for note in read_rows(page, 'lifeNotes') if note['id'] not in existing]

    try:
        page.route('**/*', intercept)
        open_life(page)
        configure(page)
        existing = {note['id'] for note in read_rows(page, 'lifeNotes')}
        ledger = read_rows(page, 'entries')
        page.locator('[data-life-chat]').click()
        page.locator('#life-chat-input').wait_for()
        if width == 390:
            page.evaluate("""() => {
                document.documentElement.dataset.theme = 'dark';
                document.documentElement.style.setProperty('--seed-type', '1.3');
            }""")

        send(FIRST, 1)
        notes = new_notes()
        assert len(notes) == 1, '已完成的经历应直接保存为一篇聊天随记'
        first = notes[0]
        assert first['kind'] == 'diary' and first['body'] == FIRST and '聊天随记' in first['tags']
        assert not first['deletedAt'] and not first.get('conversation') and not first.get('photoRefs')
        send(REFUSED, 2)
        assert new_notes() == [first], '明确拒绝的整轮都要跳过'
        toggle_diary(False)
        send(OFF, 3)
        assert new_notes() == [first], '关闭后不应写入日记'
        toggle_diary(True)
        send(LAST, 4)
        automatic = new_notes()
        assert [note['body'] for note in automatic] == [FIRST, LAST], '重新开启后不能回填此前的聊天'

        # 关闭自动保存期间的经历仍可手动选择。拒绝的原话和助手的回复都不进片段。
        page.locator('[data-chat-fragments]').click()
        sheet = page.locator('#sheet.open')
        boxes = sheet.locator('[data-moment-fragment]')
        body = sheet.locator('[data-moment-body]')
        expect(boxes).to_have_count(3)
        expect(body).to_have_value('\n\n'.join([FIRST, OFF, LAST]))
        boxes.last.uncheck()
        selected = FIRST + '\n\n' + OFF
        expect(body).to_have_value(selected)
        sheet.locator('[data-moment-ai]').click()
        dialog = page.locator('#dialog-scrim.show')
        expect(dialog).to_contain_text(FIRST)
        expect(dialog).to_contain_text(OFF)
        expect(dialog).not_to_contain_text(LAST)
        expect(dialog).not_to_contain_text('柠檬派')
        dialog.locator('[data-act="cancel"]').click()
        expect(body).to_have_value(selected)
        assert len(calls) == 4 and new_notes() == automatic

        title, edited = '回家路上的两件事', '橘猫还在老地方，远处响起了钟声。'
        sheet.locator('[data-moment-title]').fill(title)
        body.fill(edited)
        sheet.locator('[data-moment-remember="1"]').click()
        expect(page.locator('#toast')).to_contain_text('已加入个人记忆')
        memory = next(s['value'] for s in read_rows(page, 'settings') if s['key'] == 'life.personalMemories')
        assert [item['text'] for item in memory] == [OFF]
        expect(body).to_have_value(edited)
        sheet.locator('[data-moment-exclude]').check()
        expect(sheet.locator('[data-moment-ai]')).to_be_disabled()
        screenshot(page, 'chat-diary-fragments', width, '#sheet.open')
        sheet.locator('[data-moment-save]').click()
        sheet.wait_for(state='hidden')
        saved = new_notes()
        assert saved[:-1] == automatic and saved[-1]['kind'] == 'diary'
        assert saved[-1]['title'] == title and saved[-1]['body'] == edited and saved[-1]['aiExcluded'] is True
        assert not saved[-1].get('conversation')
        assert any([m['content'] for m in draft.get('messages', []) if m['role'] == 'user']
                   == [FIRST, REFUSED, OFF, LAST] for draft in read_rows(page, 'lifeDrafts'))
        assert read_rows(page, 'entries') == ledger
        # 从聊天记忆入口检查三个开关与记忆，再核对自动日记已进入生活回顾，私密内容没有进入。
        page.locator('#sp-life-chat [data-act="back"]').click()
        page.locator('#sp-life-chat').wait_for(state='detached')
        page.locator('[data-life-chat]').click()
        page.locator('[data-chat-memory]').click()
        expect(page.locator('[data-memory-toggle][aria-checked="true"]')).to_have_count(3)
        expect(page.locator('[data-memory-item] p')).to_have_text([OFF])
        page.locator('[data-memory-close]').click()
        page.locator('#sp-life-chat [data-act="back"]').click()
        page.locator('#sp-life-chat').wait_for(state='detached')
        page.locator('[data-life-review]').click()
        page.locator('[data-lr-toggle]').click()
        review = page.locator('#sp-life-review')
        expect(review.locator(f'[data-lr-note="{first["id"]}"]')).to_contain_text('小橘猫')
        expect(review).not_to_contain_text(title)
        expect(review).not_to_contain_text('柠檬派')
        review.locator(f'[data-lr-note="{first["id"]}"]').click()
        expect(page.locator('#sheet.open')).to_contain_text(FIRST)
        assert len(calls) == 4 and not external and not errors, (len(calls), external, errors)
        print('PASS chat diary, local selection and privacy', width, flush=True)
    finally:
        context.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            for viewport in (360, 390, 400, 430, 1280):
                run(browser, viewport)
        finally:
            browser.close()
