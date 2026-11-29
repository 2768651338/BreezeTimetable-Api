# MySQL 5.7.44 切换与端到端验证记录（2026-11-25）

## 切换结果

BreezeTimetable-Api 的运行数据库改为 Oracle MySQL Community Server 5.7.44，使用 InnoDB 和 utf8mb4。服务启动、数据库初始化和 SQLite 迁移工具都会检查数据库服务端版本及发行信息；MariaDB、Percona 和其他 MySQL 版本会被拒绝。SQLite 不再作为运行时数据库，仅保留为旧版数据的只读迁移来源。

新增 `sql/init.sql` 和 `npm run db:init`，创建缺失的数据表；初始化不会清空已有业务数据。当前默认管理员策略、改密流程和后续验证见 [默认管理员初始密码与强制改密验收记录](默认管理员初始密码与强制改密验收记录-20261126.md)。

新增 `npm run db:migrate:sqlite -- --source <SQLite 数据库绝对路径> --confirm-empty-target`。迁移工具只读检查 SQLite 完整性、外键与结构，要求 MySQL 目标库只含预期表且所有目标表为空，然后在 MySQL 事务中写入并逐条回读核对。迁移失败会回滚；SQLite 源库不会被修改或删除。

宝塔操作步骤见 [宝塔面板部署教程](宝塔面板部署教程.md)，Ubuntu 生产环境见 [生产部署教程](生产部署教程.md)。两份教程均使用 MySQL 备份和恢复，不再用 SQLite 文件备份代替数据库备份。

## 验证环境与方法

在 Windows 工作站使用 Node.js v24.16.0、npm 11.13.0 和本任务专用的 Oracle MySQL 5.7.44 服务进行验证。服务监听 `127.0.0.1:13317`，测试账号和 `breeze_e2e_*`、`breeze_migration_*`、`breeze_occupied_*`、`breeze_runtime_*` 数据库均为隔离测试资源。E2E 数据库、SQLite 迁移夹具和 npm 缓存放在 `E:\Codex\Workspace\breezetimetable-mysql5744-20261125` 任务目录中。项目原有 `data/` SQLite 数据库没有用于测试、读取、修改或迁移。

## 执行结果

- `npm run check`：通过，检查 API、初始化、迁移和 E2E 测试脚本语法。
- `npm test`：11/11 通过。覆盖健康检查和应用配置、密码登录及会话隔离、课表备份恢复与版本冲突、并发写入、跨账号隔离和课表聚合、分享创建与导入、推送绑定轮换和退出、异常请求及未配置的第三方集成、管理后台鉴权和账号操作。
- SQLite 迁移 E2E：在隔离夹具中逐表迁移用户、会话、验证码、课表、分享、推送绑定、管理员、管理会话和应用设置；验证关键字段、密码哈希、课表 JSON 与源文件校验值保持一致。目标表已有业务数据时迁移被拒绝，原目标数据保留且其他表没有写入。
- 生产启动 E2E：运行 `src/init-db.js` 并核对 MySQL 5.7.44 输出；使用 `NODE_ENV=production` 启动 API，完成管理员和预置用户登录、课表写入；停止并重启服务、移除引导密码变量后，管理员、用户和已保存课表仍可使用。

## 未验证范围与清理

没有登录或操作真实宝塔面板，没有在公网服务器安装 MySQL、配置域名/Nginx/HTTPS、执行计划任务备份恢复，也没有使用正式 Android 设备和第三方生产凭据。宝塔和 Ubuntu 文档是依据当前源码整理并校对的操作教程，不代表完成线上部署验收。

验证通过。本轮 E2E 创建的隔离数据库已由测试清理钩子删除；临时 MySQL 服务已停止，`127.0.0.1:13317` 已无监听，服务进程路径核对为本任务目录。随后已删除 `E:\Codex\Workspace\breezetimetable-mysql5744-20261125`，并复核该目录不存在。清理范围仅包括本任务隔离 MySQL 文件、SQLite 夹具、npm 缓存和临时输出，不包括 API 源码、依赖、部署文档或项目原有 SQLite 数据。
