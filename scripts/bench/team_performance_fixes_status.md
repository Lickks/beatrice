# Team 第二轮性能修复：验证状态

2026-11-07，本机 Windows，用户明确授权在当前机器修改。任务分支 `task/team-perf-round2`，基线 `a81ba9cceb`。未重启或部署 Beatrice-dev / lab，未使用真实用户数据。

## 已实现

1. ZIP 项目下载改为初始化判定后的按需 context manager；复用已有目录不下载，失败清理节点私有临时文件。
2. 工具媒体读取改为 main-only `readMediaFile`，不走 UI `replay(0)`、不压实完整事件或构造快照；每批重新向 CP 对账鉴权，inline 同样鉴权；每文件仍独立取票。保留 scope/epoch/generation/branch/syncVersion 失效检查。
3. fork/回退各阶段请求内只读一份源历史，按 run 建索引；fork 按连续 run、2000 事件/1MiB 合批写对象，保留超大单事件、seq/run_seq/归属与事务清理。
4. 快照链用一次 Git log 读取提交、父信息、正文，不再每提交启动两个 Git；顺序、foreign commit 过滤、多 parent、折行 trailer 不变。
5. 原始事件固定 100ms 合批，首条、交互、终态立即；按已确认 raw seq 和 interaction 数推进紧急水位，普通尾流不继承紧急；响应不回传节点未使用的原始事件。

无新增用户功能/MCP 工具参数/能力，故 MCP 与能力清单不变。原始事件确认响应删未消费字段，CP 与执行节点需同版本升级。Solo 的共用快照列表读取也受益；Team 控制/媒体/原始 sink 不改 Solo 的会话发送；ZIP 仅上传型 AWB 项目，SSH 无该来源，聊天控制与媒体仍覆盖 Server scratch。

## 验证证据

- 客户端 6 个相关文件：75 passed（最后一次 15:07）。覆盖 replay/media/IPC/runtime/files/compaction。
- CP 两相关文件 `test_team_chat_native.py`、`test_team_turn_change_commands.py`：55 passed。新增 9 项含双引擎×scratch/SSH、多 run 多次 fork/rollback、对象 GET/PUT 计数、bytes/count/单大事件、失败清理及快照/media/patch 归属。
- 节点 `test_team_native_node.py`、`test_team_run_delivery_cleanup.py`、`test_team_message_sink.py`、`test_savepoints.py`：141 passed、2 已有 POSIX skip（15:01后）。快照新增 folded trailer 后另跑 targeted 4 passed。
- ZIP/runner Windows 支持分支：18 passed、8 deselected。这8项涉及真实目录 fd/软链/root属主/Linux进程，**不是通过**。
- 原始事件 deterministic fake clock：旧路径9次POST，新路径4次，首条/交互/结束发送时刻不延后。新增确认control后普通尾流测试旧实现7次POST、新实现1次后返回。
- mutation：恢复旧媒体IPC时K读取测试失败；fork MAX_EVENTS=1导致PUT12!=3失败；perrun重换全chat输入失败。全部恢复并复绿。ZIP及快照改前测试分别在第二次下载和进程数13!=10失败；raw改前时序和回声测试失败。
- Python AST/compile、git diff --check、新增5个验收编号针对性检查通过。

Windows Python 产品导入因现有 ownership 模块在 import 时使用缺失 O_DIRECTORY/O_NOFOLLOW 常量，直接 pytest collect 失败。本次仅在测试启动进程中补缺失 O_DIRECTORY/O_NOFOLLOW/O_NONBLOCK=0，让不调用这些 POSIX 安全路径的真实 CP/算法断言可运行，**不修改产品兼容层、不改变 os.name、不把替代常量当 Linux 安全验证**。

纯逻辑运行示例（cwd=server）：

```powershell
@'
import os
for name in ('O_DIRECTORY','O_NOFOLLOW','O_NONBLOCK'):
    if not hasattr(os,name): setattr(os,name,0)
import pytest
raise SystemExit(pytest.main(['-q','-p','no:cacheprovider','tests/test_team_chat_native.py','tests/test_team_turn_change_commands.py']))
'@ | python -
```

## 尚未完成的门禁

- 整个 repos/resilience 套件在本机实跑暴露7项 POSIX-only 环境失败，另有1项root skip；没有通过删断言/加skip制造绿。其余 delivery failures由新增 RawEventSink._loop 后原fixture只禁用父类loop导致，已同步fixture禁用两个定时调度，原生产close/flush/retry断言不变，完整delivery套件复绿。
- 待 Linux 对本次相关 repos/resilience/fork_workspace/turn_changes 验证真实目录 fd、symlink、root/operator 读写、POSIX snapshots。当前无 WSL 发行版、本机无 docker 命令、无开发机SSH入口；不拿未知测试机当开发机，不动lab。
- 全仓 acceptance/check_cases.py 已有失败：D-2122 两行重复、D-1985/D-1986 无脚本；已核对 origin/Beatrice 同样存在。这批新增 W-1130/D-2240/W-1131/W-1132/W-1133 无撞号且均实现/明确无E2E理由。没有放宽门禁。
- 新增真实 ZIP 项目复用 E2E W-1131 已入库但未跑真环境；其余正常行为沿用 D-1953/1954/1955/1963/1964、原生对话公共入口，内部计数由相关单测负责。

门禁未齐前不合主分支、不push；如需收尾仅允许本地 WIP 保全提交。线上/lab均未应用本批修复。

## 后两项实验

详见 [实验报告](team_performance_audit.md) 及同目录两个脚本/JSON。产品没有修改。

- 自动化 A30/V1000：30次重复活动SELECT、30000次ORM/JSON物化，本机SQLite HTTP中位598.657ms。支持后续局部批量读取优化，不代表已测生产MySQL。
- Timeline 2000条单长动态段：1999000次比较，CPU中位112.916ms；每10动态插根评论仅0.896ms。长回复串平方复制约5.241ms，不足以证明立即重构必要。
