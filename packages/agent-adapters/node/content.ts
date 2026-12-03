import type { Message, Block, SourceLocation } from './context.generated.js';
import type { AgentItem } from './session.js';
import { projectContext, updateContextFields } from './browser/context-model.js';
export type { Block, SourceLocation };
// Live events have no archive-wide sequence or byte index yet. Do not invent one.
export type ContextMessage = Pick<Message, 'id' | 'turn_id' | 'role' | 'content' | 'source'>
  & Partial<Pick<Message, 'sequence' | 'timestamp' | 'is_meta' | 'is_sidechain'>>;
export function contextItem(message: ContextMessage, runtime: Partial<Omit<AgentItem, 'context'>> = {}): AgentItem {
  return projectContext(message, runtime) as AgentItem;
}
export function eventMessage(id: string, turnId: string, role: Message['role'], content: Block[],
  source: Partial<SourceLocation> & { record_type: string }): ContextMessage {
  return { id, turn_id: turnId, role, content, source: { lines: [], origin: 'native_event', ...source } };
}
export function itemWithText(item: AgentItem, field: 'text' | 'detail', value: string): AgentItem {
  const next = { ...item, [field]: value };
  next.context = updateContextFields(item.context, next.text, next.detail || '');
  return next;
}
export function previewContext(item: AgentItem, text: string, detail: string) {
  const context = updateContextFields(item.context, text, detail) as ContextMessage | undefined;
  if (!context) return undefined;
  return { ...context, content: context.content.map(block => block.kind === 'attachment' && block.resource
    ? { ...block, resource: { ...block.resource, reference: undefined } } : block) };
}
