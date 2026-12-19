// An isolated, in-memory node for reviewing navigation. No model, native log,
// tmux session, account or real task is read or modified.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './interaction-check/fixture.mjs';
import { workspaceHtml } from '../server/cloud/workspace.ts';
import { repos, hosts, fleet } from './readme-demo/data.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export async function startAgentNavigationPreview({ host = '127.0.0.1', port = 0 } = {}) {
  process.env.INTERACTION_LATENCY_MS = '100';
  const preview = await fixture({ unified: true, cloud: true, host, port, configure(app) {
    app.get('/', (_req, res) => res.type('html').send(workspaceHtml(root, {
      deviceId: 'fixture-device', deviceName: 'Mac 工作站 · 交互预览', userId: 'fixture-user', cloudOrigin: '', local: true,
    }).replace('<head>', '<head><script src="/agent-preview.js"></script>')));
    app.get('/agent-preview.js', (_req, res) => res.type('js').send(`
      if(!localStorage.getItem('theme'))localStorage.setItem('theme','light');
      localStorage.setItem('lang','zh');
      localStorage.setItem('switchyard:onboarding-seen:demo-home-studio','1');
      window.addEventListener('load',()=>{
        const badge=document.createElement('span');badge.textContent='交互预览 · 示例数据';
        badge.style.cssText='font-size:11px;color:var(--muted);white-space:nowrap;margin-left:16px';
        document.querySelector('.brand').after(badge);
        const style=document.createElement('style');style.textContent='@media(max-width:760px){header>.brand+span{font-size:10px;margin-left:8px}}';document.head.append(style);
        const start=()=>{if(typeof connect==='function'&&document.querySelector('[data-panel="1"]'))connect(65);else setTimeout(start,80)};start();
      });`));
  } });
  repos.splice(0, repos.length,
    { id:1, name:'Junction', host_id:1, default_branch:'main', status:'ready' },
    { id:2, name:'RP-Posttrain', host_id:1, default_branch:'main', status:'ready' },
    { id:3, name:'产品文档', host_id:1, default_branch:'main', status:'ready' });
  hosts.splice(1); hosts[0].name = '预览工作站';
  const base = preview.tasks[0];
  const definitions = [
    [65, 1, 1, '主 Agent', 'codex', false],
    [66, 1, 1, '界面实现', 'claude', false],
    [67, 1, 1, '体验检查', 'codex', true],
    [68, 1, 1, '移动端适配', 'codex', false],
    [71, 2, 2, '数据评估', 'codex', false],
    [72, 2, 2, '训练配置', 'claude', true],
    [81, 3, 3, '整理发布说明与使用文档', 'claude', false],
  ];
  preview.tasks.splice(0, preview.tasks.length, ...definitions.map(([id, repo_id, panel_id, title, agent, waiting]) => ({
    ...base, id, repo_id, panel_id, title, agent, waiting, alive:true, status:'running',
    session:`preview-agent-${id}`, work_branch:`preview/${id}`, interaction:'junction-agent/1', claude_session:null,
  })));
  fleet.nodes.splice(1); fleet.nodes[0].tasks = preview.tasks; fleet.nodes[0].repos = repos;
  const panels = [
    { id:1, repo_id:1, title:'Agent 切换体验', description:'标签切换 · 搜索 · 手机操作', agents:4 },
    { id:2, repo_id:2, title:'训练与评估', description:'采样、训练和结果验证', agents:2 },
    { id:3, repo_id:3, title:'文档整理', description:'发布说明和使用指南', agents:1 },
  ];
  preview.app.get('/api/panels', (_req, res) => res.json({ panels, max_agents:10 }));
  preview.app.get('/api/tasks/options', (_req, res) => res.json({ agents:[{id:'codex',name:'Codex'},{id:'claude',name:'Claude Code'}], directory_tasks:true }));
  preview.app.use('/api', (req, res) => res.status(405).json({ error:'这是交互预览，示例任务不会执行真实操作。' }));
  const answers = {
    65: '现在可以直接在上方切换这四个 Agent。\n\n**这一版可以试什么**\n\n- 按住标签约 0.4 秒，然后左右拖动换位置，松手保存。\n- 按 **⌘K**（Windows / Linux 为 **Ctrl+K**），再按 **1–9** 直达当前面板对应的 Agent；第 10 个用 **0**。\n- 搜索框中输入名称或 **#编号**，也能跨项目查找。\n- 聚焦标签后，**← →** 切换；**Shift + ← →** 调整位置。\n- 手机快速横滑浏览标签，长按后再滑动则调整位置。\n\n每个 Agent 的阅读位置和草稿各自保留。排序只改变当前浏览器里的展示顺序，刷新后仍然保留。这里只放了示例对话，可以放心试。',
    66: '界面实现已经分成两层：\n\n**同一面板：常驻标签**\n\n名字、所用 Agent 和运行状态放在一起，点击后直接打开对应对话。标签顺序固定，状态变化时不跳位。\n\n**跨面板：快速查找**\n\n按 Agent 名称、面板或项目搜索。也可以看「需要你」和「最近访问」，减少回到侧栏逐层找的次数。\n\n保留原来的面板菜单，重命名、终止等管理操作仍在原处。',
    67: '桌面上的基本路径已检查。还有一个体验选择留给你：\n\n**需要你决定**\n\n手机上是保留两行标签信息，还是只显示名称、腾出更多对话空间？当前预览保留了 Agent 类型和状态。\n\n先点「移动端适配」看看，再切回来，这条问题会留在原处。',
    68: '手机端采用横向标签 + 底部选择面板。\n\n标签可以横向滑动，当前 Agent 会自动保持可见；「全部」入口固定在右侧。\n\n打开选择面板时先展示列表，需要搜索时再点输入框，避免键盘一出现就挤掉大半内容。\n\n试一下：在这里写一段未发送的文字，切到「主 Agent」，然后再回来。',
    71: '本轮先用 50 条样本验证评估链路。\n\n| 检查项 | 当前结果 |\n|---|---|\n| 输入格式 | 已检查 |\n| 场景覆盖 | 已检查 |\n| 结果汇总 | 示例数据 |\n\n下一步与「训练配置」对齐参数。上方只显示这个面板的两个 Agent，避免把所有项目挤到同一行。',
    72: '训练配置已整理，需要确认这一轮使用哪个数据版本。\n\n可以通过「全部 → 需要你」快速找到这种等待反馈的 Agent。它仍属于原来的面板，不会因为状态改变而换位置。',
    81: '发布说明会按用户能感知的变化整理：\n\n1. 同面板 Agent 一键切换。\n2. 跨项目搜索和最近访问。\n3. 手机上的横向标签与底部选择面板。\n\n这个面板只有一个 Agent。「全部」仍然可以快速返回其他项目。',
  };
  for (const task of preview.tasks) {
    preview.agent.replaceHistory(task.id, [
      {id:`intro-${task.id}`,turnId:'preview',kind:'user',nativeType:'userMessage',text:`我们来看看「${task.title}」目前的进展。`},
      {id:`answer-${task.id}`,turnId:'preview',kind:'assistant',nativeType:'agentMessage',text:answers[task.id]},
    ]);
    preview.agent.state(task.id,{status:'idle',model:'预览',effort:'medium'},true);
  }
  // The fixture acknowledges input in memory. A local canned response makes
  // switching between drafts and submitted messages easy to feel out.
  let writeCursor = 0;
  const replyTimer = setInterval(() => {
    for (const write of preview.writes.slice(writeCursor)) {
      const task = preview.tasks.find(task => task.session === write.session);
      if (task && write.operation === 'submit' && !write.sideId) preview.agent.item(task.id, {
        id:`reply-${write.id}`,turnId:'preview',kind:'assistant',nativeType:'agentMessage',text:`已在「${task.title}」收到这条示例消息。你可以继续切换，其他 Agent 的草稿和对话不受影响。`,
      });
    }
    writeCursor = preview.writes.length;
  }, 250);
  const close = preview.close;
  preview.close = async () => { clearInterval(replyTimer); await close(); };
  return preview;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const preview = await startAgentNavigationPreview({ host:process.env.PREVIEW_HOST || '127.0.0.1',port:Number(process.env.PORT || 14626) });
  console.log(`Agent navigation preview: ${preview.url} (synthetic data only)`);
  const shutdown = async () => { await preview.close(); process.exit(0); };
  process.once('SIGINT',shutdown); process.once('SIGTERM',shutdown);
}
