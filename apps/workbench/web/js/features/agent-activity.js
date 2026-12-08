import { activityDescription, activityFingerprint } from '../core/agent-activity.js';

export function createAgentActivity(check = null) {
  const node = document.createElement('article'); node.className = 'rd-row ag-activity';
  const icon = document.createElement('span'), label = document.createElement('span'), detail = document.createElement('span');
  icon.className = 'ag-activity-icon'; icon.setAttribute('aria-hidden', 'true');
  label.setAttribute('role', 'status'); label.setAttribute('aria-live', 'polite');
  detail.className = 'ag-activity-detail'; detail.setAttribute('aria-live', 'off'); node.append(icon, label, detail);
  const row = { id: 'activity-status', kind: 'activity', version: 0 };
  let data = {}, fingerprint = '', scope, lastProgress = 0, checkedAt = 0, timer = null, checking = false, slow = false, epoch = 0;
  function paint() {
    const description = activityDescription({ ...data, slow });
    if (!description) return false;
    node.dataset.phase = description.phase;
    if (label.textContent !== description.label) label.textContent = description.label;
    const quiet = Math.max(0, Math.floor((Date.now() - lastProgress) / 1000));
    const wait = quiet >= 10 && !['reconnecting', 'checking', 'approval'].includes(description.phase) ? `${quiet} 秒无新进展` : '';
    const text = [description.detail, wait].filter(Boolean).join(' · ');
    if (detail.textContent !== text) detail.textContent = text;
    node.title = '状态来自 Agent 事件；思考 token 为上游估算值，不代表计费统计。';
    return true;
  }
  function pause() { clearInterval(timer); timer = null; epoch++; checking = false; }
  return { node, row, pause,
    update(next) {
      if (next.scope !== scope) { pause(); scope = next.scope; fingerprint = ''; slow = false; checkedAt = 0; }
      data = next;
      const key = activityFingerprint(next.runtime, next.rows || []);
      if (key !== fingerprint) { fingerprint = key; lastProgress = Date.now(); slow = false; }
      const visible = paint();
      if (!visible) pause();
      else if (!timer) timer = setInterval(() => {
        if (document.hidden) return;
        paint();
        // A cheap status read checks the existing transport; it neither calls
        // the model nor re-sends an input. Poll only the visible, quiet session.
        if (!check || checking || !data.connected || data.runtime?.status !== 'active'
          || Date.now() - lastProgress < 10000 || Date.now() - checkedAt < 10000) return;
        checking = true; checkedAt = Date.now(); const current = epoch;
        Promise.resolve().then(check).then(() => { if (epoch === current) slow = false; }, () => { if (epoch === current) slow = true; })
          .finally(() => { if (epoch === current) { checking = false; paint(); } });
      }, 1000);
      return visible;
    },
  };
}
