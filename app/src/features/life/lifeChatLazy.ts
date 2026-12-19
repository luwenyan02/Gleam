import type { Keepsake } from '../../core/keepsake';

let ready: Promise<typeof import('./lifeChat')> | undefined;

function loadLifeChat(): Promise<typeof import('./lifeChat')> {
  return (ready ??= import('./lifeChat')
    .then((mod) => {
      mod.initLifeChat();
      return mod;
    })
    .catch((err) => {
      ready = undefined;
      throw err;
    }));
}

export async function openLifeChat(options: { noteId?: number } = {}): Promise<void> {
  const mod = await loadLifeChat();
  return mod.openLifeChat(options);
}

export async function openKeepsakeChat(item: Keepsake): Promise<void> {
  const mod = await loadLifeChat();
  return mod.openKeepsakeChat(item);
}

export async function openQuestionDraft(text: string): Promise<void> {
  const mod = await loadLifeChat();
  return mod.openQuestionDraft(text);
}
