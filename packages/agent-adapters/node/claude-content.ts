import { contextItem, eventMessage, type Block } from './content.js';
import type { AgentItem } from './session.js';
import { claudeTaskNotification } from './browser/claude-notifications.js';
export function claudeBlock(block: any): Block {
  if (block?.type === 'text') return { kind: 'text', text: block.text || '', native_type: block.type };
  if (block?.type === 'thinking') return { kind: 'reasoning', text: block.thinking || '', native_type: block.type };
  if (block?.type === 'redacted_thinking') return { kind: 'reasoning', native_type: block.type };
  if (block?.type === 'tool_use') return { kind: 'tool_call', name: block.name, call_id: block.id, arguments: block.input, native_type: block.type };
  if (block?.type === 'tool_result') return { kind: 'tool_result', call_id: block.tool_use_id,
    output: block.content,
    is_error: typeof block.is_error === 'boolean' ? block.is_error : null, native_type: block.type };
  if (block?.type === 'image' || block?.type === 'document') {
    const s = block.source || {};
    return { kind: 'attachment', native_type: block.type, resource: {
      kind: s.type === 'base64' ? 'embedded' : s.url ? 'url' : 'unknown', media_type: s.media_type,
      reference: s.url, availability: s.type === 'base64' ? 'raw_only' : s.url ? 'external_unverified' : 'unknown',
    } };
  }
  return { kind: 'unknown', native_type: block?.type, output: block };
}

export function claudeImage(block: any): { url: string } | null {
  if (block?.type !== 'image') return null;
  const s = block.source || {};
  if (s.type === 'base64' && /^image\/(png|jpeg|gif|webp)$/.test(s.media_type) && typeof s.data === 'string') return { url: `data:${s.media_type};base64,${s.data}` };
  if (s.type === 'url' && typeof s.url === 'string') return { url: s.url };
  return null;
}

/** Stable native API-message/block IDs reconcile partial output and final JSONL records. */
export class ClaudeContent {
  private offsets = new Map<string, number>();
  private seen = new Map<string, number>();
  private apiId = '';
  private activeIndex = 0;
  private streamBlocks = new Map<number, any>();
  turnId = '';
  constructor(private sessionId: string) {}
  private row(id: string, o: any, content: Block[], runtime: Partial<AgentItem> = {}, notification = false) {
    const message = eventMessage(id, this.turnId, notification ? 'system' : content.every(b => b.kind === 'tool_result') ? 'tool' : o.type === 'user' ? 'user' : 'assistant', content,
      { record_type: `claude.${o.type}`, native_id: o.uuid, native_message_id: o.message?.id,
        native_role: o.message?.role || o.type,
        native_session_id: this.sessionId, native_parent_id: o.parentUuid || o.parent_uuid,
        origin: o.projectionOrigin || 'native_event', turn_boundary: 'inferred_user_message',
        ...(o.parent_tool_use_id ? { native_tool_use_parent_id: o.parent_tool_use_id } : {}) });
    if (o.timestamp) message.timestamp = o.timestamp;
    if (notification) message.is_meta = true;
    if (o.parent_tool_use_id || o.isSidechain) message.is_sidechain = true;
    return contextItem(message, runtime);
  }
  message(o: any): AgentItem[] {
    if (!['user', 'assistant'].includes(o.type) || !o.message) return [];
    const blocks = typeof o.message.content === 'string' ? [{ type: 'text', text: o.message.content }] : o.message.content || [];
    const id = o.uuid || o.message.id;
    if (!id) return [];
    const notification = o.type === 'user' ? claudeTaskNotification(blocks, o.origin) : null;
    if (notification) return [this.row(id, o, [notification], {}, true)];
    // Claude Code records harness-injected context as user-role records: skill
    // bodies, re-invocation notes, image references and compact summaries.
    // Native JSONL marks them `isMeta`; the live SDK stream and replay convert
    // the same records to `isSynthetic`. They were never typed by the person,
    // and the CLI's own transcript hides them, so they must not become "你"
    // turns here. Tool results keep their user-role envelope because they
    // answer a tool_use, even when the CLI synthesized that envelope.
    if (o.type === 'user' && !blocks.some((b: any) => b.type === 'tool_result')
      && (o.isMeta === true || o.is_meta === true || o.isSynthetic === true)) return [];
    if (o.type === 'user' && !o.isSynthetic && blocks.some((b: any) => b.type === 'text' || b.type === 'image')) this.turnId = id;
    if (o.type === 'user' && !blocks.some((b: any) => b.type === 'tool_result')) {
      return [this.row(id, o, blocks.map(claudeBlock), { images: blocks.map(claudeImage).filter(Boolean) })];
    }
    const apiId = o.type === 'assistant' ? o.message.id || id : id;
    let offset = this.seen.get(id);
    if (offset === undefined) {
      offset = apiId === this.apiId && blocks.length === 1 ? this.activeIndex : this.offsets.get(apiId) || 0;
      this.seen.set(id, offset); this.offsets.set(apiId, Math.max(this.offsets.get(apiId) || 0, offset + blocks.length));
    }
    return blocks.map((b: any, i: number) => this.row(`${apiId}:${offset! + i}`, o, [claudeBlock(b)], {
      images: [claudeImage(b)].filter(Boolean) as Array<{ url: string }>,
      status: b.is_error ? 'failed' : 'completed',
    }));
  }
  stream(o: any): AgentItem | null {
    const e = o.event;
    if (o.parent_tool_use_id || !e) return null;
    if (e.type === 'message_start') { this.activeIndex = 0; this.apiId = e.message.id; this.streamBlocks.clear(); return null; }
    if (e.type === 'content_block_start') { this.activeIndex = e.index; this.streamBlocks.set(e.index, { ...e.content_block }); }
    else if (e.type === 'content_block_delta') {
      const b = this.streamBlocks.get(e.index); if (!b) return null;
      if (e.delta.type === 'text_delta') b.text = (b.text || '') + e.delta.text;
      else if (e.delta.type === 'thinking_delta') b.thinking = (b.thinking || '') + e.delta.thinking;
      else if (e.delta.type === 'input_json_delta') b.arguments_text = (b.arguments_text || '') + e.delta.partial_json;
      else return null; // Signatures and opaque reasoning are never public text.
    } else return null;
    const b = this.streamBlocks.get(e.index); if (!b || !this.apiId) return null;
    const block = claudeBlock(b);
    if (b.arguments_text != null) { block.arguments = undefined; block.arguments_text = b.arguments_text; }
    return this.row(`${this.apiId}:${e.index}`, { ...o, type: 'assistant', message: { id: this.apiId } }, [block], { status: 'inProgress' });
  }
}
