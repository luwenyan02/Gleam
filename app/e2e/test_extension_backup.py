"""真实 .skbak 备份与恢复，所有服务、账本和技能均为虚构，阻止外部请求。"""
import json
from pathlib import Path
from urllib.parse import urlsplit
import zipfile

from playwright.sync_api import expect, sync_playwright
from test_life_ai import read_rows
from test_m3 import URL, dialog_ok, open_backup

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/extension-backup'
PASSWORD = 'fictional-backup'


def write_assets(page, content, memory=None):
    page.evaluate('''async ([value, memory]) => {
        const db = await new Promise(done => {const q = indexedDB.open('GleamDB'); q.onsuccess = () => done(q.result)});
        const tx = db.transaction('settings','readwrite'), settings = tx.objectStore('settings');
        if (value) settings.put({key:'life.extensions',value,updatedAt:1});
        else settings.delete('life.extensions');
        if (memory) settings.put({key:'life.personalMemories', value:[memory], updatedAt:1});
        await new Promise(done => tx.oncomplete = done);
        db.close();
    }''', [content, memory])


def read_assets(page):
    return next((row['value'] for row in read_rows(page, 'settings') if row['key'] == 'life.extensions'), None)


def export_file(page, width, encrypted):
    page.locator('#sp-backup [data-act="backup"]').click()
    sheet = page.locator('#sheet.open')
    toggle = sheet.locator('[data-act="enc"]')
    expect(toggle).to_have_attribute('aria-checked', 'true')
    if encrypted:
        expect(sheet.locator('[data-backup-scope]')).to_contain_text('1 个技能、2 项 MCP 服务、1 项工具关联')
        sheet.locator('#bk-p1').fill(PASSWORD)
        sheet.locator('#bk-p2').fill(PASSWORD)
        page.locator('#toast.show').wait_for(state='hidden')
        sheet.screenshot(path=str(OUT / f'encrypted-{width}.png'), animations='disabled')
    else:
        toggle.click()
        expect(sheet.locator('[data-backup-scope]')).to_contain_text('明文包不含')
        for name in ('记忆', '技能', 'MCP'):
            expect(sheet.locator('[data-backup-scope]')).to_contain_text(name)
        expect(sheet.locator('#bk-p1')).to_be_hidden()
    assert sheet.evaluate('el => el.scrollWidth <= el.clientWidth+1')
    with page.expect_download() as dl:
        sheet.locator('[data-act="gen"]').click()
    file = OUT / f'{width}-{encrypted}.skbak'
    dl.value.save_as(str(file))
    expect(sheet).to_have_count(0)
    return file


def preview(page, path, encrypted):
    with page.expect_file_chooser() as files:
        page.locator('#sp-backup [data-act="restore"]').click()
    files.value.set_files(str(path))
    if encrypted:
        page.locator('#sheet.open #rp-pwd').fill(PASSWORD)
        page.locator('#sheet.open [data-act="ok"]').click()
    dialog = page.locator('#dialog-scrim.show .dialog')
    expect(dialog).to_contain_text('确认恢复此备份')
    return dialog


def restore(page, path, width, encrypted):
    dialog = preview(page, path, encrypted)
    message = dialog_ok(page, '确认恢复此备份')
    assert ('1 个技能、2 项 MCP 服务' if encrypted else '保留本机技能') in message
    expect(dialog).to_contain_text('恢复完成')
    if encrypted:
        expect(dialog).to_contain_text('1 项服务待补密钥')
        expect(dialog).to_contain_text('未自动连接')
        dialog.screenshot(path=str(OUT / f'migrated-{width}.png'), animations='disabled')
        assert dialog.evaluate('e=>e.scrollWidth<=e.clientWidth+1 && e.offsetHeight<=innerHeight')
    dialog_ok(page)


def run(browser, width):
    context = browser.new_context(viewport={'width':width,'height':844}, service_workers='block',
                                  color_scheme='dark' if width == 390 else 'light', accept_downloads=True)
    page = context.new_page()
    errors, external = [], []
    page.on('pageerror', lambda e: errors.append(str(e)))

    def intercept(route):
        if urlsplit(route.request.url).netloc == urlsplit(URL).netloc:
            return route.continue_()
        external.append(route.request.url)
        return route.abort()

    context.route('**/*', intercept)
    page.goto(URL)
    page.locator('#fab').wait_for()
    if width == 390:
        page.evaluate('document.documentElement.dataset.theme="dark";document.documentElement.style.setProperty("--seed-type","1.3")')
        page.evaluate('''async () => {
            const db = await new Promise(done => {const q=indexedDB.open('GleamDB'); q.onsuccess=()=>done(q.result)});
            const tx = db.transaction('settings','readwrite');
            tx.objectStore('settings').put({key:'theme.mode',value:'dark',updatedAt:1});
            await new Promise(done => tx.oncomplete = done);
            db.close();
        }''')
    ids = page.evaluate('Array.from({length:5},()=>crypto.randomUUID())')
    tools = [dict(name='query',description='检索',enabled=True,inputSchema={'type':'object'})]
    skill = dict(id=ids[0], name='周末借书',enabled=True,version=1,history=[],description='空闲时',
                 instructions='查看馆藏',references='虚构资料',bindings=[dict(serviceId=ids[1],toolName='query',mapping={'name':'想读的书名'})])
    first = dict(id=ids[1],name='虚构馆藏',url='https://books.invalid/mcp',auth='bearer',credentialId=ids[3],
                 enabled=True,verified=True,tools=tools)
    other = dict(id=ids[2],name='已停用服务',url='https://backup.invalid/mcp',auth='none',enabled=False,verified=True,tools=tools)
    fixture = dict(services=[first,other],skills=[skill])
    memory = dict(id=ids[4], text='虚构记忆：周末喜欢读书', updatedAt=1)
    write_assets(page, fixture, memory)
    open_backup(page)
    expect(page.locator('[data-extension-summary]')).to_contain_text('1 个技能、2 项 MCP 服务、1 项工具关联')
    plain = export_file(page, width, False)
    with zipfile.ZipFile(plain) as package:
        data = json.loads(package.read('data.json'))
        assert 'life.extensions' not in str(data)
        assert ids[1] not in str(data)
        assert 'life.personalMemories' not in str(data) and memory['text'] not in str(data)
    encrypted = export_file(page, width, True)
    assert encrypted.read_bytes().startswith(b'SKBAK2E:')
    current = dict(services=[],skills=[dict(skill, name='稍后录入')])
    write_assets(page, current)
    # 明文包将清空记忆、保留技能。取消确认不得写入或创建快照。
    before = read_rows(page, 'settings')
    dialog = preview(page, plain, False)
    counts = dialog.locator('table[data-restore-counts]')
    expect(counts).to_contain_text('本机')
    expect(counts).to_contain_text('恢复后')
    row = counts.locator('tr').filter(has=page.get_by_text('记忆', exact=True))
    expect(row.locator('td').first).to_have_text('1')
    expect(row.locator('td').last).to_contain_text('清空')
    expect(counts.locator('tbody tr').first).to_contain_text('清空')
    expect(dialog).not_to_contain_text(memory['text'])
    assert dialog.evaluate('e => e.scrollWidth <= e.clientWidth + 1 && e.offsetHeight <= innerHeight')
    dialog.locator('[data-act="cancel"]').click()
    expect(dialog).to_be_hidden()
    assert read_rows(page, 'settings') == before
    expect(page.locator('#sp-backup [data-undo]')).to_have_count(0)
    restore(page, plain, width, False)
    assert read_assets(page) == current
    assert not any(row['key'] == 'life.personalMemories' for row in read_rows(page, 'settings'))
    write_assets(page, None)
    restore(page, encrypted, width, True)
    first.pop('credentialId')
    first['verified'] = other['verified'] = False
    assert read_assets(page) == fixture
    assert next(r['value'] for r in read_rows(page, 'settings') if r['key'] == 'life.personalMemories') == [memory]
    assert not errors and not external, (errors, external)
    print('PASS offline extension migration', width, flush=True)
    context.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for w in (360, 390, 430, 1280):
            run(browser, w)
        browser.close()
