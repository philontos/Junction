# 浏览器 Agent 交互

浏览器持有草稿、选择、高亮和滚动位置。节点负责权限、附件、回执和有界内容缓存。Agent 适配器负责原生协议、事件与能力目录。云端只沿用已有的认证和设备中转，不获得执行权限。

## 边界

- `packages/agent-adapters/node/session.ts`：统一会话、内容、模型、交互请求的契约。提供者命令目录随会话返回，前端不猜原生 TUI 的命令集合。
- `codex-rpc.ts`：启动本客户端拥有的 `codex app-server proxy`，在字节隧道上建立 WebSocket。关闭它只断开本客户端，不停止共享 daemon。
- `codex-binding.ts`：新任务先建立原生 thread，记录确切的服务地址和 thread ID，TUI 使用显式 `--remote` 加入，防止其回退到内部进程。新 thread 通过原生 `thread/inject_items` 追加真实的任务身份标记（developer context），使空会话也能持久化和被其他客户端加入；不创建用户消息、不调用模型、不重写旧 JSONL。恢复时先核验目录与分页能力，旧的非分页历史仍走原终端。停止任务会先中断所属 thread 的活动 turn，避免只关闭 TUI 而留下后台执行。
- `codex-session.ts`：校验精确 thread ID 与工作目录后加入原会话；不改 sandbox、审批策略或运行中的模型。能力由当前安装的原生协议验证，新增提供者实现同一契约，不能导入工作台数据库或云服务。
- `server/session/agent-session.ts`：只接收所属任务的操作；浏览器不能指定 thread、路径、任意 RPC 方法或另一台设备。用节点内的有界回执表防止同一操作 ID 重复执行；审批和中断独立于普通操作队列。模型选择按 thread 保存，服务重启后仍可用于下一轮。
- `server/http/agent-ws.ts`：复用认证后的 `/pty` 路由，通过 `protocol=junction-agent/1` 分离原始终端协议。结构化会话不启动隐藏 PTY。所属任务变更后拒绝后续读取和执行。图片只能通过该 thread 的 item 与序号读取，不能传任意文件路径。
- `web/js/core/agent-channel.js`：增量状态、回执查询、历史与实时事件去重。断线后补齐缺失历史，绝不自动重发执行命令。
- `web/js/features/agent-*`：原生滚动与虚拟列表、命令菜单、模型选择和交互表单。表单独立于历史列表，不随流式文本刷新而丢失输入。浏览器最多保留六个会话视图；节点无客户端的连接十分钟后释放，原 Agent 仍继续执行。

## 内容与延迟

历史直接来自原生 App Server 的分页 items，实时事件覆盖过时历史快照。原始 JSONL 是不可变底稿，结构化 UI 不修改它。当前页每个正文与输出预览最多 16,000 字符，完整内容按 64,000 字符分块读取；未知类型保留原生 JSON 详情。节点最多缓存 1,000 项或约 32 Mi 字符，淘汰后可从原会话读取。原生服务没有提供的信息不能由 UI 补造。

“已送达”表示原生协议接受了请求，不表示任务执行完成。网络断开或超时可能发生在提交之后，因此显示“结果待确认”并查询回执。节点重启会失去内存回执，界面不据此猜测成功，也不重发。读取可以重试；执行重试必须由用户明确发起。切换模型不通过 `thread/resume` 伪装生效，而是在下一次 `turn/start` 指定；当前 turn 的补充消息用 `turn/steer` 和精确 expectedTurnId。

## 当前范围

新建的 Codex 任务已接入 `/model`、`/status`、`/compact`、`/review`（未提交改动）、`/stop` 和 `/help`，支持图片、命令/文件/权限确认、阻塞提问和简单 MCP elicitation。异步问题的选项可填入共享草稿。任意 slash 参数、复杂自定义表单、动态工具执行、专属 TUI 页面不因接入 App Server 而自动获得支持，界面会明确标注。已运行的旧任务、Claude/Pi 及旧 SSH 聚合路径继续使用原终端；旧 Codex 任务停止后恢复时可建立绑定。未来应新增协议适配器，不把按键或日志解析伪装成提供者 API。

## 验证

运行 `npm run typecheck`，以及 `node --import tsx --test packages/agent-adapters/node/codex-session.test.ts apps/workbench/server/session/agent-session.test.ts apps/workbench/web/js/core/agent-channel.test.mjs`。`npm run test:agent-view` 用隔离 Chrome 与模拟协议验证弱网下的命令、图片、审批、恢复、分页和手机布局；不读取用户日志、不启动 tmux。

`npm run test:agent-native` 是单独选择运行的原生协议检查，需要支持上述 API 的 Codex。它创建临时 HOME/CODEX_HOME、独立 Unix socket 的 App Server，以及只监听回环地址的模拟模型；不使用真实账号或推理接口。验证加入原会话、挂起审批重放、答复同步、历史、下一轮模型设置、空会话、真实 TUI 加入同一 thread 和停止任务，然后关闭本测试拥有的进程组并清理临时目录。`CODEX_SERVER_BINARY` 可单独指定服务端版本，已覆盖 CLI 0.157.1 与服务端 0.157.1 / 0.172.0。
