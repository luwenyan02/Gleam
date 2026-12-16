"""四类本机来源、单次授权及原件失效。只用虚构记录和模拟模型。"""
import json
from datetime import datetime, timezone
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from agent_scope import choose_scope
from test_life_ai import configure, open_life, read_rows


OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/life-evidence'
QUESTION = '查一下最近半年的日记、记忆和心愿，看看有哪些和陶艺有关的消费'
RECALL = '上次那堂陶艺课，谁推荐的？'
FOLLOW = '那晚花了多少'
EMPTY = QUESTION.replace('陶艺', '木版画')
SOURCES = ['diary', 'memory', 'wish', 'ledger']
MEMORY = '我喜欢陶艺课上那种淡青色的釉，尤其喜欢它在白瓷上透出的光。'


def seed(page, theme):
    page.evaluate("""([theme,memory]) => new Promise((resolve,reject) => {
      document.documentElement.dataset.theme=theme;
      const r=indexedDB.open('GleamDB');
      r.onsuccess=()=>{
        const db=r.result,tx=db.transaction(['settings','lifeNotes','entries','categories'],'readwrite');
        const time=day=>+new Date(day+'T12:00:00');
        const day='2026-11-08', stamp=time(day);
        const put=(name,row)=>tx.objectStore(name).put({createdAt:stamp,updatedAt:stamp,...row});
        const setting=(key,value)=>tx.objectStore('settings').put({key,value,updatedAt:stamp});
        setting('ai.baseUrl','https://dashscope.aliyuncs.com/compatible-mode/v1');
        setting('ai.model','qwen4-max');
        setting('life.autoRecall',true);
        setting('life.personalMemories',[{id:crypto.randomUUID(),text:memory,updatedAt:time('2026-11-09')}]);
        setting('life.wishes',[{id:crypto.randomUUID(),title:'周末去体验陶艺',category:'想去',who:'小橙',
          note:'等天气转凉再去',createdAt:time('2026-09-15'),updatedAt:stamp,planned:false,archived:false,bills:[],
          visits:[{id:crypto.randomUUID(),markedAt:stamp,date:day,text:'第一次做了只小茶杯',free:false,
            bills:[{id:9811,createdAt:stamp}]}]}]);
        put('lifeNotes',{id:9801,kind:'diary',title:'小院里的陶艺课',body:'第一次拉坯，泥土在手心慢慢变成了碗。',
          occurredAt:stamp,deletedAt:0});
        put('lifeNotes',{id:9802,kind:'diary',body:'陶艺 PRIVATE_EXCLUDED',aiExcluded:true,occurredAt:stamp,deletedAt:0});
        put('lifeNotes',{id:9803,kind:'diary',body:'陶艺 PRIVATE_DELETED',occurredAt:stamp,deletedAt:stamp});
        put('categories',{id:9801,name:'手作体验',kind:'expense',icon:'',sortOrder:1});
        const bill=(id,note,amount,date,link={})=>put('entries',{id,note,amount,type:'expense',accountId:1,
          categoryId:9801,occurredAt:time(date),reimburseStatus:'none',deletedAt:0,...link});
        bill(9811,'拉坯体验课',6800,day,{lifeNoteId:9801});
        bill(9812,'陶艺工具',1490,day);
        bill(9813,'陶艺小店 '+'手作陶杯'.repeat(28),2800,'2026-08-11');
        tx.oncomplete=()=>{db.close();resolve()};
        tx.onabort=()=>reject(tx.error);
      };
    })""", [theme, MEMORY])


def delete_diary(page):
    page.evaluate("""() => new Promise((resolve,reject) => {
      const r=indexedDB.open('GleamDB');
      r.onsuccess=()=>{
        const db=r.result,tx=db.transaction('lifeNotes','readwrite'),notes=tx.objectStore('lifeNotes');
        const read=notes.get(9801);
        read.onsuccess=()=>notes.put({...read.result,deletedAt:Date.now(),updatedAt:Date.now()});
        tx.oncomplete=()=>{db.close();resolve()};
        tx.onabort=()=>reject(tx.error);
      };
    })""")


def run(browser, width, theme):
    ctx = browser.new_context(viewport=dict(width=width, height=844), timezone_id='Asia/Shanghai',
                              color_scheme=theme, service_workers='block', reduced_motion='reduce')
    page = ctx.new_page()
    page.clock.set_fixed_time(datetime(2026, 12, 13, 6, tzinfo=timezone.utc))
    page.set_default_timeout(6500)
    errors, plans, analyses = [], [], []
    page.on('pageerror', lambda error: errors.append(str(error)))

    def intercept(route):
        assert route.request.url == 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
        data = route.request.post_data_json
        payload = json.dumps(data, ensure_ascii=False)
        assert not any(word in payload for word in ['PRIVATE_', MEMORY, '小橙', '泥土在手心',
                                                     'enable_search', 'web_search', 'lifeNoteId'])
        req = json.loads(data['messages'][-1]['content'])
        if data.get('tools'):
            plans.append(req['question'])
            assert [t['function']['name'] for t in data['tools']] == ['query_life']
            assert 'items' not in req and 'summary' not in req and '手作体验' not in payload
            args = {'from': 'all' if req['question'] == RECALL else '2026-07-01',
                    'to': '2026-12-13', 'sources': SOURCES,
                    'terms': ['木版画' if req['question'] == EMPTY else '陶艺']}
            message = {'role': 'assistant', 'content': None, 'tool_calls': [{'id': 'life', 'type': 'function',
                       'function': {'name': 'query_life', 'arguments': json.dumps(args, ensure_ascii=False)}}]}
        else:
            analyses.append(data['messages'][-1]['content'])
            message = {'role': 'assistant', 'content': '有一笔明确关联的体验课支出，另有同日线索待核实。'}
        route.fulfill(json={'choices': [{'message': message}]})

    def send(text):
        choose_scope(page, 'life')
        page.locator('#life-chat-input').fill(text)
        page.locator('[data-life-chat-send]').click()

    def done(n):
        expect(page.locator('.assistant .chat-message-text')).to_have_count(n)
        page.locator('[data-life-chat-stop]').wait_for(state='hidden')
        return page.locator('.assistant .chat-message-text').last

    def capture(label, target):
        page.wait_for_timeout(350)
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'), label
        assert target.evaluate('e=>e.scrollWidth<=e.clientWidth+1'), label
        small = target.locator('button,summary').evaluate_all("""els=>els.filter(e=>{
          const r=e.getBoundingClientRect();return r.width>0 && (r.width<44 || r.height<44)
        }).map(e=>e.outerHTML)""")
        assert not small, small
        page.screenshot(path=OUT / f'{width}-{label}.png', animations='disabled')

    def return_from(selector):
        page.locator(selector+' [data-act="back"]').click()
        page.locator(selector).wait_for(state='detached')

    page.route('https://**/*', intercept)
    sheet = page.locator('#sheet.open')
    preview = sheet.locator('[data-life-review]')
    result = page.locator('[data-life-results]').last
    try:
        open_life(page)
        configure(page)
        seed(page, theme)
        before = {name: read_rows(page, name) for name in ('lifeNotes', 'entries')}
        page.locator('[data-life-chat]').click()

        send(RECALL)
        expect(preview).to_be_visible()
        expect(preview).not_to_contain_text('小橙')
        sheet.locator('[data-life-local]').click()
        done(1)
        result.locator('[data-life-expand]').click()
        expect(result.locator('[data-life-source="wish"]')).to_contain_text('推荐人：小橙')
        send(FOLLOW)
        choices = sheet.locator('[data-life-focus-list]')
        expect(choices.locator('[data-life-focus]')).to_have_count(2)
        expect(choices.locator('[data-life-source="diary"]')).to_contain_text('小院里的陶艺课')
        expect(choices.locator('[data-life-source="wish"]')).to_contain_text('周末去体验陶艺')
        expect(choices).not_to_contain_text(MEMORY)
        capture('choose', sheet)
        if width == 360:
            sheet.locator('[data-life-close]').click()
            cancelled = page.locator('[data-chat-cancelled]').last
            expect(cancelled).to_contain_text('已取消')
            assert plans == [RECALL] and not analyses
            cancelled.locator('[data-life-chat-retry]').click()
            expect(choices.locator('[data-life-focus]')).to_have_count(2)
        choices.locator('[data-life-source="wish"]').click()
        expect(preview).to_contain_text('直接关联')
        expect(preview).to_contain_text('¥68.00')
        expect(preview).not_to_contain_text('小橙')
        expect(preview).not_to_contain_text('14.90')
        sheet.locator('[data-life-local]').click()
        expect(done(2)).to_contain_text('68.00')
        result.locator('[data-life-expand]').click()
        expect(result.locator('[data-life-hit]')).to_have_count(2)
        expect(result.locator('[data-life-source="wish"]')).to_contain_text('小橙')
        expect(result.locator('[data-life-source="ledger"]')).to_contain_text('68.00')
        capture('focused', result)
        assert plans == [RECALL] and not analyses

        send(QUESTION)
        expect(preview).to_contain_text('2026-07-01 至 2026-12-13')
        expect(preview).to_contain_text('qwen4-max')
        expect(preview).not_to_contain_text('PRIVATE_')
        expect(preview).not_to_contain_text(MEMORY)
        assert plans == [RECALL, QUESTION] and not analyses
        capture('review', sheet)
        preview.locator('[data-life-payload] > summary').click()
        expect(preview).to_contain_text('¥68.00')
        expect(preview).to_contain_text('仅同日')
        capture('clues', sheet)
        sheet.locator('[data-life-local]').click()
        done(3)
        expect(result).not_to_contain_text('泥土在手心')
        capture('result', result)
        result.locator('[data-life-expand]').click()
        expect(result.locator('[data-life-hit]')).to_have_count(5)
        capture('sources', result)
        result.locator('[data-more-life]').click()
        expect(result.locator('[data-life-hit]')).to_have_count(6)
        expect(result).not_to_contain_text('PRIVATE_EXCLUDED')
        expect(result).not_to_contain_text('PRIVATE_DELETED')
        expect(result).to_contain_text('已关联')
        expect(result).to_contain_text('仅同日')
        result.locator('[data-life-source="diary"]').click()
        expect(sheet).to_contain_text('泥土在手心')
        sheet.locator('[data-life-preview-close]').click()
        result.locator('[data-life-source="memory"]').click()
        expect(sheet).to_contain_text(MEMORY)
        sheet.locator('[data-life-memory-close]').click()
        result.locator('[data-life-source="wish"]').click()
        expect(page.locator('#sp-wish')).to_contain_text('第一次做了只小茶杯')
        return_from('#sp-wish')
        result.locator('[data-life-source="ledger"]').filter(has_text='68.00').click()
        expect(page.locator('#sp-entry-view')).to_contain_text('拉坯体验课')
        return_from('#sp-entry-view')
        assert not analyses and len(plans) == 2
        assert all(read_rows(page, name) == rows for name, rows in before.items())

        send(QUESTION)
        preview.locator('[data-life-payload] > summary').click()
        preview.locator('[data-life-payload] details summary').click()
        approved = preview.locator('pre').text_content()
        body = json.loads(approved)
        assert set(body) == {'question', 'items', 'summary', 'omitted'}
        assert body['question'] == QUESTION and len(body['items']) == 6
        assert {item['source'] for item in body['items']} == set(SOURCES)
        assert not analyses
        sheet.locator('[data-life-approve]').click()
        expect(done(4)).to_contain_text('体验课支出')
        assert analyses == [approved] and len(plans) == 3
        result.locator('[data-life-expand]').click()
        expect(result.locator('[data-life-source="diary"]')).to_be_visible()
        delete_diary(page)
        result.locator('[data-life-source="diary"]').click()
        expect(result.locator('[data-life-state]')).to_contain_text('重新查询')
        expect(result).not_to_contain_text('泥土在手心')
        expect(sheet).to_be_hidden()
        capture('stale', result)

        send(EMPTY)
        expect(preview).to_be_visible()
        expect(sheet.locator('[data-life-approve]')).to_have_count(0)
        capture('empty', sheet)
        sheet.locator('[data-life-local]').click()
        done(5)
        expect(page.locator('[data-life-results]')).to_have_count(4)
        send(QUESTION)
        expect(preview).to_be_visible()
        page.keyboard.press('Escape')
        expect(page.locator('[data-chat-cancelled]').last).to_contain_text('已取消')
        assert plans == [RECALL, QUESTION, QUESTION, EMPTY, QUESTION] and analyses == [approved]
        assert not errors, errors
        print('PASS 生活检索、单次授权、四类来源、过期与取消', width, theme, flush=True)
    except Exception:
        page.screenshot(path=OUT / f'{width}-error.png')
        print('errors', errors, 'plans', len(plans), 'analyses', len(analyses),
              page.locator('#life-chat-status').all_text_contents(), flush=True)
        raise
    finally:
        ctx.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for width, theme in [(360, 'light'), (390, 'dark'), (430, 'light'), (1280, 'light')]:
            run(browser, width, theme)
        browser.close()
