"""普通聊天中的概览、列举、显式关联和指代追问。只用虚构数据，阻断所有外部请求。"""
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from test_chat_resume import wait_for_draft
from agent_scope import choose_scope
from test_life_ai import URL, open_life, read_rows

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/life-browse'
WISH = '坐船看日落'
OTHER = '听一场夜间音乐会'
DIARY = '江边的晚风'
FOLLOW = '那条心愿是啥？'
LIST = '拾光里面有哪些心愿？'


def seed(page, configured, theme, count):
    page.evaluate("""async ([configured,theme,count,title,diary]) => {
      document.documentElement.dataset.theme = theme;
      if (configured) sessionStorage.setItem('gleam-secret:ai.apiKey','synthetic-test-key');
      const db = await new Promise(resolve=>{
        const req = indexedDB.open('GleamDB');
        req.onsuccess = () => resolve(req.result);
      });
      const tx = db.transaction(['settings','lifeNotes','entries','categories'], 'readwrite');
      const stamp = +new Date('2026-12-13T12:00:00'), paid = +new Date('2026-10-11T12:00:00');
      const put = (store,row) => tx.objectStore(store).put({createdAt:stamp,updatedAt:stamp,...row});
      const set = (key,value) => tx.objectStore('settings').put({key,value,updatedAt:stamp});
      set('life.aiEnabled',true);
      if (configured) {
        set('ai.baseUrl','https://dashscope.aliyuncs.com/compatible-mode/v1');
        set('ai.model','qwen4-max');
      }
      const wish = {id:crypto.randomUUID(),title,category:'想去',who:'',note:'',
        createdAt:stamp,updatedAt:stamp,planned:true,archived:false,visits:[],bills:[{id:1,createdAt:paid}]};
      set('life.wishes',[wish,{...wish,id:crypto.randomUUID(),title:'PRIVATE_ARCHIVED',archived:true,bills:[]}]);
      const note = {id:10,kind:'diary',title:diary,body:'远处飘来小提琴的声音。',occurredAt:stamp,deletedAt:0};
      put('lifeNotes',note);
      put('lifeNotes',{...note,id:11,title:'PRIVATE_EXCLUDED',aiExcluded:true});
      put('lifeNotes',{...note,id:12,title:'PRIVATE_TRASH',deletedAt:stamp});
      put('categories',{id:9001,name:'出行',kind:'expense',icon:'',sortOrder:1});
      // 同日同分类的付款和扣款，只允许返回心愿明确关联的第 1 笔。
      for (let id=1;id<=count;id++) {
        put('entries',{id,type:'expense',amount:id===1?5299:7777,categoryId:9001,accountId:1,
          note:id===1?'往返船票':'PRIVATE_付款扣款'+id,reimburseStatus:'none',deletedAt:0,
          createdAt:paid,occurredAt:paid});
      }
      await new Promise((ok,fail)=>{tx.oncomplete=ok;tx.onabort=()=>fail(tx.error)});
      db.close();
    }""", [configured, theme, count, WISH, DIARY])


def change_wishes(page, add):
    """模拟另一个窗口记下或收起心愿，检验选择及旧结果失效。"""
    page.evaluate("""([add,title])=>new Promise((resolve,reject)=>{
      const req = indexedDB.open('GleamDB');
      req.onsuccess=()=>{
        const db = req.result, tx = db.transaction('settings','readwrite');
        const store = tx.objectStore('settings'), read = store.get('life.wishes');
        read.onsuccess = ()=>{
          const row = read.result;
          if (add) row.value.push({...row.value[0],id:crypto.randomUUID(),title,bills:[]});
          else row.value.find(w=>w.title===title).archived=true;
          store.put(row);
        };
        tx.oncomplete=()=>{db.close();resolve()};
        tx.onabort=()=>reject(tx.error);
      };
    })""", [add, OTHER])


def run(browser, width, theme, configured):
    ctx = browser.new_context(viewport={'width': width, 'height': 844}, timezone_id='Asia/Shanghai',
                              color_scheme=theme, service_workers='block', reduced_motion='reduce',
                              is_mobile=width < 500, has_touch=width < 500)
    page = ctx.new_page()
    page.clock.set_fixed_time(datetime(2026, 12, 13, 6, tzinfo=timezone.utc))
    page.set_default_timeout(8000)
    errors, sent = [], []
    page.on('pageerror', lambda err: errors.append(str(err)))

    def intercept(route):
        req = route.request
        if urlsplit(req.url)[:2] == urlsplit(URL)[:2] and req.method == 'GET':
            return route.continue_()
        sent.append((req.method, req.url))
        route.abort()

    ctx.route('**/*', intercept)
    chat = page.locator('#sp-life-chat')
    answers = chat.locator('.assistant .chat-message-text')
    sheet = page.locator('#sheet.open')

    def send(text):
        choose_scope(page, 'life')
        chat.locator('#life-chat-input').fill(text)
        chat.locator('[data-life-chat-send]').click()

    def answer(n):
        expect(answers).to_have_count(n)
        chat.locator('[data-life-chat-stop]').wait_for(state='hidden')
        expect(sheet).to_be_hidden()
        assert not sent and not errors, (sent, errors)
        expect(chat).not_to_contain_text(re.compile(r'PRIVATE_|77\.77|ref\s*\d+|omitted|\b(?:wish|ledger|diary)\b', re.I))
        return answers.last

    def capture(label):
        page.wait_for_timeout(340)
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
        assert chat.evaluate('e=>e.scrollWidth<=e.clientWidth+1')
        assert chat.locator('[data-life-results] button').evaluate_all("""buttons=>buttons.every(b=>{
            const r=b.getBoundingClientRect();return !r.width || (r.width>=44 && r.height>=44);
        })""")
        page.screenshot(path=OUT / f'{width}-{label}.png', animations='disabled')

    def back(selector):
        page.locator(selector+' .sub-head [data-act="back"]').click()
        page.locator(selector).wait_for(state='detached')

    try:
        open_life(page)
        seed(page, configured, theme, 21308 if width == 390 else 80)
        notes = read_rows(page, 'lifeNotes')
        page.locator('[data-life-chat]').click()

        send('帮我看看我都记了哪些拾光内容')
        overview = answer(1)
        for label in ('心愿', '日记'):
            expect(overview).to_contain_text(re.compile(f'{label}[^。；，\\n]{{0,6}}1|1[^。；，\\n]{{0,6}}{label}'))
        expect(overview).not_to_contain_text(re.compile(f'{WISH}|{DIARY}|52\\.99'))
        send('心愿清单，以及关联的账单')
        linked = answer(2)
        expect(linked).to_contain_text(WISH)
        expect(linked).to_contain_text('待完成')
        expect(linked).to_contain_text('52.99')
        sources = chat.locator('.assistant').last.locator('[data-life-results]')
        expect(sources.locator('[data-life-expand]')).to_contain_text(re.compile(r'2\s*条'))
        capture('linked')
        sources.locator('[data-life-expand]').click()
        expect(sources.locator('[data-life-hit]')).to_have_count(2)
        expect(sources.locator('[data-life-source="wish"]')).to_contain_text(WISH)
        expect(sources.locator('[data-life-source="ledger"]')).to_contain_text('52.99')
        capture('sources')
        sources.locator('[data-life-source="wish"]').click()
        expect(page.locator('#sp-wish')).to_contain_text(WISH)
        back('#sp-wish')
        sources.locator('[data-life-source="ledger"]').click()
        expect(page.locator('#sp-entry-view')).to_contain_text('往返船票')
        back('#sp-entry-view')

        send(FOLLOW)
        expect(answer(3)).to_contain_text(WISH)
        send(LIST)
        expect(answer(4)).to_contain_text(WISH)
        capture('follow')
        send('我都写过哪些日记？')
        expect(answer(5)).to_contain_text(DIARY)
        send('那篇日记写了什么？')
        expect(answer(6)).to_contain_text(DIARY)
        assert notes == read_rows(page, 'lifeNotes')

        draft = wait_for_draft(page, lambda d: len(d.get('messages', [])) == 12)
        assert not any(name in str(draft) for name in (WISH, DIARY, '往返船票', '小提琴', 'PRIVATE_'))

        if width in (390, 430):
            change_wishes(page, True)
            send(LIST)
            expect(answer(7)).to_contain_text(OTHER)
            expect(answers.last).to_contain_text(WISH)
        if width == 430:
            shown = answers.last.inner_text()
            first, second = sorted((WISH, OTHER), key=shown.index)
            send('第一条')
            expect(answer(8)).to_contain_text(first)
            expect(answers.last).not_to_contain_text(second)
        if width == 390:
            send(FOLLOW)
            choices = sheet.locator('[data-life-focus-list] [data-life-focus]')
            expect(choices).to_have_count(2)
            choices.filter(has_text=OTHER).click()
            expect(answer(8)).to_contain_text(OTHER)
            expect(answers.last).not_to_contain_text(WISH)
            change_wishes(page, False)
            send(FOLLOW)
            expect(chat.locator('#life-chat-status')).to_contain_text(re.compile('变化|重新查询'))
            expect(answers).to_have_count(8)
        assert not sent and not errors, (sent, errors)
        print('PASS 拾光概览、心愿和直接关联账单、指代追问、日记切换', width, theme,
              '模拟千问' if configured else '无配置', flush=True)
    except Exception:
        page.screenshot(path=OUT / f'{width}-error.png')
        print(errors, sent, chat.locator('#life-chat-status').all_text_contents(), answers.all_inner_texts(), flush=True)
        raise
    finally:
        ctx.close()


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        for args in [(360, 'light', False), (390, 'dark', True), (430, 'light', True), (1280, 'light', False)]:
            run(browser, *args)
        browser.close()
