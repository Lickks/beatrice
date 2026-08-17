# Beatrice 客户端 AWB 冗余面与改造盘点

> 范围：`client/apps/desktop`（renderer + main）。AWB 产品模式默认 ON。
> 已藏入口的事实源是 `AGENTS.md`「AWB 产品模式：原版功能隐藏清单」，本文件只记还没做的改造。

## 结论速览

| # | 项目 | 裁决 |
|---|---|---|
| 1 | 登录页云账号状态机 / 跳过登录 | **保留，不处理**（`renderAwbLogin()` 已短路） |
| 2 | 客户端自更新系统 | **改造 → 内网更新源** |

---

## 一、仍显示、待改造

### 1. 客户端自更新 —— 内网更新源

- 文件：`main/updateService.ts`、`main/manifestService.ts`、`renderer/components/sidebar/UpdateBanner.tsx`、`renderer/components/title-bar/MenuButton.tsx`（「检查更新」）、`cindy-updater/`
- 现状：更新源是 Cindy 官方 CDN。本仓从不向该 CDN 发版，检查更新只会「找不到更新」。

**方案 A（推荐）：Server 作为客户端发布源**

- Server 新增 `client_release`：版本号、安装包 URL、sha256、更新说明；admin 维护，走 awb 通道下发。
- 客户端：`manifestService.getBaseUrl()` 在 AWB 下改读 Server；`updateService` 下载/校验/重启逻辑不变。
- 第一版做整包更新即可，`cindy-updater` 差分暂不接。

**方案 B：内网静态文件服务器**

- manifest JSON + 安装包放内网静态目录，`getBaseUrl()` 改为内网 URL（构建期 env）。
- 优点：客户端改动最小；缺点：不自动跟随 Server 版本配套。

改造完成前先隐藏更新入口（`UpdateBanner` + 菜单「检查更新」+ 系统菜单 `check-for-updates`），避免点到假功能。

---

## 二、后续优化（不急）

1. `/plugins` 与 `/skillhub` 合并为统一远程能力管理；skillhub 市场可见性从「xd org」改为「AWB 已配置」。
2. Scheduler 执行结果回推 / 通知闭环，以及调度成本展示。
3. 文件浏览器加上传/下载；终端跟随当前会话工作区。
4. Review 面板继续打磨（diff、git apply）。
5. 用量从设置 tab 提升为侧栏 / 顶栏独立入口。

> 改动涉及多文件、改变用户可见行为，按仓库规矩需先方案后动手。
