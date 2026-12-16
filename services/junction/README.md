# Gateway 与旧归档维护

`gateway/` 是当前产品的云端入口，仅负责账号、设备接入、版本信息和认证中转。工作台使用说明见[项目 README](../../README.md)，部署见[发布说明](../../deploy/README.md)。

其余 Python 代码用于已有 Context 归档的离线核对、备份、导入导出和格式兼容。它不参与注册、任务创建、输入或本机会话互读；正常 setup/dev 不安装或启动它。旧云端调度、A2A、节点接续客户端和对应产品文档已删除。

## 保留内容

| 路径 | 用途 |
| --- | --- |
| `schemas/` | 共享内容契约；仍用于生成当前 Node / 浏览器类型 |
| `src/junction`、`tests` | 旧归档库及维护接口、数据兼容测试 |
| `docs/adapter-contract.md` | 原生 JSONL 解析与来源契约 |
| `docs/protocol-v1.md` | 旧归档格式与接口说明，仅维护时使用 |
| `docs/deployment.md` | 已有归档的备份与恢复 |

原件和数据库保存在原有私有数据目录，代码清理不会迁移或删除用户资料。确需维护旧归档时，在根目录运行 `npm run setup:legacy-context`。不要把旧服务重新接入 Gateway 或普通任务流程。
