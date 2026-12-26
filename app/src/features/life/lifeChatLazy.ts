import type { Keepsake } from '../../core/keepsake';

type LifeChatModule = typeof import('./lifeChat');

let ready: Promise<LifeChatModule> | undefined;
let loaded: LifeChatModule | undefined;

function loadLifeChat(): Promise<LifeChatModule> {
  return (ready ??= import('./lifeChat')
    .then((mod) => {
      mod.initLifeChat();
      loaded = mod;
      return mod;
    })
    .catch((err) => {
      ready = undefined;
      throw err;
    }));
}

/** 进入「拾光」页时后台预热聊天模块，保证离线切换或即点即开不阻塞。 */
export function preloadLifeChat(): Promise<void> {
  if (loaded) return Promise.resolve();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.resolve();
  return loadLifeChat().then(() => undefined);
}

export function openLifeChat(options: { noteId?: number } = {}): Promise<void> {
  if (loaded) {
    loaded.openLifeChat(options);
    return Promise.resolve();
  }
  return loadLifeChat().then((mod) => {
    mod.openLifeChat(options);
  });
}

export function openKeepsakeChat(item: Keepsake): Promise<void> {
  if (loaded) {
    loaded.openKeepsakeChat(item);
    return Promise.resolve();
  }
  return loadLifeChat().then((mod) => {
    mod.openKeepsakeChat(item);
  });
}

export function openQuestionDraft(text: string): Promise<void> {
  if (loaded) {
    loaded.openQuestionDraft(text);
    return Promise.resolve();
  }
  return loadLifeChat().then((mod) => {
    mod.openQuestionDraft(text);
  });
}
