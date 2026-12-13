"""个人回顾在完全本地条件下的跨年、隐藏、还原和原件核对。全部使用虚构数据。"""
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from test_browser_usability import assert_usable
from test_life_ai import URL, open_life, read_rows

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/keepsakes'
REVIEW = '#sp-life-review'
BOX = '#sp-keepsake-box'
DETAIL = '#sp-keepsake-detail'
MUSEUM = '#sp-life-museum'
YEAR = '#sp-life-yearbook'

SEED = """async () => {
  const db=await new Promise(ok=>{const r=indexedDB.open('GleamDB');r.onsuccess=()=>ok(r.result)});
  const tx=db.transaction(['settings','lifeNotes','entries','categories','attachments'],'readwrite');
  const time=d=>+new Date(d+'T12:00:00'), stamp=time('2026-12-12');
  const put=(name,row)=>tx.objectStore(name).put({createdAt:stamp,updatedAt:stamp,...row});
  const note=(id,title,body,more={})=>put('lifeNotes',{id,title,body,kind:'diary',
    occurredAt:time('2026-04-11'),deletedAt:0,...more});
  note(701,'沿河的晚风','骑过小桥的时候，路灯正一盏一盏亮起来。',{tags:['散步'],photoRefs:[7001]});
  note(702,'不得展示的记录','PRIVATE_EXCLUDED',{aiExcluded:true});
  note(703,'回收站里的记录','PRIVATE_TRASH',{deletedAt:stamp});
  note(704,'旧书摊','挑了一本有手写题词的旧书。',{tags:['散步'],occurredAt:time('2025-08-13')});
  const canvas=document.createElement('canvas');canvas.width=144;canvas.height=90;
  const c=canvas.getContext('2d');c.fillStyle='#eac397';c.fillRect(0,0,144,90);
  c.fillStyle='#ae5526';c.beginPath();c.arc(108,33,15,0,7);c.fill();
  c.fillStyle='#456b65';c.fillRect(0,61,144,30);
  const bytes=Uint8Array.from(atob(canvas.toDataURL().split(',')[1]),x=>x.charCodeAt(0));
  put('attachments',{id:7001,blob:new Blob([bytes],{type:'image/png'}),name:'虚构风景'});
  put('categories',{id:701,name:'生活',kind:'expense',icon:'',sortOrder:1});
  for(const [id,note,amount] of [[7011,'番茄牛腩面',3800],[7012,'回程地铁',400],[7013,'同日未关联',981937]]){
    put('entries',{id,note,amount,type:'expense',accountId:1,categoryId:701,occurredAt:time('2026-09-12'),
      reimburseStatus:'none',deletedAt:0,...(id===7011?{lifeNoteId:701}:{})});
  }
  const visit=(date,text,free=false,refs=[])=>({id:crypto.randomUUID(),date,text,free,markedAt:stamp,
    bills:refs.map(id=>({id,createdAt:stamp}))});
  const wish=(title,category,visits,other={})=>({id:crypto.randomUUID(),title,category,who:'',note:'',
    createdAt:time('2025-01-01'),updatedAt:stamp,planned:false,archived:false,bills:[],visits,...other});
  put('settings',{key:'life.wishes',value:[
    wish('日落面馆','想吃',[visit('2026-09-12','第一口汤还没喝完，火车就来了。',false,[7011,7012]),
      visit('2026-01-01','新年又去了一趟'),visit('2025-12-27','去年第一次来')],{who:'阿岚',note:'坐窗边能看见火车'}),
    wish('海边观鸟','想去',[visit('2026-03-08','看见一队候鸟',true)]),
    wish('借一本旧书','想读',[visit('','借到的时候没记日期')]),
    wish('PRIVATE_ARCHIVED','其他',[visit('2026-04-05','收起')],{archived:true}),
  ]});
  await new Promise((ok,fail)=>{tx.oncomplete=ok;tx.onabort=()=>fail(tx.error)});db.close();
}"""


def back(page, root):
    page.locator(root+' [data-act="back"]').click()
    expect(page.locator(root)).to_have_count(0)


def capture(page, root, label, width):
    page.locator('#toast.show').wait_for(state='hidden')
    page.wait_for_timeout(315)
    assert_usable(page, root)
    assert page.locator(root+' .sub-body').evaluate('e=>e.scrollWidth<=e.clientWidth+1')
    for private in ('PRIVATE_', '不得展示的记录', '回收站里的记录', '同日未关联'):
        expect(page.locator(root)).not_to_contain_text(private)
    page.screenshot(path=str(OUT/f'{label}-{width}.png'), animations='disabled')


def run(page, width):
    errors, network = [], []
    def intercept(route):
        url = urlsplit(route.request.url)
        if url.scheme in ('http','https') and url.netloc != urlsplit(URL).netloc:
            network.append(url.netloc)
            route.abort()
        else:
            route.continue_()
    page.route('**/*',intercept)
    page.on('pageerror',lambda exc: errors.append(str(exc)))
    page.clock.set_fixed_time(datetime.fromisoformat('2026-12-13T13:00:00+08:00'))
    open_life(page)
    if width == 390:
        page.evaluate("document.documentElement.dataset.theme='dark';document.documentElement.style.setProperty('--seed-type','1.2')")
    page.locator('[data-life-review]').click()
    page.locator('[data-lr-box]').click()
    expect(page.locator(BOX+' [data-ks-empty]')).to_be_visible()
    back(page,BOX)
    back(page,REVIEW)
    page.evaluate(SEED)
    original = [read_rows(page,t) for t in ('lifeNotes','entries')]
    wishes = lambda: next(row['value'] for row in read_rows(page,'settings') if row['key']=='life.wishes')
    before = wishes()

    page.locator('[data-life-review]').click()
    expect(page.locator('[data-lr-yearbook]')).not_to_be_visible()
    page.locator('[data-lr-mode="year"]').click()
    expect(page.locator('[data-lr-yearbook]')).to_contain_text('2026')
    expect(page.locator('[data-lr-note="701"]')).to_be_visible()
    capture(page, REVIEW, 'review', width)
    page.locator('[data-lr-box]').click()
    clue = page.locator(BOX+' [data-ks-clue]')
    expect(clue).to_be_visible()
    expect(page.locator(BOX+' [data-ks-original]')).to_have_count(0)
    capture(page, BOX, 'clue', width)
    teaser = clue.inner_text()
    page.locator(BOX+' [data-ks-next]').click()
    expect(clue).not_to_have_text(teaser)
    page.locator(BOX+' [data-ks-reveal]').click()
    expect(page.locator(BOX+' [data-ks-original]')).to_be_visible()
    expect(page.locator(BOX+' [data-ks-ask]')).to_be_visible()
    capture(page, BOX, 'revealed', width)
    back(page, BOX)

    page.locator('[data-lr-yearbook]').click()
    year = page.locator(YEAR)
    expect(year.locator('[data-yb-summary]')).to_be_visible()
    expect(year.locator('[data-yb-chapter="first"]')).to_contain_text('海边观鸟')
    expect(year.locator('[data-yb-chapter="first"]')).to_contain_text('免费体验')
    expect(year.locator('[data-yb-chapter="unknown"]')).to_contain_text('借一本旧书')
    expect(year.locator('[data-yb-chapter="unknown"]')).to_contain_text('不计入 2026 年')
    expect(year).not_to_contain_text('去年第一次来')
    expect(year.locator('[data-yb-bills]')).to_contain_text('42.00')
    capture(page, YEAR, 'year', width)
    year.locator('[data-yb-amounts]').click()
    expect(year).not_to_contain_text('42.00')
    year.locator('[data-yb-row]').filter(has_text='沿河的晚风').first.click()
    detail = page.locator(DETAIL)
    expect(detail).to_contain_text('路灯正一盏一盏亮起来')
    expect(detail).not_to_contain_text('38.00')
    expect(detail.locator('[data-ks-amounts]')).to_have_attribute('aria-pressed','false')
    expect(detail.locator('img').first).to_be_visible()
    detail.locator('[data-ks-original]').click()
    expect(page.locator('#sheet.open')).to_contain_text('沿河的晚风')
    page.keyboard.press('Escape')
    detail.locator('[data-ks-hide]').click()
    page.locator('#dialog-scrim [data-act="cancel"]').click()
    expect(detail).to_contain_text('沿河的晚风')
    detail.locator('[data-ks-hide]').click()
    page.locator('#dialog-scrim [data-act="ok"]').click()
    expect(detail).to_have_count(0)
    expect(year).not_to_contain_text('沿河的晚风')
    year.locator('[data-yb-amounts]').click()
    expect(year.locator('[data-yb-bills]')).to_contain_text('42.00')
    back(page,YEAR)
    expect(page.locator('[data-lr-note="701"]')).to_have_count(0)
    page.locator('[data-lr-prev]').click()
    expect(page.locator('[data-lr-yearbook]')).to_contain_text('2025')
    page.locator('[data-lr-yearbook]').click()
    expect(year).to_contain_text('日落面馆')
    expect(year).not_to_contain_text('海边观鸟')
    expect(year).not_to_contain_text('42.00')
    back(page,YEAR)

    page.locator('[data-lr-museum]').click()
    museum = page.locator(MUSEUM)
    expect(museum).not_to_contain_text('沿河的晚风')
    expect(museum.locator('[data-museum-piece]').filter(has_text='日落面馆')).to_have_count(1)
    capture(page, MUSEUM, 'museum', width)
    museum.locator('[data-museum-theme]').filter(has_text='阿岚').first.click()
    piece = museum.locator('[data-museum-piece]').filter(has_text='日落面馆')
    piece.click()
    moments = museum.locator('[data-museum-moment]')
    expect(moments).to_have_count(3)
    capture(page,MUSEUM,'piece',width)
    moments.first.click()
    expect(detail).to_contain_text('火车就来了')
    expect(detail).to_contain_text('42.00')
    expect(detail.locator('[data-ks-bill]')).to_have_count(2)
    capture(page,DETAIL,'detail',width)
    detail.locator('[data-ks-bill="7011"]').click()
    expect(page.locator('#sp-entry-view')).to_contain_text('番茄牛腩面')
    back(page,'#sp-entry-view')
    detail.locator('[data-ks-original]').click()
    expect(page.locator('#sp-wish')).to_contain_text('日落面馆')
    back(page,'#sp-wish')
    detail.locator('[data-ks-ask]').click()
    chat = page.locator('#sp-life-chat')
    chat.locator('#life-chat-input').fill('这次花了多少？')
    chat.locator('[data-life-chat-send]').click()
    sheet = page.locator('#sheet.open')
    expect(sheet.locator('[data-life-local]')).to_be_visible()
    expect(sheet.locator('[data-life-approve]')).to_have_count(0)
    sheet.locator('[data-life-local]').click()
    expect(chat.locator('.assistant .chat-message-text')).to_contain_text('42.00')
    back(page,'#sp-life-chat')
    back(page,DETAIL)
    museum.locator('[data-museum-remove]').first.click()
    expect(piece).to_have_count(0)
    museum.locator('[data-museum-removed]').click()
    page.locator('[data-museum-restore]').first.click()
    back(page,'#sp-museum-removed')
    expect(piece).to_have_count(1)
    back(page,MUSEUM)

    # 把应用重新打开，隐藏选择仍在，原件没有任何修改。
    open_life(page)
    page.locator('[data-life-review]').click()
    page.locator('[data-lr-hidden]').click()
    expect(page.locator('#sp-keepsake-hidden')).to_contain_text('沿河的晚风')
    page.locator('[data-ks-restore]').click()
    expect(page.locator('[data-ks-restore]')).to_have_count(0)
    back(page,'#sp-keepsake-hidden')
    page.locator('[data-lr-mode="year"]').click()
    expect(page.locator('[data-lr-note="701"]')).to_be_visible()
    page.locator('[data-lr-note="701"]').click()
    page.locator('#sheet.open [data-lr-hide]').click()
    page.locator('#dialog-scrim [data-act="ok"]').click()
    expect(page.locator('[data-lr-note="701"]')).to_have_count(0)
    assert before == wishes()
    assert original == [read_rows(page,t) for t in ('lifeNotes','entries')]
    assert not network and not errors,(network,errors)


if __name__ == '__main__':
    OUT.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as p:
        browser=p.chromium.launch()
        for width in (360,390,430,1280):
            with browser.new_context(viewport={'width':width,'height':880}, timezone_id='Asia/Shanghai',
                                     is_mobile=width<500,has_touch=width<500,service_workers='block',
                                     reduced_motion='reduce') as context:
                page=context.new_page()
                page.set_default_timeout(7400)
                run(page,width)
                print('PASS local keepsakes',width,flush=True)
        browser.close()
