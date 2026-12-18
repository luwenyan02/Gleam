"""Business backup counts and optional help, with fictional data and no services."""
import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from test_acceptance_fixes import seed
from test_browser_usability import assert_usable

URL = os.environ.get('GLEAM_E2E_URL', 'http://127.0.0.1:4602/')
OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/backup-settings-clarity'


def ledger_snapshot(page):
    return page.evaluate('''async () => {
      const db = await new Promise((resolve, reject) => {
        const q = indexedDB.open('GleamDB'); q.onsuccess = () => resolve(q.result); q.onerror = () => reject(q.error);
      });
      const names = ['entries', 'accounts', 'lifeNotes', 'entryTags'];
      const tx = db.transaction(names, 'readonly');
      const rows = await Promise.all(names.map(name => new Promise(resolve => {
        const q = tx.objectStore(name).getAll(); q.onsuccess = () => resolve([name, q.result]);
      })));
      db.close(); return Object.fromEntries(rows);
    }''')


def check_cloud_defaults(page, provider):
    # 只打开上传抽屉，不提交。外部请求由本测试统一拦截。
    page.locator(f'[data-cb-prov="{provider}"]').click()
    fields = ({'server': 'https://dav.invalid/', 'username': 'demo', 'password': 'demo-only'}
              if provider == 'webdav' else {'bucket': 'demo', 'accessKey': 'demo', 'secretKey': 'demo-only'})
    for key, value in fields.items():
        page.locator(f'[data-cb-field="{key}"]').fill(value)
    page.locator('[data-cb-act="upload"]').click()
    sheet = page.locator('#sheet.open')
    expect(sheet.locator('[data-act="enc"]')).to_have_attribute('aria-checked', 'true')
    expect(sheet.locator('#cb-p1')).to_be_visible()
    sheet.locator('[data-act="close"]').click()
    expect(sheet).to_have_count(0)


def run(browser, width, scheme):
    context = browser.new_context(viewport={'width': width, 'height': 844}, color_scheme=scheme, service_workers='block')
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    origin = urlsplit(URL).netloc
    page.route('**/*', lambda route: route.continue_() if urlsplit(route.request.url).netloc == origin else route.abort())
    page.goto(URL); page.locator('#fab').wait_for(); seed(page, count=2)
    page.evaluate('''async () => {
      const db = await new Promise(resolve => { const q = indexedDB.open('GleamDB'); q.onsuccess = () => resolve(q.result); });
      const tx = db.transaction(['entries', 'accounts', 'lifeNotes', 'entryTags', 'settings', 'habits', 'habitChecks'], 'readwrite');
      tx.objectStore('entries').put({id: 3, type: 'income', amount: 200, accountId: 1, occurredAt: 1, createdAt: 1, updatedAt: 1, deletedAt: Date.now(), reimburseStatus: 'none'});
      tx.objectStore('accounts').put({id: 99, name: '虚构隐藏账户', group: 'other', balance: 0, hidden: true, countInNetWorth: false, sortOrder: 9, createdAt: 1, updatedAt: 1});
      tx.objectStore('lifeNotes').clear();
      for (const [id, deletedAt] of [[1, 0], [2, Date.now()]]) tx.objectStore('lifeNotes').put({id, kind: 'diary', body: '虚构生活记录', occurredAt: 1, createdAt: 1, updatedAt: 1, deletedAt});
      for (let i = 1; i <= 30; i++) tx.objectStore('entryTags').put({id: i, entryId: 1, tagId: i});
      tx.objectStore('settings').put({key: 'cloud.provider', value: 'none', updatedAt: 1});
      const set = (key, value) => tx.objectStore('settings').put({key, value, updatedAt: 1});
      set('life.wishes', [{id: crypto.randomUUID(), title:'读书', category:'想读', who:'', note:'',
        planned:true, archived:false, visits:[], bills:[], createdAt:1, updatedAt:1}]);
      set('life.assistantPlans', ['借书','还书'].map(title => ({id:crypto.randomUUID(), sessionKey:'life:plans',
        title, note:'', date:'', updatedAt:1})));
      set('life.personalMemories', [{id:crypto.randomUUID(), text:'喜欢散步', updatedAt:1}]);
      tx.objectStore('habits').put({id:1, name:'散步', sortOrder:1, createdAt:1, updatedAt:1});
      for (const day of ['2026-02-01', '2026-02-02', '2026-02-03']) tx.objectStore('habitChecks').add({
        habitId:1, day, checkAt:Date.parse(day), createdAt:1, updatedAt:1});
      await new Promise((resolve, reject) => {tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);}); db.close();
    }''')
    page.reload(); page.locator('#fab').wait_for()
    before = ledger_snapshot(page)
    page.locator('[data-page="page-mine"]').click()
    page.get_by_role('button', name='应用设置', exact=True).click()
    settings = page.locator('#sp-settings')
    settings.locator(f'[data-theme-mode="{scheme}"]').click()
    expect(settings.locator(f'[data-theme-mode="{scheme}"]')).to_have_class('chip active')
    settings.locator('.sub-head [data-act="back"]').click()
    page.locator('#page-mine [data-sub="sp-ai-settings"]').click()
    ai = page.locator('#sp-ai-settings')
    expect(ai).to_contain_text('自动入账阈值')
    voice = ai.locator('section[aria-label="百炼短语音"]')
    details = voice.locator('details.voice-web-details')
    expect(details).not_to_have_attribute('open', '')
    expect(voice.locator('#voice-bailian-workspace')).not_to_be_visible()
    details.locator(':scope > summary').press('Enter')
    expect(details).to_have_attribute('open', '')
    expect(voice.locator('#voice-bailian-workspace')).to_be_disabled()
    expect(voice.locator('[data-voice-test]')).to_be_disabled()
    # An unrelated AI settings refresh must preserve the expanded help.
    ai.locator('#ai-thres').evaluate("e=>{e.value='85';e.dispatchEvent(new Event('change',{bubbles:true}))}")
    # The label is rendered only after persistence; the old expanded node is not evidence of a completed refresh.
    expect(ai.locator('#ai-thres-val')).to_have_text('85%')
    expect(details).to_have_attribute('open', '')
    details.locator(':scope > summary').press('Space')
    expect(voice.locator('#voice-bailian-workspace')).not_to_be_visible()
    assert_usable(page, '#sp-ai-settings')
    voice.screenshot(path=str(OUT / f'web-voice-{width}-{scheme}.png'), animations='disabled')
    ai.locator('.sub-head [data-act="back"]').click()
    page.locator('[data-sub="sp-backup"]').click()
    backup = page.locator('#sp-backup')
    status = backup.locator('[aria-label="立即备份"]')
    expect(status.locator('.big')).to_have_text('2 笔有效账单')
    expected_accounts = len(before['accounts'])
    expect(status.locator('.bs-stats')).to_have_text(f'回收站账单 1 账户 {expected_accounts} 生活记录 1')
    expect(status.locator('[data-life-counts] span')).to_have_text(['心愿 1', '待办 2', '打卡 3', '记忆 1'])
    assert '条记录' not in status.inner_text()
    expect(backup).to_contain_text('恢复会覆盖本机数据。7 天内可撤销')
    # 短提示应直接读完，不把可用空间人为分成两半。三种来源的格式需与文件选择器一致。
    export_hint = backup.locator('[aria-label="Excel 导出"] p.tiny')
    expect(export_hint).to_contain_text('退款关联')
    expect(export_hint).to_contain_text('加密备份')
    for source in ('wechat', 'alipay', 'wacai'):
        backup.locator(f'[data-src="{source}"]').click()
        assert '仅支持挖财' not in page.locator('#toast').inner_text()
        if source == 'wechat' and width == 360:
            backup.locator('.sub-head [data-act="back"]').click()
            backup.wait_for(state='detached')
            page.locator('[data-sub="sp-backup"]').click()
        expect(backup.locator('[data-src][aria-selected="true"]')).to_have_attribute('data-src', source)
        desc = backup.locator('#bk-import-desc')
        expect(desc).to_contain_text('确认' if source == 'wacai' else '退款')
        for hint in (export_hint, desc, backup.locator('#migrate-block p.tiny:last-child')):
            assert hint.evaluate('e => e.offsetHeight <= parseFloat(getComputedStyle(e).lineHeight)+1'), (width, hint.inner_text())
        with page.expect_file_chooser() as chooser:
            backup.locator('#bk-import-pick').click()
        formats = chooser.value.element.get_attribute('accept').split(',')
        expect(backup.locator('#bk-import-formats')).to_have_text(' / '.join(formats))
        assert ('.csv' in formats) == (source != 'wacai')
        if width == 360 and source != 'wacai':
            label = '微信账单' if source == 'wechat' else '支付宝账单'
            csv = ('\ufeff交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,交易状态,交易单号\n'
                   '2026-09-01 12:00:00,商户消费,虚构小馆,午饭,支出,28.50,余额,支付成功,demo-1')
            chooser.value.set_files({'name': label + '.csv', 'mimeType': 'text/csv', 'buffer': csv.encode()})
            wizard = page.locator('#sp-import')
            expect(wizard.locator('.sub-head h2')).to_have_text('导入账单')
            expect(wizard.locator('.card-title')).to_have_text(label)
            expect(wizard.locator('[data-act="to-map"]')).to_be_enabled()
            assert wizard.locator('.imp-steps span').evaluate_all(
                'steps => steps.length === 5 && steps.every(s => s.offsetTop === steps[0].offsetTop)')
            wizard.locator('[data-act="cancel"]').click()
            wizard.wait_for(state='detached')
    expect(backup.locator('#migrate-block')).to_contain_text('7 天内可撤销')
    if width == 360:
        page.set_viewport_size({'width': 320, 'height': 720})
        page.evaluate("document.documentElement.style.setProperty('--seed-type','1.3')")
        assert backup.locator('#migrate-block .flt-row').evaluate('e => e.scrollWidth <= e.clientWidth + 1')
        for button in backup.locator('#migrate-block button').all():
            assert button.evaluate('''el => {
                const r = document.createRange(); r.selectNodeContents(el);
                return r.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth + 1
            }'''), button.inner_text()
        page.evaluate("document.documentElement.style.removeProperty('--seed-type')")
        page.set_viewport_size({'width': width, 'height': 844})
    retention = backup.locator('details').filter(has=page.get_by_text('本机副本说明', exact=True))
    expect(retention).not_to_have_attribute('open', '')
    retention.locator('summary').press('Enter')
    expect(retention).to_contain_text('卸载或清除应用数据会丢失本机副本')
    retention.locator('summary').press('Space')
    assert_usable(page, '#sp-backup')
    status.screenshot(path=str(OUT / f'backup-counts-{width}-{scheme}.png'), animations='disabled')
    if width == 360:
        check_cloud_defaults(page, 'webdav' if scheme == 'light' else 's3')
    backup.locator('.sub-head [data-act="back"]').click()
    page.locator('[data-sub="sp-reimburse"]').click()
    reimbursement = page.locator('#sp-reimburse')
    expect(reimbursement.locator('#rb-list')).to_contain_text('记账时勾选「报销」')
    expect(reimbursement.locator('#rb-mode-summary')).to_have_text('到账冲抵原支出，不计入收入。')
    reimbursement.locator('#rb-mode').click()
    expect(reimbursement.locator('#rb-mode-summary')).to_have_text('到账计入「报销」收入。')
    reimbursement.locator('.rb-details summary').press('Enter')
    expect(reimbursement.locator('.rb-details')).to_contain_text('差额继续计入支出')
    assert_usable(page, '#sp-reimburse')
    assert ledger_snapshot(page) == before
    assert not errors, errors
    context.close()
    print(f'PASS backup and optional settings help {width} {scheme}', flush=True)


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for width in (360, 390, 430, 1280):
            for scheme in ('light', 'dark'):
                run(browser, width, scheme)
        browser.close()
