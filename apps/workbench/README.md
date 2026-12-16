# Junction 工作台与节点

使用和开发入口见[项目 README](../../README.md)。本目录包含网页、本机任务服务、设备安装和 SSH 节点适配；云端 Gateway 位于 `services/junction/gateway`。

## 目录

| 路径 | 职责 |
| --- | --- |
| `server/task`、`server/repo` | 本机面板、任务生命周期、工作目录和仓库 |
| `server/session`、`server/mcp` | 原生会话、输入回执、同面板读取工具 |
| `server/http` | 节点 HTTP / WebSocket 接口 |
| `server/cloud` | 设备接入、版本管理、云端模块的旧路径兼容入口 |
| `web` | 工作台、设备管理与浏览器交互 |
| `scripts/interaction-check` | 隔离浏览器与模拟任务验证 |

Agent 实现统一放在 `packages/agent-adapters`，不能依赖应用数据库。任务状态、会话和文件由所选节点持有。

## 开发与验证

在仓库根目录运行 `npm run setup`、`npm run dev`。开发数据限定在 `.local/dev`。
修改后运行定向测试和 `npm run typecheck`；不要在使用中的工作站运行完整历史测试集。
部署使用 `npm run build` 的完整发布包，不能只复制本目录。

- [云端入口与设备接入](docs/cloud-workspace.md)
- [Agent 适配器](../../packages/agent-adapters/README.md)
- [本机会话读取](../../docs/agent-context-sharing.md)
- [发布与迁移](../../docs/node-authority.md)
