import { esc } from '../../core/esc';
import {
  checkMomentSource, composeMomentText, organizeMomentDiary, saveMomentDiary,
  type MomentDiaryInput, type MomentSource,
} from '../../core/repo/momentDiaryRepo';
import { openDateWheel } from '../../shared/dateTimeWheel';
import { confirmDialog } from '../shell/dialog';
import { closeSheet, openSheet } from '../shell/sheet';
import { showToast } from '../shell/toast';
import { confirmLifeAi } from './lifeAiConsent';
import './momentDiary.css';

interface MomentDiaryOptions extends MomentSource {
  fragments: string[];
  occurredAt: number;
  draftOwner?: object;
  onSaved(id: number): void;
  onRemember?(text: string): void;
}

interface DiaryEdit extends MomentDiaryInput {
  selected: Set<string>;
}

// 只在原会话页面中恢复未保存的编辑，不生成第二份会话，也不写入备份。
const edits = new WeakMap<object, DiaryEdit>();
const saving = new WeakSet<object>();
const dateLabel = (at: number) => new Date(at).toLocaleDateString('zh-CN');

export function openMomentDiary(options: MomentDiaryOptions): void {
  const owner = options.draftOwner ?? options.fragments;
  const fragments = [...new Set(options.fragments.map(text => text.trim()).filter(Boolean))];
  if (!fragments.length || !options.isValid()) { showToast('暂时没有可整理的片段'); return; }
  if (saving.has(owner)) { showToast('日记正在保存'); return; }
  const draft: DiaryEdit = edits.get(owner) ?? {
    title: '', body: composeMomentText(fragments), occurredAt: options.occurredAt,
    selected: new Set(fragments), aiExcluded: false,
  };
  const selectedTexts = () => fragments.filter(text => draft.selected.has(text));
  const original = () => composeMomentText(selectedTexts());
  let closed = false;
  let busy = false;
  let request: AbortController | undefined;
  const source: MomentSource = {
    noteId: options.noteId, sourceUpdatedAt: options.sourceUpdatedAt,
    isValid: () => !closed && options.isValid(),
  };
  openSheet({
    ariaLabel: '片段日记',
    onClose() { closed = true; request?.abort(); },
    render(el) {
      el.innerHTML = `<div class="sheet-head">
        <h3 class="sheet-title">片段日记</h3>
        <button class="icon-btn" data-moment-close aria-label="返回聊天">×</button>
      </div>
      <div class="sheet-scroll moment-diary">
        <div class="moment-line"><strong data-moment-count></strong>
          <button class="chip" data-moment-date aria-haspopup="dialog">${esc(dateLabel(draft.occurredAt))}</button></div>
        <div class="moment-list" role="group" aria-label="选择日记片段">
          ${fragments.map((text, i) => `<div class="moment-row">
            <label><input type="checkbox" data-moment-fragment="${i}" ${draft.selected.has(text) ? 'checked' : ''}><span>${esc(text)}</span></label>
            ${options.onRemember ? `<button data-moment-remember="${i}" aria-label="记住第 ${i + 1} 个片段">记住</button>` : ''}
          </div>`).join('')}
        </div>
        <label class="moment-field">标题<input data-moment-title class="note" placeholder="可以不填" maxlength="120"></label>
        <label class="moment-field">正文<textarea data-moment-body class="note" rows="5" maxlength="12000" placeholder="选几句话，再按自己的想法修改"></textarea></label>
        <section data-moment-suggestion hidden>
          <strong>AI 建议稿</strong><p></p>
          <div class="moment-actions"><button class="btn ghost" data-moment-reject>保留原稿</button>
            <button class="btn primary" data-moment-adopt>采用此稿</button></div>
        </section>
        <label class="moment-exclude"><input type="checkbox" data-moment-exclude ${draft.aiExcluded ? 'checked' : ''}>不用于 AI 或周刊</label>
      </div>
      <p class="moment-status" data-moment-status role="status"></p>
      <div class="moment-actions">
        <button class="btn ghost" data-moment-ai>AI 整理片段</button>
        <button class="btn primary" data-moment-save>保存日记</button>
      </div>`;
      const button = (name: string) => el.querySelector<HTMLButtonElement>(`[data-moment-${name}]`)!;
      const title = el.querySelector<HTMLInputElement>('[data-moment-title]')!;
      const body = el.querySelector<HTMLTextAreaElement>('[data-moment-body]')!;
      const excluded = el.querySelector<HTMLInputElement>('[data-moment-exclude]')!;
      const suggestion = el.querySelector<HTMLElement>('[data-moment-suggestion]')!;
      const proposed = suggestion.querySelector('p')!;
      const ai = button('ai'), save = button('save');
      const status = (message: string) => {
        if (!closed) el.querySelector<HTMLElement>('[data-moment-status]')!.textContent = message;
      };
      const rememberEdits = () => { edits.set(owner, draft); };
      const update = () => {
        if (closed) return;
        el.querySelector<HTMLElement>('[data-moment-count]')!.textContent = `已选 ${selectedTexts().length} / ${fragments.length} 个片段`;
        el.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement>(
          '.moment-diary input, .moment-diary textarea, .moment-diary button',
        ).forEach(control => { control.disabled = busy; });
        ai.disabled = (busy && !request) || draft.aiExcluded || !original() || !suggestion.hidden;
        ai.textContent = request ? '取消整理' : 'AI 整理片段';
        save.disabled = busy || !draft.body.trim() || !suggestion.hidden;
      };
      title.value = draft.title;
      body.value = draft.body;
      title.oninput = () => { draft.title = title.value; rememberEdits(); };
      body.oninput = () => { draft.body = body.value; rememberEdits(); update(); };
      excluded.onchange = () => {
        draft.aiExcluded = excluded.checked;
        suggestion.hidden = true;
        status(excluded.checked ? '这篇日记只在本机编辑，已停用 AI 整理。' : '');
        rememberEdits(); update();
      };
      button('close').onclick = closeSheet;
      button('date').onclick = () => {
        const d = new Date(draft.occurredAt);
        document.body.appendChild(openDateWheel({
          initial: { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() },
          onConfirm({ year, month, day }) {
            if (closed) return;
            draft.occurredAt = new Date(year, month - 1, day, d.getHours(), d.getMinutes()).getTime();
            button('date').textContent = dateLabel(draft.occurredAt);
            rememberEdits();
          },
        }));
      };
      el.querySelectorAll<HTMLInputElement>('[data-moment-fragment]').forEach((box, index) => {
        box.onchange = async () => {
          if (busy || closed) return;
          const text = fragments[index];
          if (draft.body !== original() || !suggestion.hidden) {
            const accepted = await confirmDialog({
              title: '根据新选择重排正文？', message: '会替换已编辑的正文和建议稿，标题与日期保留。',
              okText: '重排正文', cancelText: '保留原稿',
            });
            if (closed) return;
            if (!accepted) { box.checked = draft.selected.has(text); return; }
          }
          if (box.checked) draft.selected.add(text); else draft.selected.delete(text);
          body.value = draft.body = original();
          suggestion.hidden = true;
          status(''); rememberEdits(); update();
        };
      });
      el.querySelectorAll<HTMLButtonElement>('[data-moment-remember]').forEach((control, index) => {
        control.onclick = async () => {
          if (busy || closed) return;
          try {
            await checkMomentSource(source);
            if (source.isValid()) options.onRemember?.(fragments[index]);
          } catch { status('原会话已变化，请重新打开片段'); }
        };
      });

      ai.onclick = async () => {
        if (request) { request.abort(); return; }
        if (busy || closed || draft.aiExcluded) return;
        const material = original();
        if (!material) return;
        request = new AbortController();
        const { signal } = request;
        busy = true; update(); status('');
        try {
          await checkMomentSource(source);
          const destination = await confirmLifeAi(`只整理以下片段，编辑中的正文和标题不会发送。\n\n${material}`, signal);
          if (!destination || signal.aborted) return;
          status('正在整理选中的片段…');
          const answer = await organizeMomentDiary(source, material, destination, signal);
          if (signal.aborted || !source.isValid()) return;
          proposed.textContent = answer;
          suggestion.hidden = false;
          suggestion.scrollIntoView({ block: 'nearest' });
          status('选择是否采用建议稿，再保存日记。');
        } catch (error) {
          status(signal.aborted ? '已取消整理，原稿保留。' : error instanceof Error ? error.message : '未能整理，仍可自行编辑。');
        } finally {
          request = undefined; busy = false; update();
        }
      };
      button('adopt').onclick = () => {
        if (!source.isValid()) { status('原会话已变化，请重新打开片段'); return; }
        draft.body = body.value = proposed.textContent ?? '';
        rememberEdits(); suggestion.hidden = true; status(''); update(); body.focus();
      };
      button('reject').onclick = () => { suggestion.hidden = true; status(''); update(); body.focus(); };
      save.onclick = async () => {
        if (busy || closed || saving.has(owner) || !suggestion.hidden) return;
        saving.add(owner); busy = true; update(); status('正在保存…');
        let id: number;
        try {
          id = await saveMomentDiary(source, draft);
        } catch (error) {
          status(error instanceof Error ? error.message : '暂时无法保存，请重试');
          return;
        } finally {
          saving.delete(owner); busy = false; update();
        }
        edits.delete(owner);
        if (!closed) closeSheet();
        options.onSaved(id);
      };
      update();
      status(edits.has(owner) ? '已恢复本次聊天中编辑的草稿。' : '在本机整理，原会话保留。');
    },
  });
}
