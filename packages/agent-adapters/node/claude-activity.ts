import type { AgentActivity } from './session.js';

const count = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

// Runtime progress is separate from immutable conversation content. In
// particular, a token estimate never becomes fabricated thinking text.
export function claudeActivity(event: any, previous?: AgentActivity | null, now = Date.now()): AgentActivity | null {
  if (event.parent_tool_use_id) return null;
  let phase: AgentActivity['phase'] | undefined;
  let fields: Partial<AgentActivity> = {};
  if (event.type === 'system') {
    if (event.subtype === 'thinking_tokens') {
      phase = 'thinking'; fields.estimatedThinkingTokens = count(event.estimated_tokens);
    } else if (event.subtype === 'api_retry') {
      phase = 'retrying'; fields.retryAttempt = count(event.attempt);
    } else if (event.subtype === 'status' && event.status === 'compacting') phase = 'compacting';
    else if (event.subtype === 'compact_boundary' || event.subtype === 'status' && event.status === null) phase = 'working';
  } else if (event.type === 'tool_progress') {
    phase = 'tool'; fields.tool = String(event.tool_name || '').slice(0, 100);
  } else if (event.type === 'stream_event') {
    const e = event.event;
    if (e?.type === 'message_start') {
      phase = 'working'; fields = { estimatedThinkingTokens: undefined, outputTokens: undefined };
    } else if (e?.type === 'content_block_start') {
      const block = e.content_block;
      if (['thinking', 'redacted_thinking'].includes(block?.type)) { phase = 'thinking'; fields.estimatedThinkingTokens = undefined; }
      else if (block?.type === 'text') phase = 'responding';
      else if (block?.type === 'tool_use') { phase = 'tool-input'; fields.tool = String(block.name || '').slice(0, 100); }
    } else if (e?.type === 'content_block_delta') {
      if (e.delta?.type === 'thinking_delta') phase = 'thinking';
      else if (e.delta?.type === 'text_delta') phase = 'responding';
      else if (e.delta?.type === 'input_json_delta') { phase = 'tool-input'; fields.tool = previous?.tool; }
    } else if (e?.type === 'message_delta' && count(e.usage?.output_tokens) !== undefined) {
      phase = previous?.phase || 'working'; fields.outputTokens = count(e.usage.output_tokens); fields.tool = previous?.tool;
    }
  } else if (event.type === 'user' && event.message?.content?.some?.((block: any) => block.type === 'tool_result')) phase = 'working';
  if (!phase) return null;
  return { ...previous, phase, tool: undefined, retryAttempt: undefined, ...fields,
    startedAt: previous?.startedAt || now, updatedAt: now };
}
