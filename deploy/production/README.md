# Beatrice 生产离线交付

生产正式交付只包含离线镜像归档和文档。运维操作以 [`../../docs/部署手册-生产上线.md`](../../docs/部署手册-生产上线.md) 为准。

发布包内容：

```text
beatrice-release-0.1.0/
├── images/
│   ├── beatrice-control-plane-0.1.0.tar
│   ├── beatrice-execution-node-0.1.0.tar
│   └── mysql-8.0.40.tar
├── docs/
│   ├── 部署手册-生产上线.md
│   ├── 运维手册-Server.md
│   └── 运维手册-Admin后台.md
├── manifest.json
├── SHA256SUMS
└── VERSION
```

发布包不提供安装脚本、导入脚本、预检脚本、建库脚本、备份恢复脚本、回滚脚本、Compose 模板或 Nginx 模板。现场部署、MySQL、Nginx、容器编排、备份恢复和高可用由运维按文档和现场规范处理。
