/**
 * 拾光 · Toast 工具
 * 轻提示，自动消失；支持可选的单操作按钮（如「撤销」）。DOM 节点由 shell 挂载（#toast）。
 */

export interface ToastOptions {
  duration?: number;
  actionText?: string;
  onAction?: () => void;
}

let timer: number | undefined;

function hideToast(el: HTMLElement): void {
  el.classList.remove('show', 'has-action');
}

/**
 * 显示一条轻提示。
 * @param msg 文案
 * @param durationOrOpts 显示时长（毫秒，默认 2200）或含操作按钮的配置对象
 */
export function showToast(msg: string, durationOrOpts: number | ToastOptions = 2200): void {
  const el = document.getElementById('toast');
  if (!el) return;
  const opts = typeof durationOrOpts === 'number' ? { duration: durationOrOpts } : durationOrOpts;
  const hasAction = Boolean(opts.actionText && opts.onAction);
  const duration = opts.duration ?? (hasAction ? 4200 : 2200);

  if (timer) clearTimeout(timer);
  el.textContent = '';

  if (hasAction && opts.actionText && opts.onAction) {
    const span = document.createElement('span');
    span.className = 'toast-msg';
    span.textContent = msg;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.setAttribute('data-toast-action', '');
    btn.textContent = opts.actionText;
    const onAction = opts.onAction;
    btn.onclick = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      hideToast(el);
      onAction();
    };
    el.append(span, btn);
    el.classList.add('has-action');
  } else {
    el.classList.remove('has-action');
    el.textContent = msg;
  }

  el.classList.add('show');
  timer = window.setTimeout(() => {
    timer = undefined;
    hideToast(el);
  }, duration);
}
