"""长答案和仅重总结在真实视口内的交付。只读虚构日记，模型请求全部在本机拦截。"""
import json
from datetime import datetime, timezone
from pathlib import Path
from compat_model import action, dictionary, use_compatible
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from test_chat_resume import wait_for_draft
from test_life_ai import URL, open_life
from test_life_browse import seed
from test_mcp_answers import MODEL

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/task-delivery'
MEMORY = '我喜欢在北海公园拍荷花。'
QUESTION = '拍荷花时应该注意什么？看看我的日记。'
LEAD = '去湖边拍荷花，早上光线比较柔和。'
FINAL = LEAD + '\n\n' + '\n'.join(
    f'- 观景台 {i}。日记里提到，湖边荷花每天清晨都带着水珠，早上光线比较柔和。' for i in range(1, 15)
)


def run(browser, width):
    picked = width in (390, 1280)
    theme = 'dark' if width == 390 else 'light'
    ctx = browser.new_context(viewport={'width': width, 'height': 780}, color_scheme=theme,
                              timezone_id='Asia/Shanghai', service_workers='block', reduced_motion='reduce',
                              has_touch=width < 500, is_mobile=width < 500)
    use_compatible(ctx)
    page = ctx.new_page()
    page.clock.set_fixed_time(datetime(2026, 12, 16, 6, tzinfo=timezone.utc))
    page.set_default_timeout(6000)
    errors, calls = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))

    def intercept(route):
        req = route.request
        if urlsplit(req.url)[:2] == urlsplit(URL)[:2] and req.method == 'GET':
            return route.continue_()
        if req.url != MODEL or req.method != 'POST':
            errors.append('unexpected request')
            return route.abort()
        payload = req.post_data_json
        calls.append(payload)
        if len(calls) < 3:
            name, args = [('open_records', {'sources': ['diary']}),
                          ('query_life', {'sources': ['diary'], 'from': '2026-12-01', 'to': '2026-12-15',
                                          'terms': ['荷花']})][len(calls) - 1]
            assert any(d['代号'] == name for d in dictionary(payload))
            msg, reason = action(name, args), 'stop'
        elif len(calls) == 3:
            return route.fulfill(status=503, json={'error': 'private_failure'})
        else:
            msg, reason = {'content': FINAL}, 'stop'
        route.fulfill(json={'choices': [{'message': msg, 'finish_reason': reason}]})

    def capture(stage, conclusion):
        page.wait_for_timeout(400)
        page.screenshot(path=OUT / f'{stage}-{width}.png', animations='disabled')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
        assert bubble.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
        line = bubble.locator('.chat-message-text').evaluate("""(el, conclusion) => {
          const clip=el.closest('#life-chat-messages').getBoundingClientRect();
          const nodes=document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let text;
          while ((text=nodes.nextNode()) && !text.data.includes(conclusion)) {}
          if (!text) throw new Error('没有找到结论或缺项');
          const range=document.createRange();
          const start=text.data.indexOf(conclusion);
          range.setStart(text, start);
          range.setEnd(text, start+conclusion.length);
          const line=range.getBoundingClientRect();
          return [line.top - clip.top, clip.bottom - line.bottom];
        }""", conclusion)
        assert min(line) >= 10, (stage, width, line)

    ctx.route('**/*', intercept)
    try:
        open_life(page)
        seed(page, True, theme, 1)
        page.evaluate("""async memory => {
          const db=await new Promise(ok=>{const r=indexedDB.open('GleamDB');r.onsuccess=()=>ok(r.result)});
          const tx=db.transaction(['settings','lifeNotes'],'readwrite');
          const set=(key,value)=>tx.objectStore('settings').put({key,value,updatedAt:1});
          set('life.autoRecall', true);
          set('life.personalMemories',[{id:crypto.randomUUID(),text:memory,updatedAt:1}]);
          for(let i=1;i<=14;i++){
            const stamp=+new Date(2026,11,i,9);
            tx.objectStore('lifeNotes').put({id:100+i,kind:'diary',title:'观景台 '+i,
              body:'湖边荷花每天清晨都带着水珠，早上光线比较柔和。',
              occurredAt:stamp,createdAt:stamp,updatedAt:stamp,deletedAt:0});
          }
          await new Promise(ok=>tx.oncomplete=ok);
          db.close();
        }""", MEMORY)
        page.locator('[data-life-chat]').click()
        page.locator('#life-chat-input').fill(QUESTION)
        if picked:
            page.locator('[data-chat-memory]').click()
            page.locator('[data-memory-pick]').click()
            expect(page.locator('[data-chat-unpick]')).to_be_visible()
        page.locator('[data-life-chat-send]').click()
        sheet = page.locator('#sheet.open')
        yes = sheet.locator('[data-task-yes]')
        expect(yes).to_have_text('仅本次读取')
        yes.click()
        expect(sheet).to_contain_text('光线比较柔和')
        yes.click()
        bubble = page.locator('#life-chat-messages .assistant').last
        retry = bubble.locator('[data-task-retry]')
        expect(retry).to_be_enabled()
        assert len(calls) == 3 and MEMORY in json.dumps(calls[0], ensure_ascii=False)
        expect(bubble.locator('.chat-speaker')).to_contain_text('已参考记忆')
        expect(bubble.locator('[data-task-receipt] details[open]')).to_have_count(0)
        expect(bubble.locator('.task-preview')).to_have_count(0)
        capture('partial', '模型服务暂时不可用')
        retry.click()
        expect(yes).to_have_text('重新总结')
        approved = sheet.locator('.task-review details pre').text_content()
        assert (MEMORY in approved) == picked
        assert (MEMORY in sheet.locator('.task-review > pre').inner_text()) == picked
        page.wait_for_timeout(350)
        page.screenshot(path=OUT / f'approval-{width}.png', animations='disabled')
        expect(yes).to_be_in_viewport(ratio=1)
        yes.click()
        expect(bubble).to_contain_text(LEAD)
        expect(retry).to_have_count(0)
        assert len(calls) == 4 and not dictionary(calls[-1])
        assert [m['content'] for m in calls[-1]['messages'] if m['role']=='user'] == [approved]
        capture('summary', LEAD)
        assert ('已参考记忆' in bubble.locator('.chat-speaker').inner_text()) == picked
        draft = wait_for_draft(page, lambda d: d.get('messages') and LEAD in d['messages'][-1]['content'])
        assert draft['messages'][-1]['memoryContext'] and MEMORY not in json.dumps(draft, ensure_ascii=False)
        jump = page.locator('[data-chat-jump]')
        expect(jump).to_be_visible()
        viewport = page.locator('#life-chat-messages').bounding_box()
        assert jump.bounding_box()['y'] >= viewport['y'] + viewport['height'] - 1
        jump.click()
        expect(bubble.locator('[data-task-receipt] summary')).to_be_in_viewport()
        open_life(page)
        page.locator('[data-life-chat]').click()
        expect(bubble).to_contain_text(LEAD)
        expect(bubble.locator('.chat-speaker')).to_contain_text('本轮涉及记忆')
        assert not errors and len(calls) == 4
        print('PASS task delivery', width, 'selected' if picked else 'automatic', flush=True)
    finally:
        ctx.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for width in (360, 390, 430, 1280):
            run(browser, width)
        browser.close()
