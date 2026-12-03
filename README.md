# Junction

一个仓库，两个运行环境：云端管理账号、设备和 Context，本机运行 Junction 工作台与 Agent。当前电脑使用本机直连；远程设备保留云端中转。

Junction 让未完成的工作可以交接：把 Agent 的原始会话保存为底稿，转换成可查询的统一 Context，供另一台设备或另一个 Agent 理解前情、核对环境后继续。代码仓库、工具安装和执行权限仍由工作设备管理。

## 本地开发

需要 Node.js 22+、Python 3.11+；运行任务还需要 Git、tmux、zsh 和对应 Agent CLI。

```sh
git clone https://github.com/philontos/Junction.git
cd Junction
npm run setup
npm run dev
```

打开 **http://127.0.0.1:3100**。同时启动的 Context 服务位于 `127.0.0.1:8768`，开发账号和连接自动配置。数据独立保存在 `.local/dev/`，再次启动会复用。端口冲突时设置 `WORKBENCH_PORT` 和 `JUNCTION_PORT`。Ctrl+C 只停止本次服务，不关闭已有 tmux 任务。

## 目录

| 路径 | 职责 |
| --- | --- |
| `apps/workbench` | Junction 界面、本机节点、任务与工作环境 |
| `services/junction` | Python Context 服务；`gateway/` 管理账号、设备和中转 |
| `packages/agent-adapters` | Node Agent 启动/日志定位与 Python JSONL 归一化 |
| `packages/node-transport` | 本机和云端复用的传输原语 |
| `deploy` | 开发启动、发布打包、云端部署与节点安装 |

目录统一，运行边界不变；节点凭据、数据库、工作目录和 Agent 安装不进仓库。两份旧仓库的提交历史均保留；Switchyard 的旧导入路径只作兼容转发，不维护第二份实现。

部署不绑定某台 VPS：仓库提供通用模板，实际域名/IP、令牌、证书和数据保存在部署机器上，见[配置与敏感信息](deploy/README.md#配置与敏感信息)。

## 页面入口

左侧窄导航只有 **工作台 / Context**：工作台直接承载任务、仓库与终端，Context 是独立的共享空间，可按标题、用户名搜索，或筛选自己共享的记录。进入设备后，两者在同一个页面即时切换：终端保持连接与尺寸，卡片、搜索和滚动位置保留；先展示已有内容，再后台刷新。浏览云端 Context 时预加载工作台资源，并在设备路由确认后提前读取所选中转设备的任务、仓库和机器列表；点击工作台直接进入该设备，省去中间打开页与重复本机探测。列表以账号与设备隔离，在当前标签页保留最多 30 秒、进入后消费一次，不保存任务提示词或对话正文；失效或加载失败时正常重新读取，本机直连仍保留原有授权流程。首次没有数据时只在对应内容区加载，Context 正文与版本按需读取。

- 云端首页及 `/contexts`：直接浏览当前账号可见的共享记录，不要求节点在线。
- `/workbench`：进入上次使用的在线设备；没有记录时优先本机，再选择可用设备。本机走回环地址，其他设备走中转。
- 顶部设备下拉：切换设备；“设备接入与配置”打开管理弹窗。`/devices` 兼容旧链接，打开同一弹窗，不再是工作台页面。本机直连时，账号管理在新的云端标签页中打开，保留当前任务连接。
- 接续：打开 Context 后统一预览对话、环境和记录信息，底部“继续此任务”保持不变。点击后在同一弹窗选择 Agent；从云端共享空间进入时先选择执行设备。返回预览会保留已填配置，工作目录自动准备，仅浏览或切换页签不会启动任务。

返回页面时可复用按账号隔离、15 分钟有效的卡片摘要，点开仍读取授权后的固定版本；对话与环境详情不写入浏览器缓存。云端浏览走只读 `/hub/context/contexts…`，设备内浏览走 `/api/junction/contexts…`，权限均由服务端检查。

## 任务工作区

升级节点后新建的 Codex、Claude Code 任务使用统一会话界面：输入、滚动、框选、复制和菜单导航都由浏览器处理，消息、图片、执行和确认异步发送到任务所属设备。Codex 启动时记录确切的 App Server 地址和 thread ID，网页与原终端共用该会话。已运行的旧任务保持原入口，停止后恢复时可接入；旧版 CLI 或不支持分页的历史继续使用原终端。原始 JSONL 不被重写；历史按页读取，长工具输出可继续读取，未知内容类型保留详情。已验证 Codex CLI 0.157.1，以及 CLI 0.157.1 / App Server 0.172.0 的组合。

Claude Code 使用已安装的原生 CLI（验证版本 2.1.335）与固定版本 Agent SDK 0.3.335。会话由任务自己的进程持有，网页重连和节点升级不会重启正在运行的 Agent；新任务自动进入统一界面，已有 Claude 终端任务保持原入口，停止后恢复才按确切 session ID 接入。原生权限模式、用户/项目配置、工具审批继续生效，不自动放宽权限。支持流式文本、图片、提问、审批、模型选择、停止和恢复；`/compact` 按原生能力显示，Claude 的 `/btw` 和 `/review` 尚未接入，菜单不会显示为可用。Claude 用量标明“本次运行累计”，不把恢复前未知的用量算作零。

工作台、旧阅读视图与共享 Context 预览使用同一内容组件，类型从 `junction.context/1` schema 生成。各 Agent 只在适配包内映射原生事件和 JSONL；公开摘要、工具、附件及未知内容保留类型与来源，没有公开正文的思考不展示空卡片。运行能力和权限独立于 Context，读取共享记录不能触发执行。详见[统一接入说明](docs/agent-context-unification.md)。

在同一输入框输入 `/` 可按 Agent 能力选择 `/model`、`/status`、`/btw`、`/compact`、`/review`、`/stop`、`/help`，不再额外显示命令与模型工具栏。输入区只有输入框和一个操作按钮：有草稿时发送，执行中且草稿为空时停止；空白回车不会停止执行。模型目录来自当前 Agent；模型与推理强度选择用于下一轮，正在执行时提交的消息使用原生追加输入（Codex steer / Claude 队列），不偷偷重启或切换当前执行。`/status` 分区显示会话与模型、上下文占用、最近一次和累计 Token 用量，原始数据折叠保留。上下文比例按最近一次用量估算，尚未收到的统计显示为未知，不当作零。审批、提问和简单 MCP 表单直接在会话内处理。未接入的指令或参数明确提示，不会误发给模型；复杂原生交互会标注尚未适配。断线只查询操作回执，不自动重放；未确认消息可恢复草稿。浏览器草稿、阅读位置保留在内存中，模型选择只保存于所属节点的任务目录。

Codex 的 `/btw 问题` 开启临时旁支，继承主对话上下文并独立回答，主任务继续运行。旁支中的发送、停止、模型选择、审批和图片均绑定旁支；点击“主对话”返回，草稿和阅读位置分别保留，再次输入 `/btw` 可回到当前旁支。旁支只在当前节点会话生命周期内保留，不改写主对话的原始记录。

会话和阅读视图只在停留于底部时跟随新输出，向上滚动或滑动立即停止跟随。发送新消息、主动滚到底部或点击 `↓` 恢复跟随；编辑草稿、键盘缩放、切换页面和延迟回执不会把正在阅读历史的用户拉到底部。虚拟列表在同一帧测量新挂载行、更新占位并保持可见消息的位置，静态浏览历史也不因高度估算反复跳动。工具与思考卡片共用固定的单行标题栏，标题和命令预览超长时显示省略号，状态保留独立位置；展开内容在同一个限高区域内滚动，流式更新保留内部阅读位置。未提供可显示正文的思考事件保留在会话模型中，不渲染空卡片；之后收到正文仍会正常展示。

Pi、Kimi、普通 shell、旧节点、旧 CLI 和 SSH 聚合视图保留原始终端。实时与阅读模式共用底部的本地输入框：打字、删除、光标移动和中文输入都在浏览器完成，提交后才异步发送整段文本。桌面 Enter 发送、Shift+Enter 换行；等待期间可以继续编辑下一条草稿。其 `/model` 仍由远端程序处理，空输入框的方向键、Enter 和快捷键行可以操作原始菜单。终端实例和已有画面在任务切换时保留，网络返回不会抢走输入框焦点。提交后的回显和选择生效仍有网络延迟；直接点击 xterm 输入也仍走原始按键链路。

有 tmux 历史缓存时，实时终端的滚轮和手机纵向滑动由浏览器处理；鼠标框选、复制始终在本地完成，手机可长按后拖选。浏览缓存历史或选择文字时，画面保持稳定，新输出继续在后台接收。滚到底部、点击 `↓` 或发送命令即可回到实时画面。内容来自真实终端单元格和 tmux 历史，保留终端样式与软换行，不从 JSONL 拼接。较早的缓存内容滚到顶部时异步补载。部分全屏程序（包括当前 Codex）自行管理历史，tmux 历史为空；这时保留原程序的异步滚动，不会一直等待不存在的历史。遇到无法安全重放的终端属性时，从 tmux 重新读取真实纯文本单元格。

在底部输入框粘贴图片，会立即显示可移除的缩略图，后台上传到当前任务所属设备。上传不会向终端输入任何内容；点击发送后，图片引用与文字一次提交。切换任务保留各自的图片草稿，上传失败可点击缩略图重试；最多 8 张、合计 25 MB。直接在原始终端粘贴仍保留原来的即时贴图行为。

手机使用同一本地输入框与快捷键行，适配软键盘和中文输入；发送及快捷键立即反馈，菜单继续显示原始 TUI。Enter 换行，Ctrl/Cmd+Enter 发送；空输入框的发送快捷键或按键行的 ↵ 可以确认远端菜单。Tab 将草稿交给终端补全。快捷键等待期间保持轻量标记；本地反馈不代表远端已经执行。

移动端的工作台、Context 和设备选择合并为一条顶栏，下面直接展示仓库与任务，不再保留独立的“任务”工具栏或空 Shell 分组。仓库右侧「＋」创建该仓库的任务；右上角「⋯」收纳添加仓库、独立任务、主题、语言和「重新加载页面」，主屏幕 Web App 也可直接刷新。任务页保留单个返回图标。工具条目采用更紧凑的间距与轻边框，展开和收起保留点击标题的位置，手动展开暂停底部跟随。键盘仍由系统管理；首次触摸输入框使用原生防滚动聚焦，页面按原生可视视口逐帧更新，合并重复事件、限制残余偏移，并在同一帧维持阅读位置，不添加键盘模拟动画。

Codex 的模型和推理强度菜单，在选项完整可见且格式可识别时，方向键会立即移动本地高亮；桌面键盘和手机快捷键共用这一反馈。浏览器从真实终端画面读取选项，复用相同终端渲染器临时显示选择位置，按键仍原样、按顺序发送。远端回显追上后移除临时画面；菜单变更、断线、失败或超时会丢弃预测。未知格式、列表被裁切或其他 Agent 的菜单继续使用原始终端。高亮只表示当前指向，不代表选择已生效。

“阅读”是可选的日志视图，每个任务在当前页面内保留草稿、阅读位置和视图选择；长对话只渲染视口附近的内容，隐藏后停止刷新。桌面阅读模式使用本地输入框，Enter 发送、Shift+Enter 换行。断线保留本地草稿，查询未确认提交的回执，不自动重放；失败或状态不明的提交可以恢复为草稿。实时终端连接未就绪时会明确提示按键未发送。回执只表示已送达终端，不代表 Agent 已处理或执行完成。旧节点继续兼容原始终端；草稿补全与送达确认需要升级节点。

新建任务默认自动分配目录，只需选择 Agent 并描述任务。选择仓库时自动创建独立 Worktree；也可以选择“指定已有目录”。从共享 Context 接续时，无需选择工作位置：执行设备自动匹配对应仓库，缺少时添加仓库并拉取代码，再从记录的提交创建新分支和 Worktree；同一仓库有多个登记时复用最早就绪的一项。仓库访问使用本机已有的 Git 认证，不会沿用来源设备的绝对路径或凭据。没有仓库地址的 Context 自动分配独立任务目录；来源包含代码信息却缺少地址时明确提示代码尚未恢复。

接续过程展示读取 Context、准备仓库、拉取代码、创建工作区、启动 Agent 的实际阶段。主仓库或固定提交无法准备时，改为普通 Agent 任务并保留历史，不会冒充恢复成功或改用主分支；修复网络或权限后重试会复用已添加的仓库。历史中只记录了分支时使用该分支的当前版本，并在启动前注明；未提交修改仍不随 Context 传输。

新工作区放在可见的 `~/Junction/workspaces/<节点标识>/`，与 `.switchyard` 中的凭据、数据库和安装包分开。节点标识用于隔离同一台电脑上的不同节点实例：

```text
~/Junction/workspaces/<节点标识>/
  tasks/<任务 ID>/                       普通 Agent 任务
  repos/<仓库 ID>-<仓库名>/<任务 ID>/      仓库任务的 Worktree
```

普通任务和 Context 接续均可添加 Ref，选择当前执行设备的仓库、分支与别名。仓库任务的参考快照位于 Worktree 内的 `.tdsp/refs/<别名>/`；目录任务的参考快照与清单放在节点 `tasks/<任务 ID>/.tdsp/`，Agent 通过绝对路径读取，因此多个任务使用同一已有目录时互不覆盖。Ref 固定到选定分支的提交，默认只读，运行中仍可追加。

仓库与 Context 提交均使用 blobless fetch 保留完整提交历史，创建 Worktree 时批量下载当前版本文件；已有 Context 提交直接复用。Context 历史分页使用接口允许的批量大小，长消息限流并发读取，保留原顺序与完整性检查。

普通仓库任务提交后立即显示任务编号，工作区在执行设备上后台准备；刷新页面后仍可查看准备阶段或停止创建。同一仓库的工作区准备依次使用共享缓存，避免并发重复下载。分支更新限时 90 秒，首次工作区文件下载单独限时 10 分钟；大文件仓库首次需要下载完整的当前版本，后续任务复用已完成的缓存。

创建任务和添加 Ref 前，分支列表由所选设备实时读取，Git 查询最多等待 30 秒。连接失败时保留表单、显示错误详情并提供“重新获取分支”；成功前不会以默认分支代替查询结果。网络与仓库配置的排查方法见[分支连接故障](deploy/README.md#分支连接故障)。

旧任务保持原路径；恢复任务使用已记录目录。普通任务的目录在归档或删除任务记录后保留，仓库任务沿用原有的显式 Worktree 清理流程。节点升级不移动工作区。

需要自定义位置时，可在节点私有 `node.json` 设置 `workspace_root` 并重启节点，或为独立运行的服务设置 `JUNCTION_WORKSPACE_ROOT`。仅影响新任务。`npm run dev` 的工作区仍放在隔离的 `.local/dev/` 中。

工作区是执行环境，Context 是可共享资产：共享上传会话快照和环境描述，不上传工作目录；同一任务继续共享归入同一 Context，内容变化时生成新版本。从 Context 接续会创建独立任务，固定来源 Context 与版本；再次共享记录 `derived_from`，不会覆盖原 Context。任务清单和交接来源保存在节点的 `tasks/<任务 ID>/`；接续用的固定版本历史副本放在任务控制目录的 `.tdsp/context/`，与 Agent 自己生成的会话分开。

共享前检查未提交文件和提交的远端可获取性，有问题才提醒返回处理或仍然共享；不会自动提交、推送或转移工作区文件。共享同时记录 Ref 的地址、别名、分支和固定提交；接续逐个准备只读参考目录，失败项不阻止其他 Ref 或 Agent 启动。旧 Context 没有清单时标为未记录。

接续完成后显示需要手动关闭的启动与环境报告，列出已就绪、缺失、有差异和待核对项；任务标题旁的小图标可再次打开。报告存于节点 `tasks/<任务 ID>/continuation.json` 和数据库，Agent 读取任务控制目录下的 `.tdsp/context/preparation.json`。仓库任务的控制目录就是独立 Worktree；目录任务使用节点 `tasks/<任务 ID>/`，不会向共用工作目录写同一份交接文件。

节点 CLI 与 Web 共用接续流程（使用当前节点的数据与连接配置）：

```sh
tdsp context check <task-id> --json
tdsp context continue <context-id> --revision <revision-id> --agent codex --json
tdsp context report <task-id> --json
```

## 常用命令

```sh
npm run typecheck
npm run test:targeted
npm run test:context
npm run test:interaction
npm run test:terminal-browsing
npm run test:terminal-regressions
npm run test:agent-view
npm run test:mobile-experience
npm run test:mobile-header
npm run test:workbench-preload
npm run test:mobile-keyboard
npm run test:disclosure-stability
npm run test:history-stability
npm run test:auto-history
npm run test:agent-presentation
npm run test:side-conversation
npm run test:adapter-contract
npm run test:claude-view
npm run test:claude-native
npm run build
```

视觉层集中在 [`apps/workbench/web/design`](apps/workbench/web/design/README.md)：工作台、Context 和设备管理沿用原有深褐／暖纸主题，保留原有布局与控件尺寸，共用 36 个矢量图标及 Logo 母版。`npm run design:preview` 打开保留顶部设备切换、使用示例数据的真实界面，`/design/gallery.html` 可查看完整图标和控件样本；`npm run test:design` 检查明暗主题、手机布局、主题同步与减少动态效果，并保存截图。

构建产生 `dist/node.tar.gz`、`dist/junction.tar.gz`、SHA-256 和共同的源提交号。分别用于节点/云端网关与 Context 服务，无需把 Python 服务安装到每个节点。

`test:interaction`、`test:terminal-browsing`、`test:terminal-regressions`、`test:agent-view`、`test:mobile-experience`、`test:history-stability`、`test:agent-presentation` 和 `test:side-conversation` 使用临时 Chrome 配置、模拟任务与内存数据，不启动 Agent 或 tmux。移动端体验检查覆盖触摸滚动、持续输出、键盘缩放、发送后跟随和不同屏宽的卡片布局。历史稳定性检查在没有新输出时，用 PC 滚轮和移动端触摸跨越未测量的历史行，逐帧检查文字不反向跳动。展示检查覆盖空思考事件、延迟摘要、发送/停止按钮和结构化状态面板。需要 Chrome，可通过 `CHROME_BIN` 指定路径；`INTERACTION_LATENCY_MS=1500` 可模拟更高延迟。截图保存在 Git 忽略的 `.local/interaction-check/`。`npm run test:side-native` 另用隔离的 `CODEX_HOME`、专属 Codex 服务和回环模拟模型验证真实旁支协议，不请求外部模型，不触碰用户已有服务；可通过 `CODEX_BINARY` / `CODEX_SERVER_BINARY` 指定待验证版本。

`test:claude-view` 使用合成 Claude 内容检查统一界面、提问、共享内容组件及手机/PC 布局。`test:claude-native` 使用独立 HOME、临时会话和回环模拟模型运行真实 Claude CLI，验证流式输出、图片、模型选择、审批、重连去重、中断及原生历史恢复；不读取用户私有日志，不访问外部模型。截图属于浏览器尺寸/触摸模拟，并非实体手机测试。

`test:mobile-header` 检查 320/390/760/1440px 的顶栏、设备名截断、导航状态、重新加载和桌面恢复。`test:workbench-preload` 检查移动端与桌面从 Context 进入工作台时复用列表、本机检测和直接设备导航。`test:disclosure-stability` 检查明暗主题、320/390/1440px 下的工具展开、末尾收起、回到最新和输出内部滚动。`test:mobile-keyboard` 使用原生触摸聚焦并注入可视视口事件序列，验证键盘收起时高度与偏移不同步不会越界，消息不会延迟一帧追赶，阅读锚点与浏览器缩放保持稳定；不等同于实体 iPhone 的键盘动画验证。

- [部署与升级](deploy/README.md)
- [架构与依赖方向](docs/architecture.md)
- [Agent 接入](packages/agent-adapters/README.md)
- [云端、本机工作台与设备接入](apps/workbench/docs/cloud-workspace.md)
- [Context 协议](services/junction/docs/protocol-v1.md)
- [原 Switchyard 使用说明](apps/workbench/README.md)
