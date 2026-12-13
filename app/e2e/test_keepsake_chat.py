"""从年度报告引用单次心愿体验。虚构记录，拦截一切外部请求，仅模拟已授权的千问分析。"""
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from test_chat_resume import wait_for_draft
from test_life_ai import URL, configure, open_life, read_rows
from test_life_evidence import MEMORY, seed

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/keepsake-chat'
TITLE = '周末去体验陶艺'
OTHER = '沿溪画室'
DRAFT = '之前没发出的那封信'
FOLLOW = '这一笔花在什么项目上了？'
ANSWER = '关联账单里有一笔手作体验支出，原额 68 元。'
ENDPOINT = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'


def change(page, action):
    """模拟另一处补记、隐藏或撤销，在原引用不变时也须重新校验。"""
    page.evaluate("""action => new Promise((resolve, reject) => {
      const req = indexedDB.open('GleamDB');
      req.onsuccess = () => {
        const db = req.result, tx = db.transaction('settings', 'readwrite');
        const store = tx.objectStore('settings'), read = store.get('life.wishes');
        read.onsuccess = () => {
          const row = read.result, [wish] = row.value;
          const key = ['wish',wish.id,wish.createdAt,wish.visits[0].id].join(':');
          if (action === 'hide') {
            store.put({key:'life.keepsakes',updatedAt:Date.now(),
              value:{hidden:[key],removed:[],hideAmounts:false}});
            return;
          }
          if (action === 'add') {
            const memories = store.get('life.personalMemories');
            memories.onsuccess = () => {
              const row = memories.result;
              row.value.push({id:crypto.randomUUID(),updatedAt:wish.updatedAt,text:'我喜欢周末去体验陶艺后散步。'});
              store.put(row);
            };
            row.value.push({...wish,id:crypto.randomUUID(),title:'沿溪画室',note:'来自同一个朋友',
              visits:[{...wish.visits[0],id:crypto.randomUUID(),text:'河边写生',bills:[],free:true}]});
          } else {
            wish.bills = wish.visits[0].bills;
            wish.visits = [];
            wish.planned = true;
            wish.updatedAt = Date.now();
          }
          store.put(row);
        };
        tx.oncomplete = () => {db.close();resolve()};
        tx.onabort = () => reject(tx.error);
      };
    })""", action)


def run(browser, width, theme):
    context = browser.new_context(viewport={'width': width, 'height': 844},
                                  timezone_id='Asia/Shanghai', color_scheme=theme, service_workers='block',
                                  reduced_motion='reduce', is_mobile=width < 500, has_touch=width < 500)
    page = context.new_page()
    page.clock.set_fixed_time(datetime(2026, 12, 13, 6, tzinfo=timezone.utc))
    page.set_default_timeout(8000)
    errors, sent = [], []
    page.on('pageerror', lambda err: errors.append(str(err)))

    def intercept(route):
        req = route.request
        if urlsplit(req.url)[:2] == urlsplit(URL)[:2] and req.method == 'GET':
            route.continue_()
            return
        if req.url != ENDPOINT or req.method != 'POST':
            errors.append((req.method, req.url))
            route.abort()
            return
        sent.append(req.post_data_json)
        route.fulfill(json={'choices': [{'message': {'role': 'assistant', 'content': ANSWER}}]})

    context.route('**/*', intercept)
    chat = page.locator('#sp-life-chat')
    ref = chat.locator('[data-chat-keepsake]')
    entry = page.locator('#sp-keepsake-detail [data-ks-ask]')
    editor = chat.locator('#life-chat-input')
    sheet = page.locator('#sheet.open')
    preview = sheet.locator('[data-life-review]')
    result = chat.locator('[data-life-results]').last

    def back(selector):
        page.locator(selector+' .sub-head [data-act="back"]').click()
        page.locator(selector).wait_for(state='detached')

    def send(text):
        editor.fill(text)
        chat.locator('[data-life-chat-send]').click()

    def reply(n):
        assistant = chat.locator('.assistant .chat-message-text')
        expect(assistant).to_have_count(n)
        chat.locator('[data-life-chat-stop]').wait_for(state='hidden')
        return assistant.last

    def capture(label):
        page.wait_for_timeout(320)
        assert chat.evaluate('e => e.scrollWidth <= e.clientWidth + 1')
        assert chat.locator('[data-chat-keepsake],[data-chat-linked]').evaluate_all('''elements =>
            elements.length === 2 && elements.every(e => {
              const rect = (e.closest('label') || e).getBoundingClientRect();
              return rect.width >= 44 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth + 1;
            })'''), '引用和联查必须在屏内且便于触控'
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
        page.screenshot(path=OUT / f'{width}-{label}.png', animations='disabled')

    try:
        open_life(page)
        configure(page)
        seed(page, theme)
        change(page, 'add')
        notes = read_rows(page, 'lifeNotes')
        bills = read_rows(page, 'entries')
        memory = next(row for row in read_rows(page, 'settings') if row['key'] == 'life.personalMemories')
        page.locator('[data-life-chat]').click()
        editor.fill(DRAFT)
        original = wait_for_draft(page, lambda d: d.get('pendingReply') == DRAFT)
        back('#sp-life-chat')
        page.locator('[data-life-review]').click()
        page.locator('[data-lr-mode="year"]').click()
        page.locator('[data-lr-yearbook]').click()
        page.locator('#sp-life-yearbook [data-yb-row]').filter(has_text=TITLE).first.click()
        entry.click()
        expect(ref).to_contain_text(TITLE)
        expect(editor).to_have_value('')
        expect(chat).not_to_contain_text(DRAFT)
        for selector in ('[data-life-chat-photo]', '[data-chat-voice]', '[data-chat-memory]'):
            expect(chat.locator(selector)).to_be_disabled()
        capture('reference')
        ref.click()
        expect(ref).to_be_hidden()
        expect(chat.locator('[data-life-chat-photo]')).to_be_enabled()
        back('#sp-life-chat')
        expect(entry).to_be_visible()
        assert not sent and original in read_rows(page, 'lifeDrafts')

        entry.click()
        expect(ref).to_contain_text(TITLE)
        send('谁推荐了这次体验，花了多少钱？')
        expect(preview).to_contain_text('68.00')
        expect(preview).not_to_contain_text('14.90')
        expect(preview).not_to_contain_text(OTHER)
        sheet.locator('[data-life-local]').click()
        expect(reply(1)).to_contain_text('68.00')
        expect(result.locator('[data-life-recommender]')).to_contain_text('小橙')
        result.locator('[data-life-expand]').click()
        expect(result.locator('[data-life-hit]')).to_have_count(2)
        wish = result.locator('[data-life-source="wish"]')
        expect(wish).to_contain_text('小橙')
        wish.click()
        expect(page.locator('#sp-wish')).to_contain_text('第一次做了只小茶杯')
        back('#sp-wish')
        result.locator('[data-life-source="ledger"]').click()
        expect(page.locator('#sp-entry-view')).to_contain_text('拉坯体验课')
        back('#sp-entry-view')
        assert not sent

        # 追问仍只查这次体验。逐字核对同意发送的 JSON，不能捎带上下文或旧草稿。
        send(FOLLOW)
        expect(preview).to_contain_text('qwen4-max')
        preview.locator('[data-life-payload] > summary').click()
        preview.locator('[data-life-payload] details summary').click()
        permitted = preview.locator('pre').text_content()
        body = json.loads(permitted)
        assert body['question'] == FOLLOW and len(body['items']) == 2
        assert {item['source'] for item in body['items']} == {'wish', 'ledger'}
        assert not sent
        sheet.locator('[data-life-approve]').click()
        expect(reply(2)).to_contain_text(ANSWER)
        assert len(sent) == 1 and sent[0]['messages'][-1]['content'] == permitted
        payload = json.dumps(sent[0], ensure_ascii=False)
        assert not any(token in payload for token in (
            DRAFT, '小橙', '私人原话', 'PRIVATE_', MEMORY, OTHER, 'lifeNoteId', 'web_search', 'enable_search'))
        assert 'tools' not in sent[0]

        chat.locator('[data-chat-linked]').check()
        send('这位朋友还推荐过什么？')
        expect(preview).to_be_visible()
        sheet.locator('[data-life-local]').click()
        reply(3)
        expect(result.locator('[data-life-recommender]')).to_contain_text(OTHER)
        result.locator('[data-life-expand]').click()
        expect(result.locator('[data-life-items]')).to_be_visible()
        if result.locator('[data-more-life]').count():
            result.locator('[data-more-life]').click()
        expect(result).to_contain_text(OTHER)
        expect(result.locator('[data-life-source="memory"]')).to_contain_text('去体验陶艺后散步')
        expect(result.locator('[data-life-source="diary"]')).to_contain_text('小院里的陶艺课')
        expect(result).not_to_contain_text('PRIVATE_')
        capture('linked')
        assert len(sent) == 1

        if width == 390:
            change(page, 'hide')
            send('再看一下原来的那次体验')
        else:
            send('再看一下原来的那次体验')
            expect(preview).to_be_visible()
            change(page, 'undo')
            sheet.locator('[data-life-approve]').click()
        expect(chat.locator('#life-chat-status')).to_contain_text(re.compile('已变化|不可用|重新查询'))
        expect(sheet).to_be_hidden()
        assert len(sent) == 1
        assert original in read_rows(page, 'lifeDrafts')
        assert memory in read_rows(page, 'settings')
        assert read_rows(page, 'lifeNotes') == notes and read_rows(page, 'entries') == bills
        assert not errors, errors
        print('PASS 回忆引用、移除、来源核对、单次授权、连续追问和失效', width, theme, flush=True)
    except Exception:
        page.screenshot(path=OUT / f'{width}-error.png')
        print('errors', errors, 'requests', len(sent), chat.locator('#life-chat-status').all_text_contents(), flush=True)
        raise
    finally:
        context.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for width, theme in [(360, 'light'), (390, 'dark'), (430, 'light'), (1280, 'light')]:
            run(browser, width, theme)
        browser.close()
