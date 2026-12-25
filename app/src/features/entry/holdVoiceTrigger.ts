import type { AiParsedBill } from '../../core/repo/aiRepo';
import { on } from '../../core/store';

export interface HoldVoiceOptions {
  container: HTMLElement;
  onBill(bill: AiParsedBill, beforeOpen: () => boolean): Promise<void>;
}

interface PointerSnapshot {
  pointerId: number;
  clientX: number;
  clientY: number;
}

/** 普通点击仍交给现有记账入口；仅有效长按按需加载语音识别浮层，避免首屏打包 aiRepo。 */
export function bindHomeVoice(button: HTMLElement, options: HoldVoiceOptions): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let down: PointerSnapshot | undefined;
  let consumed = false;
  const clear = () => { clearTimeout(timer); timer = undefined; down = undefined; };
  button.style.touchAction = 'none';
  button.addEventListener('contextmenu', event => event.preventDefault());
  button.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    clear();
    consumed = false;
    down = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY };
    timer = setTimeout(() => {
      if (!down || !button.isConnected || button.hidden || button.closest('[inert]')) return;
      consumed = true;
      const pointer = down;
      clear();
      void import('./holdVoice').then((m) => m.openHoldVoice(options, pointer));
    }, 450);
  });
  window.addEventListener('pointermove', event => {
    if (down && event.pointerId === down.pointerId
      && Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) > 12) clear();
  });
  window.addEventListener('pointerup', clear);
  window.addEventListener('pointercancel', clear);
  window.addEventListener('pagehide', clear);
  document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); });
  on('route-changed', clear);
  button.addEventListener('click', event => {
    if (!consumed) return;
    consumed = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}
