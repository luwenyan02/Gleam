"""agent-lite 浏览器全流程回归：试算排除/仅查看、错额提示、线性引用、多源拒签、aiExcluded 失效、重答截断、草稿撤销与自动选择工具与降级。"""
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from test_browser_usability import assert_usable
from test_life_ai import open_life, read_rows

URL = os.environ.get('GLEAM_E2E_URL', 'http://127.0.0.1:4617/')
OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/agent-lite'
MODEL_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'


def tc(cid, name, args):
    return {
        'id': cid,
        'type': 'function',
        'function': {'name': name, 'arguments': json.dumps(args, ensure_ascii=False)},
    }


def seed_lite(page, theme='light'):
    page.evaluate(
        """async theme => {
          document.documentElement.dataset.theme = theme;
          sessionStorage.setItem('gleam-secret:ai.apiKey', 'synthetic-lite-key');
          const db = await new Promise(resolve => {
            const req = indexedDB.open('GleamDB');
            req.onsuccess = () => resolve(req.result);
          });
          const tx = db.transaction(['settings', 'categories', 'entries', 'habits', 'habitChecks', 'lifeNotes'], 'readwrite');
          const stamp = +new Date(2026, 10, 10, 12);
          const set = (key, value) => tx.objectStore('settings').put({ key, value, updatedAt: stamp });
          set('life.aiEnabled', true);
          set('life.autoRecall', true);
          if (theme === 'dark') set('life.agentLite', false); // 旧设置不再影响聊天
          set('ai.baseUrl', 'https://dashscope.aliyuncs.com/compatible-mode/v1');
          set('ai.model', 'qwen4-max');
          set('life.wishes', [{
            id: crypto.randomUUID(), title: '保密心愿：海边灯塔', category: '想去', who: '', note: '私有心愿备注',
            createdAt: stamp, updatedAt: stamp, planned: true, archived: false, bills: [], visits: [],
          }, {
            id: crypto.randomUUID(), title: '雪中悍刀行', category: '追剧', who: '', note: '',
            createdAt: +new Date(2026, 9, 13, 12), updatedAt: +new Date(2026, 9, 13, 12),
            planned: true, archived: false,
            bills: [{ id: 1271, createdAt: 12710 }, { id: 1272, createdAt: 12720 }, { id: 1273, createdAt: 12730 }],
            visits: [],
          }]);
          tx.objectStore('categories').put({ id: 9101, name: '居家', kind: 'expense', icon: 'home', sortOrder: 1 });
          const addEntry = (id, day, amount, note, extra = {}) => tx.objectStore('entries').put({
            id, type: 'expense', amount, categoryId: 9101, accountId: 1, note,
            reimburseStatus: 'none', deletedAt: 0, createdAt: stamp, updatedAt: stamp,
            occurredAt: +new Date(2026, 10, day, 12), ...extra,
          });
          addEntry(1251, 2, 11025, '收纳箱');
          addEntry(1252, 4, 6280, '台灯');
          addEntry(1253, 5, 1520, '台灯部分退款', { refundFlag: true, refundOfEntryId: 1252 });
          addEntry(1255, 6, 2640, '保鲜盒');
          addEntry(1257, 8, 2380, '防滑垫');
          addEntry(1262, 10, 3150, '晾衣架');
          addEntry(1271, 11, 5299, '小象超市买螃蟹；收付款人：自己', { createdAt: 12710, occurredAt: +new Date(2026, 9, 11, 12), categoryId: 9102 });
          addEntry(1272, 13, 5200, '午餐', { createdAt: 12720, occurredAt: +new Date(2026, 9, 13, 12), categoryId: 9102 });
          addEntry(1273, 18, 7700, '利息', { type: 'income', createdAt: 12730, occurredAt: +new Date(2026, 9, 18, 12), categoryId: 9103 });

          tx.objectStore('habits').put({ id: 301, name: '晨跑', icon: 'run', color: '#4caf50', createdAt: stamp, updatedAt: stamp });
          tx.objectStore('habits').put({ id: 302, name: '手语练习', icon: 'hand', color: '#ff9800', createdAt: stamp, updatedAt: stamp });
          for (let d = 1; d <= 12; d++) {
            tx.objectStore('habitChecks').put({ id: 700 + d, habitId: 301, day: `2026-11-${String(d).padStart(2, '0')}`, checkAt: stamp });
          }
          for (const d of [10, 12, 14, 16]) {
            tx.objectStore('habitChecks').put({ id: 800 + d, habitId: 302, day: `2026-11-${String(d).padStart(2, '0')}`, checkAt: stamp });
          }
          tx.objectStore('lifeNotes').put({
            id: 501, kind: 'diary', title: '陶艺记事', body: '拉坯记录：青瓷釉料A3。',
            occurredAt: +new Date(2026, 10, 5, 20), createdAt: stamp, updatedAt: stamp, deletedAt: 0,
          });
          await new Promise((ok, fail) => { tx.oncomplete = ok; tx.onabort = () => fail(tx.error); });
          db.close();
        }""",
        theme,
    )


def check_scope_labels(page, chat, sheet, width):
    chips = sheet.locator('[data-scope-source]')
    names = ['账单', '心愿', '日记', '打卡', '待办', '记忆']
    expect(chips).to_have_text(names)
    for chip in chips.all():
        chip.click()
    expect(sheet.locator('[data-scope-summary]')).to_have_text('仅读：' + '、'.join(names))
    expect(sheet.locator('[data-scope-apply]')).to_have_text('确定范围（6）')
    boxes = [chip.bounding_box() for chip in chips.all()]
    assert all(b['width'] >= 44 and b['height'] >= 44 for b in boxes)
    assert len({round(b['y']) for b in boxes}) == 1
    assert max(b['width'] for b in boxes) - min(b['width'] for b in boxes) <= 1
    expect(page.locator('#toast')).to_have_css('opacity', '0')
    page.screenshot(path=str(OUT / f'scope-all-{width}.png'), animations='disabled')
    sheet.locator('[data-scope-apply]').click()
    expect(chat.locator('[data-task-mode] span')).to_have_text('本次 · ' + '、'.join(names))
    chat.locator('[data-chat-task]').click()
    expect(sheet.locator('[data-scope-source][aria-pressed=true]')).to_have_count(6)
    for chip in chips.all()[2:]:
        chip.click()


def run(browser, width):
    dark = width == 390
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
        if req.method != 'POST' or '/chat/completions' not in req.url:
            errors.append(f'非预期请求：{req.method} {req.url}')
            return route.abort()
        payload = req.post_data_json
        requests.append({'url': req.url, 'payload': payload, 'raw': req.post_data})
        assert '保密心愿' not in req.post_data
        assert script, f'脚本响应耗尽，收到：{payload.get("messages", [])[-1:]}'
        handler = script.pop(0)
        msg = handler(payload) if callable(handler) else handler
        if msg.get('unsupported'):
            return route.fulfill(status=400, headers=headers, json={'error': {'code': 'unsupported_parameter', 'param': 'tools'}})
        reason = 'tool_calls' if 'tool_calls' in msg else 'stop'
        body = {'choices': [{'message': {k: v for k, v in msg.items() if k != 'search_count'}, 'finish_reason': reason}]}
        if 'search_count' in msg:
            body['tool_usage'] = {'web_search': {'num_requests': msg['search_count']}}
        route.fulfill(headers=headers, json=body)

    ctx.route('**/*', intercept)
    open_life(page)
    seed_lite(page, 'dark' if dark else 'light')

    page.locator('[data-life-chat]').click()
    chat = page.locator('#sp-life-chat')
    sheet = page.locator('#sheet.open')
    send_btn = chat.locator('[data-life-chat-send]')
    input_box = chat.locator('#life-chat-input')

    def send(text):
        input_box.fill(text)
        send_btn.click()

    captured_consent_modal = False

    def approve_once(expected_title_frag):
        nonlocal captured_consent_modal
        expect(sheet).to_contain_text(expected_title_frag)
        expect(sheet.locator('.task-dest')).to_contain_text('阿里百炼 · qwen4-max')
        expect(sheet.locator('.task-dest')).not_to_contain_text('dashscope.aliyuncs.com')
        expect(sheet.locator('.task-review.task-review-compact')).to_have_count(1)
        expect(sheet.locator('.task-review details')).to_have_count(0)
        expect(sheet.locator('.task-review p')).to_contain_text('读取后可只看本机')
        assert sheet.inner_text().count('阿里百炼 · qwen4-max') == 1
        assert_usable(page, '#sheet.open')
        if not captured_consent_modal:
            captured_consent_modal = True
            OUT.mkdir(parents=True, exist_ok=True)
            page.wait_for_timeout(200)
            page.screenshot(path=str(OUT / f'consent-modal-{width}.png'), animations='disabled')
        sheet.locator('[data-task-yes]').click()

    def approve_result(expected_title_frag, choice=None):
        expect(sheet).to_contain_text('核对发给模型')
        expect(sheet).to_contain_text(expected_title_frag)
        expect(sheet.locator('.task-dest')).to_contain_text('阿里百炼 · qwen4-max')
        expect(sheet.locator('[data-task-no]')).to_have_text('只看本机')
        if choice:
            btn = sheet.locator(f'[data-task-choice="{choice}"]')
            btn.click()
            expect(btn).to_have_attribute('aria-pressed', 'true')
        assert_usable(page, '#sheet.open')
        sheet.locator('[data-task-yes]').click()
        expect(sheet).to_have_count(0)

    def check_layout(tag):
        page.wait_for_timeout(150)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), (width, tag)
        assert chat.locator('#life-chat-messages').evaluate('el => el.scrollWidth <= el.clientWidth + 1'), (width, tag)

    # 授权不自动勾选，选定后仅在当前聊天中生效，不把日记、逐笔金额混入自动发送。
    expect(chat.locator('[data-agent-dest]')).to_contain_text('阿里百炼 · qwen4-max')
    chat.locator('[data-chat-task]').click()
    sheet.locator('[data-scope-source=diary]').click()
    expect(sheet.locator('[data-session-send]')).to_be_hidden()
    for source in ['ledger','habits','plans','memory','wish']:
        sheet.locator(f'[data-scope-source={source}]').click()
    toggle = sheet.locator('[data-session-send]')
    expect(toggle).not_to_be_checked()
    toggle.check()
    expect(sheet.locator('[data-send-options]')).to_contain_text('逐笔金额仍需单独确认')
    expect(sheet.locator('[data-send-recipient]')).to_contain_text('qwen4-max')
    expect(sheet.locator('[data-send-range]')).to_have_value('month')
    OUT.mkdir(parents=True, exist_ok=True)
    page.wait_for_timeout(260)
    assert_usable(page, '#sheet.open')
    page.screenshot(path=str(OUT / f'auto-{width}.png'), animations='disabled')
    sheet.locator('[data-scope-apply]').click()
    pill = chat.locator('[data-lite-revoke-consent]')
    expect(pill).to_contain_text('自动发送')
    expect(pill).to_contain_text('自动发送 5 项')
    assert '日记' not in pill.get_attribute('aria-label')
    habit = tc('h0','query_habits',{'from':'2026-11-01','to':'2026-11-30','terms':[]})
    for i in range(2):
        text=f'已完成打卡查询 {i+1}'
        push_script([{'tool_calls':[habit]},{'content':text}])
        send('看一下打卡进度')
        expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text(text)
        assert '晨跑' in requests[-1]['payload']['messages'][-1]['content']
    check_layout('auto')
    page.screenshot(path=str(OUT / f'active-{width}.png'), animations='disabled')
    n=len(requests)
    push_script([{'tool_calls':[tc('q0','query_ledger',{'queries':[{'from':'2026-11-02','to':'2026-11-02','types':['expense'],'where':[]}]})]}])
    send('看看当天花费')
    expect(sheet).to_contain_text('单笔金额')
    sheet.locator('[data-task-no]').click()
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('仅在本机')
    assert len(requests)==n+1
    push_script([{'tool_calls':[tc('d0','query_life',{'from':'2026-11-01','to':'2026-11-30','terms':['陶艺'],'sources':['diary']})]}])
    send('读一下陶艺日记')
    approve_once('日记')
    expect(sheet).to_contain_text('含日记')
    sheet.locator('[data-task-no]').click()
    expect(chat.locator('[data-life-chat-stop]')).to_be_hidden()
    assert len(requests)==n+2
    assert all('青瓷釉料' not in r['raw'] and '11025' not in r['raw'] for r in requests)
    chat.locator('[data-chat-task]').click()
    sheet.locator('[data-send-remove=habits]').click()
    expect(pill).to_contain_text('自动发送 4 项')
    assert '打卡' not in pill.get_attribute('aria-label')
    assert '账单' in pill.get_attribute('aria-label')
    sheet.locator('[data-task-close]').click()
    chat.locator('[data-chat-start]').click()
    expect(pill).to_be_hidden()
    expect(chat.locator('[data-agent-dest]')).to_contain_text('qwen4-max')
    requests.clear()

    # 1. 两轮试算排除（同会话不重复读授，结果核对切逐笔后，inspect + exclude 卡片显示「试算已调整」）
    expect(chat.locator('[data-agent-dest]')).to_contain_text('阿里百炼 · qwen4-max')
    expect(chat.locator('[data-agent-dest]')).not_to_contain_text('dashscope.aliyuncs.com')
    push_script([
        {'tool_calls': [tc('c1', 'query_ledger', {'queries': [{'from': '2026-11-01', 'to': '2026-11-30', 'types': ['expense'], 'where': [], 'order': 'oldest'}]})]},
        {'content': '十一月居家共 6 笔记录，净支出 239.55 元。'},
    ])
    send('十一月居家花了多少？')
    approve_once('账单')
    approve_result('账单', choice='detail')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('239.55 元')
    expect(chat.locator('[data-lite-revoke-consent]')).to_be_visible()
    expect(chat.locator('[data-lite-revoke-consent]')).to_contain_text('账单')
    assert_usable(page, '.life-chat-input-wrap')
    dest_box = chat.locator('[data-agent-dest]').bounding_box()
    consent_box = chat.locator('[data-lite-revoke-consent]').bounding_box()
    assert dest_box and consent_box and abs((dest_box['y'] + dest_box['height'] / 2) - (consent_box['y'] + consent_box['height'] / 2)) <= 14, (dest_box, consent_box)
    OUT.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(OUT / f'chat-consent-{width}.png'), animations='disabled')
    check_layout('after-turn1')

    entries_before = read_rows(page, 'entries')
    push_script([
        {'tool_calls': [tc('c2', 'ledger_trial', {'ref': 'L1', 'op': 'inspect'})]},
        {'tool_calls': [tc('c3', 'ledger_trial', {'ref': 'L1', 'op': 'exclude', 'rows': [2, 4]})]},
        {'content': '已排除第 2 笔和第 4 笔（含关联退款），剩余 165.55 元。'},
    ])
    send('去掉台灯和保鲜盒后剩多少？')
    approve_result('账单试算')  # 查看逐笔明细
    approve_result('账单试算')  # 重新发送排除后的试算明细
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('165.55 元')
    card = chat.locator('[data-lite-trial-card="adjusted"]').last
    expect(card).to_be_visible()
    expect(card).to_contain_text('试算已调整')
    expect(card).to_contain_text('¥165.55')
    assert read_rows(page, 'entries') == entries_before
    check_layout('trial-adjusted')

    # 2. 新聊天 -> 仅 inspect 未排除（卡片标「仅查看 · 未调整」+ 末尾统一附提示）
    chat.locator('[data-chat-start]').click()
    expect(chat.locator('.chat-welcome')).to_be_visible()
    expect(chat.locator('[data-lite-revoke-consent]')).to_be_hidden()
    push_script([
        {'tool_calls': [tc('c4', 'query_ledger', {'queries': [{'from': '2026-11-01', 'to': '2026-11-30', 'types': ['expense'], 'where': [], 'order': 'oldest'}]})]},
        {'tool_calls': [tc('c5', 'ledger_trial', {'ref': 'L1', 'op': 'inspect'})]},
        {'content': '当前合计 239.55 元。'},
    ])
    send('把台灯那笔排除试试')
    approve_once('账单')
    approve_result('账单')
    last_bubble = chat.locator('.life-chat-bubble.assistant').last
    expect(last_bubble).to_contain_text('本次仅查看试算状态，未排除任何流水，当前仍为原始合计 239.55 元。')
    expect(chat.locator('[data-lite-trial-card="inspected"]').last).to_contain_text('仅查看 · 未调整')

    # 3. 重复扣退款错额 224.35 触发不可追溯警告
    push_script([
        {'content': '十一月净支出 224.35 元。'},
    ])
    send('那十一月净支出是多少？')
    last_bubble = chat.locator('.life-chat-bubble.assistant').last
    expect(last_bubble).to_contain_text('224.35 元')
    expect(last_bubble).to_contain_text('以下金额无法与本次查询结果对应，请以账本为准：224.35 元')

    # 4. 三轮顺序引用（无 recall_previous）+ 撤回授权
    chat.locator('[data-chat-start]').click()
    expect(chat.locator('.chat-welcome')).to_be_visible()
    push_script([
        {'tool_calls': [tc('h1', 'query_habits', {'from': '2026-11-01', 'to': '2026-11-30', 'terms': [], 'order': 'desc'})]},
        {'content': '1. 晨跑 12 天（2026-11-01 至 2026-11-12）；2. 手语练习 4 天（2026-11-10 至 2026-11-16）。'},
    ])
    send('按天数列打卡')
    approve_once('习惯打卡')
    approve_result('习惯打卡')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('手语练习')

    def check_followup_order(payload):
        tool_names = [t['function']['name'] for t in payload.get('tools', [])]
        assert 'recall_previous' not in tool_names
        assert '手语练习' in json.dumps(payload['messages'], ensure_ascii=False)
        return {'content': '第二个是手语练习，从 2026-11-10 开始。'}

    push_script([check_followup_order])
    send('第二个是哪天开始的？')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('2026-11-10')

    # 撤回本会话授权后再读习惯应重新弹窗
    chat.locator('[data-lite-revoke-consent]').click()
    expect(chat.locator('[data-lite-revoke-consent]')).to_be_hidden()
    push_script([
        {'tool_calls': [tc('h2', 'query_habits', {'from': '2026-11-01', 'to': '2026-11-30', 'terms': [], 'order': 'desc'})]},
        {'content': '再次读取后：共 2 项习惯。'},
    ])
    prior = len(requests)
    send('再列一次打卡')
    approve_once('习惯打卡')
    approve_result('习惯打卡')
    assert [m['role'] for m in requests[prior]['payload']['messages']] == ['system', 'user']
    assert '手语练习' not in requests[prior]['raw']
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('共 2 项习惯')

    # 5. 多源逐一拒绝：diary 同意、wish 拒绝 -> 整次不读 wish 且网络无心愿隐私
    def check_wish_rejected(payload):
        tool_msg = [m for m in payload['messages'] if m.get('role') == 'tool'][-1]['content']
        assert 'wish' in tool_msg and '拒绝' in tool_msg
        return {'content': '由于你拒绝读取心愿清单，本次未查阅心愿。'}

    push_script([
        {'tool_calls': [tc('l1', 'query_life', {'from': '2026-11-01', 'to': '2026-11-30', 'terms': ['陶艺'], 'sources': ['diary', 'wish']})]},
        check_wish_rejected,
    ])
    send('查一下陶艺日记和心愿')
    expect(sheet).to_contain_text('日记')
    sheet.locator('[data-task-yes]').click()
    expect(sheet).to_contain_text('心愿清单')
    sheet.locator('[data-task-no]').click()
    expect(sheet).to_have_count(0)
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('拒绝读取心愿')

    # 6. 日记设为 aiExcluded 后续轮请求剥离原文及 assistant 摘录
    push_script([
        {'tool_calls': [tc('d1', 'query_life', {'from': '2026-11-01', 'to': '2026-11-30', 'terms': ['拉坯'], 'sources': ['diary']})]},
        {'content': '已记录陶艺拉坯信息：青瓷釉料A3（占位版本1）。'},
    ])
    send('看下陶艺日记')
    approve_result('日记')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('占位版本1')

    page.evaluate("""() => new Promise(ok => {
      const req = indexedDB.open('GleamDB');
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('lifeNotes', 'readwrite');
        const store = tx.objectStore('lifeNotes');
        const g = store.get(501);
        g.onsuccess = () => { store.put({ ...g.result, aiExcluded: true, updatedAt: Date.now() }); };
        tx.oncomplete = () => { db.close(); ok(); };
      };
    })""")

    def check_diary_stripped(payload):
        body_text = json.dumps(payload['messages'], ensure_ascii=False)
        assert '青瓷釉料A3' not in body_text
        assert '占位版本1' not in body_text
        assert '"role": "tool"' not in body_text
        assert '原回复内容已移除' in body_text
        return {'content': '该日记已设为排除 AI，已不再发送原文。'}

    push_script([check_diary_stripped])
    send('刚才日记里的釉料编号是什么？')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('排除 AI')

    # 7. 重新回答截断
    push_script([{'content': '重答后的清晰结论。'}])
    chat.locator('[data-chat-regenerate]').click()
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('重答后的清晰结论')

    def check_regenerated_history(payload):
        body_text = json.dumps(payload['messages'], ensure_ascii=False)
        assert '重答后的清晰结论' in body_text
        assert '已不再发送原文' not in body_text
        return {'content': '已基于重答继续。'}

    push_script([check_regenerated_history])
    send('基于新回答继续')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('已基于重答继续')

    # 8. draft_action 草稿、确认与撤销
    push_script([
        {'tool_calls': [tc('a1', 'draft_action', {'kind': 'plan', 'title': '周末陶瓷展', 'date': '2026-12-20', 'note': '下午场'})]},
        {'content': '已为你起草周末陶瓷展的安排，请点击下方按钮核对后保存。'},
    ])
    send('帮我存个周末陶瓷展的安排')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('起草周末陶瓷展')

    def plans():
        row = next((r for r in read_rows(page, 'settings') if r.get('key') == 'life.assistantPlans'), None)
        return row['value'] if row else []

    assert plans() == []
    chat.locator('[data-task-plan]').last.click()
    sheet.locator('[data-action-commit]').wait_for()
    sheet.locator('[data-action-commit]').click()
    sheet.locator('[data-action-undo]').wait_for()
    assert len(plans()) == 1 and plans()[0]['title'] == '周末陶瓷展'
    sheet.locator('[data-action-undo]').click()
    expect(sheet).to_have_count(0)
    assert plans() == []

    # 8b. 心愿两轮连续追问关联账单：先 browse 再 linked + wish+ledger，返回明细与金额且零误报
    push_script([
        {'tool_calls': [tc('wb1', 'query_life', {'from': 'all', 'to': '2026-11-30', 'terms': [], 'mode': 'browse', 'sources': ['wish']})]},
        {'content': '目前有 1 条心愿「雪中悍刀行」，记录有 3 笔关联账单。'},
    ])
    send('我的心愿清单中现在有哪些内容？')
    approve_once('心愿清单')
    approve_result('心愿清单')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('雪中悍刀行')

    def check_wish_linked_payload(payload):
        tool_msg = [m for m in payload['messages'] if m.get('role') == 'tool'][-1]['content']
        assert '小象超市买螃蟹' in tool_msg and '10499' in tool_msg and '收付款人' not in tool_msg
        return {'content': '「雪中悍刀行」关联 3 笔账单：小象超市买螃蟹 52.99 元、午餐 52.00 元、利息收入 77.00 元；支出合计 104.99 元，收入合计 77.00 元。'}

    push_script([
        {'tool_calls': [tc('wl1', 'query_life', {'from': 'all', 'to': '2026-11-30', 'terms': ['雪中悍刀行'], 'mode': 'linked', 'sources': ['wish', 'ledger']})]},
        check_wish_linked_payload,
    ])
    send('关联了哪些账单？')
    approve_once('账单')
    approve_result('心愿清单', choice='detail')
    wish_reply = chat.locator('.life-chat-bubble.assistant').last
    expect(wish_reply).to_contain_text('104.99 元')
    expect(wish_reply).not_to_contain_text('以下金额无法与本次查询结果对应')

    # 8c. query_plans 只读查询「我的安排」（含未来日期），走同会话授权且不外发 UUID
    page.evaluate("""async () => {
      const req = indexedDB.open('GleamDB');
      await new Promise((ok, fail) => {
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('settings', 'readwrite');
          const t = +new Date(2026, 10, 30, 10);
          tx.objectStore('settings').put({
            key: 'life.assistantPlans',
            updatedAt: t,
            value: [{
              id: '00000000-0000-4000-8000-000000000901',
              sessionKey: 'life:plans',
              title: '年底阅读计划',
              date: '2026-12-28',
              note: '每天读一章',
              updatedAt: t,
            }],
          });
          tx.oncomplete = () => { db.close(); ok(); };
          tx.onerror = () => fail(tx.error);
        };
      });
    }""")

    def check_plans_payload(payload):
        tool_msg = [m for m in payload['messages'] if m.get('role') == 'tool'][-1]['content']
        assert '年底阅读计划' in tool_msg and '00000000-0000-4000-8000' not in tool_msg
        assert '每天读一章' not in tool_msg
        return {'content': '近期有 1 项安排：2026-12-28（周一）「年底阅读计划」。'}

    push_script([
        {'tool_calls': [tc('pl1', 'query_plans', {'filter': 'upcoming'})]},
        check_plans_payload,
    ])
    send('我接下来有哪些安排？')
    approve_once('我的安排')
    approve_result('我的安排')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('年底阅读计划')
    expect(chat.locator('[data-lite-revoke-consent]')).to_contain_text('安排')

    # 8d. 重构后的「交给拾光」面板支持多选限定本次资料范围并严格裁剪 tools
    chat.locator('[data-chat-task]').click()
    expect(sheet).to_contain_text('限定本次资料范围')
    expect(sheet).to_contain_text('快捷操作')
    expect(sheet.locator('[data-task-draft]')).to_be_hidden()
    check_scope_labels(page, chat, sheet, width)
    expect(sheet.locator('[data-scope-source="ledger"]')).to_have_attribute('aria-pressed', 'true')
    expect(sheet.locator('[data-scope-source="wish"]')).to_have_attribute('aria-pressed', 'true')
    expect(sheet.locator('[data-scope-apply]')).to_contain_text('确定范围（2）')
    assert_usable(page, '#sheet.open')
    expect(page.locator('#toast')).to_have_css('opacity', '0')
    page.wait_for_timeout(150)
    page.screenshot(path=str(OUT / f'task-menu-{width}.png'), animations='disabled')
    sheet.locator('[data-scope-apply]').click()
    expect(sheet).to_have_count(0)
    expect(chat.locator('[data-task-mode]')).to_contain_text('本次 · 账单、心愿')

    def check_multi_scoped_tools(payload):
        tool_names = [t['function']['name'] for t in payload.get('tools', [])]
        assert tool_names == ['query_ledger', 'query_life', 'ledger_trial', 'draft_action'], tool_names
        life_tool = next(t['function'] for t in payload['tools'] if t['function']['name'] == 'query_life')
        assert life_tool['parameters']['properties']['sources']['items']['enum'] == ['wish', 'ledger']
        return {'content': '已仅在账单和心愿范围内核对完毕。'}

    push_script([check_multi_scoped_tools])
    send('按限定范围帮我看一下')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('仅在账单和心愿范围内')

    # 8e. 公开实时问题（如查天气）无需弹窗直接走独立 web_search，不索要本机授权也不渲染综合任务卡
    chat.locator('[data-chat-start]').click()
    expect(chat.locator('[data-lite-revoke-consent]')).to_be_hidden()

    def check_weather_turn1(payload):
        tool_names = [t['function']['name'] for t in payload.get('tools', [])]
        assert 'web_search' in tool_names, tool_names
        assert '不要擅自调用本机' in payload['messages'][0]['content']
        return {'tool_calls': [tc('ws1', 'web_search', {'query': '2026-11-23 至 2026-11-30 长沙天气'})]}

    def check_weather_search(payload):
        assert payload.get('enable_search') is True
        assert payload.get('search_options') == {'forced_search': True}
        assert len(payload['messages']) == 2 and payload['messages'][1]['content'] == '2026-11-23 至 2026-11-30 长沙天气'
        return {'content': '2026-11-23 至 2026-11-30 长沙以多云转晴为主，气温 7℃~16℃。', 'search_count': 1}

    def check_weather_turn2(payload):
        tool_msg = [m for m in payload['messages'] if m.get('role') == 'tool'][-1]['content']
        assert '多云转晴' in tool_msg
        return {'content': '最近一周长沙以多云转晴为主，气温约 7℃~16℃。'}

    push_script([check_weather_turn1, check_weather_search, check_weather_turn2])
    send('最近一周长沙天气怎么样？')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('多云转晴')
    expect(sheet).to_have_count(0)
    expect(chat.locator('[data-lite-revoke-consent]')).to_be_hidden()
    expect(chat.locator('.life-chat-bubble.assistant').last.locator('[data-task-receipt]')).to_have_count(0)
    drafts = read_rows(page, 'lifeDrafts')
    weather_draft = next(d for d in drafts if d.get('messages') and d['messages'][-1].get('content', '').startswith('最近一周长沙以多云转晴为主'))
    assert weather_draft['messages'][-1].get('search', {}).get('status') == 'searched'
    check_layout('weather-web-search')

    # 9. 新模型无需手动核验。明确不支持工具时只重试一次，后续同模型沿用检测结果。
    chat.locator('[data-chat-settings]').click()
    ai = page.locator('#sp-ai-settings')
    expect(ai.locator('[data-act=ai-test]')).to_be_visible()
    expect(ai.locator('#ai-agent-lite,[data-act="ai-test-tools"],[data-act="ai-tools-off"]')).to_have_count(0)
    assert_usable(page, '#sp-ai-settings section[aria-label="AI 记账"]')
    cb = ai.locator('#ai-remember').bounding_box()
    lbl = ai.locator('label:has(#ai-remember) span').bounding_box()
    assert cb and lbl and abs((cb['y'] + cb['height'] / 2) - (lbl['y'] + lbl['height'] / 2)) <= 6
    ai.locator('#ai-model-pick').click()
    page.locator('.picker-panel').get_by_text('自定义输入…').click()
    ai.locator('#ai-model').fill('unverified-custom-model')
    ai.locator('#ai-model').dispatch_event('change')
    page.wait_for_timeout(250)
    ai.locator('[data-act=ai-test]').scroll_into_view_if_needed()
    page.screenshot(path=str(OUT / f'ai-settings-{width}.png'), animations='disabled')
    check_layout('settings')
    ai.locator('.sub-head [data-act="back"]').click()
    expect(chat.locator('#life-chat-status')).not_to_contain_text('核验')
    n = len(requests)
    push_script([{'unsupported': True}, {'content':'{"answer":"第一次自动适配成功"}'}])
    send('问候一下')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('第一次自动适配成功')
    assert len(requests)==n+2
    assert requests[n]['payload']['model']=='unverified-custom-model'
    assert 'query_plans' in [t['function']['name'] for t in requests[n]['payload']['tools']]
    assert 'tools' not in requests[n+1]['payload']
    push_script([{'content':'{"answer":"第二次直接成功"}'}])
    send('再问候一下')
    expect(chat.locator('.life-chat-bubble.assistant').last).to_contain_text('第二次直接成功')
    assert len(requests)==n+3 and 'tools' not in requests[-1]['payload']
    check_layout('automatic-fallback')

    if width == 390:
        OUT.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(OUT / f'agent-lite-{width}.png'), animations='disabled')

    assert not errors, errors
    ctx.close()


def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        try:
            for width in (360, 390, 430, 1280):
                run(browser, width)
        finally:
            browser.close()
    print('agent-lite E2E 通过：360/390(暗色)/430/1280 四视口全绿')


if __name__ == '__main__':
    main()
