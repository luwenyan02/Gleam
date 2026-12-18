"""只使用虚构心愿和账单。离线走完创建、完成、撤销、补记、关联及恢复。"""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from test_life_ai import open_life, read_rows

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/wishes'
OUT.mkdir(parents=True, exist_ok=True)

def run(browser, width, theme):
    ctx=browser.new_context(viewport=dict(width=width, height=825), timezone_id='Asia/Shanghai',
                            color_scheme=theme, reduced_motion='reduce', service_workers='block')
    p=ctx.new_page()
    p.set_default_timeout(5500)
    errors=[]
    p.on('pageerror', lambda e: errors.append(str(e)))
    open_life(p)
    p.evaluate("""() => new Promise(resolve=>{
      const r=indexedDB.open('GleamDB'); r.onsuccess=()=>{
        const db=r.result, tx=db.transaction('entries','readwrite');
        [3800,400].forEach((amount,i)=>tx.objectStore('entries').put({
          id:99001+i,amount,type:'expense',deletedAt:0,reimburseStatus:'none',occurredAt:Date.now()+i,createdAt:10+i,
          updatedAt:10+i,note:i?'地铁票':'番茄牛腩面',lifeNoteId:456
        })); tx.oncomplete=()=>{db.close();resolve()}
      }
    })""")
    bills=read_rows(p,'entries')
    ctx.set_offline(True)
    def shot(name):
        p.wait_for_timeout(350)
        p.locator('#toast.show').wait_for(state='hidden',timeout=3500)
        assert p.evaluate("""()=>[...document.querySelectorAll('.subpage.open[aria-hidden="false"] .sub-body,#sheet.open .sheet-scroll')].every(el=>el.scrollWidth<=el.clientWidth+1)""")
        p.screenshot(path=OUT/f'{width}-{name}.png')
    def click(sel):
        p.locator(sel).click()
    p.evaluate('''() => new Promise(resolve=>{
        const r=indexedDB.open('GleamDB'); r.onsuccess=()=>{
        const db=r.result, tx=db.transaction('lifeNotes','readwrite');
        const t=Date.now();
        for (const [id,title,body] of [[411,'窗边的火车','终于吃到了阿岚推荐的番茄牛腩面。第一口汤还没喝完，火车就来了。'],[412,'给书架腾了个位置','把去山里那本书，留在床头慢慢读。']]) {
          tx.objectStore('lifeNotes').put({id,kind:'diary',title,body,occurredAt:t-(id-411)*86400000,createdAt:t,updatedAt:t,deletedAt:0});
        }
        tx.oncomplete=()=>{db.close();resolve()}
    }})''')
    click('#lf-prev')
    click('#lf-next')
    expect(p.locator('#lf-feed')).to_contain_text('窗边的火车')
    shot('entry')
    click('[data-life-lists]')
    expect(p.locator('[data-list-tab="wishes"]')).to_have_attribute('aria-selected','true')
    expect(p.locator('[data-wish-list]')).to_contain_text('想做')
    shot('empty')
    click('[data-list-tab="plans"]')
    expect(p.locator('[data-plan-first]')).to_be_visible()
    expect(p.locator('[data-wish-add]')).to_be_hidden()
    click('[data-list-tab="wishes"]')
    click('[data-wish-add]')
    p.locator('[data-wish-title]').fill('日落面馆')
    click('[data-wish-kind="想吃"]')
    click('[data-wish-more]')
    p.locator('[data-wish-who]').fill('阿岚')
    p.locator('[data-wish-note]').fill('坐在窗边等火车')
    shot('edit')
    assert p.locator('[data-wish-kind]').evaluate_all('buttons=>buttons.filter(b=>b.offsetTop===buttons[0].offsetTop).length') == 4
    p.go_back()
    p.locator('#sheet.open').wait_for(state='hidden')
    expect(p.locator('[data-wish-view]')).to_have_count(0)
    click('[data-list-tab="plans"]')
    click('[data-plan-add]')
    expect(p.locator('[data-plan-title]')).to_have_value('')
    click('[data-plan-close]')
    click('[data-list-tab="wishes"]')
    click('[data-wish-add]')
    expect(p.locator('[data-wish-title]')).to_have_value('日落面馆')
    expect(p.locator('[data-wish-who]')).to_have_value('阿岚')
    expect(p.locator('[data-wish-kind="想吃"]')).to_have_attribute('aria-pressed','true')
    click('[data-wish-save]')
    expect(p.locator('[data-wish-view]')).to_have_count(1)
    click('[data-wish-done]')
    expect(p.locator('[data-wish-view]')).to_have_count(0)
    click('[data-wish-undo]')
    expect(p.locator('[data-wish-done]')).to_have_count(1)
    for k,name in [('想读','《去山里住几天》'),('电影','海边的放映室'),('想去','山谷里的书店')]:
        click('[data-wish-add]')
        p.locator('[data-wish-title]').fill(name)
        click('[data-wish-kind="'+k+'"]')
        click('[data-wish-save]')
    shot('list')
    click('[data-wish-filter="想吃"]')
    expect(p.locator('[data-wish-view]')).to_have_count(1)
    click('[data-wish-search]')
    p.locator('[data-wish-query]').fill('窗边')
    click('[data-wish-done]')
    click('[data-wish-supplement]')
    p.locator('[data-visit-text]').fill('汤很好喝，火车也来了')
    click('[data-wish-save]')
    click('[data-wish-link]')
    click('[data-wish-bill="99001"]')
    click('[data-wish-bill="99002"]')
    expect(p.locator('[data-wish-save]')).to_contain_text('42')
    shot('bills')
    click('[data-wish-save]')
    expect(p.locator('[data-wish-cost]')).to_contain_text('42')
    shot('detail')
    click('[data-wish-entry="99001"]')
    expect(p.locator('[data-entry-wish]')).to_contain_text('日落面馆')
    click('[data-entry-wish]')
    expect(p.locator('#sp-entry-view')).to_have_count(0)
    expect(p.locator('#sp-wish')).to_have_count(1)
    click('[data-wish-link]')
    click('[data-wish-bill="99002"]')
    click('[data-wish-save]')
    expect(p.locator('[data-wish-cost]')).to_contain_text('38')
    click('[data-wish-repeat]')
    click('#sp-wish [data-act="back"]')
    p.locator('#sp-wish').wait_for(state='detached')
    expect(p.locator('[data-wish-query]')).to_have_value('窗边')
    click('[data-wish-done]')
    click('[data-wish-supplement]')
    click('[data-visit-free]')
    click('[data-wish-save]')
    expect(p.locator('[data-wish-cost]')).to_have_text(['没有花钱','¥38.00'])
    click('[data-wish-archive]')
    click('#sp-wish [data-act="back"]')
    p.locator('#sp-wish').wait_for(state='detached')
    click('[data-wish-tab="已收起"]')
    click('[data-wish-view]')
    click('[data-wish-archive]')
    click('#sp-wish [data-act="back"]')
    p.locator('#sp-wish').wait_for(state='detached')
    click('[data-wish-tab="已完成"]')
    expect(p.locator('[data-wish-view]')).to_contain_text('日落面馆')
    # 模拟应用重新载入，这一步仅恢复本地静态资源网络。
    ctx.set_offline(False)
    p.reload()
    p.locator('#fab').wait_for()
    click('[data-page="page-life"]')
    ctx.set_offline(True)
    click('[data-life-lists]')
    expect(p.locator('[data-list-tab="wishes"]')).to_have_attribute('aria-selected','true')
    click('[data-wish-tab="已完成"]')
    click('[data-wish-view]')
    expect(p.locator('[data-wish-cost]')).to_have_text(['没有花钱','¥38.00'])
    p.locator('[data-wish-visit]').first.click()
    click('[data-visit-date]')
    click('.dw-open .dw-confirm')
    expect(p.locator('[data-visit-date]')).to_have_text(p.evaluate("new Date().toLocaleDateString('sv-SE')"))
    click('[data-visit-clear]')
    expect(p.locator('[data-visit-date]')).to_have_text('暂不填写')
    click('[data-wish-close]')
    click('#sp-wish [data-act="back"]')
    p.locator('#sp-wish').wait_for(state='detached')
    # 长标题、回车保存、显式类别、编辑、取消删除、确认删除。
    click('[data-wish-add]')
    p.locator('[data-wish-title]').fill('一条未保存的内容')
    click('[data-wish-close]')
    click('[data-wish-add]')
    expect(p.locator('[data-wish-title]')).to_have_value('')
    click('[data-wish-kind="追剧"]')
    p.locator('[data-wish-title]').fill('想去旅行的故事' * 20)
    expect(p.locator('[data-wish-kind="追剧"]')).to_have_attribute('aria-pressed','true')
    p.locator('[data-wish-title]').press('Enter')
    click('[data-wish-filter="追剧"]')
    click('[data-wish-view]')
    expect(p.locator('#sp-wish h3')).to_have_text('想去旅行的故事' * 20)
    assert p.locator('#sp-wish .sub-body').evaluate('el=>el.scrollWidth<=el.clientWidth+1')
    click('[data-wish-edit]')
    p.locator('[data-wish-title]').fill('旅行的故事')
    click('[data-wish-save]')
    expect(p.locator('#sp-wish h3')).to_have_text('旅行的故事')
    click('[data-wish-delete]')
    click('#dialog-scrim [data-act="cancel"]')
    expect(p.locator('#sp-wish h3')).to_have_text('旅行的故事')
    click('[data-wish-delete]')
    click('#dialog-scrim [data-act="ok"]')
    expect(p.locator('#sp-wish')).to_have_count(0)
    expect(p.locator('[data-wish-view]')).to_have_count(0)
    assert read_rows(p,'entries')==bills
    assert not errors,errors
    ctx.close()
    print('PASS wishes',width,flush=True)

if __name__=='__main__':
    with sync_playwright() as driver:
        browser=driver.chromium.launch()
        for width in [360,390,400,430,1280]:
            run(browser,width,'dark' if width==400 else 'light')
        browser.close()
