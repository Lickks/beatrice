# Beatrice 客户端 AWB 冗余面与改造盘点

> 范围：`client/apps/desktop`（renderer + main）。AWB 产品模式默认 ON。
> 已藏入口的事实源是 `AGENTS.md`「AWB 产品模式：原版功能隐藏清单」，本文件只记还没做的改造。

## 结论速览

| # | 项目 | 裁决 |
|---|---|---|
| 1 | 登录页云账号状态机 / 跳过登录 | **保留，不处理**（`renderAwbLogin()` 已短路） |

---

## 一、后续优化（不急）

1. `/plugins` 与 `/skillhub` 合并为统一远程能力管理；skillhub 市场可见性从「xd org」改为「AWB 已配置」。
2. Scheduler 执行结果回推 / 通知闭环，以及调度成本展示。
3. 文件浏览器加上传/下载；终端跟随当前会话工作区。
4. Review 面板继续打磨（diff、git apply）。
5. 用量从设置 tab 提升为侧栏 / 顶栏独立入口。

> 改动涉及多文件、改变用户可见行为，按仓库规矩需先方案后动手。
