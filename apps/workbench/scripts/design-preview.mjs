// Actual application HTML/CSS/JS with synthetic, read-only data. No node, agent,
// shell, credentials or application database is used by this preview server.
import { fileURLToPath } from 'node:url';
import { startDemoServer } from './readme-demo/server.mjs';
import { workspaceHtml } from '../server/cloud/workspace.ts';

const workbenchRoot = fileURLToPath(new URL('../', import.meta.url));
const devices = [
  { id: '00000000-0000-4000-8000-000000000001', name: 'Mac 工作站', online: true },
  { id: '00000000-0000-4000-8000-000000000002', name: 'Linux 工作站', online: true },
  { id: '00000000-0000-4000-8000-000000000003', name: '备用设备', online: false },
];

const messages = [
  { id: 'preview-1', sequence: 1, role: 'user', timestamp: '2026-12-03T05:00:00Z', content: [{ kind: 'text', text: '请统一工作台与 Context 的视觉语言，让信息更清楚，交互更安静。' }] },
  { id: 'preview-2', sequence: 2, role: 'assistant', timestamp: '2026-12-03T05:01:00Z', content: [{ kind: 'text', text: '已整理共享色彩、矢量图标和控件规则。\n\n接下来检查桌面与手机的明暗主题，并保留工作记录的阅读位置。' }] },
];
const contexts = [
  ['统一工作台的视觉语言', '统一图标、按钮与 Logo 的矢量源，保留原来的暖色调。', 'Junction', 'feat/visual-language', 'claude', '林'],
  ['让交接从正确的位置开始', '核对固定版本、仓库来源与环境信息，保留完整的任务前情。', 'context-service', 'feat/handoff', 'codex', '陈'],
  ['移动端阅读体验', '稳定历史消息的滚动与展开状态，适配软键盘和窄屏输入。', 'workbench', 'fix/mobile-reading', 'codex', '林'],
  ['设备连接与状态', '整理设备接入流程，检查在线状态与本机直连的界面反馈。', 'node-transport', 'feat/device-status', 'claude', '周'],
  ['发布前的最后一轮检查', '记录已完成的验证与待处理事项，方便另一台设备继续工作。', 'Junction', 'release/next', 'codex', '陈'],
  ['精简任务创建流程', '保留 Agent、任务描述与仓库选择，让下一步清楚可见。', 'workbench', 'feat/task-create', 'claude', '林'],
].map(([title, summary, repo_name, branch, provider, owner_name], i) => ({
  id: `preview-context-${i}`, title, owner_id: i % 2 ? 'preview-other' : 'preview-user', owner_name,
  revision: { id: `preview-revision-${i}`, number: 1, provider, status: 'ready', created_at: '2026-12-03T05:00:00Z',
    normalized: { schema_version: 'junction.context/1', provider, status: 'ready', message_count: 2, messages,
      extensions: { 'junction.overview/1': { title, summary }, 'switchyard.workspace/1': { repo_name, branch } }, diagnostics: [] } },
}));

export function startVisualPreview({ port = 0, host = '127.0.0.1' } = {}) {
  return startDemoServer(port, { host, configure(app) {
    // Render the production workspace wrapper, including its header device
    // switcher. Serving bare index.html would expose the legacy machine rail.
    app.get(['/', '/workbench', '/workspace/:device/'], (req, res) => {
      const device = req.params.device ? devices.find(d => d.id === req.params.device) : devices[0];
      if (!device) return res.status(404).send('Preview device not found');
      res.type('html').send(workspaceHtml(workbenchRoot, {
        deviceId: device.id, deviceName: device.name, userId: 'preview-user', cloudOrigin: '', local: true,
      }));
    });
    app.get(['/contexts', '/devices', '/portal'], (_req, res) => res.sendFile(fileURLToPath(new URL('../web/cloud/index.html', import.meta.url))));
    app.get('/hub/session', (_req, res) => res.json({ user_id: 'preview-user', username: '视觉预览' }));
    app.get(['/hub/devices', '/local/devices'], (_req, res) => res.json({ items: devices }));
    app.get('/local/status', (_req, res) => res.json({ authenticated: true }));
    app.get('/api/tasks/options', (_req, res) => res.json({ agents: [{ id: 'claude', name: 'Claude Code', sharing: true }, { id: 'codex', name: 'Codex', sharing: true }, { id: 'kimi', name: 'Kimi Code' }], directory_tasks: true }));
    for (const prefix of ['/api/junction', '/hub/context']) {
      app.get(prefix + '/connection', (_req, res) => res.json({ configured: true }));
      app.get(prefix + '/status', (_req, res) => res.json({ connected: true, user_id: 'preview-user' }));
      app.get(prefix + '/contexts', (_req, res) => res.json({ items: contexts, next_cursor: null }));
      app.get(prefix + '/contexts/:id/revisions', (req, res) => res.json({ items: [contexts.find(c => c.id === req.params.id)?.revision].filter(Boolean), next_cursor: null }));
      app.get(prefix + '/contexts/:id/revisions/:revision/messages', (_req, res) => res.json({ items: messages, next_cursor: null }));
      app.get(prefix + '/contexts/:id/revisions/:revision', (req, res) => {
        const context = contexts.find(c => c.id === req.params.id && c.revision.id === req.params.revision);
        if (!context) return res.status(404).json({ error: 'Preview context not found' });
        res.json(context);
      });
    }
    app.use(['/api', '/hub', '/local'], (req, res, next) => {
      if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).json({ error: '这是视觉预览，示例任务不会执行。' });
      next();
    });
  } });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const preview = await startVisualPreview({ port: Number(process.env.PORT || 14614), host: process.env.PREVIEW_HOST || '127.0.0.1' });
  console.log(`Junction visual preview: ${preview.url}`);
  console.log(`Design gallery: ${preview.url}/design/gallery.html`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await preview.close(); process.exit(0); });
}
