# Agent 接入

实现、注册与验收以[适配器说明](../../../packages/agent-adapters/README.md)为准。工作台通过 `/api/tasks/options` 获取 Agent 列表，不另建提供者目录；SSH 节点通过 `tdsp list --json` 暴露相同能力。

Provider 的凭据、模型设置和权限由执行设备管理。新实例只创建独立原生会话；同面板互读使用[四个本机工具](../../../docs/agent-context-sharing.md)。

## Pi

在执行设备安装 `@earendil-works/pi-coding-agent`，运行 `pi` 登录并选择模型。网页模型字段可填 `provider/model`，留空使用本机默认值。

Pi 会话位于节点 `agent-sessions/pi/<task-session>/`，JSONL 由 Pi 写入；恢复只选择此任务目录中、工作目录匹配的确切文件。格式解析保留消息、工具、压缩、分支和来源，不推断隐藏状态。
