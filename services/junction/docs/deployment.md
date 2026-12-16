# 旧归档维护

当前产品的部署见[发布说明](../../../deploy/README.md)。本文件只说明旧 Python 归档库的核对、备份和恢复；它不再连接 Gateway、账号注册或工作台。旧共享页面、设备 Context 连接和接续操作均已删除。

## 校验与备份

在仓库根目录运行 `npm run setup:legacy-context` 安装维护依赖。使用具有数据读取权限的账号，将下列路径替换为已有归档目录和新的备份目录：

```sh
.venv/bin/junction check --data-dir /path/to/existing/archive
.venv/bin/junction backup /path/to/new/backup --data-dir /path/to/existing/archive
```

这些命令直接使用归档库，不需要启动 HTTP 服务。备份使用 SQLite 在线备份 API 获取一致数据库，复制该快照引用的不可变原件并校验，最后写入 `BACKUP_COMPLETE.json`。仅复制运行中的 SQLite 主文件不是完整备份。

原件、账号 ID、设备凭据哈希、版本和授权关系保留在原有私有目录。备份也含私密资料，应放在受控存储中，至少验证一次异机恢复。代码清理不删除已有资料或历史备份。

## 恢复与版本兼容

仅使用带完成标记、校验通过的备份。先将它复制到新的恢复目录，用与备份匹配的代码运行 `junction check`；保留原目录和唯一备份，确认数据库、外键、原件校验值与记录计数完整后再使用恢复副本。

数据库迁移可能增加 schema 版本，不能假定旧程序能读取升级后的目录。恢复旧备份也会恢复当时的凭据与授权记录，需要核对后来撤销的权限。归档恢复不会恢复工作台任务状态，也不得重新启用旧云端协作队列；任务以所选节点为准。

`deploy/junction/` 中的历史服务模板随兼容归档包保留，供维护已有安装使用。正常 setup/dev 和云端发布不安装、不启动此服务。不要把旧 `/v1` 接口重新接入 Gateway。
