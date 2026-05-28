# MySQL DB Tools

`mysql-db-tools` 是一个本地 Codex 插件，通过 MCP Server 暴露 MySQL 5.7 只读工具。它用于查看库表结构、视图定义、函数/存储过程元数据、安全执行只读 SQL，以及获取 `EXPLAIN` 执行计划。

## 功能

- 测试当前 MySQL 连接配置是否可用。
- 列出 schema、表、视图、函数和存储过程。
- 查看表字段、索引、注释和行数估算。
- 通过 `SHOW CREATE VIEW` 查看视图定义。
- 从 `information_schema` 读取函数和存储过程元数据。
- 只允许执行 `SELECT`、`SHOW`、`EXPLAIN`、`DESCRIBE`、`DESC` 这类只读语句。
- 分析视图时，会收集视图定义、字段、解析出的底层表索引，以及 MySQL 5.7 支持的 `EXPLAIN FORMAT=JSON`。

## 内置 Skill

插件内置了 `mysql-patterns` skill：

```text
skills/mysql-patterns/SKILL.md
```

这个 skill 来自 `affaan-m/ECC`：

```text
https://github.com/affaan-m/ECC/tree/main/skills/mysql-patterns
```

它不负责连接数据库，而是给 Codex 提供 MySQL/MariaDB 表设计、索引、慢查询、事务、连接池、复制和安全配置方面的分析规则。实际查库仍由本插件的 MCP tools 完成。

## 配置

数据库连接配置放在本地文件：

```text
/Users/yangweiguang/plugins/mysql-db-tools/.env
```

直接编辑这个文件即可：

```dotenv
MYSQL_HOST=10.21.122.207
MYSQL_PORT=3306
MYSQL_USER=readonly_user
MYSQL_PASSWORD=replace-with-local-secret
MYSQL_DATABASE=your_database
MYSQL_CONNECT_TIMEOUT_MS=5000
MYSQL_QUERY_TIMEOUT_MS=10000
MYSQL_MAX_ROWS=100
```

插件会优先读取 `/Users/yangweiguang/plugins/mysql-db-tools/.env`。如果进程环境里也设置了同名变量，进程环境变量会覆盖 `.env` 里的值。

建议使用专用只读 MySQL 账号。`.env` 已加入 `.gitignore`，不要把 `.env`、`.env.local`、密码或完整连接串提交到 Git 仓库。

## 构建

```bash
cd /Users/yangweiguang/plugins/mysql-db-tools/mcp-server
npm install
npm run build
npm run typecheck
```

## Codex 安装

当前插件已登记到个人 marketplace：

```text
/Users/yangweiguang/.agents/plugins/marketplace.json
```

构建完成后，从个人 marketplace 安装或重新安装：

```bash
codex plugin add mysql-db-tools@personal
```

安装后需要新开一个 Codex 线程，新的 MCP 工具才会被加载。

## 安全边界

MCP Server 会拒绝写操作和高风险语句，包括 `INSERT`、`UPDATE`、`DELETE`、`CREATE`、`ALTER`、`DROP`、`TRUNCATE`、`CALL`、事务、锁语句和多语句 SQL。服务端还会应用查询超时和最大返回行数限制，避免误跑大查询。

MySQL 5.7 不支持 `EXPLAIN ANALYZE`，所以视图性能诊断使用 `EXPLAIN` 和 `EXPLAIN FORMAT=JSON` 返回的优化器估算信息，不包含真实运行耗时。
