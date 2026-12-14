"""每周发现仅在本机出现。用虚构数据核对跨周、回看、隐藏、补记及偏好。"""
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from test_browser_usability import assert_usable
from test_life_ai import URL, open_life, read_rows

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/life-insights'
REVIEW = '#sp-life-review'
SEED = """async () => {
  const db=await new Promise(resolve=>{const r=indexedDB.open('GleamDB');r.onsuccess=()=>resolve(r.result)});
  const tx=db.transaction(['lifeNotes','settings','habitChecks','habits','entries'],'readwrite');
  const stamp=+new Date(2026,10,1,12), time=d=>+new Date(2026,10,d,12);
  const put=(store,item)=>tx.objectStore(store).put({createdAt:stamp,updatedAt:stamp,...item});
  for(let d=1;d<=8;d++) put('lifeNotes',{id:700+d,deletedAt:0,occurredAt:time(8+d),kind:'diary',
    title:'木版套印 '+d, tags:['手作'],body:d===8?'PRIVATE_EXCLUDED':'试了另一种颜色。',aiExcluded:d===8});
  put('settings',{key:'life.wishes',value:[{id:crypto.randomUUID(),title:'夜航 <b>看灯</b>',category:'想去',
    who:'',note:'',planned:false,archived:false,createdAt:stamp,updatedAt:stamp,bills:[],
    visits:[{id:crypto.randomUUID(),date:'2026-11-11',markedAt:time(11),text:'',free:false,bills:[]}]}]});
  for(const [id,day,amount,lifeNoteId] of [[731,-8,4080,701],[732,12,5621,702]]) {
    put('entries',{id,occurredAt:time(day),deletedAt:0,type:'expense',reimburseStatus:'none',accountId:1,
      amount,lifeNoteId,note:'版画纸 '+id});
  }
  put('habits',{id:703,name:'剪纸练习',sortOrder:1});
  for(let d=1;d<=3;d++) {
    put('habitChecks',{id:750+d,habitId:703,checkAt:time(d),day:'2026-11-0'+d});
    put('lifeNotes',{id:750+d,habitId:703,deletedAt:0,kind:'habit',title:'剪纸练习 打卡',occurredAt:time(d)});
  }
  await new Promise((ok,fail)=>{tx.oncomplete=ok;tx.onabort=()=>fail(tx.error)});db.close();
}"""


def check(page, width):
    errors, requests = [], []

    def intercept(route):
        u = urlsplit(route.request.url)
        if u.scheme in ('http', 'https') and u.netloc != urlsplit(URL).netloc:
            requests.append(u.netloc)
            route.abort()
        else:
            route.continue_()

    def enter(day):
        page.clock.set_fixed_time(datetime.fromisoformat(day + 'T14:00:00+08:00'))
        page.locator('[data-life-review]').click()
        expect(page.locator('[data-li-settings]')).to_be_visible()

    def back(root):
        page.locator(root + ' [data-act="back"]').click()
        expect(page.locator(root)).to_have_count(0)

    def capture(label, selector=REVIEW):
        page.wait_for_timeout(320)
        assert_usable(page, selector)
        assert page.locator(REVIEW + ' .sub-body').evaluate('e=>e.scrollWidth<=e.clientWidth+1')
        expect(page.locator(REVIEW)).not_to_contain_text('PRIVATE_')
        page.screenshot(path=OUT / f'{label}-{width}.png', animations='disabled')

    page.route('**/*', intercept)
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.clock.set_fixed_time(datetime.fromisoformat('2026-11-16T12:00:00+08:00'))
    open_life(page)
    page.evaluate(SEED)
    if width == 390:
        page.evaluate("document.documentElement.dataset.theme='dark'; document.documentElement.style.setProperty('--seed-type','1.25')")
    card = page.locator('[data-insight]')
    enter('2026-11-16')
    expect(card).to_contain_text('手作')
    page.locator('[data-li-why]').click()
    expect(card.locator('[data-li-source]')).to_have_count(5)
    page.locator('[data-li-more]').click()
    expect(card.locator('[data-li-source]')).to_have_count(7)
    capture('sources')
    page.locator('[data-li-source="0"]').click()
    expect(page.locator('#sp-keepsake-detail')).to_contain_text('木版套印 7')
    back('#sp-keepsake-detail')
    page.locator('[data-li-ask]').click()
    assert '手作' in page.locator('#life-chat-input').input_value()
    back('#sp-life-chat')
    back(REVIEW)
    enter('2026-11-17')
    page.locator('[data-li-settings]').click()
    expect(page.locator('[data-li-revisit]')).to_be_visible()
    expect(card).to_have_count(0)
    capture('settings', '#sheet')
    page.locator('[data-li-revisit]').click()
    page.locator('[data-li-why]').click()
    page.locator('[data-li-source="0"]').click()
    page.locator('[data-ks-hide]').click()
    page.locator('#dialog-scrim [data-act="ok"]').click()
    expect(page.locator('#sp-keepsake-detail')).to_have_count(0)
    expect(card).to_have_count(0)
    page.locator('[data-li-settings]').click()
    toggle = page.locator('[data-li-kind="activity"]')
    toggle.click()
    expect(toggle).to_have_attribute('aria-checked','false')
    page.locator('[data-li-close]').click()
    back(REVIEW)
    enter('2026-11-23')
    expect(card).to_contain_text('夜航 <b>看灯</b>')
    capture('wish')
    page.locator('[data-li-ask]').click()
    expect(page.locator('[data-chat-keepsake]')).to_contain_text('夜航')
    back('#sp-life-chat')
    page.locator('[data-li-fill]').click()
    page.locator('[data-visit-text]').fill('满天都是星光')
    page.locator('[data-wish-save]').click()
    expect(card).to_have_count(0)
    assert any(r['key']=='life.wishes' and r['value'][0]['visits'][0]['text']=='满天都是星光'
               for r in read_rows(page,'settings'))
    page.locator('[data-li-settings]').click()
    toggle.click()
    expect(toggle).to_have_attribute('aria-checked','true')
    page.locator('[data-li-close]').click()
    back(REVIEW)
    enter('2026-11-30')
    expect(card).to_contain_text('6 天')
    page.locator('[data-li-why]').click()
    page.locator('[data-li-mute]').click()
    expect(card).to_have_count(0)
    back(REVIEW)
    enter('2026-12-07')
    expect(card).to_contain_text('剪纸练习')
    page.locator('[data-li-ask]').click()
    assert '剪纸练习' in page.locator('#life-chat-input').input_value()
    back('#sp-life-chat')
    page.locator('[data-li-skip]').click()
    expect(card).to_have_count(0)
    page.locator('[data-li-settings]').click()
    page.locator('[data-li-restore]').click()
    expect(page.locator('[data-li-restore]')).not_to_be_visible()
    page.locator('[data-li-close]').click()
    back(REVIEW)
    enter('2026-12-14')
    expect(card).to_contain_text('15.41')
    page.locator('[data-li-why]').click()
    expect(card).to_contain_text('56.21')
    capture('expense')
    page.locator('[data-li-source="0"]').click()
    expect(page.locator('#sp-entry-view')).to_contain_text('版画纸 732')
    back('#sp-entry-view')
    page.locator('[data-li-disable]').click()
    expect(card).to_have_count(0)
    page.locator('[data-li-settings]').click()
    expect(page.locator('[data-li-kind="expense"]')).to_have_attribute('aria-checked','false')
    page.locator('[data-li-close]').click()
    back(REVIEW)
    assert not requests and not errors, (requests,errors)


if __name__ == '__main__':
    OUT.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser=p.chromium.launch()
        for width in (360,390,430,1280):
            ctx=browser.new_context(viewport={'width':width,'height':900}, timezone_id='Asia/Shanghai',
                                    has_touch=width<500, service_workers='block')
            page=ctx.new_page()
            page.set_default_timeout(10000)
            try:
                check(page,width)
                print('PASS life insights',width,flush=True)
            except Exception:
                page.screenshot(path=OUT / f'failure-{width}.png')
                raise
            finally:
                ctx.close()
        browser.close()
