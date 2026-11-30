# Beatrice

**一份 Claude 订阅，多人共用。管理员在网页管理端统一配置订阅、开通成员账号、分配额度、查看用量。**

Beatrice 是面向团队的自托管 AI 工作台。Claude Code 在团队自己的 Linux 服务器上运行。成员用各自的 Beatrice 账号登录桌面端，在独立的工作区里用 AI 写代码、跑测试、整理文档。工作台也支持 Codex。

[部署服务端](docs/ops/部署手册-生产总览.md) · [五分钟上手](server/control-plane/docs-site/guide/quickstart.md) · [GitHub Issues](https://github.com/Lickks/beatrice/issues)

## Solo · 共享订阅，独立工作

管理员在执行节点上配置一份 Claude 订阅，同一节点上的多位成员就可以共用。Claude Code 由节点运行，订阅登录由节点统一维护。成员用自己的 Beatrice 账号登录，项目文件、会话历史和个人用量各自记录。

比如一个研发组里，三位同事分别在修接口、补测试、写迁移文档。他们可以同时使用同一个节点上的 Claude 订阅，在各自的项目里工作。测试同事也可以上传日志，让 AI 整理复测清单。离开电脑前已经发出的服务器端任务可以继续跑，回来再看结果。

## 管理端 · 管账号、订阅和用量

| 管什么 | 管理员可以做什么 |
| --- | --- |
| **成员** | 开通或停用账号，将成员分配到执行节点。 |
| **订阅和模型** | 在节点上完成订阅授权、查看剩余额度，并管理可用模型。需要更多额度时，一个节点也能配置多份订阅。 |
| **个人额度和用量** | 给不同成员配置 Beatrice 额度，按人查看用量。成员共用订阅的总额度，个人额度由团队在 Beatrice 里管理。 |

## Team · 数字员工有自己的工位

Team 的任务协作参考 [Multica](https://multica.ai/docs/zh)。你可以把任务指派给数字员工或小队，在任务里跟进并验收。

每个数字员工以独立的 Linux 用户身份在服务器上运行，有自己的工位和获准访问的项目。例如，研发员工在自己的工位修复问题、提交 PR，测试员工在另一个工位复测，两者把结果写回同一张任务卡。员工所有者和团队管理员可以进入获准访问的工位目录查看文件或打开终端。[Team 使用指南](server/control-plane/docs-site/team/overview.md)

## 开始使用

1. 按[部署手册](docs/ops/部署手册-生产总览.md)搭建 Beatrice Server，在管理端添加执行节点、配置订阅并为成员开户。
2. 成员用服务器地址和自己的账号登录桌面端，在 Solo 里新建项目、上传本机文件夹或接入 SSH 目录。
3. 选择 Claude Code 或 Codex，发出第一个任务。[Solo 上手指南](server/control-plane/docs-site/guide/quickstart.md)

桌面客户端基于 [Cindy](https://github.com/makecindy/cindy)。欢迎通过 [GitHub Issues](https://github.com/Lickks/beatrice/issues) 反馈问题，或 fork 后提交 Pull Request。
