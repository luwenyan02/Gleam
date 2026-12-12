"""虚构记录离线回顾，各尺寸验证日期选择、精选、原文、返回和隐私边界。"""
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from test_life_ai import URL, open_life, read_rows, set_life_ai_enabled

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/life-review'
SEED = """async () => {
  const db = await new Promise((ok, fail) => {
    const r = indexedDB.open('GleamDB'); r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error);
  });
  const tx = db.transaction('lifeNotes','readwrite'), notes = tx.objectStore('lifeNotes');
  const put = (id, day, title, body, more = {}) => notes.put({
    id, kind:'diary', title, body, createdAt:1, updatedAt:1, deletedAt:0,
    occurredAt:new Date(2026, 2, day, 7).getTime(), ...more
  });
  put(301,1,'第一场春雨','楼下的玉兰开了。',{tags:['聊天随记','散步'], mood:'平静',
    originalBody:'私密原话', conversation:[{role:'user',content:'私密原话'}], linkedAmount:874521});
  put(302,10,'又走到旧书店','找到一本找了好久的诗集。',{tags:['聊天随记','散步']});
  put(303,18,'路边小摊','手工捏的陶碗。',{tags:['聊天随记','散步'],mood:'开心'});
  put(304,24,'谁在唱歌','周末去听了露天演奏会。',{tags:['音乐']});
  put(305,29,'拾光 <b>相册</b>','☀'.repeat(1000),{kind:'photo',photoRefs:[1,2]});
  put(306,3,'私密记录','不可见',{aiExcluded:true});
  put(307,4,'已删除','不可见',{deletedAt:1});
  put(308,5,'打卡','不可见',{kind:'habit'});
  put(309,30,'往年晚霞','晚风里有桂花香。',{occurredAt:new Date(2025,2,30).getTime()});
  put(310,1,'第一场雪','雪落下来。',{occurredAt:new Date(2026,0,1).getTime()});
  for (let i=0; i<30; i++) put(400+i,2,'虚构记录 '+i,'书店门口的猫。',{tags:['聊天随记']});
  await new Promise((ok, fail) => { tx.oncomplete = ok; tx.onabort = () => fail(tx.error); });
  db.close();
}"""


def run(page, width):
    errors, external = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    def local_only(route):
        url = urlsplit(route.request.url)
        if url.scheme in ('http', 'https') and url.netloc != urlsplit(URL).netloc:
            external.append(url.netloc)
            route.abort()
        else:
            route.continue_()
    page.route('**/*', local_only)
    page.clock.set_fixed_time(datetime.fromisoformat('2026-03-30T12:00:00+08:00'))
    open_life(page)
    set_life_ai_enabled(page, False)
    page.evaluate(SEED)
    before = read_rows(page, 'lifeNotes')
    if width == 390:
        page.evaluate("""() => {
          document.documentElement.dataset.theme='dark';
          document.documentElement.style.setProperty('--seed-type','1.25');
        }""")
    trigger = page.locator('[data-life-review]')
    trigger.click()
    root = page.locator('#sp-life-review')
    expect(root.locator('[data-lr-note]')).to_have_count(5)
    expect(root).to_contain_text('35 条片段')
    expect(root).to_contain_text('3 天')
    expect(root).to_contain_text('散步')
    expect(root).to_contain_text('拾光 <b>相册</b>')
    for hidden in ('私密', '不可见', '8,745.21', '聊天随记'):
        expect(root).not_to_contain_text(hidden)
    expect(root.locator('[data-lr-next]')).to_be_disabled()
    page.wait_for_timeout(350)
    assert root.locator('.sub-body').evaluate('e => e.scrollWidth <= e.clientWidth')
    assert root.locator('button:visible').evaluate_all(
        'els => els.every(el => el.offsetHeight >= 44 && el.offsetWidth >= 44)')
    page.screenshot(path=str(OUT / f'month-{width}.png'), animations='disabled')

    first = root.locator('[data-lr-note="301"]')
    first.click()
    expect(page.locator('#sheet.open')).to_contain_text('楼下的玉兰开了。')
    page.keyboard.press('Escape')
    expect(first).to_be_focused()
    root.locator('[data-lr-toggle]').click()
    expect(root.locator('[data-lr-note="400"]')).to_be_visible()
    root.locator('[data-lr-more]').click()
    expect(root.locator('[data-lr-note]')).to_have_count(35)
    expect(root).not_to_contain_text('不可见')
    root.locator('[data-lr-toggle]').click()
    expect(root.locator('[data-lr-note]')).to_have_count(5)

    root.locator('[data-lr-prev]').click()
    expect(root.locator('[data-lr-empty]')).to_be_visible()
    root.locator('[data-lr-next]').click()
    root.locator('[data-lr-period]').click()
    page.locator('.dw-confirm').click()
    page.locator('.dw-panel').wait_for(state='detached')
    root.locator('[data-lr-mode="year"]').click()
    expect(root.locator('[data-lr-note]')).to_have_count(2)
    expect(root).to_contain_text('第一场雪')
    root.locator('[data-lr-period]').click()
    root.locator('.picker-item[data-value="2025"]').click()
    expect(root).to_contain_text('往年晚霞')
    root.locator('.picker-mask').wait_for(state='detached')
    root.locator('[data-lr-mode="today"]').click()
    expect(root).to_contain_text('1 年前的今天')
    expect(root.locator('[data-lr-note]')).to_have_count(1)
    expect(root.locator('[data-lr-note="309"]')).to_be_visible()
    page.screenshot(path=str(OUT / f'today-{width}.png'), animations='disabled')
    root.locator('[data-act="back"]').click()
    expect(root).to_have_count(0)
    expect(trigger).to_be_focused()
    assert before == read_rows(page, 'lifeNotes')
    assert not external and not errors, (external, errors)


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            for width in (360, 390, 400, 430, 1280):
                context = browser.new_context(viewport={'width': width, 'height': 890},
                                              timezone_id='Asia/Shanghai', service_workers='block',
                                              has_touch=width < 500, device_scale_factor=3 if width == 400 else 1)
                try:
                    page = context.new_page()
                    page.set_default_timeout(10000)
                    run(page, width)
                    print('PASS life review', width, flush=True)
                finally:
                    context.close()
        finally:
            browser.close()
