"""拾光待办与心愿共用入口、按日期分组筛选、增删改撤销与聊天拾光代办互通回归。"""
from datetime import datetime, timezone
from pathlib import Path
import re
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from test_browser_usability import assert_usable
from test_life_ai import URL, open_life, read_rows

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/assistant-plans'


def run(browser, width):
    dark = width == 390
    ctx = browser.new_context(
        viewport={'width': width, 'height': 844},
        timezone_id='Asia/Shanghai',
        color_scheme='dark' if dark else 'light',
        reduced_motion='reduce',
        has_touch=width < 500,
        is_mobile=width < 500,
        service_workers='block',
    )
    page = ctx.new_page()
    page.clock.set_fixed_time(datetime(2026, 12, 18, 6, tzinfo=timezone.utc))
    page.set_default_timeout(9000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    def intercept(route):
        req = route.request
        if req.method == 'GET' and urlsplit(req.url)[:2] == urlsplit(URL)[:2]:
            return route.continue_()
        errors.append(f'{req.method} {req.url}')
        route.abort()

    ctx.route(re.compile(r'^(?!' + re.escape(URL.rstrip('/') + '/') + r')https?://'), intercept)
    open_life(page)

    page.evaluate(
        """async dark => {
          if (dark) document.documentElement.dataset.theme = 'dark';
          const db = await new Promise(ok => { const q = indexedDB.open('GleamDB'); q.onsuccess = () => ok(q.result); });
          const tx = db.transaction('settings', 'readwrite');
          const t = +new Date('2026-12-18T10:00:00');
          tx.objectStore('settings').put({
            key: 'life.assistantPlans',
            updatedAt: t,
            value: [
              { id: '00000000-0000-4000-8000-000000000011', sessionKey: 'chat:new', title: '阅读计划', date: '2026-12-28', note: '晚间安静读两章', updatedAt: t + 10 },
              { id: '00000000-0000-4000-8000-000000000012', sessionKey: 'life:plans', title: '周日采买', date: '2026-12-20', note: '牛奶和蔬菜', updatedAt: t + 2 },
              { id: '00000000-0000-4000-8000-000000000013', sessionKey: 'life:plans', title: '整理书桌', date: '2026-12-18', note: '清理票据', updatedAt: t + 5 },
              { id: '00000000-0000-4000-8000-000000000014', sessionKey: 'life:plans', title: '想学水彩画', date: '', note: '先挑颜料盒', updatedAt: t + 4 },
              { id: '00000000-0000-4000-8000-000000000015', sessionKey: 'chat:old', title: '寄出明信片', date: '2026-12-10', note: '给外婆', updatedAt: t + 1 },
            ],
          });
          await new Promise(ok => tx.oncomplete = ok);
          db.close();
        }""",
        dark,
    )

    page.locator('[data-page="page-mine"]').click()
    page.locator('[data-page="page-life"]').click()
    assert_usable(page, '#page-life')
    entry = page.locator('[data-life-lists]')
    expect(entry.locator('[data-list-due]')).to_have_text('2')
    expect(entry).to_have_accessible_name(re.compile(r'待办.*心愿.*今天 1.*已过期 1.*近期 2'))
    expect(page.locator('.lf-tools button')).to_have_count(4)
    OUT.mkdir(parents=True, exist_ok=True)
    page.wait_for_timeout(120)
    page.screenshot(path=str(OUT / f'life-bar-{width}.png'), animations='disabled')
    entry.click()
    plans_page = page.locator('#sp-life-lists.open')
    plans_page.wait_for()
    plan_tab = plans_page.locator('[data-list-tab="plans"]')
    wish_tab = plans_page.locator('[data-list-tab="wishes"]')
    expect(plan_tab).to_have_attribute('aria-selected', 'true')
    expect(plans_page.locator('[data-plan-add]')).to_have_accessible_name('新建待办')
    expect(plans_page.locator('[data-plan-group]')).to_have_count(4)
    assert plans_page.locator('[data-plan-group]').evaluate_all(
        "els => els.map(el => el.dataset.planGroup)"
    ) == ['today', 'upcoming', 'undated', 'overdue']

    # 近期按日期升序（12-20 在 12-28 前），聊天来源标「来自聊天」
    upcoming_titles = plans_page.locator('[data-plan-group="upcoming"] strong').all_text_contents()
    assert upcoming_titles == ['周日采买', '阅读计划'], upcoming_titles
    expect(plans_page.locator('[data-plan-group="upcoming"]')).to_contain_text('来自聊天')
    assert_usable(page, '#sp-life-lists')

    OUT.mkdir(parents=True, exist_ok=True)
    page.wait_for_timeout(120)
    page.screenshot(path=str(OUT / f'plans-list-{width}.png'), animations='disabled')

    # 两个列表独立滚动。隐藏列表不应重置用户正在看的位置。
    page.set_viewport_size({'width': width, 'height': 530})
    plan_scroll = plans_page.locator('#ls-plans .sub-body')
    position = plan_scroll.evaluate('el => {el.scrollTop = 145; return el.scrollTop}')
    assert position > 0
    wish_tab.click()
    expect(plans_page.locator('[data-wish-query]')).to_be_hidden()
    plan_tab.click()
    assert plan_scroll.evaluate('el => el.scrollTop') == position
    page.set_viewport_size({'width': width, 'height': 844})

    # 按日期筛选与搜索
    plans_page.locator('[data-plan-filter="today"]').click()
    expect(plans_page.locator('[data-plan-edit]')).to_have_count(1)
    expect(plans_page.locator('[data-plan-list]')).to_contain_text('整理书桌')

    plans_page.locator('[data-plan-filter="upcoming"]').click()
    expect(plans_page.locator('[data-plan-edit]')).to_have_count(2)

    plans_page.locator('[data-plan-filter="undated"]').click()
    expect(plans_page.locator('[data-plan-list]')).to_contain_text('想学水彩画')

    plans_page.locator('[data-plan-filter="overdue"]').click()
    expect(plans_page.locator('[data-plan-list]')).to_contain_text('寄出明信片')

    plans_page.locator('[data-plan-filter="all"]').click()
    plans_page.locator('[data-plan-search]').click()
    plans_page.locator('[data-plan-query]').fill('阅读')
    expect(plans_page.locator('[data-plan-edit]')).to_have_count(1)
    # 两页各自保留筛选、搜索和新增入口，来回切换不增加返回层级。
    wish_tab.click()
    expect(plans_page.locator('[data-plan-query]')).to_be_hidden()
    expect(plans_page.locator('[data-plan-add]')).to_be_hidden()
    expect(plans_page.locator('[data-wish-add]')).to_have_accessible_name('记心愿')
    plans_page.locator('[data-wish-tab="已完成"]').click()
    plans_page.locator('[data-wish-search]').click()
    plans_page.locator('[data-wish-query]').fill('山林')
    wish_tab.press('ArrowLeft')
    expect(plan_tab).to_be_focused()
    expect(plans_page.locator('[data-plan-query]')).to_have_value('阅读')
    expect(plans_page.locator('[data-plan-edit]')).to_have_count(1)
    plan_tab.press('ArrowRight')
    expect(plans_page.locator('[data-wish-query]')).to_have_value('山林')
    expect(plans_page.locator('[data-wish-tab="已完成"]')).to_have_attribute('aria-pressed','true')
    plan_tab.click()
    plans_page.locator('[data-plan-query]').fill('不存在的待办')
    expect(plans_page.locator('[data-plan-list] .ws-empty')).to_contain_text('没有找到匹配的待办')
    plans_page.locator('[data-plan-search]').click()

    # 新建带未来日期的安排（2026-12-25）
    plans_page.locator('[data-plan-add]').click()
    sheet = page.locator('#sheet.open')
    sheet.locator('[data-plan-title]').fill('圣诞家庭聚餐')
    sheet.locator('[data-plan-note]').fill('提前订餐桌')
    sheet.locator('[data-plan-date]').click()
    wheel = page.locator('.dw-panel.dw-open[role="dialog"]')
    wheel.wait_for()
    wheel.locator('.dw-col').last.press('ArrowDown')  # 18 -> 19 (future)
    wheel.locator('.dw-confirm').click()
    wheel.wait_for(state='detached')
    assert_usable(page, '#sheet.open')
    sheet.locator('[data-plan-save]').click()
    expect(sheet).to_have_count(0)
    expect(plans_page.locator('[data-plan-group="upcoming"]')).to_contain_text('圣诞家庭聚餐')

    # 编辑标题并清除日期 -> 移入未定日期
    plans_page.locator('[data-plan-edit]', has_text='圣诞家庭聚餐').click()
    sheet.locator('[data-plan-title]').fill('新年家庭聚餐')
    sheet.locator('[data-plan-clear]').click()
    expect(sheet.locator('[data-plan-date]')).to_have_text('暂不填写')
    sheet.locator('[data-plan-save]').click()
    expect(sheet).to_have_count(0)
    expect(plans_page.locator('[data-plan-group="undated"]')).to_contain_text('新年家庭聚餐')

    # 删除并撤销恢复，再正式删除
    plans_page.locator('[data-plan-edit]', has_text='新年家庭聚餐').click()
    sheet.locator('[data-plan-remove]').click()
    page.locator('#dialog-scrim [data-act="ok"]').click()
    expect(sheet).to_have_count(0)
    expect(plans_page.locator('[data-plan-undo]')).to_be_visible()
    expect(plans_page.locator('[data-plan-list]')).not_to_contain_text('新年家庭聚餐')
    wish_tab.click()
    expect(plans_page.locator('[data-plan-undo]')).to_be_hidden()
    plan_tab.click()
    plans_page.locator('[data-plan-undo]').click()
    expect(plans_page.locator('[data-plan-list]')).to_contain_text('新年家庭聚餐')

    plans_page.locator('[data-plan-edit]', has_text='新年家庭聚餐').click()
    sheet.locator('[data-plan-remove]').click()
    page.locator('#dialog-scrim [data-act="ok"]').click()
    expect(plans_page.locator('[data-plan-list]')).not_to_contain_text('新年家庭聚餐')

    def stored_plans():
        row = next((r for r in read_rows(page, 'settings') if r.get('key') == 'life.assistantPlans'), None)
        return row['value'] if row else []

    assert len(stored_plans()) == 5

    # 返回「拾光」页并在聊天「拾光代办 -> 待办」确认共享同一份数据
    plans_page.locator('.sub-head [data-act="back"]').click()
    expect(plans_page).to_have_count(0)
    page.locator('#fab-life').click()
    page.locator('#sp-life-chat [data-chat-task]').click()
    page.locator('[data-assistant-action]').click()
    expect(sheet.locator('[data-action-plans]')).to_have_text('待办')
    sheet.locator('[data-action-plans]').click()
    expect(sheet).to_contain_text('整理书桌')
    expect(sheet).to_contain_text('手动添加')
    assert not errors, errors
    ctx.close()


def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            for width in (360, 390, 430, 1280):
                run(browser, width)
                print(f'PASS assistant plans {width}', flush=True)
        finally:
            browser.close()


if __name__ == '__main__':
    main()
