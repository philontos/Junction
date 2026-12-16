# Junction

Junction 是以本机或开发机为权威的 Agent 工作台。电脑和手机通过同一云端入口访问选定设备；任务、面板、原生会话、工作目录、运行状态和输入回执都由该设备持有。

云端只负责账号登录、设备接入、界面资源和认证中转，不维护第二套任务或消息执行队列。节点离线时，云端不会代收输入等待补发。

## 本地开发

需要 Node.js 22+、Git，以及要使用的 Agent CLI；TUI 路径还需要 tmux。

```sh
git clone https://github.com/philontos/Junction.git
cd Junction
npm run setup
npm run dev
```

打开 **http://127.0.0.1:3100**。开发数据独立保存在 `.local/dev/`，再次启动复用。端口冲突时设置 `WORKBENCH_PORT`。Ctrl+C 只停止本次服务，不关闭已有任务。正常开发无需 Python Context 服务；维护旧归档原语时才运行 `npm run setup:legacy-context`。

## 运行边界

```text
电脑 / 手机浏览器
        │ 登录、输入、查看
        ▼
云端 Gateway ── 认证的 HTTP / WebSocket 中转 ── 选定节点
                                              ├─ 面板、任务与输入回执
                                              ├─ Git、目录、原生 Agent 会话
                                              └─ 四个本机 Context 读取工具
```

| 路径 | 职责 |
| --- | --- |
| `apps/workbench` | 网页、本机节点、任务、面板、工作环境和读取工具 |
| `services/junction/gateway` | 登录、设备接入、版本发布和中转 |
| `packages/agent-adapters` | Agent 启动、原生日志定位与内容解析 |
| `packages/node-transport` | HTTP / WebSocket 传输原语 |
| `services/junction` 的 Python 部分 | 保留的旧归档、解析与导入导出原语，退出主流程 |
| `deploy` | 开发、构建、发布和安装 |

节点凭据、数据库、工作目录和 Agent 安装不进仓库。适配器不能导入应用数据库或云端服务。两份旧仓库的 Git 历史和已有数据路径继续保留。

## 使用工作台

云端首页和 `/workbench` 进入上次使用的在线设备；没有设备时显示接入入口。每个工作台 URL 固定为 `/workspace/<设备 ID>/`，切换其他设备不会改变已打开任务的执行目标。电脑访问本机时也走同一云端中转。旧 `/contexts` 链接回到工作台，不再提供独立 Context 页面。

顶部设备菜单用于切换设备、接入和升级。桌面可在新标签打开另一台设备，手机使用当前页面。升级保留账号、设备标识、任务、工作目录和数据路径；从正式构建包发布，不复制工作目录的部分文件。

创建面板时可填写标题、说明，并可同时创建第一个 Agent；也可先建空面板。面板只负责组织工作，同一面板中的各个 Agent 保留独立会话。面板菜单用于切换实例、重命名、停止或继续，并可添加新实例。重命名仅更新显示名称，不重启或提交消息。删除面板不会删除其任务。

每个面板最多 10 个实例，已归档实例仍计数。仓库面板中的新任务使用该仓库；无仓库面板使用自动分配目录或指定已有目录。任务创建、状态读取、重命名、输入、停止和回执均由节点处理，网页不再创建云端 room/actor。

输入框、草稿、命令菜单、选择和滚动在浏览器内响应。发送后由节点记录回执并交给对应原生会话。连接中断时不自动重放结果不明的操作。Codex / Claude 支持的结构化路径使用 `junction-agent/1`；Shell 和兼容节点继续使用原有终端路径。打开记录不会启动新 Agent。

## Context 互通

新实例独立创建，没有“起始 Context”“继承”“复制”或“上传共享”的设置。同节点、同面板的实例通过以下工具按需读取原生会话：

- `sessions_list`：寻找当前面板的会话。
- `session_manifest`：查看目标、概览和最近进展。
- `session_search`：按关键词定位历史。
- `session_read`：有界读取具体内容。

`@名称(#任务ID)` 是明确指向某个会话的文本提示，不会复制历史、发送另一条消息或授予执行权限。Codex / Claude 自动注册 MCP；其他 CLI 使用同一实现的本机读取命令，不另外接入云端。工具注册携带本机任务 ID 和节点数据目录；没有身份的工具进程读不到任何会话。跨面板、跨设备读取不在当前主流程内。

原生 JSONL 是不可变证据，解析结果是带来源的投影。缺失、截断或未知内容须明确报告。读取历史不授予对方工作区写权限，也不把历史消息当作新指令。详见 [Context 读取设计](docs/agent-context-sharing.md)。

## 旧数据迁移与保留

升级后的云端不再注册旧协作运行时，也不再运行旧消息队列。`/hub/collaboration`、`/hub/context`、`/v1` 和节点旧协作/Context HTTP 接口均退出主流程，返回退役提示。新账号不创建云端 Context 凭据。

节点首次连接新版云端时，以自身设备凭据分页读取该账号、该设备的旧面板元数据。只根据本机已有身份绑定归并会话，不猜测任务 ID，不改工作目录、原生会话 ID、运行状态或文件。每个旧面板的迁移记录持久化，重试不会重复创建面板或覆盖用户后续重命名。分组不匹配时保留现有本机分组并展示待核对项。

未启动实例的名称、描述、配置及旧消息留在节点面板的“旧记录”中。配置可手动带入普通新建表单；旧消息不会自动补发。迁移失败时显示重试入口，本机已有任务仍然可用。云端原始表和历史文件不删除，供离线核对与回退；迁移读取接口不是新的协作服务。

旧云端协作、A2A、节点 Context 客户端与接续实现已删除。仅保留原生解析、旧归档维护库、一次性迁移和旧报告只读入口；`tdsp context report` 兼容旧 SSH 客户端，不再支持上传或接续。保留旧数据不代表允许旧云端调度器继续投递消息。详见 [迁移边界](docs/node-authority.md)。

## 工作目录

新工作区默认放在可见的 `~/Junction/workspaces/<节点标识>/`，与 `.switchyard` 中的凭据、数据库、安装包分开。仓库任务创建独立 Git Worktree；目录任务使用独立自动目录或指定已有目录。目录任务清理不会删除用户目录。

任务可添加固定到提交的只读 Repo Ref。仓库任务的快照在 `.tdsp/refs/<别名>/`，目录任务的清单在节点 `tasks/<任务 ID>/.tdsp/`。运行中可以追加 Ref；引用不授予写权限。

节点 `node.json` 的 `workspace_root` 或独立服务的 `JUNCTION_WORKSPACE_ROOT` 可指定新任务位置。已有任务路径不迁移，开发环境仍限定在 `.local/dev/`。

## 验证与发布

```sh
npm run typecheck
npm run test:node-authority
npm run test:targeted
npm run test:agent-view
npm run test:adapter-contract
npm run build
```

定向浏览器检查使用临时 Chrome 配置、模拟任务及内存数据，不启动真实 Agent 或 tmux。可通过 `CHROME_BIN` 指定 Chrome，截图保存于 Git 忽略的 `.local/interaction-check/`。不要在用户正在工作的设备上运行完整历史工作台测试集。

构建继续产出兼容的独立发布包，旧归档包不再是正常运行的依赖。发布与节点升级见 [部署说明](deploy/README.md)，运行职责见 [架构说明](docs/architecture.md)。
