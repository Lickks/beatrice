# Cindy 上游 B / C 档逐条结论（2026-09-30 审查）

配套：[`Cindy上游BC档全接-2026-09-30.md`](Cindy上游BC档全接-2026-09-30.md)。本文是 21 组子 agent 逐条审查、主 agent 抽查核实后的结论，接入时每条以这里的「结论 / 要点」为准；与计划「拍板结果」表冲突时以拍板表为准。标【已核实】的是主 agent 亲自对过代码的点。

结论取值：接 / 手工合 / 带前置接 / 按本仓语义重写 / 冲突需拍板（已在计划 D 表拍板）/ 剔除（命中不接表）/ 已包含 / AWB 不可达（不接）。



## 第 03 组 统一模型选择器A
| sha | 结论 | 要点 |
|---|---|---|
| 5abe4bb7f | 手工合 L | 新文件直接加；unifiedSelection.ts 已含更新版保留；ChatInput sessionEngineFilter 新门禁裸 remoteHostId → 必须改 isAwbSession（否则撤销 cca7b30cf）【已核实 diff 行 1164】；UnifiedModelPanel 用 ModelSelector 的 providers（AWB 为 providersOverride）【已核实】；剔 Pi |
| 41a126b9f | 带前置接 S | |
| 75a543758 | 带前置接 M | 确认框状态机未通读 |
| 9291e959c | 带前置接 S | |
| d974bc0cf | 带前置接 M/L | 未通读 |
| fb54a6ff7 | 带前置接 M | 剔 device-link dispatch.ts 与 deviceId 分支 |
| cfe22c1a9 | 带前置接 S | 在 696b692ce 后 |
| 696b692ce | 冲突需拍板 L | register.ts SET_MODEL 延迟生效 vs 本仓 applyRuntimeSetModelChange（register.ts:14111）；渲染层随 5abe4bb7f |
| f7215b10d | 接 S | 修 AWB 被本机默认模型覆盖 |

## 第 01 组 Codex 升级与 fork 链
- 升级硬缺口【已核实】：codex/index.ts:13134 commitRewindFiles 无条件 thread/rollback，0.156 起编辑重发/回到此处全失败 → 必须整链：8289af33b → dacc91156 → c651c3765 → 79c89d14a → f4422f816 → a8bfd9380 → 7d0ebfd05（全 B 档，自洽）
- lab 实测（2026-09-30）：节点经管理端引擎更新实际跑 0.158.0（`/data/engine-runtimes/codex/current`，优先于镜像 0.145.0），0.156.1 / 0.158.0 协议均无 thread/rollback，0.145 起就有 thread/fork → 本仓 Codex 编辑重发 / 回到此处在 lab 上已不可用，fork 链对 0.145–0.158 都成立
- Server：Dockerfile CODEX_VERSION=0.158.0 / SHA256（npm tgz 的 sha 要实算）；client/tools/codex/latest.json 同步；存量节点走 engine_update；models.py:1319 注释；60f6d5d85 已提前修 0.156 socket 路径【已核实】；62cb59ae6 unarchive 容忍在 0.156 下需实测
| sha | 结论 | 要点 |
|---|---|---|
| 8289af33b | 手工合 L | fork.ts 6 冲突为本仓 AWB/SSH 定制行邻接（5628ce08a、0010a0476） |
| dacc91156 | 带前置接 S | |
| c651c3765 | 带前置接 M | |
| 79c89d14a | 带前置接 M | 订阅断线恢复那半（chatgpt.com）AWB 无效，拆开 |
| f4422f816 | 带前置接 L | |
| a8bfd9380 | 带前置接 L | 升级必需 |
| 7d0ebfd05 | 带前置接 M | |
| aa9ed49ee | 冲突需拍板 M | 前置 875030ff9（07-28，清单外、非祖先【已核实】，432 行，上一轮范围） |
| 296e558a7 | 待复核 M | thread/resume no-rollout 降级；冲突面覆盖发送协调 10 处，需对照插话 12ef7717e；建议只摘 codex/index.ts 那块 |
| 5c9079d95 | 待复核 L | 传输层 host/client/stdioTransport 冲突，与本仓 AWB/SSH 传输定制交叉 |
| 6ca4b7d69 | 接 S | |
| f3bb6038b | 冲突需拍板 M | 与 aeca9ae96 相反；替代：只摘在飞终态 + makerChatStore 乐观排队行 |
| 53aa8aa0b | 冲突需拍板 XL | 与 awbBackedHostKeys 相反，23 冲突 |

## 第 05 组 设计系统 A
- 链：DS-1 3e3cf01c9 → 22bea95c9 → 9b2d71507 → DS-2a cb794f4ef → DS-2b c2caa869f（剔 2 个 mobile 文件；清单 571 行误判拒收）→ 7175eff64 → ede0f7739 → e9c3729a1 → 63e90722e → 701c1bf3c → 6559d2610 → 2e74488d2 → DS-7 881f07acf → 2afecd89e。不在清单的前置 6 条（DS-1、22bea95c9、9b2d71507、DS-2a、DS-2b、DS-7）
| sha | 结论 | 要点 |
|---|---|---|
| 7175eff64 | 带前置接 S | 新包零接线 |
| ede0f7739 | 带前置接 S | 0 冲突；隐藏 section 改动可跳 |
| e9c3729a1 | 带前置接 S | |
| 63e90722e | 带前置接 S | |
| 701c1bf3c | 手工合 M | LinkOpenSection 按本仓单开关重写（上游基于 D 档 f1dd63ec5）；剔 Ghost 面板 hunk、UsageHeatmap/UsageTokenBars/AgentResource |
| 6559d2610 | 手工合 L | McpServerDialog 保留本仓 stdio（53b259246/7bf45a5a1）【已核实】；confirm-dialog 保留 2769eeed7 居中可拖动【已核实】，56 处消费；剔 CustomProviderDialog |
| 2e74488d2 | 手工合 L | 色板整体替换+色值核对（本仓 f4502dbc6/72e489042 同源，实测色值几乎一致）；windowBackdrop.ts 新建桩只导出常量，不引入 adb363905 Acrylic |
| 2afecd89e | 带前置接 S | 前置 DS-7 |

## 第 08 组 会话状态机与发送
| sha | 结论 | 要点 |
|---|---|---|
| 57a266872 | 按本仓语义重写 XL / 建议不接 | leftover 状态机本仓全无；coordinator 改动区域覆盖插话 12ef7717e 的 deliverToSteerSession |
| abb822d9e | 手工合 M，需拍板 | 【已核实】claude translator.ts:893 tool_progress→status；接白名单后单次前台工具 45 分钟只有进度无新边界会被判卡死。建议本仓化：tool_progress 派生的 status 仍算存活，只剔 account_usage/传输心跳 |
| 0ce888f20 | AWB 不可达无收益 | 本仓无 sendHostTurnContinuation 旁路 |
| a183498a0 | AWB 不可达无收益 | 退役状态机 1885a93ba 仅 Pi 与 IM hook 用 |
| dfc5264b8 | 剔除 | 全是 device-link hunk |
| 4b02e56bb | 接 S | 0 冲突 |
| cda52ff0e | 剔除/另立项 | 前置 sendToSessionLock.ts 来自伙伴 f045326f1【已核实】 |
| 97799e675 | 按本仓语义重写 M | runner.ts 与例行任务 routinePermission 深度耦合，23 冲突 |
| 4df4c8898 | 建议不做 XL | register.ts 物理拆分（本仓 15491 行【已核实】），其余条目不依赖新路径 |
| 316b2828d | 按本仓语义重写/不做 | 本仓 sessions:update 更老，无消费方 |
| 769360c36 | 手工合 M | persistId 核心接；去 overflow 判据；makerChatStore 保留本仓放宽的无条件补落 |

## 第 04 组 模型选择 B
- 【已核实】AWB/SSH 忙时切模型：ChatInput.tsx:5858 isAwbSession → setPendingRemoteSwitch + sessionService.update 直接落库；makerSendTransaction.ts:676 发送前 isCodexThreadModelStale 对账重建；SET_MODEL/applyRuntimeSetModelChange 只服务本地（codex-credential-switch.ts:221 remoteHostId return false）。⇒ 696b692ce 的 register.ts 部分改判「AWB 不可达，剔除」，不需拍板
| sha | 结论 | 要点 |
|---|---|---|
| 83903a5eb | 带前置接 XL | UI 部分随 5abe4bb7f；history-recovery/rollout-sanitize 部分随 g02 链；cindy-brain 三新文件核对是否落隐藏 Ghost 面板 |
| a31eb2085 | 带前置接 L | drizzle 迁移重编号；剔 mobile |
| 57f93c9be | 带前置接 M | modelVisibilityPrefs 本仓自有设计（208 vs 837 行） |
| 91ba1de1c | 带前置接 S | |
| b9a115c9b | 剔除 | 前置 1956d16fd 伙伴【已核实】 |
| ff99bb649 | 带前置接 M | |
| 1dfe609d8 | 手工合 S | 比对本仓同名测试 |
| 54bbf3abc | 冲突需拍板 L | 上游可见性同步/profile adoption 与本仓自建 model-visibility-mirror 不同源；建议只移植「用户手动关的模型不被刷新覆盖」语义 |
| f3ca85913 | AWB 不可达 | 走 SET_MODEL |
| afef92916 | 剔除 | 多账号 7b49808fe【已核实】 |
| f7e3de5e8 | 已包含 | 仅本地死连线 |
| be74a4738 | 剔除 | 多账号 |
| 76759c3db | 带前置接 M | A 部分随 5abe4bb7f，B 部分跳过 |
| 11a380099 | 接 S | 价值有限，剔 Pi |

## 第 07 组 审批与 auto-review
- 审批裁决在桌面（claude canUseTool / codex awaitApprovalDecision），Server 只转发+30 分钟超时 decline；AWB auto-review 审阅模型走 oneShotCandidates.ts:303 requestAwbServerText 单次 Server RPC【已核实】
- 清单外前置：3758e73f5（09-08，auto-review 授权澄清，清单未列【已核实】）；routinePermission 源自 77c98f070 例行任务，但函数小可按本仓重写
| sha | 结论 | 要点 |
|---|---|---|
| b9b835a5b | 手工合 M（已拍板只摘状态机） | 本仓仍旧 forcePrompt【已核实】；session.ts 的 reviewHostPermissionAction 扩展唯一调用方是 Ghost → 不接那部分；前置 15cb9db80 |
| 15cb9db80 | 手工合 L，需拍板 | IM 群聊 owner/guest authorizationContext、rawChannelText 剥离，按桌面单用户写死 |
| bf24d6ffb | 带前置接 L | 前置 15cb9db80 + 3758e73f5；剔 Pi（b584cb4af） |
| a51ded8cc | AWB 不可达 | 候选链不走 |
| 7ed6c57b9 | 接 S | |
| bb99c5cc9 | 手工合 S | 插进本仓 PROGRESSIVE_READ_ONLY_INNER_TOOLS |
| 6988b49c1 | 带前置接 L | routinePermission 按本仓重写；native-auto-review-policy 版本锁 0.145/0.153，lab 已跑 0.158.0，静默失效 → 同批补 0.158.0 policy；剔 mobileClientPromptNote |
| a15a240bf | 带前置接 M | 剔 pi |
| 369b1d6ee | AWB 不可达 | Cindy SaaS 账号池报错 |

## 第 09 组 新功能：存储 / 窗口 / 设置搜索 / 排队编辑
- 无 drizzle 迁移（九条都不碰 drizzle/）
- 前置 f253a0999（设置导航抽组件 SettingsSidebarNav，夹带 Ghost/Skillhub 市场）只按结构重做导航抽取，478727c34 与 cae5f1796 共用
| sha | 结论 | 要点 |
|---|---|---|
| 01e0780df | 带前置接 L | DB 瘦身 VACUUM；删的是本地消息缓存，AWB 续聊不受影响但桌面历史区会空（无从 Server 回灌）；SplashScreen 与本仓 55fd891eb 1 冲突 |
| 81a38db43 | 带前置接 M，需拍板 | 「清理活跃任务历史」会清未归档的久未打开会话并置 deleted |
| 9c7ae816c | 带前置接 S | |
| 2ad8ade33 | 接 M | 归档后压缩工具结果；剔 mobile |
| 478727c34 | 手工合 M~L | 【已核实】本仓已有同名 StorageManagementCard（关于页媒体存储，8a70b98d1）→ 上游组件改名 DbStorageManagementCard，剔除删本仓挂载点的 hunk，换 i18n key |
| 143e12cd3 | 带前置接 M | 只留 Windows；dev 非打包态不可用不冲突 |
| a5ad657ac | 接 L | 关闭行为重构，Windows 语义不变；bootstrap-electron 16 冲突 |
| cae5f1796 | 带前置接 M~L | 4 个已藏 section 的 sidecar 补 isVisible；新增 4 个 Awb* section sidecar；VisionBridge/WorktreeRecycle/UsageHistory 等其他组 |
| 3a89a0c91 | 手工合 M | 剔 device-link；编辑与插话并发时序要补用例，两引擎各测 |

## 第 10 组 标签 / 标注 / 拆窗
| sha | 结论 | 要点 |
|---|---|---|
| 4e67c26f0 | 手工合 XL，需拍板 | 4 个 drizzle 迁移需重编号；bot_session_links 不存在→按 DESKTOP_VISIBLE_SESSION_SOURCES 重写；本仓无 sessionQueries.ts，tagsJson 接进 ipc/sessions.ts:2107/2140；删 callerSessionId；已拍板 D10：IM 来源会话可打标签；session_tags 工具对 AWB/SSH 照常注册（本仓 59b61f6a2 已放开 helper 全部类目，capabilities.ts:182 那句是过时说法，一并删）；标签不同步 Server |
| 47789a305 | 手工合 M | 保留本仓 74a6e891e AWB previewUrl 分支（annotationBurnIn / composerImageSrc） |
| 4d31538ce | 剔除 | beatrice-brain（上游 cindy-brain 改名）Ghost 插件 clipboard 闸，属「Ghost 插件运行时修复」不接【已核实文件在 beatrice-brain/forge.ts】 |
| 5e7efcec7 | 手工合 L | 剔 ghost-panel-window/cindy-brain/Pi；终端 tab 多窗口逻辑移植到本仓 workspace-terminal；AWB 桥不假设单窗口 |
| 3f772bece | 手工合 | 随上条 |

## 第 11 组 消息流（线性链，按序接）
- AWB 历史来自本地 SQLite（messages.ts 无 AWB 分支【已核实】），上游 historyView* 家族本仓全无【已核实】
- 链：51bed2719 → c39f993b6 → 00627ff75 → d2f9ef9f4 → (b27f99d51 剔) → df375ba48 → 786701d8b → 2e660c3be → 1a30139b0 → 96dcfad99 → 006879954 → c7e3085fc
- drizzle 本仓到 0101【已核实】；51bed2719、a31eb2085、4e67c26f0(4 个) 需统一重编号
| sha | 结论 | 要点 |
|---|---|---|
| 51bed2719 | 手工合 L | 列表预览缓存列（可空懒回填），迁移重编号；不碰排序口径 |
| c39f993b6 | 手工合 M | MessageStream 保住 3356c586c / 2d4f65f45 |
| 00627ff75 | 接 S | |
| d2f9ef9f4 | 接 M | |
| b27f99d51 | 剔除 | mobile |
| df375ba48 | 手工合 M/L | |
| 786701d8b | 手工合 M | |
| 2e660c3be | 手工合 XL | MessageStream 27 冲突；侧栏部分与 g12 协调 |
| 1a30139b0 | 手工合 M | 「远程」非 SSH |
| 96dcfad99 | 带前置接 XL | historyView* 新家族，messages:list 切新模型 |
| 006879954 | 手工合 M | 路径 features/right-sidebar/plugins/background-tasks；Codex 侧同类问题要验 |
| c7e3085fc | 带前置接 M | 剔伙伴对话展示（f045326f1） |

## 第 06 组 设计系统 B
- 清单覆盖缺口【已核实】：e1b742e7a（#4904 按钮原语定型，181 文件）、341139fe3（#4698 分段控件定型，61 文件）不在清单任何位置，内部提交也没列 → 需补审
| sha | 结论 | 要点 |
|---|---|---|
| f1955f935 | 带前置接 L | 前置 00627ff75（g11）；5 个假冲突文件只取 token 化；保留 TextLightbox 本仓 ec68d8c52 侧栏定位 |
| 5a5ad0eff | 带前置接 L | 剔 Acrylic 测试、WorkLouder；UnifiedModelPanel 依赖 5abe4bb7f；Toast action 依赖 7ac1c4da7；UsageHistorySection 与本仓 AwbUsageSection 平行 → 交 g15 |
| bc8f46a39 | 带前置接 S/M | 若 design-tokens 包随 g05 接入则 JSON 不剔 |
| 2690e24e9 | 带前置接 S | 保留 FindInPageBar IME 定制 88ba052fb |
| e588c76ba | 带前置接 M | cindy-brain→beatrice-brain 路径；剔 WorkLouder |
| 3aac3a33c | 接 M | 剔 mobile；保留 beae7124c |
| df22e6cce | 带前置接 XL | 前置 e1b742e7a（清单外）；剔 Pi/伙伴/WorkLouder |
| bd7a35dde | 带前置接 XL | 前置 341139fe3（清单外） |
| 917a5fc56 | 已包含 | 23a042a32 已 cherry-pick【已核实】 |

## 第 14 组 Claude 引擎与网关
- 本机 anthropic-compat/codex 代理对 AWB 短路【已核实 remote-claude-route.ts:85-91】；AWB 窗口已由 awb-cc.ts:462 按 Server 目录写 CLAUDE_CODE_MAX_CONTEXT_TOKENS【已核实】；cc-mgr 协议本仓已 v5【已核实】
- env-builder 簇（6130b55e7 → f7371de0d → d3fe7933c → 489eba6ea → b5034d60f）按上游顺序叠
| sha | 结论 | 要点 |
|---|---|---|
| 6130b55e7 | 手工合 S，需拍板 | 窗口部分已有；CLAUDE_AUTOCOMPACT_PCT_OVERRIDE 会与本仓 AutoCompactController 双触发 → 建议不带阈值部分 |
| f7371de0d | 接 S | 给 Claude 接上已有 resolveVerifiedContextWindow |
| d3fe7933c | 接 S | AWB 目录无带 / 的 id，当前不触发 |
| d9f422e3d / 4325b0851 / 5ab1970e5 / 5dd523e6a | AWB 不可达 | 本机代理 |
| 97c243938 | AWB 不可达 | 模型参数应改 Server models.py（另议，不在本批） |
| 489eba6ea | 手工合 M | 接本仓 Server 目录 |
| b5034d60f | 手工合 M | |
| f37e0d21b | 带前置接 L | cc-mgr 协议叠成 v6 + 重建执行节点镜像；Codex 侧同类预检需确认 |
| 8b5f49192 | AWB 不可达 | 本机 skill 软链；Server fs.py:748 独立实现 |
| 34c2bffdf | 手工合 M | sessionAgentSwitchHandler.ts:418 已用 isAwbBackedSession 豁免【已核实】 |

## 第 12 组 侧栏 / 灵动岛
| sha | 结论 | 要点 |
|---|---|---|
| 596d4f927 | 手工合 S | 排序改 MAX(userSendAt, updatedAt)；排最前 |
| 1b4f9f42b | 接 S | agent-island 无头数据面保留 |
| 70c920f86 | 手工合 XL | CCAgentSidebarUpper 52 处 AWB 分支 |
| 6b8b3a8d3 / ee09e9ae2 | 接 S | |
| 5381eb2e1 | 按本仓语义重写 M | 对话状态筛选并入本仓范围标题（848bedc3b/47c2d923b，08-13 用户定稿） |
| 0672520d7 | 冲突需拍板 XL | 清空会话的项目留在侧栏：本仓已有自有实现（f3c8a2433、aacf381e9 等，覆盖 SSH 项目）【已核实】；带 drizzle 0106 需重编号 |
| 80aaa4bb4 | AWB 不可达 | 本机进程遥测 |
| ab910c7fa | 带前置接 XL | 前置 0672520d7 的 PersistentLocalProject |
| 2fb198027 | 手工合 M-L | 聚合灯接本仓 RailNav 内联实现 |
| cd0574251 | 按本仓语义重写 M | 删共享任务 / device-link 分支 |
| 4109c63de | 按本仓语义重写 M | 删伙伴身份与 mobile |
| fb618dffc | 剔除 | 项目管理 / 移动任务工具，不接表 |

## 第 13 组 自动化
| sha | 结论 | 要点 |
|---|---|---|
| e8179c473 | 接 S | 剔 cindy-make/mobile 测试 |
| 84bfde3db | 接 S | |
| 238703128 | 接 S | |
| 07d21044f | 手工合 L | |
| ee4452b06 | 按本仓语义重写 M | 删 source!=='bot' 判断 |
| c63d86168 | 按本仓语义重写 M | 与本仓 preRunHookOutput 拼接顺序 |
| b41d90d4e | 手工合 M | 保留 SSH 脚本模式入口报错 |
| ea5f9d1b4 | 手工合 M | |
| 7a52654e0 | 手工合 L，需点名 | drizzle 重编号；与本仓 4aa4c680a 缓存叠加【已核实】；**自动化列表不再显示累计花费/预估价值** |
| 3047a83c6 | 接 S | 测试 |
| f66afa34f | 按本仓语义重写 M | 只保留桌面 countUnreadRuns |
| 5a555b3c3 | 带前置接 XL | 前置 053b000be（context 限额链）；cindy_scheduler 字面量改 beatrice_scheduler（本仓 0de43e406 改名【已核实】） |

## 第 15 组 用量 / 额度 / 计费
- 清单外：35484813b xAI 周限 chip 链（xAI 非 AWB 引擎，相关 hunk 剔除）、bed1e930e（Codex 原生窗口覆盖，g03 线）
- UsageHistorySection / settings/usage/ 不引入（本仓 AwbUsageSection 已定，目录不存在【已核实】）
| sha | 结论 | 要点 |
|---|---|---|
| 416b2b793 | 手工合 XL | usageCardModel 抽出；TodaySpendChip 16 冲突，AWB hook 全部重新穿线；是本组 7 条前置 |
| 93bc4de25 | 带前置接 S | |
| 41610a9b2 | 带前置接 S | |
| 2082d6db5 | 带前置接 L | 剔 xAI |
| 1da09fde0 | 带前置接 S | |
| 9f5f79a94 | AWB 不可达 | 本机多账号 Codex 余量 |
| ab1136973 | 带前置接 M | |
| 681240bdf | 按本仓语义重写 M | Codex 缓存写入计量硬编码 0 在 register.ts:5298/5370/5530【已核实】原地补；model-registry.json 整份同步 |
| 2128cd45e | 带前置接 XL | 前置 5abe4bb7f + bed1e930e |
| 87367262b | 带前置接 XL | 前置 5abe4bb7f + 416b2b793 |
| 0bf2f5d2d | 手工合 M | 只接错误码本地化+脱敏；本机 Codex 代理部分 AWB 不可达；剔 mobile |

## 第 17 组 电脑控制 / 浏览器 / 插件
- computer / browser MCP 在桌面主进程执行，AWB/SSH 经本机 HTTP MCP 桥回连，两引擎共用 provider
| sha | 结论 | 要点 |
|---|---|---|
| 1857e28e6 | 手工合 L | 契约地基 |
| 0d4b1a368 | 接 S | 0 冲突，过期快照作废 |
| 02ec275a8 | 手工合 S | |
| 8380fe9e6 | 带前置接 L | 剔 remote-desktop inputOwnership |
| 2a37445ad | 带前置接 S | macOS 分支是死代码 |
| c7c64e99e | 冲突需拍板 M | 【已核实 browser-managed-config.ts:75】上游改 dangerouslyAllowPrivateNetwork=true，浏览器工具可导航内网/metadata 地址；模式切换部分可接，剔 real-profile |
| 7d7703ae1 | 手工合 L | 与 c7c64e99e 同批 |
| 0e8739fc8 | 接 M，确认口径 | manifest 向前兼容（Ghost 相邻，不在 17 条枚举） |
| e13f11c49 / 3ef3ac951 | 接 S | 诊断埋点（Ghost 运行时，口径同上） |
| 618cc8d25 | 带前置接 L | 取 computer/docs 加固 + session-path-auth；剔 Pi、ghost workdir 门禁 |
| ed4bef88b | 冲突需拍板 L | skillhub 本地/市场详情耦合，市场半 AWB 不可达；建议不接 |
| 750ee60e6 | 剔除 | 前置链缺（a40685007 等），与 ed4bef88b 耦合 |
| c9fadf524 | 接 S | 只摘 maker-shared payloadSummary/messageRender |

## 第 20 组 清单外：引擎登录 / 打包 / 更新器
| sha | 结论 | 要点 |
|---|---|---|
| 7400091af / 425613b4e | AWB 不可达 | 本机 Claude 登录改走 CLI；AWB 认证在 Server，ProvidersSection 不渲染 |
| b43ee771a / 635977dd9 | 接 S-M | 本机 codex 下载改 codex-package 格式；AWB 不装本机二进制，打包只带 ripgrep |
| f68ea95a5 | 冲突需拍板 L | updateService 14 冲突，撞本仓 c39678e4b「Beatrice Server 内网更新源、禁止跨源降级」【已核实 sha】 |
| 8db3add69 | 随 f68ea95a5 | 单独接会关掉本仓启动更新检查 → 不单独接 |
| 553816b98 | 手工合 M | 安装前预检目录权限，插进本仓 NSIS 配置 |
| e6272f79a | AWB 不可达 | 本机二进制启动升级 |
| 6ff2b8908 | 接 S-M | 安装包嵌入源码 commit |
| 875030ff9 | 已包含 | 更正 g01：aa9ed49ee 的真正前置是 c1c7bdb16（外部可写目录，把 readonlyReferencesConfig 改成函数），见 git log -S |
| 3758e73f5 | 带前置接 M-L | 依赖 AUTO_REVIEW_SOURCE_CONTENT 派发管线（与 abb822d9e coordinator 部分同一缺口） |

## 第 16 组 媒体 / 辅助模型
- 清单外子系统：2ff903d7e / 75d779bab「模型目录驱动媒体调用链」（invocationService 等，08-13/08-19，上一轮范围）；625a7d714 插件持久 Library（= 「不接」表里的作品库）
| sha | 结论 | 要点 |
|---|---|---|
| a1f677a49 | 带前置接 M | 只移植零依赖 imageParameters.ts，剔 invocationService/configureProviderMediaRuntime |
| 60bee530e | 按本仓语义重写 S | 本仓 generatedMedia.ts:181、mediaRequestLog.ts:15 同类 data URL 正则【已核实】，换成无正则解析；大图是否真触发需实测 |
| 086bc292e | 带前置接 | 挂 invocationService（清单外子系统）→ 建议随子系统决定 |
| 87994cd4a | 部分接 M | 只接 session.ts runHostInteraction 抽取（保留本仓 armTurnStallWatchdog）与 ssrf-runtime 取消级联；主体挂 invocationService |
| b8ab1d51c | AWB 不可达 | 读本机 codex-home/auth.json |
| b0666ad5a | 带前置接 L | 只接 model-registry.json 数据；UI 部分依赖缺失模块 |
| 6ee28d50c / b032d35e6 | 剔除 | 依赖 625a7d714 作品库（不接表）【已核实】 |
| 1e5c14124 | AWB 不可达 | 短路在 oneShotCandidates.ts:303 之前 |
| 25d08fcd6 | 接 S | 本仓现存同一 bug，复用 matchesDeterministicUsageExhaustionText |

## 第 18 组 Windows 更新器 / 登录 / 杂项
- 更正子 agent：f68ea95a5 是上游 upstream/main 的合并（MagicLizi，修 0f65d9823 引入的 Windows 提权回归 1346/87），不是本仓并行分支【已核实】→ 0f65d9823 与 f68ea95a5 必须一起看
| sha | 结论 | 要点 |
|---|---|---|
| 0c1dd69f8 | 接 M | git ENOTCONN |
| 36d25a464 | 手工合 M | 更新器内置 VC++ 运行库；updateService 与 c39678e4b 4 冲突 |
| 0f65d9823 (+f68ea95a5, 8db3add69) | 冲突需拍板 XL | 上游重写更新器后自己又收窄；与本仓 c39678e4b 内网更新源 14 冲突 |
| 2379c2d24 | 不接 | Beatrice 不走 winget |
| 2eea72cd2 | 带前置接 M | 前置 e8caa24a3（08-20，上一轮范围，状态未知） |
| 7e975176b | 接 M | 本仓 AuthContext 已有 dataOwnerId 对应物 |
| 20e7d145d | 剔除 | 多账号 |
| 4ea7ee5bd | 按本仓语义重写 M | 日志收集接 Beatrice GitLab 反馈流程 |
| 500ca7e7b | 手工合 M | 剔 Pi |
| 73af3756b | 接 M | maker-remote-ssh 直连（SSH bootstrap） |
| 658c5083b | 接 S-M | |
| 2f7a901c4 | 按本仓语义重写 S | 改生成器后对本仓依赖重跑 |
| 714ec5b1f | 接 S | client tools/claude/latest.json 2.1.219 → 2.1.280，对齐 Server |
| 859deed9f | 部分接 L | 搜索部分接；SkillHub 用量部分与本仓 4e0df095e（AWB 改读 Server）冲突 → 不接那部分；迁移占位重编号 |
| 8e01210cc | 不接（D30） | 与本仓 0095 trigram FTS 互斥，接了要撤 0095、全量重建 FTS 并重写三处查询构造；单字 / 两字中文搜不到另立项在 trigram 上做 instr/LIKE 兜底 |
| 80c3020bb | 冲突需拍板 M | 测试跨 worktree 端口锁改 opt-in，本仓多 worktree 并行需要锁 → 建议不改默认 |

## 第 21 组 清单外：界面与杂项
| sha | 结论 | 要点 |
|---|---|---|
| e1b742e7a（含 1d88185a8，两者都在 v0.1.94 主干【已核实】，按 merge 接） | 带前置接 XL | DS-12 按钮定型；剔 36 个不接文件；confirm-dialog 只换按钮不碰居中拖动 |
| 341139fe3 | 带前置接 L | 分段控件；LinkOpenSection 跳过（本仓单开关） |
| f253a0999 | 按本仓语义重写 S | 只抽 SettingsSidebarNav，tab 按本仓 SettingsTab |
| 2e0acb21d / 75c8ceae3 / 214446614 / 0997f7869 / 521f62f5a / 055ad6555 | 剔除 | Cindy Make / 设备互联 / 伙伴 / Pi / mobile |
| 005680e60 | 已包含 | #4732 本仓未接 |
| 7bf645447 + b31355449 | 已包含 | 净效果零 |
| 8836c8017 | 已包含 | |
| 18b4b1db4 + c38414f3e | 手工合 M | 删 MessageStream 空首帧与两段扩窗（本仓仍有旧机制，切会话跳动/闪烁） |
| 85032926f | 不接 | 纯测试断言，无对应生产改动 |
| d1a2b323b | 带前置接 S | 前置 workingDirectoryRecovery（g19 6678fd383） |
| 12f30fe4f | 带前置接 S | 前置 appAttentionCount（A 档 c76008b33） |
| 2ffde42db | 手工合 S/M | dev 构建内存 |
| 3b0894663 / 790554f15 | AWB 不可达 | codex-proxy-host 本机代理（g14 已证） |
| 5535037b6 | 手工合 M | 审查面板 diff 不重复重建 |

## 第 19 组 目录权限 / SSH / 杂项
- 【已核实】Server ccmgr.py:99 _WORKDIR_FIELDS 含 additionalDirectories，越界 fail-closed；ssh:// 对 Codex 恒 awbBacked（codex/index.ts:3171）
| sha | 结论 | 要点 |
|---|---|---|
| c1c7bdb16 | 手工合 XL，需拍板 AWB 形态 | 外部可写目录管线（两引擎 additionalDirectories/writableDirs），本机 picker 在 AWB 已隐藏；AWB 下本机路径会被 Server 拒 → 建议只接管线（aa9ed49ee 前置）不开放 AWB 入口；drizzle 0099 重编号；剔 Pi / device-link |
| 6710e5e81 | 带前置接 S | |
| 6678fd383 | 手工合 M | 工作目录恢复，!remoteHostId 门禁，AWB/SSH 不触发 |
| aefc39801 | 带前置接 M | 本机无项目对话目录，AWB 无意义 |
| 02780b580 | 剔除 | 依赖 625a7d714 作品库（不接） |
| 7edd27be4 | 按本仓语义重写 M | 不接「SSH Codex 仅限 openai 订阅」限制（本仓 SSH Codex 走 Server）；补本仓缺的 filterChatBridgedCodexProviders |
| b5e0e9261 | 手工合 M | 发送后切走不丢首条，AWB/SSH 受益 |
| 2c18a537e | 不接 | 前置 673d8cfe5 在 D 档（零模型引导卡已藏）【已核实】 |
| 683d63024 | 接 S | FindInPageBar 整份替换，本仓 IME 修复 57f3cfc3d 是其祖先，0 冲突 |
| 0972a8bed | 剔除，摘 9 行 | 只摘 codex-global-plugins.ts 临时文件名竞态 |
| 63e8f2de5 | 剔除 | 伙伴 |
| e5bf03c90 | 接 S | Codex 内部 bwrap 失败归因，AWB 生效 |
| 360aeccf7 | 接 S | yield marker CRLF，AWB 生效 |

## 第 02 组 Codex 压缩换窗 / 上下文预算
- Chain A（换窗/保底压缩/图片剥离）：6ccc880f4 → e6225fb52 → ed816d1ed → 1fbcdeac5 → 490509150 → 7ac1c4da7 → 83903a5eb(部分) → b3a957b98 → 3e238a8fa；读写桌面本地 rollout（rollout-sanitize.ts import node:fs【已核实】），AWB/SSH 的 rollout 在 Server → 不可达；要生效需新增 Server 读 rollout RPC，另立项
- Chain B（上下文预算）：59bf3eaa8 / e17d32d7f / 2fd803a3f（均判 D，但带通用钩子：resolveCodexThreadContextWindow、compactingTurnIds、sessionContextWindow.ts）+ 053b000be（清单外，ensureContextLimitForNextTurn/replaceThreadWithCurrentProfile，7d0ebfd05 与 5a555b3c3 也要）→ 63cc7e21c、e384c8eb8；纯协议参数，AWB/SSH 可用
- 本仓 fork/rewind 对远端会话已用 `if (!remoteHostId)` 跳过本地 rollout 操作（codex/index.ts:13389 起【已核实】）；上游 fork 链引入的 rollout-sanitize/history-recovery 本地操作必须保持同样门禁
| sha | 结论 | 要点 |
|---|---|---|
| ed816d1ed / 3e238a8fa / 490509150 / b3a957b98 / 7ac1c4da7 | 本批不接 | Chain A，AWB 不可达；另立项 |
| 1fbcdeac5 | 已包含 | 本仓 shared/modelSwitchAssessment.ts 已覆盖切小窗口预警【已核实文件存在】 |
| 63cc7e21c | 带前置接 L | 前置 Chain B 通用部分 + 053b000be；register.ts 11 冲突 |
| e384c8eb8 | 带前置接 L | 前置 2fd803a3f 的 sessionContextWindow.ts；drizzle 0105 重编号 |
| d02aee7af | 手工合 S | messagePersistBroadcaster 揉进 2d4f65f45 |

## 附：第一轮审查补充证据

- 6ca4b7d69：可接，codex/index.ts 0 冲突，AWB/SSH 同一份代码。
- f3bb6038b：host.ts 部分与本仓 aeca9ae96「执行节点重启不再把 1012 塞进聊天，断连自动重投」相反：本仓断连后空闲会话保留、订阅标失效，下次 send 原会话 re-subscribe + thread/resume（codex/index.ts:11328 起、:11651 resubscribeAfterTransportErrorIfNeeded、:12270 起），报错走 userFacingAppServerTransportErrorMessage；上游改成 notifySubscribersOfForcedRetire → 空闲 eventQueue.end()、在飞发原样终态 error。判「冲突」。makerChatStore 忙时乐观排队行部分可独立摘。
- 53aa8aa0b：上游 beginLocalHostCredentialChange({allLocalHosts}) 的 affectedKeys 排除 remote: 前缀，与本仓 awbBackedHostKeys（codex/index.ts:1964-1978，AWB/SSH 共用 per-operator daemon 要一并纳入凭证切换）相反。判「冲突」，要做只能按本仓语义重写。
- ed816d1ed / 3e238a8fa / 490509150：依赖上游 host-controlled context overflow rollover 整条链（main/maker-ipc/contextOverflowRollover.ts、cindyContextCompression.ts、codex/rollout-sanitize.ts、translator.ts classifyCodexError、compactingTurnIds），本仓全无；设计按 Codex ≥0.153。490509150 的 armHttpRecoveryForError 在 remoteHostId 下直接 return（codex/index.ts:9186）。
- dacc91156 / c651c3765 / f4422f816：依赖上游「原生 turn 精确 fork」基础（CodexForkError、tryForkSdkSessionAtNativeTurn、nativeForkAnchor、sanitizeCodexForkRolloutFileInPlace），本仓全无；f4422f816 触发条件是 Codex 0.153+ 分页线程。
- d02aee7af：可接但 messagePersistBroadcaster.ts 3 处要揉进本仓 2d4f65f45 的 lastBoundaryFlushedAssistantBySession（该提交说明里记了缺 agentMessageId 前置）。
- 57a266872：依赖上游 session.ts leftover-generation 状态机（pendingPriorGeneration、isLeftoverTailEvent 等），本仓无；本仓防卡死是自有 armTurnStallWatchdog（session.ts:74-126）。
- abb822d9e：events.ts isTurnWatchdogLivenessEvent + session.ts:1676/:1783 门禁 + base-agent isPreparingUserTurn + claude-code bridge reason 可接；agent-input-coordinator.ts 部分依赖上游 persistUserMessage / onVendorTurnReserved / AUTO_REVIEW_SOURCE_CONTENT（本仓 sendToAgent 调用没有这些），插话（本仓 12ef7717e steerMode 'interrupt-current'）本身未被碰。未查实：心跳不再算存活后，AWB 前台长命令是否更早被判卡死。
- 6988b49c1 / a15a240bf：依赖 appendAutoReviewUserIntent、main/maker-ipc/autoReviewUserIntent.ts、main/maker-host/routinePermission.ts（本仓都没有）；routinePermission 属例行任务（伙伴，已定不接）。审批语义变更。
- 596d4f927：12 文件 0 冲突，但新增 upsertSessionByUpdatedAt 只按 updatedAt 排，本仓口径是 MAX(userSendAt, updatedAt)（localDb/ipc/sessions.ts:2085 SESSION_LIST_SORT_SQL，e670f800d），要改。
- 769360c36：messagePersistBroadcaster persistId 预留核心可接；register.ts 两处依赖 overflow rollover 线。
- 76759c3db：A 部分依赖统一模型选择器 5abe4bb7f 的 sessionRuntimeControl / sessionRuntimeProjector；B 部分（本机 providers 快照 loadFailed）在 AWB 下基本不可达（AWB 走 providersOverride，ModelSelector.tsx:966-976）。
- f7215b10d：可接且方向正确：本仓 CCAgentSessionView.tsx:3519-3545 的 vendor fallback 在 AWB 下会把会话 model 改成本机 getDefaultModelForVendor，违反「模型来自 Server catalog」；上游加 isRemote 跳过。
- 11a380099：本机模型目录失败重试；AWB 设置页走 AwbModelCatalogSection（已有重试，SettingsView.tsx:466-473），ProvidersSection 在产品构建不渲染；价值低。

## D 档重审（2026-09-30，422 条）

用户要求把 D 档重新审一遍。按主题分 13 组逐条读 diff、核原依据的现状证据、找混合 PR 里夹带的共享 hunk；子 agent 报的 14 条改判由主 agent 逐条复核，驳回 4 条（见下）。

结果：改判接入 9 条；已在本计划里作前置 5 条（`2fd803a3f` 扩大摘取范围）；已包含或无可接 7 条；其余 401 条维持不接。

### 改判、已包含与依据更正

| sha | 标题 | 结论 |
|---|---|---|
| `14ad93a18` | fix(desktop): 隐藏独立任务的重复来源标签 (#4342) | 改判接（G）：本仓 sessionSourceLabel.ts 与 14ad93a18^ 完全相同，原依据「本仓已是更新版本」判反；PinnedSection 0 冲突、ProjectsSection 1 块 |
| `2b1b0d4b4` | fix(bots): 优化后台任务卡位置与样式并补充 PR 入口 (#4265) | 改判部分接（G）：只摘 PrRefsContext / prStatus / sessionPrRefs 的刷新失败态，8 冲突块，按 db281c23a 结构重写；bots 部分剔除 |
| `04e59143c` | fix(search): 修复本机与远程任务搜索结果反复闪现 (#4357) | 改判接（G，按本仓重写）：原依据「桌面共享部分 0 文件」不成立；ConversationSearchBox useConversationSearch 关键词/语义双路结算竞态，9 冲突块 |
| `1956d16fd` | fix(desktop): 防止伙伴快照缺失或迟到时漂移模型 (#4441) | 改判部分接（D）：ChatInput sessionModelLoading，老会话模型快照未到时禁发送、不套本地默认模型（否则 Codex 发送前对账会误判换模型重建）；3 冲突块 |
| `e787b57b3` | fix(desktop): bound database reads across remote listings (#4563) | 改判部分接（H）：scheduler-host/storage.ts 两处分块读取顺序化（本仓 :563、:798），0 冲突；排在 7a52654e0 之后 |
| `18a3e3d03` | fix(computer): serialize agent input and keep macOS drag in background (#4744) | 改判部分接（J）：computer.ts:2166 type_text 分块失败上报 inputProgress / outcomeUnknown；inputOwnership 仲裁部分不存在，剔除 |
| `fd92cc75f` | fix(desktop): 取消断线后排队刷新并补充设备互联来源统计 (#5097) | 改判部分接（K）：TopLevelErrorBoundary getRenderEntryContext，0 冲突 |
| `12d755f55` | Merge pull request #5137 from makecindy/claude/cindy-partner-feature-bugs-26et67 | 改判部分接（G）：MainLayout 通知点击导航 isLatest 防过期路由（本仓 MainLayout.tsx:564 无此判断），3 冲突块；bots 部分剔除 |
| `07636a430` | fix(agents): 对齐 Pi 短答案请求与 Codex 终态正文 (#3598) | 改判部分接（A+B）：codex/index.ts done 事件带 result（消费方 scheduler-host/runner.ts:2530），claude-code/translator.ts 成功 result 也 stripInternalWebCitations；Pi / Ghost 部分剔除 |
| `2fd803a3f` | feat(models): 支持 GPT-6 Astra 并修正推理与缓存计量 (#3938) | 已在计划（D22），摘取范围扩大：codex cacheWriteInputTokens 计量（0.153+ 才报，随 0.156 升级）、价格口径修正、上下文占用环 verified 窗口；Pi / bridge 剔除 |
| `59bf3eaa8` | fix(codex): honor custom provider context windows (#3497) | 已在计划（D22）作 Chain B 前置，只取通用钩子 |
| `e17d32d7f` | fix(codex): 让模型上下文设置实际生效并自动恢复压缩失败 (#4016) | 已在计划（D22）作 Chain B 前置；压缩自动恢复部分上游自己按 remoteHostId 短路，AWB 零收益，不取 |
| `bed1e930e` | fix(models): preserve model metadata and show gateway effort availability (#4053) | 已在计划（D22）作 D 线前置（重审子 agent 判落点不存在，但 B/C 条目需要它，按计划带入） |
| `c2caa869f` | ci(design-system): DS-2b 主题兼容冻结守卫 (#3700) | 已在计划（D22）DS-2b，剔 mobile |
| `673d8cfe5` | feat(desktop): 重做新建首页建议行与零模型引导卡 (#3835) | 维持不接（D20）：useProviderOnboarding.ts:109 AWB 下恒不显示 |
| `c3814d6d8` | fix(chat): 本轮产出文件卡不再随流式更新整页抖动 (#3476) | 已包含（09-16 单条接入，5 文件全命中） |
| `d60a2806a` | fix(desktop): 收敛 Codex Subagent 智能调配与实际模型展示 (#3891) | 已包含：本仓 3e1fb3bdb / 7786f1f2c + Server codex_smart_subagent.py 自建智能调配，接上游会和 Server-RPC 架构冲突 |
| `abcf92c2b` | fix(models): 没拨过的显示开关跟随目录默认 (#4217) | 已包含：modelVisibilityPrefs.ts:305-311 isModelEnabled 同语义 |
| `bd4ce12c4` | Merge pull request #4098 from makecindy/feat/local-skill-management | 已包含（卸载 / 详情跳转 fork 基线已有；启停 toggle 未接，价值低） |
| `04bf0dd51` | Merge pull request #4090 from makecindy/cindy/cheerful-mendel | 已包含：test-workspaces.config.mjs:142,238 已有 integration/e2e 分层 |
| `ffddf5aa4` | Merge pull request #4902 from makecindy/dash/fix-oauth-test-ports | 无可接：无非测试改动，plugin-oauth 目录不存在 |
| `eb138ba90` | test(desktop): align Cindy Make inline recovery regression (#4886) | 无可接：无非测试改动，cindy-make 目录不存在 |
| `cd9d93c37` | Merge pull request #3133 from ZJPex/fix/issue-2866-pi-output-degeneration | 维持不接（主 agent 驳回子 agent 改判）：orca-bridge-mcp 只在 Orca 团队里用，collab 在 AWB_HIDDEN_PLUGIN_IDS，BUILTIN_LIZI_MCP_IDS（builtin-plugins.ts:200，mcp-providers.ts:142）不构造 cindy_orca |
| `d07b8382a` | feat(orca): 支持创建 Worker 时可选绑定工作目录 (#4332) | 维持不接（主 agent 驳回）：子 agent 称 collab fail-open 可达，漏看 BUILTIN_LIZI_MCP_IDS 不含 collab，cindy_orca 不构造 |
| `5b3f8ed7b` | Merge pull request #4368 from FicoHub/fix/4349-orca-recovery-capture | 维持不接：runtimeRecovery 无生产者；Orca 在产品模式不构造 |
| `929986ff5` | feat(desktop): 支持远程消息文件与变更撤销 (#4879) | 维持不接（主 agent 驳回）：上游自己注明「SSH 保持仅工具产物」，命令产物时间窗要远端 stat 带 mtime，AWB 需 Server 新能力，记另立项候选 |
| `d25a0eaf3` | feat(desktop): 用量历史默认合并所有设备并支持按设备查看 (#5116) | 维持不接（主 agent 驳回）：settings/usage/ 整目录本仓不存在，AWB 用量走 Server，摘出来是新建页面 |
| `c11cdb45e` | Merge pull request #5128 from makecindy/cindy/upbeat-panini | 维持不接：app_update.ts 本仓不存在，工具调上游 updateService（D15 不接） |
| `a25b6881d` | fix(grok): 防止 malformed tool call 重试风暴并增加 wire 诊断 (#3534) | 维持不接：loop-guard 两引擎共用，但 session.ts:1516-1518 已记上游 6ef63428b 抵消，单接会引回归 |
| `fd99c1ba7` | fix(proxy): compact oversized vision history before forwarding (#3606) | 维持不接：remote-claude-route.ts 已是路由 materialization（原依据「占位短路」措辞过时），不做 body transform，本机代理不在 AWB 链路 |
| `94a96110a` | fix(desktop): owner-boundary 期间 Claude 代理不再把占位凭证打到 LiteLLM (#3616) | 维持不接：同 fd99c1ba7 |
| `cddcee509` | fix(responses-chat-bridge): retry rejected system prefixes (#3632) | 维持不接：同 fd99c1ba7 |
| `f3203a704` | Merge pull request #4076 from kirozeng/fix/usage-chart-shapes-and-date-selection | 维持不接：UsageHeatmap 被 HomeUsageDashboard 引用（原依据部分过时），修复依赖未接的 usageCharts.css，裸摘会丢现有选中态 |
| `77bcd6c28` | Merge pull request #4526 from horizon554/codex/ios-simulator-project-dir | 维持不接：原依据句子截断；worktree/resourceLock.ts、runtimeLeases.ts 整套基线不存在 |
| `48d3e9d16` | fix(desktop): keep automations out of task return history (#4293) | 维持不接：本仓 useActiveMainView.ts 已重写，无同款 history 状态机（原依据理由不对） |

### 维持不接（按组列出，依据见组说明）

- **设备互联 / 手机端 / 远程桌面：device-link 在产品 flavor 不装载（preload.ts:672-673），apps/mobile、remote-desktop、ios-simulator 已删；夹带的共享 hunk 均挂在 remoteDeviceId / sharedTask / teammate 分支下**（120 条）：`cbb830cb6` `ef1223b24` `e96eea5cf` `c5b3318d2` `8de9825e7` `870a75229` `310439ddf` `52752e878` `f46baf515` `51dd21a60` `63425fb08` `d16d7a934` `838e3cf7c` `2779e9999` `a40685007` `53c088818` `429a16f68` `70f7a2fcf` `f70d22d48` `22b3c4073` `fb3d5c0f4` `5fc588110` `d36a78ddc` `36638ff33` `f045326f1` `a5e724daa` `64a013655` `9134458a4` `fe806e336` `96e1202e7` `e9a654891` `3fe2a5f19` `d87bf254b` `56c0e5002` `f32cf9acf` `1b6103eed` `3429d8b9c` `ca4bdc929` `b7b56bc41` `1590f9659` `197044a03` `040978878` `eea05648c` `bce11b8a8` `16a414bb7` `34a4060e5` `d7c7da1c0` `bdad17f3e` `c3ac77b3f` `1ccc26a27` `aeb2ef42a` `9c0fc2f44` `6c3c3fb9a` `bf25dbaf6` `81643467c` `1d7aaa2fb` `40162c508` `b201f1f66` `d047bc3fb` `0a104b5ae` `29cba1e8d` `24659a729` `e3f40ca3d` `5a8e74a6b` `c780a7b4a` `fb737faf6` `5424c05c6` `397e0dce8` `d1fd9c91e` `6b2f7f8ed` `b0d43b389` `17a2f9c8f` `c7544321d` `a89fb6ad1` `82e73b911` `1a627a5e9` `03b05eb6b` `88f491ec0` `adbc799c5` `c3fcefd49` `3cbdd4fdd` `f58c2f110` `55cd6502c` `52c217327` `1d20fd2b3` `c0c509ea5` `2f8c10f3e` `eb1fb2ffe` `e2089e1e0` `30689b101` `4aad753c7` `b6f2836a0` `5506e4bf2` `977062708` `b8b90eb53` `d4d95091c` `16dc47255` `b7c5d0a39` `085345998` `35493f9a9` `1a771c4ef` `e16d7d962` `e81209fab` `eaca17e7a` `f5d296df4` `5ae293654` `5ac26ed2b` `0b5d104a2` `ce0178dd3` `a1e5ff3c3` `a17dc8f17` `a7a584ea2` `6bff4d622` `5bff66362` `9dc9e6318` `0bf55124a` `c2dd5e0c5` `b82dd0a86` `74a53d8bf` `bd5d7d284`
- **Pi / 伙伴 / IM / Orca：pi-host.ts 已删、SELECTABLE_VENDORS 只剩 cc/codex（agentVendors.ts:17）；features/bots 不存在；im-bot tab 隐藏（awbProductMode.ts:110）；collab 不构造**（87 条）：`986d2c313` `e1a9f8b81` `b7837c744` `8248eb179` `a971f9e81` `ea4fecfd3` `a0ad8aa69` `9646acdcb` `77e6bdfeb` `123493813` `8b50e6164` `62861c898` `75cf82ffe` `ab805af81` `7e8d99f4c` `cf2c55d91` `c2bb4487c` `cce75fa3c` `54989d9c3` `50a6e913b` `eee3d8e8e` `0d1a5c7da` `3ead489d5` `d94ddc194` `3a08da177` `7283cffad` `1358f714c` `e2a0ff695` `f906b9529` `9d6ee6ddb` `3a980ded3` `240e70256` `278d78e46` `afa8a51b2` `9630a9c8f` `637f0a8ef` `8be59be95` `90fcf95db` `0eb3f0258` `39227c13a` `ebdd72c3d` `61731f4dd` `f9ce36237` `f8aaae334` `88632bdda` `da7ed2b17` `a6f29c6ce` `98c2d8968` `4fad02bc1` `618655a9b` `8f37af83e` `eeb1f46e5` `05d5e4209` `5e0159189` `aaa400e39` `eff1f9063` `2848dbf97` `236e22cff` `fefaf1527` `f45345bbd` `06fce641c` `8543e00dc` `2785f5fd1` `aa0e62e05` `c7186a37a` `9e34e2958` `62400c804` `b95e506a2` `b9c3609c3` `721bc12c6` `78d819d9a` `188412e97` `a5b32cdd2` `26bd6d86f` `b0cfcfecc` `a77d5c321` `061568865` `d6cd6f3d1` `75e352b08` `5d5d6659f` `80b5c45c9` `d4489b81a` `ccf8367b0` `a9898806f` `19dfb00bb` `faff4c71e` `32a22d0fb`
- **供应商 / 模型目录：providers 设置页被 AwbModelCatalogSection 替换（SettingsView.tsx:467-473）、模型只来自 Server catalog（awbRemoteCatalog.ts:1-6）、本机代理不在 AWB 链路**（60 条）：`d1171fc58` `3bf33d225` `d5e4dbf16` `2310a1333` `8ac04fbca` `9935973cb` `2a1dd0849` `5eb4b0b56` `ec05c2715` `4490eda20` `5d19150d5` `403e50615` `5e658ba28` `f7d50150c` `a6cf92c13` `e81a14c4d` `a452a8d98` `295975368` `f568d153c` `252c6f233` `b91b78c50` `79fe64a74` `fd0788a5b` `a00ae8d46` `30165a942` `7bf942a9b` `10928e638` `c048a692d` `79d748a88` `b8112ae5f` `1706d7f6e` `ebdd9049c` `cf1f8ca2e` `b06538372` `5d1d18ee3` `0f1cd5dc1` `e0b541018` `4b3cea8dc` `8bafdca92` `3bd46f3bd` `d3b662f91` `0d046f16d` `39b71c6b2` `b183a846d` `a3956517d` `c5ce78fa8` `6210df89d` `1c3290a2f` `ae389f6d2` `eae859acd` `81dfb2177` `d04e731f5` `92294b7ea` `abe0601db` `2cee85575` `2770145ba` `4c8c031c4` `8fc8bc40b` `4a2bed4ed` `0a1180849`
- **Codex / Claude 组 A：本机 Codex 代理与凭证（prepareCodexExtraSpawnConfig 对 remoteHostId 直接 return，maker-host/index.ts:1466-1489）、经典 Remote SSH Host（产品模式 ssh:// 走 awb-codex-transport，index.ts:479-500）、WorkLouder 硬件目录不存在**（22 条）：`18cc73ec5` `6af9dcd36` `5a595a25f` `2d176b7fe` `1fe13abca` `c42883f84` `3b3d0cfad` `68b46040e` `208065747` `1fee70ac9` `df05fdafc` `035bef212` `ab0a5bbe1` `3f8ce4cc8` `95b14e8a2` `6ea32d461` `773631f91` `f97842e11` `06a349f97` `628dc029b` `983738936` `71e2a5b05`
- **Codex / Claude 组 B：anthropic-compat-proxy 只服务本机直连 spawn（AWB 走 ccBridge / awb-cc.ts）、插件市场被 AwbClaudePluginPage 替换（router.tsx:157）、作品库不存在、worktree 按 isAwbWorktreeInput 转 Server（main/awb/worktree.ts:55）**（12 条）：`2d63613c6` `9be6218e1` `e817f6e81` `11e02c030` `47dacc613` `bcbe6400d` `94573ab1a` `e19441c16` `4d2cd78dc` `3d0515661` `771c5cde3` `c6b22561f`
- **登录 / 计费 / 账号：登录走 LoginPage.awb.tsx（vite 别名），billing 被 AwbUsageSection 替换（SettingsView.tsx:372-380），多账号不存在；另含 gh CLI 只查本机仓（c4033acd0，AWB 走 awbSessionGitContext）、macOS 打包（891a66c7b，forge.config.ts:34-37 只打 win32-x64）、本机 worktree 探测（a0a805047）、语音按钮（6bf80ebb6）**（21 条）：`ff1a36190` `f52a205dd` `f0354ec18` `f1dd63ec5` `ac1435b88` `d7db9381e` `73b346d15` `c4033acd0` `7f03b7436` `0f06db095` `35905e700` `280d27716` `6fb23e607` `891a66c7b` `e9def8b34` `e3cca481c` `f79e4f561` `6bf80ebb6` `180e8ce54` `2051f6ba6` `77ccdc239`
- **插件 / Ghost / 作品库 / SkillHub：市场被 AwbClaudePluginPage 替换（router.tsx:157），librarySlot 不存在，SkillHub 只认 xd org（marketAccess.ts:24）**（13 条）：`1848e7965` `7860a11e7` `f817dab05` `2e2ec3311` `47ef43edd` `db09a43cf` `6f45782c3` `a0a805047` `25f7fbf6c` `d4180f4b7` `1375c3cd9` `3c3053043` `c39f21e3d`
- **界面与杂项：手柄、Linux / macOS 平台、Beta 渠道、本机 worktree 回收、IM 待确认、灵动岛开关（agent-island/service.ts:585-587 恒 false）等落点不存在或不可达**（19 条）：`2dd08786e` `d2873eb15` `0d5dbc35f` `8b176831f` `14a709895` `15d33101e` `9227cc077` `1fc30528c` `9f99cafc9` `cb1e94744` `83c3dc3eb` `b0f9c35ec` `b4ffa2a7a` `c9b6fe28b` `d9601396d` `d74abeee5` `e54ba5cd6` `e509966f8` `235c3953e`
- **落点闸门：重跑 upstream_gate.py 全部命中拒收目录；13 条的未命中文件（文档、i18n、design-inventory）逐个读过，都是被拒子系统自己的内容**（33 条）：`b0d1d3cf2` `9e508983a` `54431defc` `ff42cc1c1` `d933455d6` `1ee01ce26` `43b4fe1d3` `2a0391769` `5997c497e` `ae2945c1f` `38b1aada1` `f80aa686b` `43e0324d5` `043eaec31` `30a91a4ce` `7e275443b` `1bdba5de7` `dfbcfc6ea` `847bd4cbf` `fd4c1d033` `50025e3c3` `a8286bda4` `21517bfc4` `bc40023e7` `22b811acf` `ec483055e` `71d44b87a` `98fd0b187` `b6878ea1f` `36d5ef0b4` `a1f6ec94a` `c930aabf2` `3e99f4646`
