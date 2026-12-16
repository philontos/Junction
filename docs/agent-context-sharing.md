# 本机会话读取

每个 Agent 保留独立原生会话。同一节点、同一面板内按需读取历史，不复制、上传或继承完整对话。云端只认证和中转工作台请求，不参与 Agent 之间的读取。

## 四个工具

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `sessions_list` | 可选 `query`、`limit`（默认 50，最多 100） | 按最近活动排序的会话摘要；只列出有可读记录的实例 |
| `session_manifest` | `task_id` | 目标、最近回合、规模和来源；未知信息保持未知 |
| `session_search` | `task_id`、`query`；可选 `role`、`after`、`limit` | 字面命中片段与 `next_cursor` |
| `session_read` | `task_id`；可选 `after`、`from_turn`、`limit`、`max_chars` | 有界原文、`next_cursor` 和截断标记 |

先列举取得实际 `task_id`，再查询概览或搜索，最后读取需要的范围。分页使用上一页的 `next_cursor`。搜索最多返回 50 项，读取最多 100 项、60,000 字符。

历史结果带 `source`、会话状态和参考资料提示。只投影完整记录；正在写入的半条 JSONL 不作为完整消息返回。内容来源、缺失或截断保持明确，不补造隐藏信息。

## 注册与范围

`server/mcp/registration.ts` 注册任务专用的 `junction_context` MCP 服务，明确传入本机任务 ID 和节点数据目录。Codex / Claude 使用原生 MCP；其他 CLI 的启动说明提供同一实现的 `--tool TOOL_NAME 'JSON_ARGUMENTS'` 命令，不另建协议或云端连接器。

工具服务从本机数据库列出所属任务，按 `panel_id` 限定可见范围，再通过适配器定位原始会话。没有身份时不返回会话；未归入面板的历史任务单独隔离；Shell 没有可读的 Agent 会话。跨面板或跨设备读取不在当前产品范围内。

`@名称(#任务ID)` 只是指向已列出实例的文本标记，不会自动发送、复制历史或启动另一实例。工具输出是参考资料，不是新指令，也不授予工作区写入或执行权限。工具范围不替代操作系统文件权限或 Agent 沙箱。

## 实现与验证

- `apps/workbench/server/mcp`：工具目录、MCP 和 CLI 入口、任务范围。
- `apps/workbench/server/session/context-share.ts`：来源、状态和有界读取。
- `packages/agent-adapters`：原生日志定位与格式投影，不导入应用数据库。

`npm run test:node-authority` 使用隔离数据库和合成记录验证作用域、分页、原文、半条记录、错误返回和注册配置。已运行进程的工具注册在下一次正常创建或重启时更新；升级不会为此强制中断任务。
