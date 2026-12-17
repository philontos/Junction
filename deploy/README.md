# 构建与部署

在仓库根目录执行 `npm run setup`，完成相关模块的局部检查后执行 `npm run build`。正式部署使用干净提交；`dist/release.json` 记录源提交、工作区是否有修改及两个归档的 SHA-256。打包只收录 Git 已跟踪的文件，新源码需要先加入 Git。构建会将浏览器入口及依赖合并为带内容哈希的 ES 模块，并生成 `web/cloud/workbench-assets.json`；页面使用对应哈希地址，预加载与正式进入共用缓存。源码开发仍使用未打包模块。只有这些公开的哈希资源可长期缓存，账号接口和页面 HTML 保持 `no-store`。

普通 Agent 对话不加载或创建 xterm；仅打开 Shell / 兼容终端时按需加载。移动端进入后台后暂停列表轮询与对话连接，保留当前阅读界面及内存草稿，回到前台向节点核对历史和回执，不自动重放输入。`npm run test:mobile-lifecycle` 使用模拟节点验证恢复与重新加载，不代表 iOS 真机的系统回收测试。HTTPS 代理模板只对公开界面资源启用 gzip；升级现有 Nginx 配置时保留备份，执行 `nginx -t` 后 reload，不改账号接口或中转路径。

| 产物 | 运行位置 | 内容 |
| --- | --- | --- |
| `node.tar.gz` | 用户设备、云端网关 | 工作台、节点、网关、Node 适配器和锁定依赖 |
| `junction.tar.gz` | 旧归档维护环境（可选） | 历史 Context 服务、Python 适配器和锁定依赖 |

节点包在解压目录执行 `npm ci`，保留 `server` 兼容链接供已有安装器和 systemd 使用。工作台依赖同一发布包中的适配器和传输模块，不能仅复制 `apps/workbench`。用户在云端网页生成安装命令，由 [node/install.sh](node/install.sh) 安装本机节点；已有设备继续使用原数据与凭据。

一键升级由设备当前版本的安装器启动。发布包的 `postinstall` 保留根目录 SQLite 模块入口，供旧安装器完成组件验证；依赖变为工作区内安装时，这一入口仍须可用。升级专项测试同时覆盖旧安装器的根目录导入方式。

只有维护旧归档时才安装 Context 包；普通部署跳过以下 Python 步骤：

```sh
python3.12 -m venv .venv
.venv/bin/pip install -c requirements.lock ./agent-adapters .
.venv/bin/pip check
```

云端运行网关（默认 `127.0.0.1:8780`），由 HTTPS 代理提供公网入口。旧 Context 服务不再参与正常运行。Agent 仍在用户所选设备执行，当前电脑和远程设备均通过网关进入同一工作台。浏览器直连回环地址的旧适配默认关闭；代码、协议和测试保留，显式恢复及升级顺序见[本机直连兼容说明](../apps/workbench/docs/cloud-workspace.md#本机直连已封存)。

首次部署按[云端网关指南](../apps/workbench/docs/cloud-workspace.md#服务部署)配置账号、HTTPS、节点下载入口和备份。旧归档维护另见 [Context 部署指南](../services/junction/docs/deployment.md)。服务指南中的相对路径均指**对应发布包的解压目录**。

现有安装沿用 `/srv/switchyard-cloud`、`/srv/junction` 和 systemd 服务名。这些是模板的目录约定，不依赖特定 IP 或云厂商；更换目录时同步调整服务配置。升级时创建新发布目录 → 安装与检查 → 备份数据 → 原子切换 `current` → 重启对应服务。保留旧版本和安装包用于回滚；仓库合并不要求迁移数据库或重绑设备。

正常工作台只需 Gateway 和所选节点。旧 Context 包保留给历史归档维护，
不再是注册、登录、创建任务、输入或读取的依赖。下文关于 Python 服务的
安装步骤只适用于显式维护旧档案。迁移与回退要求见
[本机权威迁移](../docs/node-authority.md)。

## 正式发布与节点升级

标准链路是：开发并验证 → 合并、推送 `main` → 发布云端 Web 与安装包 → 各设备从云端下载安装、验证。源码开发继续使用 `npm run dev` 的隔离目录；正式节点不从开发工作区直接复制安装。

在干净且与 `origin/main` 相同的提交上执行：

```sh
npm run release:cloud -- junction-vps /srv/switchyard-cloud
```

`junction-vps` 是操作者自己的 SSH 主机名或别名。命令获取最新主分支，执行类型检查和升级专项测试，再构建两个发布包。源提交或工作区不符合要求会终止。仅需要生成正式包时执行 `npm run release`；普通 `npm run build` 允许开发构建，但未提交的构建不能进入正式发布。

云端须已有网关服务、`current` 链接和私有配置，SSH 用户须能管理对应目录及 systemd 服务。发布器先校验两个归档、备份网关数据库及旧下载指针，在新的独立目录安装依赖、验证组件；切换 `current` 后核对健康检查返回的源提交，成功才公开同一节点归档。`downloads/release.json` 最后原子更新，已发布的 `bundles/<SHA-256>.tar.gz` 保持不变。启动或发布失败会恢复原 Web 和下载指针，保留备份及旧版本。Context 包仅作为兼容归档产物生成并上传，不启动或升级旧 Context 服务。

远端默认使用 `node`（需 Node.js 22/24）、同目录的 npm、`switchyard-cloud` 服务和 `http://127.0.0.1:8780/healthz`；自定义远端 Node 路径可设置本地 `JUNCTION_REMOTE_NODE`。直接在服务器运行 `node cloud-release.mjs ARTIFACTS CLOUD_ROOT` 时，可设置 `JUNCTION_GATEWAY_SERVICE`、`JUNCTION_GATEWAY_HEALTH` 和 `SWITCHYARD_CLOUD_DATA`。发布锁位于云端根目录的 `release.lock`；进程异常退出后先确认没有发布在运行，再处理遗留锁。

网页「设备接入与配置」会显示云端最新提交和每台节点版本。点击「终端升级」生成命令，一键复制后在所选设备的终端执行；安装器完成环境检查、正式包下载校验、依赖安装、服务切换和连接验证，具体问题直接显示在终端。升级固定设备及安装包摘要，另一台设备不能使用，下载中发生新发布也不会更换目标。网页持续检测，只有目标版本实际连上云端才显示完成；旧节点在线不算升级成功。

首次安装点击「连接这台电脑」，同样复制命令并在本机执行。命令需要在十分钟内开始；过期或刷新后可点击「重新生成命令」。浏览器只保存非敏感的安装记录 ID，不保存安装码，刷新只恢复进度，不重复执行。旧页面已经发起的后台升级仍可查看进度，失败后改为终端执行；新页面不再发起后台升级。已有 `node-upgrade/1` 接口保留兼容，运行中的升级不会因网页更新被中断。

每个节点保留独立的 `releases/<摘要>-node<ABI>`。切换后台服务指向新版本后，新任务和停止后恢复的任务使用新版本；正在运行的 Agent 进程继续使用原版本。账号、设备 ID、任务、工作区和原始会话不变。新版本启动验证失败时，安装器尝试恢复旧服务配置并验证原节点。

升级后每台在线设备提供「本地版本」入口，自动读取磁盘占用及引用情况。当前节点、服务配置、回滚版本、运行中的任务或进程，以及其他版本借用的依赖均受保护；安装进行中、刚创建不足一小时或无法可靠检查时也禁止清理。用户选择未使用的旧版本并确认后，节点持有安装锁、重新核查引用再删除；只删除所选程序目录，不删除任务、工作文件、凭据或原始日志。下载缓存和云端回滚产物不由此入口清理。

「一键清理未使用版本」会先列出待清理数量和预计空间，确认后在节点后台处理本次选定的版本。每个版本删除前重新检查，出现新引用或正在安装时跳过并保留原因。网页显示处理进度、已释放空间和最终结果；关闭或刷新页面不会取消、重放清理，重新打开即可读取该节点的进度。节点进程重启会中断本轮后台工作，应重新检查剩余列表后再发起；不会自动继续删除。此入口不启用无人值守定时删除。

验证命令：`npm run test:node-upgrade` 和 `npm run test:upgrade-view`。测试使用临时目录、模拟服务与设备，覆盖失败回滚、固定安装目标、身份保留、删除保护、首装与升级引导，以及明暗主题的手机布局，不操作真实 tmux 会话。

在源码根目录构建 Context Docker 镜像：`docker build -f services/junction/Dockerfile .`。Compose 文件位于 `deploy/junction`，启动时显式指定部署机器上的环境文件。

## 分支连接故障

分支查询、拉取和工作区准备都在所选执行设备上使用该仓库的 Git 配置。浏览器能打开 GitHub、或普通终端的 `ssh -T` 成功，并不代表 Junction 的仓库镜像使用相同的连接路径。

在执行设备上，用实际镜像目录检查配置来源并复现只读查询：

```sh
git -C /path/to/mirror.git config --show-origin --get core.sshCommand
git -C /path/to/mirror.git ls-remote --symref origin HEAD 'refs/heads/*'
```

`connect to host … port 22: Operation timed out` 表示 SSH 连接尚未建立，应先检查网络路径。特别留意 `core.sshCommand` 中的 `-B`、`-b`，以及 SSH 配置里的 `BindInterface`、`BindAddress`：之前固定的网卡或地址，在网络或 VPN 切换后可能不再可达。系统 HTTP/HTTPS 代理也不会自动成为 SSH 代理。确认正确路径后，仅调整确有问题的配置；Junction 会保留已有的路由、代理和身份设置。

`Permission denied (publickey)` 则需要检查执行设备的 SSH 身份与仓库权限。处理后在原表单点击“重新获取分支”，无需重新填写任务，也无需删除或重新添加仓库。展开“错误详情”可以查看具体失败原因。

## 配置与敏感信息

仓库只保存模板和示例。部署地址通过 `SWITCHYARD_CLOUD_ORIGIN` 等配置提供；Nginx 使用 `__PUBLIC_HOST__` 占位符。代码和构建不需要某台 VPS 的 IP、SSH 账号或密码。

| 信息 | 保存位置 |
| --- | --- |
| 网关实际地址和参数 | 云主机 `/etc/switchyard-cloud/gateway.env`，权限 `0600` |
| 用户、设备、注册令牌 | 云主机私有凭据目录或令牌文件，权限 `0600` |
| 节点凭据、配置、任务数据 | 用户设备 `~/.switchyard/cloud/<服务地址哈希>/` |
| 新任务的工作文件与 Worktree | 用户设备 `~/Junction/workspaces/<节点标识>/` |
| TLS 私钥、SSH 密钥 | 系统证书目录或设备自己的密钥目录 |
| 数据库、原始 JSONL、备份 | 服务数据目录；不进入源码、安装包或公共下载目录 |

开发数据放在 `.local/`。Git 默认忽略本地环境文件、常见密钥/令牌文件和 SQLite 数据库，环境示例仍可提交。Git 忽略规则不能移除已提交的内容，也不代替检查：原始日志可能含有敏感信息，归档维护不能把它们混入发布包或公开下载目录。

节点可在私有 `node.json` 中设置 `workspace_root`（绝对路径或 `~/` 开头），重启后用于新任务；独立服务使用 `JUNCTION_WORKSPACE_ROOT`。节点元数据和凭据位置不变，已有任务按记录的路径恢复，不自动搬迁。
