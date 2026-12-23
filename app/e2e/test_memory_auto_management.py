"""自动个人记忆管理端到端验收：覆盖全屏管理页（sp-memory）、折叠自动设置、搜索筛选、历史整理、去重瘦身、精简聊天抽屉与一键撤销。"""
import json
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from test_browser_usability import assert_usable
from test_life_ai import URL, configure, read_rows, set_life_ai_enabled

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
            if '个人记忆瘦身与去重整理器' in system_text:
                # 定位含心愿清单尾巴的条目并返回瘦身更新
                user_payload = json.loads(body['messages'][1]['content'])
                items = user_payload.get('现有记忆', [])
                noisy = next((m for m in items if '心愿清单' in m['text']), None)
                ops = []
                if noisy:
                    ops.append({
                        'op': 'update',
                        'targetId': noisy['id'],
                        'category': 'preference',
                        'text': '对手工银饰制作课程感兴趣',
                    })
                route.fulfill(json={'choices': [{'message': {'content': json.dumps({'ops': ops}, ensure_ascii=False)}, 'finish_reason': 'stop'}]})
            elif '个人长期记忆整理器' in system_text:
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

    # 1. 我的页入口 -> 进入全屏个人记忆页（#sp-memory）
    page.locator('.tab[data-page="page-mine"]').click()
    mine_mem = page.locator('#page-mine [data-sub="sp-memory"]')
    expect(mine_mem).to_be_visible()
    expect(mine_mem.locator('[data-mine-memory-note]')).to_have_text('暂未记录')
    mine_mem.click()

    sp = page.locator('#sp-memory.open')
    expect(sp).to_be_visible()
    expect(sp.locator('[data-memory-count]')).to_have_text('还没有记忆')
    # 顶部自动设置默认折叠，展开可见 3 个开关
    fold = sp.locator('[data-memory-settings-fold]')
    expect(fold).not_to_have_attribute('open', '')
    expect(sp.locator('[data-memory-settings-summary]')).to_have_text('已开 3/3')
    assert_usable(page, '#sp-memory')

    fold.locator('summary').click()
    expect(sp.locator('[data-memory-toggle][aria-checked="true"]')).to_have_count(3)
    assert_usable(page, '#sp-memory')
    fold.locator('summary').click()

    # 2. 历史对话冷启动整理：扫描普通对话，跳过账单/敏感词，拦截 AI 幻觉出的金额与手机号
    if width in (360, 390):
        # 同一恢复后的关闭状态下，缺密钥与一次性存储故障必须分开处理。
        set_life_ai_enabled(page, False)
        page.evaluate('''fail => {
          const read = Storage.prototype.getItem;
          Storage.prototype.getItem = function(key) {
            if (key !== 'gleam-secret:ai.apiKey') return read.call(this, key);
            Storage.prototype.getItem = read;
            if (fail) throw new Error('synthetic-secret-store-error');
            return null;
          };
        }''', width == 390)
    sp.locator('[data-memory-organize]').click()
    dialog = page.locator('#dialog-scrim.show')
    if width in (360, 390):
        status = sp.locator('[data-memory-review-status]')
        retry = sp.locator('[data-memory-review-retry]')
        expect(status).to_contain_text('缺少密钥' if width == 360 else '暂时无法读取 AI 配置或密钥')
        expect(sp.locator('[data-memory-review-config]')).to_be_visible(visible=width == 360)
        expect(dialog).not_to_be_visible()
        assert sp.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
        assert sp.locator('.mp-review button:visible, .mp-candidate').evaluate_all(
            'els => els.every(el => el.offsetWidth >= 44 && el.offsetHeight >= 44)')
        assert not payloads
        retry.click()
        expect(dialog).to_contain_text('开启生活 AI？')
        expect(dialog).to_contain_text('常用账户名')
        expect(dialog).to_contain_text('test-model')
        expect(dialog).to_contain_text('https://life-ai.invalid/v1')
        expect(dialog).not_to_contain_text('synthetic-test-key')
        page.wait_for_timeout(250)
        assert_usable(page, '#dialog-scrim.show')
        page.screenshot(path=str(OUT / f'enable-{width}.png'), animations='disabled')
        dialog.locator('[data-act="cancel"]').click()
        expect(status).to_contain_text('生活 AI 已关闭。本机')
        assert not payloads
        assert not next(r for r in read_rows(page, 'settings') if r['key'] == 'life.aiEnabled')['value']
        retry.click()
        dialog.locator('[data-act="ok"]').click()
    candidates = sp.locator('.mp-candidate')
    expect(candidates).to_have_count(2)
    expect(sp.locator('[data-memory-review-status]')).to_contain_text('已拦截 2 条含金额或敏感内容')
    assert sp.evaluate('el => el.scrollWidth <= el.clientWidth + 1')

    assert len(payloads) == 1
    assert next(r for r in read_rows(page, 'settings') if r['key'] == 'life.aiEnabled')['value']
    sent_raw = json.dumps(payloads[-1], ensure_ascii=False)
    assert '微信零钱' in sent_raw and '招商信用卡' in sent_raw
    assert '567800' not in sent_raw and '5000000' not in sent_raw
    assert 'testpass999' not in sent_raw and '88 元' not in sent_raw

    if width in (360, 390):
        page.wait_for_timeout(200)
        page.screenshot(path=str(OUT / f'organize-{width}.png'), animations='disabled')

    # 勾选取消再恢复，验证按钮计数动态更新
    first_check = sp.locator('[data-candidate-check="0"]')
    first_check.uncheck()
    expect(sp.locator('[data-memory-review-apply]')).to_have_text('保存已选 (1)')
    first_check.check()
    expect(sp.locator('[data-memory-review-apply]')).to_have_text('保存已选 (2)')
    sp.locator('[data-memory-review-apply]').click()

    expect(sp.locator('[data-memory-count]')).to_have_text('已记住 2 / 100 条')
    expect(sp.locator('[data-memory-item] p')).to_have_count(2)
    assert_usable(page, '#sp-memory')

    # 3. 紧凑行点击展开操作区 -> 置顶 + 分类筛选 + 关键词搜索
    sp.locator('[data-memory-item="0"] [data-memory-expand]').click()
    expect(sp.locator('[data-memory-item="0"] [data-memory-pin]')).to_be_visible()
    assert_usable(page, '#sp-memory')
    sp.locator('[data-memory-item="0"] [data-memory-pin]').click()
    expect(sp.locator('[data-memory-item="0"] .mp-chip.pin')).to_have_text('置顶')

    sp.locator('[data-memory-filter="habit"]').click()
    expect(sp.locator('[data-memory-item] p')).to_have_text(['日常买菜常用微信零钱'])
    sp.locator('[data-memory-filter="all"]').click()
    expect(sp.locator('[data-memory-item] p')).to_have_count(2)

    sp.locator('[data-memory-search]').fill('香菜')
    expect(sp.locator('[data-memory-item] p')).to_have_text(['不吃香菜，口味偏清淡'])
    sp.locator('[data-memory-search-clear]').click()
    expect(sp.locator('[data-memory-item] p')).to_have_count(2)

    # 4. 手动新增一条含一次性动作尾巴的冗余记忆，再用「去重瘦身」自动清理并支持一键撤销
    sp.locator('[data-memory-new]').click()
    sp.locator('[data-memory-text]').fill('对手工银饰制作课程感兴趣，已将其加入心愿清单')
    sp.locator('[data-memory-save]').click()
    expect(sp.locator('[data-memory-count]')).to_have_text('已记住 3 / 100 条')

    if width in (360, 390):
        page.locator('#toast.show').wait_for(state='hidden')
        page.wait_for_timeout(200)
        page.screenshot(path=str(OUT / f'page-{width}.png'), animations='disabled')

    if width in (360, 390):
        set_life_ai_enabled(page, False)
    sp.locator('[data-memory-consolidate]').click()
    if width in (360, 390):
        expect(dialog).to_contain_text('已有记忆')
        expect(dialog).not_to_contain_text('常用账户名')
        expect(dialog).not_to_contain_text('普通聊天')
        dialog.locator('[data-act="ok"]').click()
    expect(sp.locator('.mp-candidate')).to_have_count(1)
    assert len(payloads) == 2
    expect(sp.locator('.mp-diff-old')).to_contain_text('已将其加入心愿清单')
    expect(sp.locator('.mp-candidate-text')).to_have_text('对手工银饰制作课程感兴趣')
    if width in (360, 390):
        page.wait_for_timeout(200)
        page.screenshot(path=str(OUT / f'consolidate-{width}.png'), animations='disabled')
    sp.locator('[data-memory-review-apply]').click()
    expect(sp.locator('[data-memory-item] p')).to_contain_text(['对手工银饰制作课程感兴趣'])
    expect(sp.locator('[data-memory-undo-bar]')).to_be_visible()

    # 退出全屏记忆页回到「我的」，核验计数同步为 3 条
    sp.locator('.sub-head [data-act="back"]').click()
    sp.wait_for(state='detached')
    expect(mine_mem.locator('[data-mine-memory-note]')).to_have_text('已记住 3 条')

    # 5. 聊天精简快捷抽屉：顶部单行三开关 + 「管理全部」跳转全屏页
    page.locator('.tab[data-page="page-life"]').click()
    page.locator('[data-life-chat]').click()
    expect(page.locator('#life-chat-messages .chat-welcome')).to_be_visible()

    page.locator('[data-chat-memory]').click()
    chat_sheet = page.locator('#sheet.open .personal-memory')
    expect(chat_sheet).to_be_visible()
    expect(chat_sheet.locator('[data-memory-toggle][aria-checked="true"]')).to_have_count(3)
    expect(chat_sheet.locator('[data-memory-item] p')).to_have_count(3)
    assert chat_sheet.evaluate('el => el.scrollWidth <= el.clientWidth + 1')
    assert_usable(page, '#sheet.open')
    if width in (360, 390):
        page.wait_for_timeout(200)
        page.screenshot(path=str(OUT / f'chat-sheet-{width}.png'), animations='disabled')

    # 从聊天抽屉点「管理全部」应关闭抽屉并进入 #sp-memory，再返回聊天
    page.locator('#sheet.open [data-memory-manage]').click()
    expect(page.locator('#sp-memory.open')).to_be_visible()
    page.locator('#sp-memory.open .sub-head [data-act="back"]').click()
    page.locator('#sp-memory').wait_for(state='detached')

    # 6. 聊天自动捕获 + 轻提示一键撤销
    page.locator('#life-chat-input').fill('帮我记住，以后回复我尽量简洁直接。')
    page.locator('[data-life-chat-send]').click()

    undo_btn = page.locator('#toast.show.has-action [data-toast-action]')
    expect(undo_btn).to_be_visible()
    expect(undo_btn).to_have_text('撤销')
    if width in (360, 390):
        page.screenshot(path=str(OUT / f'toast-undo-{width}.png'), animations='disabled')
    undo_btn.click()
    expect(page.locator('#toast')).to_contain_text('已撤销')

    rows = read_rows(page, 'settings')
    mem_row = next(r for r in rows if r['key'] == 'life.personalMemories')
    assert len(mem_row['value']) == 3
    assert all('简洁直接' not in item['text'] for item in mem_row['value'])

    # 7. 复现用户场景：发送居住地与天气默认规则 → 即时记入个人记忆；离开聊天再回同一会话问「明天天气怎么样」可带上北京
    city_msg = '我的居住地是北京，但我问最近天气怎么样时，默认就是问北京的天气。'
    page.locator('#toast.show').wait_for(state='hidden')
    page.locator('#life-chat-input').fill(city_msg)
    page.locator('[data-life-chat-send]').click()
    expect(page.locator('#toast.show.has-action [data-toast-action]')).to_be_visible()

    page.locator('#sp-life-chat .sub-head [data-act="back"]').click()
    page.locator('.tab[data-page="page-mine"]').click()
    expect(mine_mem.locator('[data-mine-memory-note]')).to_have_text('已记住 4 条')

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
