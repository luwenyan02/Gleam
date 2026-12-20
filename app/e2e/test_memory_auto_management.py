"""自动个人记忆管理端到端验收：覆盖我的页入口、历史对话冷启动整理、红线拦截、分类/置顶与轻提示一键撤销。"""
import json
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from test_life_ai import URL, configure, read_rows

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/memory-auto-management'


def seed_history(page):
    page.evaluate('''async () => {
      const db = await new Promise(resolve => { const r = indexedDB.open('GleamDB'); r.onsuccess = () => resolve(r.result); });
      const tx = db.transaction(['accounts', 'lifeDrafts'], 'readwrite');
      const now = Date.now();
      tx.objectStore('accounts').put({
        id: 880001, name: '微信零钱', group: 'ewallet', balance: 567800,
        hidden: false, countInNetWorth: true, sortOrder: 91, createdAt: now, updatedAt: now,
      });
      tx.objectStore('accounts').put({
        id: 880002, name: '招商信用卡', group: 'credit', balance: -120000, creditLimit: 5000000,
        billingDay: 5, repayDay: 25, creditReminderEnabled: true,
        hidden: false, countInNetWorth: true, sortOrder: 92, createdAt: now, updatedAt: now,
      });
      tx.objectStore('lifeDrafts').put({
        key: 'chat:seed-history-1',
        title: '',
        body: '',
        occurredAt: now - 3600_000,
        chatUpdatedAt: now - 1800_000,
        aiExcluded: false,
        photos: [],
        existingPhotoRefs: [],
        messages: [
          { role: 'user', content: '日常买菜基本都用微信零钱。' },
          { role: 'assistant', content: '明白，很方便。' },
          { role: 'user', content: '查一下本月总支出多少？', ledgerAnalysis: true },
          { role: 'assistant', content: '本月总支出 3200 元。', ledgerAnalysis: true },
          { role: 'user', content: '今天超市买菜花了 88 元。' },
          { role: 'assistant', content: '记好了。' },
          { role: 'user', content: '我的登录密码是 testpass999。' },
          { role: 'assistant', content: '请注意保密。' },
          { role: 'user', content: '我口味偏清淡，平时不吃香菜。' },
          { role: 'assistant', content: '记下你的口味偏好了。' },
        ],
      });
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
      db.close();
    }''')


def run(page, width):
    payloads, errors = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))

    def intercept(route):
        request = route.request
        url = urlsplit(request.url)
        if url.netloc == urlsplit(URL).netloc:
            route.continue_()
        elif request.url == 'https://life-ai.invalid/v1/chat/completions' and request.method == 'POST':
            body = request.post_data_json
            payloads.append(body)
            system_text = body['messages'][0]['content'] if body.get('messages') else ''
            if '个人长期记忆整理器' in system_text:
                # 模拟返回 2 条安全候选 + 2 条应被本机红线硬拦截的金额/隐私候选
                ops = {
                    'ops': [
                        {'op': 'add', 'category': 'habit', 'text': '日常买菜常用微信零钱'},
                        {'op': 'add', 'category': 'preference', 'text': '不吃香菜，口味偏清淡'},
                        {'op': 'add', 'category': 'habit', 'text': '昨天买菜花了 88 元'},
                        {'op': 'add', 'category': 'profile', 'text': '我的手机号是 13800138000'},
                    ],
                }
                route.fulfill(json={'choices': [{'message': {'content': json.dumps(ops, ensure_ascii=False)}, 'finish_reason': 'stop'}]})
            else:
                reply = {'reply': '好的，以后我会尽量简洁直接地回复你。', 'readyToSummarize': False}
                route.fulfill(json={'choices': [{'message': {'content': json.dumps(reply, ensure_ascii=False)}, 'finish_reason': 'stop'}]})
        else:
            errors.append(f'意外请求 {request.method} {url.netloc}')
            route.abort()

    page.route('**/*', intercept)
    page.goto(URL)
    page.locator('#fab').wait_for()
    configure(page)
    seed_history(page)
    if width == 390:
        page.evaluate("document.documentElement.style.setProperty('--seed-type', '1.25')")
        expect(page.locator('html')).to_have_attribute('data-theme', 'dark')

    # 1. 我的页入口：展示「个人记忆」且初始状态为「暂未记录」
    page.locator('.tab[data-page="page-mine"]').click()
    mine_mem = page.locator('#page-mine [data-open-memory]')
    expect(mine_mem).to_be_visible()
    expect(mine_mem.locator('[data-mine-memory-note]')).to_have_text('暂未记录')
    mine_mem.click()

    sheet = page.locator('#sheet.open .personal-memory')
    expect(sheet).to_be_visible()
    expect(sheet.locator('[data-memory-count]')).to_have_text('还没有记忆')
    expect(sheet.locator('[data-memory-organize]')).to_be_visible()
    assert sheet.evaluate('el => el.scrollWidth <= el.clientWidth + 1')

    # 2. 历史对话冷启动整理：扫描普通对话，跳过账单/敏感词，拦截 AI 幻觉出的金额与手机号
    sheet.locator('[data-memory-organize]').click()
    candidates = sheet.locator('.memory-candidate')
    expect(candidates).to_have_count(2)
    expect(sheet.locator('[data-memory-organize-status]')).to_contain_text('已拦截 2 条含金额或敏感内容')
    assert sheet.evaluate('el => el.scrollWidth <= el.clientWidth + 1')

    # 校验出站请求只含安全账户名与普通对话，不含余额/额度/密码/金额
    sent_raw = json.dumps(payloads[-1], ensure_ascii=False)
    assert '微信零钱' in sent_raw and '招商信用卡' in sent_raw
    assert '567800' not in sent_raw and '5000000' not in sent_raw
    assert 'testpass999' not in sent_raw and '88 元' not in sent_raw

    if width in (360, 390):
        page.wait_for_timeout(200)
        page.screenshot(path=str(OUT / f'organize-{width}.png'), animations='disabled')

    # 勾选取消再恢复，验证按钮计数动态更新
    first_check = sheet.locator('[data-candidate-check="0"]')
    first_check.uncheck()
    expect(sheet.locator('[data-memory-organize-apply]')).to_have_text('保存已选 (1)')
    first_check.check()
    expect(sheet.locator('[data-memory-organize-apply]')).to_have_text('保存已选 (2)')
    sheet.locator('[data-memory-organize-apply]').click()

    expect(sheet.locator('[data-memory-count]')).to_have_text('已记住 2 条')
    expect(sheet.locator('[data-memory-item] p')).to_have_count(2)

    # 3. 置顶 + 分类筛选
    sheet.locator('[data-memory-item="0"] [data-memory-pin]').click()
    expect(sheet.locator('[data-memory-item="0"] .memory-chip.pin')).to_have_text('置顶')
    sheet.locator('[data-memory-filter="habit"]').click()
    expect(sheet.locator('[data-memory-item] p')).to_have_text(['日常买菜常用微信零钱'])
    sheet.locator('[data-memory-filter="all"]').click()
    expect(sheet.locator('[data-memory-item] p')).to_have_count(2)
    assert sheet.evaluate('el => el.scrollWidth <= el.clientWidth + 1')

    if width in (360, 390):
        page.locator('#toast.show').wait_for(state='hidden')
        page.wait_for_timeout(200)
        page.screenshot(path=str(OUT / f'sheet-{width}.png'), animations='disabled')

    page.locator('#sheet.open [data-memory-close]').click()
    expect(mine_mem.locator('[data-mine-memory-note]')).to_have_text('已记住 2 条')
    if width in (360, 390):
        page.wait_for_timeout(200)
        page.screenshot(path=str(OUT / f'mine-{width}.png'), animations='disabled')

    # 4. 聊天自动捕获 + 轻提示一键撤销
    page.locator('.tab[data-page="page-life"]').click()
    page.locator('[data-life-chat]').click()
    expect(page.locator('#life-chat-messages .chat-welcome')).to_be_visible()
    page.locator('#life-chat-input').fill('帮我记住，以后回复我尽量简洁直接。')
    page.locator('[data-life-chat-send]').click()

    undo_btn = page.locator('#toast.show.has-action [data-toast-action]')
    expect(undo_btn).to_be_visible()
    expect(undo_btn).to_have_text('撤销')
    if width in (360, 390):
        page.screenshot(path=str(OUT / f'toast-undo-{width}.png'), animations='disabled')
    undo_btn.click()
    expect(page.locator('#toast')).to_contain_text('已撤销')

    # 核验撤销后本机记忆仍保持原先的 2 条，新增条目已被精准回滚
    rows = read_rows(page, 'settings')
    mem_row = next(r for r in rows if r['key'] == 'life.personalMemories')
    assert len(mem_row['value']) == 2
    assert all('简洁直接' not in item['text'] for item in mem_row['value'])

    # 5. 复现用户场景：发送居住地与天气默认规则 → 即时记入个人记忆；离开聊天再回同一会话与新建会话问「明天天气怎么样」均可带上北京
    city_msg = '我的居住地是北京，但我问最近天气怎么样时，默认就是问北京的天气。'
    page.locator('#toast.show').wait_for(state='hidden')
    page.locator('#life-chat-input').fill(city_msg)
    page.locator('[data-life-chat-send]').click()
    expect(page.locator('#toast.show.has-action [data-toast-action]')).to_be_visible()

    # 退出聊天页去「我的」确认记忆数已增长到 3 条，再回到同一会话问「明天天气怎么样」
    page.locator('#sp-life-chat .sub-head [data-act="back"]').click()
    page.locator('.tab[data-page="page-mine"]').click()
    expect(mine_mem.locator('[data-mine-memory-note]')).to_have_text('已记住 3 条')

    page.locator('.tab[data-page="page-life"]').click()
    page.locator('[data-life-chat]').click()
    expect(page.locator('#life-chat-messages')).to_contain_text(city_msg)
    before_count = len(payloads)
    page.locator('#life-chat-input').fill('明天天气怎么样')
    page.locator('[data-life-chat-send]').click()
    expect(page.locator('#life-chat-messages [data-chat-regenerate]')).to_be_enabled()
    assert len(payloads) > before_count
    assert '我的居住地是北京' in json.dumps(payloads[-1], ensure_ascii=False)
    assert not errors, errors


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            for width in (360, 390, 430, 1280):
                context = browser.new_context(
                    viewport={'width': width, 'height': 890},
                    timezone_id='Asia/Shanghai',
                    service_workers='block',
                    color_scheme='dark' if width == 390 else 'light',
                    has_touch=width < 500,
                )
                try:
                    page = context.new_page()
                    page.set_default_timeout(10000)
                    run(page, width)
                    print('PASS memory auto management', width, flush=True)
                finally:
                    context.close()
        finally:
            browser.close()
