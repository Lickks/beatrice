# Beatrice 生产离线交付

生产正式交付包含离线应用镜像、数据库 SQL 和文档。运维操作以 [`../../docs/guides/部署手册-生产上线.md`](../../docs/guides/部署手册-生产上线.md) 为准。

发布包内容：

```text
beatrice-release-0.1.0/
├── images/
│   ├── beatrice-control-plane-0.1.0.tar
│   └── beatrice-execution-node-0.1.0.tar
├── sql/
│   ├── init-databases.sql
│   ├── init-schema-control.sql
│   ├── init-schema-node.sql
│   ├── alter-control-v2-to-v3.sql
│   ├── alter-control-1.0.0-to-1.1.0.sql
│   ├── alter-node-0.3.0-to-1.0.0.sql
│   └── alter-node-1.0.0-to-1.1.0.sql
├── docs/
│   └── 部署手册-生产上线.md
├── manifest.json
├── SHA256SUMS
└── VERSION
```

发布包不提供 MySQL 镜像、安装脚本、导入脚本、预检脚本、备份恢复脚本、回滚脚本、Compose 模板或 Nginx 模板，也不带开发用的 [`../../docs/release/发版记录.md`](../../docs/release/发版记录.md)。现场 MySQL、Nginx、容器编排、备份恢复和高可用由运维按文档和现场规范处理。
