"""本机预览的 AI 配置记忆。临时浏览器资料、虚构 Key，所有模型请求均拦截。"""
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from zipfile import ZipFile

from playwright.sync_api import expect, sync_playwright
from test_ai_key_settings import open_settings, stored, summary
from test_ai_provider_profiles import URL, choose, configure
from test_browser_usability import assert_usable

TMP = Path(__file__).resolve().parents[2] / '.tmp'
OUT = TMP / 'tests/e2e/ai-browser-memory'
CARD = '#sp-ai-settings section[aria-label="AI 记账"]'
REMEMBER = 'input#ai-remember'
BAILIAN = ('https://fixture-bailian.invalid/v1', 'fixture-bailian-model', 'fixture-bailian-private-alpha')
OPENAI = ('https://fixture-openai.invalid/v1', 'fixture-openai-model', 'fixture-openai-private-bravo')
UPDATED = (*BAILIAN[:2], 'fixture-bailian-private-newer')
KEYS = [profile[2] for profile in (BAILIAN, OPENAI, UPDATED)]


@contextmanager
def launch(chromium, directory, width):
    origin = urlsplit(URL)
    assert origin.hostname in ('localhost', '127.0.0.1', '::1')
    calls, errors = [], []

    def intercept(route):
        req = route.request
        if urlsplit(req.url)[:2] == origin[:2] and req.method == 'GET' and 'authorization' not in req.headers:
            route.continue_()
        elif req.method == 'POST' and req.url in (BAILIAN[0] + '/chat/completions', OPENAI[0] + '/chat/completions'):
            calls.append((req.url, req.headers.get('authorization'), req.post_data_json))
            route.fulfill(json={'choices': [{'message': {'content': 'OK'}}]})
        else:
            errors.append((req.method, req.url))
            route.abort()

    with chromium.launch_persistent_context(
        directory / 'profile', downloads_path=directory / 'downloads', service_workers='block',
        viewport={'width': width, 'height': 844}, reduced_motion='reduce',
        is_mobile=width < 500, has_touch=width < 500, color_scheme='dark' if width == 390 else 'light',
    ) as context:
        context.route('**/*', intercept)
        context.on('weberror', lambda event: errors.append(str(event.error)))
        yield context, calls
    assert not errors, errors
    assert not calls, '未点击测试连接时不应发送模型请求'


def new_settings(context):
    page = context.new_page()
    page.goto(URL)
    page.locator('#fab').wait_for()
    open_settings(page)
    expect(page.locator(REMEMBER)).to_be_enabled()
    return page


def capture(page, width, state):
    if width == 390:
        expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
    page.locator('#toast.show').wait_for(state='hidden')
    control = page.locator(REMEMBER)
    control.scroll_into_view_if_needed()
    expect(control).to_be_in_viewport()
    note = page.locator('#ai-remember-note')
    expect(note).to_have_text('取消勾选会清除本浏览器的密钥和配置。' if state == 'remembered'
                              else '未勾选仅本页有效，勾选后加密保存。')
    assert note.evaluate('el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1')
    box = control.bounding_box()
    assert box and min(box['width'], box['height']) >= 44, box
    assert_usable(page, CARD)
    page.screenshot(path=str(OUT / f'{state}-{width}.png'), animations='disabled')


def connect(page, calls, profile):
    base, model, key = profile
    assert not calls
    page.locator('[data-act="ai-test"]').click()
    expect(page.locator('#toast')).to_contain_text('已保存此平台配置')
    expect(page.locator('#ai-provider')).to_be_enabled()
    assert len(calls) == 2
    assert calls[0] == (base + '/chat/completions', 'Bearer ' + key, {
        'model': model, 'temperature': 0, 'messages': [{'role': 'user', 'content': '只回复两个字符：OK'}],
    })
    assert calls[1][:2] == calls[0][:2] and calls[1][2]['model'] == model
    assert calls[1][2]['tools'][0]['function']['name'] == 'gleam_probe'
    calls.clear()


def assert_empty(page, calls):
    expect(page.locator(REMEMBER)).not_to_be_checked()
    expect(page.locator('#ai-key')).to_have_value('')
    expect(page.locator('#ai-key')).to_have_attribute('placeholder', 'sk-...')
    assert stored(page) is None
    page.locator('[data-act="ai-test"]').click()
    expect(page.locator('#toast')).to_contain_text('尚未配置 AI 接口')
    expect(page.locator('#ai-provider')).to_be_enabled()
    assert not calls


def assert_restored(page, label, profile):
    base, model, key = profile
    expect(page.locator(REMEMBER)).to_be_checked()
    expect(page.locator('#ai-provider')).to_have_text(label)
    expect(page.locator('#ai-base')).to_have_value(base)
    expect(page.locator('#ai-model-pick')).to_have_text(model)
    expect(page.locator('#ai-key')).to_have_value('')
    expect(page.locator('#ai-key')).to_have_attribute('placeholder', summary(key))


def assert_private(page, enabled):
    result = page.evaluate("""async keys => {
      const read = req => new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      async function rows(name, table) {
        const db = await read(indexedDB.open(name));
        try { return await read(db.transaction(table).objectStore(table).getAll()); }
        finally { db.close(); }
      }
      const settings = await rows('GleamDB', 'settings');
      const exists = (await indexedDB.databases()).some(db => db.name === 'GleamAiVault');
      const vault = exists ? await rows('GleamAiVault', 'vault') : [];
      const cryptoKeys = [];
      const contents = JSON.stringify(vault, (_, v) => {
        if (v instanceof CryptoKey) cryptoKeys.push([v.algorithm.name, v.extractable]);
        if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return new TextDecoder().decode(v);
        return v;
      });
      const values = [...document.querySelectorAll('input,textarea')].map(el => el.value);
      const text = JSON.stringify([document.documentElement.outerHTML, values, localStorage, settings, contents]);
      return {leak: keys.some(key => text.includes(key)), cryptoKeys, count: vault.length};
    }""", KEYS)
    assert not result['leak'], 'DOM、本机设置、localStorage 或密钥库含明文 Key'
    if enabled:
        assert result['cryptoKeys'] == [['AES-GCM', False]], result
    else:
        # 关闭后允许留下用于使旧会话失效的代号。
        assert not result['cryptoKeys'] and result['count'] <= 1, result


def assert_backup_clean(context):
    page = context.new_page()
    page.goto(URL)
    page.locator('#fab').wait_for()
    page.locator('[data-page="page-mine"]').click()
    page.locator('#page-mine [data-sub="sp-backup"]').click()
    page.locator('#sp-backup [data-act="backup"]').click()
    toggle = page.locator('#sheet.open [data-act="enc"]')
    expect(toggle).to_have_attribute('aria-checked', 'true')
    toggle.click()
    with page.expect_download() as download:
        page.locator('#sheet.open [data-act="gen"]').click()
    with ZipFile(download.value.path()) as archive:
        assert 'data.json' in archive.namelist()
        for name in archive.namelist():
            data = archive.read(name)
            assert not any(key.encode() in data for key in KEYS), name
    page.close()


def run(chromium, directory, width):
    with launch(chromium, directory, width) as (context, calls):
        page = new_settings(context)
        expect(page.locator(REMEMBER)).not_to_be_checked()
        capture(page, width, 'default')
        choose(page, 'dashscope', '阿里百炼')
        configure(page, *BAILIAN)
        connect(page, calls, BAILIAN)
        assert_private(page, False)
        other = new_settings(context)
        assert_empty(other, calls)
        other.close()

        # 勾选时当前配置还没测试过，另一平台已经测试。两者都要立刻迁移。
        choose(page, 'openai', 'OpenAI')
        configure(page, *OPENAI)
        page.locator(REMEMBER).click()
        expect(page.locator(REMEMBER)).to_be_enabled()
        assert_restored(page, 'OpenAI', OPENAI)
        assert_private(page, True)
        page.close()
        page = new_settings(context)
        assert_restored(page, 'OpenAI', OPENAI)
        capture(page, width, 'remembered')
        connect(page, calls, OPENAI)
        choose(page, 'dashscope', '阿里百炼')
        assert_restored(page, '阿里百炼', BAILIAN)
        connect(page, calls, BAILIAN)

        # 换 Key 后不再点击测试，确认失焦保存足以跨浏览器重启。
        page.locator('#ai-key').fill(UPDATED[2])
        page.locator('#ai-key').press('Tab')
        assert_restored(page, '阿里百炼', UPDATED)
        assert_private(page, True)

    with launch(chromium, directory, width) as (context, calls):
        page = new_settings(context)
        assert_restored(page, '阿里百炼', UPDATED)
        connect(page, calls, UPDATED)
        choose(page, 'openai', 'OpenAI')
        assert_restored(page, 'OpenAI', OPENAI)
        connect(page, calls, OPENAI)
        assert_private(page, True)
        assert_backup_clean(context)
        page.locator(REMEMBER).click()
        expect(page.locator(REMEMBER)).to_be_enabled()
        assert_empty(page, calls)
        assert_private(page, False)
        page.close()
        page = new_settings(context)
        assert_empty(page, calls)
        choose(page, 'dashscope', '阿里百炼')
        assert_empty(page, calls)
        assert_private(page, False)


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        for width in (360, 390, 430, 1280):
            with TemporaryDirectory(dir=TMP, prefix='ai-browser-') as directory:
                run(playwright.chromium, Path(directory), width)
            print(f'PASS AI browser memory {width}', flush=True)
