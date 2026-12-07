// One presentation projection for live Agent events, legacy reading and shared
// junction.context/1 messages. Runtime status belongs to the row, not the archive.
import { claudeNotificationContext } from './claude-notifications.js';
export const contentText = value => value == null ? '' : typeof value === 'string' ? value : Array.isArray(value) && value.every(b => (b?.kind || b?.type) === 'text') ? value.map(b => b.text || '').join('\n') : JSON.stringify(value, null, 2);
export function projectContext(message, runtime = {}) {
  message = claudeNotificationContext(message);
  const blocks = message.content || [], first = blocks.find(b => b.kind !== 'attachment');
  const text = blocks.filter(b => b.kind === 'text').map(b => b.text || '').join('\n');
  let kind = ['user', 'assistant'].includes(message.role) ? message.role : 'notice';
  let title = '', body = text, detail = '';
  if (first?.kind === 'reasoning') { kind = 'thinking'; title = '思考'; body = first.text || ''; }
  else if (first?.kind === 'tool_call') {
    kind = 'tool'; title = first.name || '工具调用';
    body = first.arguments_text ?? contentText(first.arguments);
    const result = blocks.find(b => b.kind === 'tool_result'); detail = contentText(result?.output ?? result?.text);
  } else if (first?.kind === 'tool_result') { kind = 'tool'; title = first.name || '工具结果'; body = ''; detail = contentText(first.output ?? first.text); }
  else if (first && !['text', 'attachment'].includes(first.kind)) {
    title = first.name || first.native_type || '输出'; body = first.text || ''; detail = contentText(first.output);
  }
  const resources = blocks.filter(b => b.kind === 'attachment').map(b => b.resource || {});
  if (!first && resources.length) { title = '图片'; kind = 'notice'; }
  return { id: message.id, turnId: message.turn_id, kind, title, text: body, detail,
    nativeType: message.source?.record_type || 'context', context: message, ...runtime };
}

// Content previews/deltas keep the same Block semantics. Full native values stay
// on the node and are read through its bounded detail endpoint.
export function updateContextFields(message, text, detail) {
  if (!message) return message;
  let textSet = false, detailSet = false;
  const content = message.content.flatMap(block => {
    if (textSet && ['text', 'reasoning', 'tool_call'].includes(block.kind)) return [];
    if (detailSet && block.kind === 'tool_result') return [];
    if (!textSet && ['text', 'reasoning'].includes(block.kind)) { textSet = true; return { ...block, text }; }
    if (!textSet && block.kind === 'tool_call') { textSet = true; return { ...block, arguments: undefined, arguments_text: text }; }
    if (!detailSet && block.kind === 'tool_result') { detailSet = true; return { ...block, text: undefined, output: detail }; }
    if (!['text', 'reasoning', 'tool_call', 'tool_result', 'attachment'].includes(block.kind)) {
      textSet = true; detailSet = true; return { ...block, text, output: detail };
    }
    return block;
  });
  if (detail && !detailSet) content.push({ kind: 'tool_result', output: detail });
  return { ...message, content };
}

export function legacyContext(row, id = row.id || 'legacy') {
  const role = row.t || row.type, content = [];
  if (['user', 'assistant', 'local'].includes(role)) content.push({ kind: 'text', text: row.text || '' });
  else if (role === 'thinking') content.push({ kind: 'reasoning', text: row.text || '' });
  else if (role === 'notice') content.push({ kind: 'marker', name: row.name, text: row.text || '' });
  else if (role === 'tool_call') {
    content.push({ kind: 'tool_call', name: row.name, call_id: row.id, arguments_text: row.detail || row.arg || '' });
    if (row.result) content.push({ kind: 'tool_result', call_id: row.id, output: row.result.output, is_error: !row.result.ok });
  } else if (role === 'tool_result') content.push({ kind: 'tool_result', call_id: row.id, output: row.output, is_error: !row.ok });
  else content.push({ kind: 'unknown', output: row });
  return { id, turn_id: '', role: role === 'notice' ? 'system' : role === 'user' || role === 'local' ? 'user' : 'assistant', content,
    source: { lines: [], record_type: 'legacy_reading', origin: 'legacy_projection' } };
}
