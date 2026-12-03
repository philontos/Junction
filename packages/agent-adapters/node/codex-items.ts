import type { AgentItem } from './session.js';
import { contextItem, eventMessage, type Block } from './content.js';
const json = (value: unknown) => value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2);

// Native items map to the same Block contract used by archived Contexts.
export function codexItem(item: any, turnId: string): AgentItem {
  const make = (role: 'user' | 'assistant' | 'tool' | 'system', content: Block[], runtime: Partial<AgentItem> = {}) =>
    contextItem(eventMessage(String(item.id), turnId, role, content, {
      record_type: item.type, native_id: String(item.id), native_turn_id: turnId,
    }), { status: item.status, ...runtime });
  const text = (value: string): Block => ({ kind: 'text', text: value || '' });
  const tool = (name: string, args: unknown, output: unknown) => make('tool', [
    { kind: 'tool_call', name, call_id: String(item.id), arguments_text: json(args) },
    { kind: 'tool_result', call_id: String(item.id), output: json(output), is_error: item.status === 'failed' },
  ]);
  switch (item.type) {
    case 'userMessage': {
      const images = (item.content || []).filter((p: any) => p.type === 'image' || p.type === 'localImage')
        .map((p: any) => p.path ? { path: p.path } : { url: p.url });
      return make('user', [text((item.content || []).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n')),
        ...images.map((image: any): Block => ({ kind: 'attachment', resource: { kind: image.path ? 'path' : 'url',
          reference: image.path || image.url, availability: 'external_unverified' } }))], { clientId: item.clientId || undefined, images });
    }
    case 'agentMessage': return make('assistant', [text(item.text)], { questions: item.questions?.length ? item.questions : undefined });
    case 'reasoning': return make('assistant', [{ kind: 'reasoning', text: [...(item.summary || []), ...(item.content || [])].join('\n') }]);
    case 'plan': return make('assistant', [text(item.text)], { title: '计划' });
    case 'commandExecution': return tool('执行命令', item.command, item.aggregatedOutput);
    case 'fileChange': return tool('文件修改', (item.changes || []).map((c: any) => c.path).join('\n'), item.changes);
    case 'mcpToolCall': return tool(`${item.server} · ${item.tool}`, item.arguments, item.error || item.result);
    case 'dynamicToolCall': return tool(item.tool, item.arguments, item.contentItems);
    case 'functionCallOutput': return make('tool', [{ kind: 'tool_result', name: item.name || '工具结果', output: json(item.output) }]);
    case 'collabAgentToolCall': return tool(`子任务 · ${item.tool}`, item.prompt, item.agentsStates);
    case 'imageView': return make('system', [{ kind: 'attachment', resource: { kind: 'path', reference: item.path, availability: 'external_unverified' } }], { images: [{ path: item.path }] });
    case 'contextCompaction': return make('system', [{ kind: 'marker', name: 'compaction', text: '上下文已压缩' }]);
    default: return make('system', [{ kind: 'unknown', native_type: item.type, output: item }]);
  }
}
