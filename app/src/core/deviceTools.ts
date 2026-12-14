import { Capacitor } from '@capacitor/core';

export interface DeviceLocation {
  latitude:number;
  longitude:number;
  accuracy:number;
}

/** 用户在前台主动选择本次定位。使用可停止的观察器，取得首个位置即释放。 */
export function currentLocation(signal?: AbortSignal):Promise<DeviceLocation>{
  return new Promise((resolve,reject)=>{
    const unavailable = () => new Error('暂时无法定位，请手动填写出发地');
    const geo = globalThis.navigator?.geolocation;
    if (!geo || globalThis.document?.hidden) return reject(unavailable());
    let watch:number | undefined, closed=false;
    const finish=(value:DeviceLocation|Error)=>{
      if (closed) return;
      closed=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      globalThis.document?.removeEventListener('visibilitychange',hidden);
      if (watch!==undefined) geo.clearWatch(watch);
      if (value instanceof Error || value instanceof DOMException) reject(value);
      else resolve(value);
    };
    const cancel=()=>finish(new DOMException('已取消定位','AbortError'));
    const hidden=()=>{if (document.hidden) cancel();};
    const timer=setTimeout(()=>finish(unavailable()),15_000);
    if(signal?.aborted) return cancel();
    signal?.addEventListener('abort',cancel,{once:true});
    globalThis.document?.addEventListener('visibilitychange',hidden);
    try {
      watch=geo.watchPosition(({coords:{latitude,longitude,accuracy}})=>{
        if (![latitude,longitude,accuracy].every(Number.isFinite) || Math.abs(latitude)>90 || Math.abs(longitude)>180 || accuracy<0) {
          finish(unavailable()); return;
        }
        finish({latitude,longitude,accuracy});
      }, e=>finish(e.code===1?new Error('未获得位置权限，请手动填写出发地'):unavailable()),
      {enableHighAccuracy:false,maximumAge:0,timeout:12_000});
      if (closed) geo.clearWatch(watch);
    } catch { finish(unavailable()); }
  });
}

/** 只接受地点文字，链接和应用协议由本机固定生成。出发位置不随导航外发。 */
export function navigationUrl(destination:string):string {
  const value=destination.trim();
  if (!value || value.length>240 || /[\u0000-\u001f\u007f]/.test(value) || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(value)) {
    throw new Error('请提供有效的目的地名称或地址');
  }
  if (Capacitor.getPlatform()==='android') return 'geo:0,0?q='+encodeURIComponent(value);
  const url=new URL('https://maps.apple.com/');
  url.searchParams.set('daddr',value);
  return url.href;
}

export function openNavigation(destination:string):void {
  const url=navigationUrl(destination);
  if (url.startsWith('geo:')) window.location.assign(url);
  else window.open(url,'_blank','noopener,noreferrer');
}
