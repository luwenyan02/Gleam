import {afterEach,expect,it,vi} from 'vitest';
import {currentLocation, navigationUrl} from '../src/core/deviceTools';

afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});
it('定位只取得本次所需的坐标和精度，成功、拒绝或取消即停止',async()=>{
  for (const mode of ['ok','denied','cancel']){
    const a=new AbortController(), clearWatch=vi.fn(), watchPosition=vi.fn(()=>17);
    vi.stubGlobal('navigator',{geolocation:{watchPosition,clearWatch}});
    const pending=currentLocation(a.signal);
    const [ok,bad]=watchPosition.mock.calls[0] as any;
    if(mode==='ok'){
      ok({coords:{latitude:21,longitude:99,accuracy:150,speed:100}});
      expect(await pending).toEqual({latitude:21,longitude:99,accuracy:150});
    } else {
      if(mode==='cancel')a.abort();else bad({code:1});
      await expect(pending).rejects.toThrow();
    }
    expect(clearWatch).toHaveBeenCalledWith(17);
  }
});
it('无法定位时提示手填，导航目的地限制为纯文本',async()=>{
  vi.stubGlobal('navigator',{});
  await expect(currentLocation()).rejects.toThrow(/手动|手填/);
  expect(()=>navigationUrl('javascript:alert(1)')).toThrow();
  expect(()=>navigationUrl('https://example.invalid')).toThrow();
  const url=new URL(navigationUrl('山河 & 河岸'));
  expect(url.protocol).toBe('https:');
  expect([...url.searchParams.values()]).toContain('山河 & 河岸');
});

it('进入后台或定位超时停止观察，迟到位置不会再次触发',async()=>{
  vi.useFakeTimers();
  const doc=Object.assign(new EventTarget(),{hidden:false});
  vi.stubGlobal('document',doc);
  for(const state of ['timeout','hidden']){
    const clearWatch=vi.fn(),watchPosition=vi.fn(()=>3);
    vi.stubGlobal('navigator',{geolocation:{watchPosition,clearWatch}});
    const pending=expect(currentLocation()).rejects.toThrow();
    if(state==='hidden'){
      doc.hidden=true;
      doc.dispatchEvent(new Event('visibilitychange'));
    } else await vi.advanceTimersByTimeAsync(16_000);
    await pending;
    const [ok]=watchPosition.mock.calls[0] as any;
    ok({coords:{latitude:23,longitude:11,accuracy:150}});
    expect(clearWatch).toHaveBeenCalledExactlyOnceWith(3);
  }
});
