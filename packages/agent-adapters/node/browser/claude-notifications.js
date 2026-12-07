// Claude puts background completion notices in user-role envelopes. A complete
// native wrapper is the fallback for older CLI versions that omit origin.
// Quoted snippets and ordinary prompts mentioning the tag remain user speech.
export function claudeTaskNotification(content, origin) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (!Array.isArray(blocks) || !blocks.length || !blocks.every(b => (b?.type || b?.kind) === 'text')) return null;
  const text = blocks.map(b => b.text || '').join('\n');
  const wrapper = /^\s*<task-notification>\s*([\s\S]*?)\s*<\/task-notification>\s*$/.exec(text);
  const field = name => wrapper?.[1].match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1].trim();
  const complete = !!field('task-id') && ['completed', 'failed', 'stopped'].includes(field('status')) && !!field('summary');
  if (origin?.kind !== 'task-notification' && !complete) return null;
  return { kind: 'marker', name: complete ? '后台任务通知' : '任务通知', text, native_type: 'task_notification' };
}

// Presentation compatibility for still-running hosts with the older projection.
// Never mutate their evidence or apply Claude-specific syntax to other providers.
export function claudeNotificationContext(message) {
  if (message.role !== 'user' || message.source?.record_type !== 'claude.user') return message;
  const notification = claudeTaskNotification(message.content, message.source.native_origin);
  if (!notification) return message;
  return { ...message, role: 'system', is_meta: true, content: [notification],
    source: { ...message.source, native_role: message.source.native_role || 'user' } };
}
