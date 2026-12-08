// Older hosts still expose run state and partial rows. Use those as a fallback,
// but never treat an old empty reasoning row as activity in a different turn.
export function activityDescription({ runtime, connected = true, rows = [], slow = false, waitingForInput = false }) {
  if (!runtime || runtime.status === 'systemError') return null;
  if (!connected) return { phase: 'reconnecting', label: '正在恢复连接', detail: '恢复后同步最新进展' };
  if (runtime.status !== 'active') return null;
  if (slow) return { phase: 'checking', label: '暂未收到设备响应', detail: '正在核对连接' };
  if (waitingForInput) return { phase: 'approval', label: '等待你的回答', detail: '' };
  const latest = rows.findLast(row => !row.local && (!runtime.turnId || row.turnId === runtime.turnId));
  const activity = runtime.activity;
  const phase = activity?.phase || (runtime.turnId && latest?.status === 'inProgress'
    ? ({ thinking: 'thinking', assistant: 'responding', tool: 'tool-input' }[latest.kind] || 'working') : 'waiting');
  const label = { waiting: '等待响应', thinking: '正在思考', responding: '正在生成回复', 'tool-input': '正在准备工具调用',
    tool: '正在执行工具', compacting: '正在整理上下文', retrying: '上游请求正在重试', working: '正在处理' }[phase] || '正在处理';
  const details = [];
  if (activity?.tool) details.push(activity.tool);
  if (Number.isFinite(activity?.estimatedThinkingTokens) && activity.estimatedThinkingTokens >= 0)
    details.push(`思考约 ${activity.estimatedThinkingTokens.toLocaleString('zh-CN')} tokens`);
  if (Number.isFinite(activity?.outputTokens) && activity.outputTokens >= 0)
    details.push(`已报告输出 ${activity.outputTokens.toLocaleString('zh-CN')} tokens`);
  if (Number.isFinite(activity?.retryAttempt)) details.push(`第 ${activity.retryAttempt} 次`);
  return { phase, label, detail: details.join(' · ') };
}

export function activityFingerprint(runtime, rows) {
  const latest = rows.findLast(row => !row.local && (!runtime?.turnId || row.turnId === runtime.turnId));
  return JSON.stringify([runtime?.threadId, runtime?.turnId, runtime?.status, runtime?.activity,
    latest?.id, latest?.status, latest?.text?.length, latest?.detail?.length]);
}
