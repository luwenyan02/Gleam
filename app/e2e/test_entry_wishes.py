"""离线验收双向关联。只用虚构账户、心愿和交易。"""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from test_life_ai import URL, read_rows

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/entry-wishes'
SEED = '''async()=>{
  const db=await new Promise(resolve=>{const r=indexedDB.open('GleamDB'); r.onsuccess=()=>resolve(r.result)});
  const tx=db.transaction(['accounts','entries'],'readwrite');
  const a=tx.objectStore('accounts');a.clear();tx.objectStore('entries').clear();
  const base={hidden:false,countInNetWorth:true,createdAt:1,updatedAt:1};
  for (const [id,name,group] of [[1,'演示现金','cash'],[2,'旅行卡','debit'],[3,'演示小林','receivable']])
    a.put({...base,id,name,group,balance:100000,sortOrder:id});
  await new Promise(r=>tx.oncomplete=r);db.close();
}'''


def run(browser, width, theme):
    context = browser.new_context(viewport=dict(width=width,height=812), timezone_id='Asia/Shanghai',
                                  service_workers='block', reduced_motion='reduce', color_scheme=theme)
    p = context.new_page()
    p.set_default_timeout(5000)
    errors = []
    p.on('pageerror', lambda e: errors.append(str(e)))
    p.goto(URL)
    p.locator('#fab').wait_for()
    p.evaluate(SEED)
    p.reload()
    p.locator('#fab').wait_for()
    p.evaluate('t=>document.documentElement.dataset.theme=t', theme)
    context.set_offline(True)

    def click(selector):
        p.locator(selector).click()

    def shot(name):
        p.wait_for_timeout(320)
        p.locator('#toast.show').wait_for(state='hidden')
        assert p.evaluate('''()=>[...document.querySelectorAll('#sheet.open .sheet-scroll,.picker-panel.open,.subpage.open .sub-body')]
          .every(el=>el.scrollWidth<=el.clientWidth+1)''')
        p.screenshot(path=OUT/f'{width}-{name}.png')

    def wishes():
        return next((r['value'] for r in read_rows(p,'settings') if r['key']=='life.wishes'), [])

    def key(k):
        click(f'#keypad [data-k="{k}"]')

    def ready():
        p.locator('#sheet.open').wait_for(state='detached')

    def more():
        if p.locator('#chip-wish').is_hidden():
            click('[data-act="toggle-advanced"]')
        expect(p.locator('#chip-wish')).to_be_visible()
        assert p.locator('#chip-wish').evaluate('''e=>{const r=e.getBoundingClientRect();
          return r.width>=44 && r.height>=44 && r.bottom<=document.querySelector('#keypad').getBoundingClientRect().top+1}''')

    try:
        click('#fab')
        key('8')
        more()
        shot('entry')
        click('#chip-wish')
        p.locator('[data-wish-picker] input').fill('想去海边看日出')
        click('[data-wish-create]')
        expect(p.locator('#chip-wish')).to_contain_text('想去海边')
        assert not wishes()
        click('#sheet-close')
        ready()
        assert not wishes() and not read_rows(p,'entries')

        # 再记保留账户，清掉心愿。换类型仍能关联同一条。
        click('#fab')
        for kind, digit in [('expense','8'), ('income','6'), ('transfer','5'), ('loan','3')]:
            click(f'#seg [data-type="{kind}"]')
            key(digit)
            more()
            expect(p.locator('#chip-wish')).to_have_text('关联心愿')
            click('#chip-wish')
            if kind=='expense':
                p.locator('[data-wish-picker] input').fill('想去海边看日出')
                click('[data-wish-create]')
            else:
                click('[data-choose-wish]')
            if kind=='transfer':
                shot('transfer')
            key('save' if kind=='loan' else 'again')
            if kind!='loan':
                expect(p.locator('#chip-wish')).to_have_text('关联心愿')
        ready()
        rows=read_rows(p,'entries')
        assert [e['type'] for e in rows]==['expense','income','transfer','loan']
        assert len(wishes()[0]['bills'])==4
        expense, income, transfer, loan = [e['id'] for e in rows]
        click(f'#hm-days [data-entry="{expense}"]')
        click('[data-view-action="refund"]')
        click('#rf-keypad [data-rk="2"]')
        click('#rf-wish')
        click('[data-choose-wish]')
        shot('refund')
        click('#rf-keypad [data-rk="save"]')
        p.locator('#rf-keypad').wait_for(state='detached')
        if p.locator('#sp-entry-view.open').count():
            click('#sp-entry-view [data-act="back"]')
        p.locator('#sp-entry-view').wait_for(state='detached')
        assert len(wishes()[0]['bills'])==5

        # 已保存的转账可直接解绑、从详情新建关联，编辑时的返回不改关联。
        click(f'#hm-days [data-entry="{transfer}"]')
        expect(p.locator('[data-entry-wish]')).to_contain_text('海边')
        shot('detail')
        click('[data-change-wish]')
        click('[data-unlink-wish]')
        expect(p.locator('[data-entry-wish]')).to_have_text('关联心愿')
        click('[data-entry-wish]')
        p.locator('[data-wish-picker] input').fill('第二次旅行')
        click('[data-wish-create]')
        expect(p.locator('[data-entry-wish]')).to_contain_text('第二次旅行')
        click('[data-view-action="edit"]')
        expect(p.locator('#chip-wish')).to_have_text('第二次旅行')
        click('#chip-wish')
        p.go_back()
        p.locator('[data-wish-picker]').wait_for(state='detached')
        expect(p.locator('#chip-wish')).to_have_text('第二次旅行')
        click('#chip-wish')
        p.locator('[data-wish-picker] input').fill('海边')
        click('[data-choose-wish]')
        key('save')
        ready()
        expect(p.locator('[data-entry-wish]')).to_contain_text('海边')
        click('[data-entry-wish]')
        cost = p.locator('[data-wish-cost]').first
        for text in ['支出 ¥6.00','收入 ¥6.00','转账 1 笔','借贷 1 笔']:
            expect(cost).to_contain_text(text)
        shot('mix')
        before=read_rows(p,'entries')
        accounts=read_rows(p,'accounts')
        click('[data-wish-link]')
        for kind, count in [('income',1),('transfer',1),('loan',1),('expense',2),('all',5)]:
            click(f'[data-bill-type="{kind}"]')
            expect(p.locator('[data-wish-bill]')).to_have_count(count)
            if kind=='loan':
                expect(p.locator('[data-wish-options]')).to_contain_text('借入')
                expect(p.locator('[data-wish-options]')).to_contain_text('→')
                click(f'[data-wish-bill="{loan}"]')
        expect(p.locator('[data-wish-save]')).to_contain_text('4 笔')
        shot('bills')
        p.locator('[data-wish-find]').fill('转账')
        expect(p.locator(f'[data-wish-bill="{transfer}"]')).to_have_attribute('aria-pressed','true')
        click('[data-wish-save]')
        ready()
        expect(cost).not_to_contain_text('借贷')
        click('[data-wish-finish]')
        click('[data-wish-repeat]')
        click('#sp-wish [data-act="back"]')
        p.locator('#sp-wish').wait_for(state='detached')
        click('#sp-entry-view [data-act="back"]')
        p.locator('#sp-entry-view').wait_for(state='detached')
        click(f'#hm-days [data-entry="{loan}"]')
        click('[data-entry-wish]')
        shot('visits')
        click('[data-choose-wish][data-visit-id]')
        expect(p.locator('[data-entry-wish]')).to_contain_text('海边')
        target=next(w for w in wishes() if '海边' in w['title'])
        assert not target['bills'] and len(target['visits'][0]['bills'])==5
        assert read_rows(p,'entries')==before and read_rows(p,'accounts')==accounts
        assert not errors, errors
        print('PASS 双向关联 / 四类账单和退款 / 指定体验', width, theme,flush=True)
    except Exception:
        p.screenshot(path=OUT/f'{width}-fail.png')
        print(errors, p.locator('#toast').all_text_contents(),flush=True)
        raise
    finally:
        context.close()


if __name__=='__main__':
    OUT.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        browser=pw.chromium.launch()
        for size,color in [(360,'light'),(390,'dark'),(430,'light'),(1280,'light')]:
            run(browser,size,color)
        browser.close()
