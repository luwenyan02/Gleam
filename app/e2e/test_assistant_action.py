"""本机代办。虚构心愿与账单，屏蔽外部通信。"""
from datetime import datetime, timezone
from pathlib import Path
import re
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect
from test_life_ai import URL, read_rows, open_life

OUT = Path(__file__).parents[2] / '.tmp/tests/e2e/assistant-action'
OUT.mkdir(parents=True,exist_ok=True)


def run(browser, width):
    ctx=browser.new_context(viewport={'width':width,'height':830}, timezone_id='Asia/Shanghai',
                            is_mobile=width < 500, has_touch=width < 500, service_workers='block',
                            color_scheme='dark' if width == 390 else 'light', reduced_motion='reduce')
    p=ctx.new_page()
    p.clock.set_fixed_time(datetime(2026,12,14,6,tzinfo=timezone.utc))
    p.set_default_timeout(12000)
    p.set_default_navigation_timeout(45000)
    errors=[]
    p.on('pageerror',lambda e:errors.append(str(e)))
    def intercept(route):
        request=route.request
        if request.method=='GET' and urlsplit(request.url)[:2]==urlsplit(URL)[:2]:
            return route.continue_()
        errors.append(request.method+' '+request.url)
        route.abort()
    ctx.route(re.compile(r'^(?!'+re.escape(URL.rstrip('/')+'/')+r')https?://'),intercept)
    p.on('request',lambda r:errors.append(r.method) if r.method!='GET' else None)
    open_life(p)
    p.evaluate("""async dark=>{
      if(dark) {document.documentElement.dataset.theme='dark';document.documentElement.style.setProperty('--seed-type','1.14')}
      const d=await new Promise(ok=>{const r=indexedDB.open('GleamDB');r.onsuccess=()=>ok(r.result)});
      const tx=d.transaction(['settings','entries'],'readwrite');
      const t=+new Date('2026-12-13T12:18:00');
      const w={title:'日落面馆',category:'想吃',who:'',note:'',createdAt:t,updatedAt:t,planned:true,archived:false,bills:[],visits:[]};
      tx.objectStore('settings').put({key:'life.wishes',value:[{...w,id:crypto.randomUUID()},
        {...w,id:crypto.randomUUID(),title:'《终南山》',category:'想读'}],updatedAt:t});
      ['expense','expense','income','transfer','loan'].forEach((type,i)=>tx.objectStore('entries').put({
        type,id:i+1,createdAt:t+i,updatedAt:t+i,occurredAt:t+i*60000,amount:3800+i,reimburseStatus:'none',deletedAt:0,
        note:i===0?'番茄牛肉面 · 午饭':i===1?'街角小吃 · 午饭':'郊游 '+i}));
      await new Promise(ok=>tx.oncomplete=ok); d.close();
    }""",width==390)
    original=read_rows(p,'entries')
    def setting(key):
        return next((r['value'] for r in read_rows(p,'settings') if r['key']==key),[])
    def wish():
        return next(w for w in setting('life.wishes') if w['title']=='日落面馆')
    s=p.locator('#sheet.open')
    def shot(name):
        p.wait_for_timeout(360)
        assert s.evaluate("""e=>[e,...e.querySelectorAll('.sheet-scroll')].every(el=>el.clientWidth>=el.scrollWidth-1)
          && [...e.querySelectorAll('button')].every(b=>!b.offsetWidth || b.offsetWidth>=44&&b.offsetHeight>=44)""")
        p.screenshot(path=OUT/f'{width}-{name}.png',animations='disabled')
    def click(key):
        s.locator('[data-action-'+key+']').click()
    p.locator('[data-life-chat]').click()
    def start(text):
        p.locator('#life-chat-input').fill(text)
        p.locator('[data-chat-task]').click()
        p.locator('[data-assistant-action]').click()
        s.locator('[data-action-commit]').wait_for()
    text='昨天去了日落面馆，记为完成，关联午饭。'
    start(text)
    expect(s).to_contain_text('2026-12-13')
    expect(s.locator('[data-action-bill]')).to_have_count(5)
    expect(s.locator('[data-action-bill]').first).to_contain_text('午饭')
    expect(s.locator('[data-action-commit]')).to_contain_text('暂不关联')
    shot('initial')
    click('bill="1"')
    click('bill="3"')
    click('bill="4"')
    click('bill="5"')
    shot('review')
    click('close')
    assert wish()['planned']
    start(text)
    click('bill="1"')
    s.locator('[data-action-note]').fill('窗边有火车')
    s.locator('[data-action-commit]').evaluate('e=>{e.click();e.click()}')
    expect(s).to_contain_text('心愿已完成')
    assert len(wish()['visits'])==1 and wish()['visits'][0]['text']=='窗边有火车'
    assert len(wish()['visits'][0]['bills'])==1
    shot('receipt')
    click('undo')
    expect(s).to_be_hidden()
    assert wish()['planned'] and not wish()['visits']
    p.locator('#life-chat-input').fill('把日落面馆标记为完成，关联昨天那笔午饭')
    p.locator('[data-life-chat-send]').click()
    click('bill="1"')
    p.evaluate("""() => new Promise(ok=>{
      const req=indexedDB.open('GleamDB'); req.onsuccess=()=>{
        const d=req.result, tx=d.transaction('entries','readwrite');
        const store=tx.objectStore('entries'), read=store.get(1);
        read.onsuccess=()=>store.put({...read.result,updatedAt:read.result.updatedAt+1,amount:8888});
        tx.oncomplete=()=>{d.close();ok()};
      };
    })""")
    click('commit')
    expect(s).to_contain_text('账单已修改')
    assert wish()['planned'] and not wish()['visits']
    click('close')
    original[0].update(updatedAt=original[0]['updatedAt']+1,amount=8888)
    start('帮我把午餐关联到心愿')
    click('wish')
    click('target="0"')
    click('bill="2"')
    click('commit')
    expect(s).to_contain_text('新关联 1 笔')
    assert wish()['planned'] and wish()['bills'][0]['id']==2
    click('close')
    start('保存安排：去看海')
    click('commit')
    expect(s).to_contain_text('已保存安排')
    click('close')
    assert setting('life.assistantPlans')[0]['title']=='去看海'
    start('帮我看看')
    click('plans')
    click('edit="0"')
    s.locator('[data-action-title]').fill('去看海和散步')
    click('commit')
    expect(s).to_contain_text('已更新安排')
    click('undo')
    expect(s).to_be_hidden()
    assert setting('life.assistantPlans')[0]['title']=='去看海'
    start('帮我看看')
    click('plans')
    click('edit="0"')
    click('remove')
    p.locator('#dialog-scrim [data-act="ok"]').click()
    expect(s).to_contain_text('已删除安排')
    click('undo')
    expect(s).to_be_hidden()
    assert setting('life.assistantPlans')[0]['title']=='去看海'
    start('请给我记个心愿：学陶艺')
    click('commit')
    expect(s).to_contain_text('已记入心愿清单')
    click('close')
    start('')
    click('prev')
    expect(s).to_be_hidden()
    assert len(setting('life.wishes'))==2
    assert read_rows(p,'entries')==original
    assert not errors,errors
    ctx.close()

if __name__=='__main__':
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        for w in [360,390,430,1280]:
            run(b,w)
            print('assistant action',w,flush=True)
        b.close()
