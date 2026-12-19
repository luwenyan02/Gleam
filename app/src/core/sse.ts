/** 共享 SSE 分帧解析器：供 AI 对话流与联网搜索流共用，避免重复实现换行与 data 拼接。 */
export interface SseFrame {
  event?: string;
  data: string;
}

export function extractSseEvents(buffer: string): { events: SseFrame[]; rest: string } {
  const events: SseFrame[] = [];
  let cursor = buffer;
  let match: RegExpExecArray | null;
  while ((match = /\r?\n\r?\n/.exec(cursor))) {
    const rawEvent = cursor.slice(0, match.index);
    cursor = cursor.slice(match.index + match[0].length);
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of rawEvent.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      } else if (eventName === undefined && line.startsWith('event:')) {
        eventName = line.slice(6).trim() || undefined;
      }
    }
    const data = dataLines.join('\n');
    if (data) events.push({ event: eventName, data });
  }
  return { events, rest: cursor };
}
