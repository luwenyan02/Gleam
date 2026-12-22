"""v2.2.0 授权、模型回传与账单卡片真实性 E2E 专项验收（360px 浅色、390px 暗色 1.25x、430px 浅色、1280px 桌面）。"""
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from test_browser_usability import assert_usable
from test_life_ai import open_life

URL = os.environ.get('GLEAM_E2E_URL', 'http://127.0.0.1:4617/')
OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/consent-audit'


def tc(cid, name, args):
    return {
        'id': cid,
        'type': 'function',
        'function': {'name': name, 'arguments': json.dumps(args, ensure_ascii=False)},
    }


def seed_audit_data(page, theme='light', scale=1.0):
    page.evaluate(
        """async ({ theme, scale }) => {
          document.documentElement.dataset.theme = theme;
          if (scale !== 1) document.documentElement.style.fontSize = `${Math.round(scale * 100)}%`;
          sessionStorage.setItem('gleam-secret:ai.apiKey', 'synthetic-audit-key');
          const db = await new Promise(resolve => {
            const req = indexedDB.open('GleamDB');
            req.onsuccess = () => resolve(req.result);
          });
          const tx = db.transaction(['settings', 'categories', 'entries', 'habits', 'habitChecks'], 'readwrite');
          const stamp = +new Date(2026, 10, 10, 12);
          const set = (key, value) => tx.objectStore('settings').put({ key, value, updatedAt: stamp });
          set('life.aiEnabled', true);
          set('life.autoRecall', true);
          set('ai.baseUrl', 'https://dashscope.aliyuncs.com/compatible-mode/v1');
          set('ai.model', 'qwen4-max');
          set('life.assistantPlans', [{
            id: '00000000-0000-4000-8000-000000000777',
            sessionKey: 'life:plans',
            title: '预约牙科',
            date: '2026-12-03',
            note: '带旧病历和医保卡',
            updatedAt: stamp,
          }]);
          tx.objectStore('categories').put({ id: 9201, name: '居家', kind: 'expense', icon: 'home', sortOrder: 1 });
          const addEntry = (id, day, amount, note) => tx.objectStore('entries').put({
            id, type: 'expense', amount, categoryId: 9201, accountId: 1, note,
            reimburseStatus: 'none', deletedAt: 0, createdAt: stamp, updatedAt: stamp,
            occurredAt: +new Date(2026, 10, day, 12),
          });
          addEntry(2101, 2, 11025, '收纳箱');
          addEntry(2102, 4, 6280, '台灯');
          addEntry(2103, 6, 2640, '保鲜盒');
          addEntry(2104, 18, 3150, '晾衣架');

          tx.objectStore('habits').put({ id: 401, name: '展签校对', icon: 'check', color: '#4caf50', createdAt: stamp, updatedAt: stamp });
          tx.objectStore('habitChecks').put({ id: 901, habitId: 401, day: '2026-11-05', checkAt: stamp });
          tx.objectStore('habitChecks').put({ id: 902, habitId: 401, day: '2026-11-12', checkAt: stamp });
          await new Promise((ok, fail) => { tx.oncomplete = ok; tx.onabort = () => fail(tx.error); });
          db.close();
        }""",
        {'theme': theme, 'scale': scale},
    )


def run(browser, width, dark=False, scale=1.0):
    ctx = browser.new_context(
        viewport={'width': width, 'height': 844},
        color_scheme='dark' if dark else 'light',
        timezone_id='Asia/Shanghai',
        service_workers='block',
        reduced_motion='reduce',
        has_touch=width < 500,
        is_mobile=width < 500,
    )
    page = ctx.new_page()
    page.clock.set_fixed_time(datetime(2026, 11, 30, 6, tzinfo=timezone.utc))
    page.set_default_timeout(9000)
    errors, requests = [], []
    page.on('pageerror', lambda e: errors.append(str(e)))
    script = []

    def push_script(items):
        script.clear()
        script.extend(items)

    def intercept(route):
        req = route.request
        if urlsplit(req.url)[:2] == urlsplit(URL)[:2] and req.method == 'GET':
            return route.continue_()
        headers = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*'}
        if req.method == 'OPTIONS':
            return route.fulfill(status=204, headers=headers)
        payload = req.post_data_json
        requests.append({'payload': payload, 'raw': req.post_data})
        assert script, f'非预期模型请求：{payload}'
        handler = script.pop(0)
        msg = handler(payload) if callable(handler) else handler
        reason = 'tool_calls' if 'tool_calls' in msg else 'stop'
        route.fulfill(headers=headers, json={'choices': [{'message': msg, 'finish_reason': reason}]})

    ctx.route('**/*', intercept)
    open_life(page)
    seed_audit_data(page, 'dark' if dark else 'light', scale)

    page.locator('[data-life-chat]').click()
    chat = page.locator('#sp-life-chat')
    sheet = page.locator('#sheet.open')
    input_box = chat.locator('#life-chat-input')
    send_btn = chat.locator('[data-life-chat-send]')
    OUT.mkdir(parents=True, exist_ok=True)
    tag = f'{width}-{"dark125" if dark else "light"}'

    def send(text):
        input_box.fill(text)
        send_btn.click()

    def check_sheet_usable(shot_name=None):
        assert_usable(page, '#sheet.open')
        for btn in sheet.locator('[data-task-choice]').all():
            box = btn.bounding_box()
            assert box and box['width'] >= 44 and box['height'] >= 44, (tag, box)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), tag
        if shot_name and width in (360, 390):
            page.wait_for_timeout(180)
            page.screenshot(path=str(OUT / f'{shot_name}-{tag}.png'), animations='disabled')

    # 1. 习惯打卡对照：「只看本机」零后续模型/联网请求，追问不泄露；「发送汇总」仅发名称+天数+首末日期
    before_reqs = len(requests)
    push_script([
        {
            'tool_calls': [
                tc('h1', 'query_habits', {'from': '2026-11-01', 'to': '2026-11-30', 'terms': []}),
                tc('w1', 'web_search', {'query': '今日公开天气'}),
            ]
        },
    ])
    send('看看我十一月习惯打卡')
    expect(sheet).to_contain_text('允许读取习惯打卡？')
    sheet.locator('[data-task-yes]').click()
    expect(sheet).to_contain_text('核对发给模型的习惯打卡')
    expect(sheet.locator('[data-task-preview]')).to_contain_text('含名称、天数与首末日期，不含逐日日期')
    expect(sheet.locator('[data-task-choice="summary"]')).to_have_attribute('aria-pressed', 'true')
    check_sheet_usable('result-review-habits')
    sheet.locator('[data-task-no]').click()
    expect(sheet).to_have_count(0)
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('本次结果仅在本机查看，未发给模型')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('展签校对')
    assert len(requests) == before_reqs + 1, '选「只看本机」后不得再发模型或联网请求'

    def check_no_local_only_leak(payload):
        raw = json.dumps(payload['messages'], ensure_ascii=False)
        assert '展签校对' not in raw
        assert '2026-11-05' not in raw
        return {'content': '上一轮仅在本机查看，如需分析请重新核对发送。'}

    push_script([check_no_local_only_leak])
    send('刚才打卡是什么？')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('重新核对发送')

    # 2. 账单汇总 vs 逐笔切换 + 卡片真实状态 + 有界免重弹读授 + 全历史重弹读授 + 同轮混合交付
    chat.locator('[data-chat-start]').click()
    expect(chat.locator('.chat-welcome')).to_be_visible()

    def check_ledger_summary_wire(payload):
        tool_msg = [m for m in payload['messages'] if m.get('role') == 'tool'][-1]['content']
        assert '"rows"' not in tool_msg
        assert '收纳箱' not in tool_msg
        assert '23095' in tool_msg
        return {'content': '十一月居家共 4 笔，净支出 230.95 元。'}

    push_script([
        {'tool_calls': [tc('l1', 'query_ledger', {'queries': [{'from': '2026-11-01', 'to': '2026-11-30', 'types': ['expense'], 'where': []}]})]},
        check_ledger_summary_wire,
    ])
    send('十一月花了多少？')
    expect(sheet).to_contain_text('允许读取账单？')
    sheet.locator('[data-task-yes]').click()
    expect(sheet).to_contain_text('核对发给模型的账单')
    expect(sheet.locator('[data-task-choice="summary"]')).to_have_attribute('aria-pressed', 'true')
    expect(sheet.locator('[data-task-yes]')).to_have_text('发送汇总')
    check_sheet_usable('result-review-ledger-summary')

    # 切换逐笔明细：实时联动预览、发送原文与按钮文案
    sheet.locator('[data-task-choice="detail"]').click()
    expect(sheet.locator('[data-task-choice="detail"]')).to_have_attribute('aria-pressed', 'true')
    expect(sheet.locator('[data-task-yes]')).to_have_text('发送 4 笔明细')
    sheet.locator('.task-review details summary').click()
    expect(sheet.locator('[data-task-raw]')).to_contain_text('收纳箱')
    check_sheet_usable('result-review-ledger-detail')

    # 切回仅发送汇总并提交
    sheet.locator('[data-task-choice="summary"]').click()
    expect(sheet.locator('[data-task-raw]')).not_to_contain_text('收纳箱')
    sheet.locator('[data-task-yes]').click()
    expect(sheet).to_have_count(0)
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('230.95 元')
    card = chat.locator('[data-query-results]').last
    expect(card.locator('[data-delivery-status]')).to_have_text('已发送汇总，未发送逐笔明细')
    expect(card).not_to_contain_text('明细仅本机可见')

    # 同一来源有界改期 -> 免重复弹读授，直接进结果核对；同时验证同轮第 1 次已发、第 2 次选只看本机的混合状态卡
    push_script([
        {'tool_calls': [tc('m1', 'query_ledger', {'queries': [{'from': '2026-11-01', 'to': '2026-11-10', 'types': ['expense'], 'where': []}]})]},
        {'tool_calls': [tc('m2', 'query_ledger', {'queries': [{'from': '2026-11-11', 'to': '2026-11-30', 'types': ['expense'], 'where': []}]})]},
    ])
    send('分开看看上半月和下半月')
    # 不弹「允许读取账单？」，直接进结果核对
    expect(sheet).to_contain_text('核对发给模型的账单')
    sheet.locator('[data-task-yes]').click()
    expect(sheet).to_contain_text('核对发给模型的账单')
    sheet.locator('[data-task-no]').click()
    expect(sheet).to_have_count(0)
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('本轮较早获准的内容已发送；本次新增结果仅在本机查看，未发给模型')
    mixed_card = chat.locator('[data-query-results]').last
    expect(mixed_card.locator('[data-delivery-status]')).to_have_text('本次结果仅在本机查看')
    expect(mixed_card.locator('[data-turn-delivery]')).to_contain_text('已发送汇总，未发送逐笔明细')
    expect(mixed_card.locator('[data-turn-delivery]')).to_contain_text('本次结果仅在本机查看')
    if width in (360, 390):
        page.wait_for_timeout(180)
        page.screenshot(path=str(OUT / f'card-mixed-delivery-{tag}.png'), animations='disabled')

    # 扩大到全部历史 from="all" -> 必须重弹读授（明示全部历史）
    push_script([
        {'tool_calls': [tc('a1', 'query_ledger', {'queries': [{'from': 'all', 'to': '2026-11-30', 'types': ['expense'], 'where': [{'field': 'category', 'op': 'contains', 'values': ['居家']}]}]})]},
        {'content': '全部历史居家净支出 230.95 元。'},
    ])
    send('查全部历史居家支出')
    expect(sheet).to_contain_text('允许读取账单？')
    expect(sheet.locator('.task-review p')).to_contain_text('全部历史')
    sheet.locator('[data-task-yes]').click()
    expect(sheet).to_contain_text('核对发给模型的账单')
    sheet.locator('[data-task-yes]').click()
    expect(sheet).to_have_count(0)
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('230.95 元')

    # 3. 我的安排 query_plans：默认不含备注，切明细才含备注
    push_script([
        {'tool_calls': [tc('p1', 'query_plans', {'filter': 'upcoming'})]},
        {'content': '近期有 1 项安排：预约牙科。'},
    ])
    send('我近期有什么安排？')
    expect(sheet).to_contain_text('允许读取我的安排？')
    sheet.locator('[data-task-yes]').click()
    expect(sheet).to_contain_text('核对发给模型的我的安排')
    sheet.locator('.task-review details summary').click()
    expect(sheet.locator('[data-task-raw]')).not_to_contain_text('带旧病历和医保卡')
    sheet.locator('[data-task-choice="detail"]').click()
    expect(sheet.locator('[data-task-raw]')).to_contain_text('带旧病历和医保卡')
    sheet.locator('[data-task-choice="summary"]').click()
    sheet.locator('[data-task-yes]').click()
    expect(sheet).to_have_count(0)
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('预约牙科')

    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), tag
    assert not errors, errors
    ctx.close()


def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            for width, dark, scale in [
                (360, False, 1.0),
                (390, True, 1.25),
                (430, False, 1.0),
                (1280, False, 1.0),
            ]:
                run(browser, width, dark, scale)
        finally:
            browser.close()
    print('PASS v2.2.0 授权与账单卡片真实性 E2E（360 浅色 / 390 暗色 1.25x / 430 / 1280）')


if __name__ == '__main__':
    main()
