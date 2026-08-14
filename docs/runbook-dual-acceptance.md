# Alice / Bob 双人验收

## 自动化（无 Electron）

```bash
python scripts/smoke_awb_alice_bob.py          # SMOKE_AWB_DUAL_OK
node scripts/smoke_awb_approval_contract.mjs   # SMOKE_AWB_APPROVAL_OK
```

覆盖：token 隔离、fs 互不可见、session 互不可见、approval 仅本人可 resolve、吊销 token。

## 真机 UI 清单（Desktop）

> 自动化已覆盖隔离/审批契约（`SMOKE_AWB_DUAL_OK` / `SMOKE_AWB_APPROVAL_OK`）。  
> 下列步骤需 **已安装/可启动的 Beatrice desktop**（`beatrice/` monorepo：`pnpm install` + `pnpm --filter desktop dev` 或打包产物）。  
> Beatrice = 产品客户端；Cindy = 上游开源底座。

前置：

```bash
pip install -r server/requirements.txt
python control/awbctl.py --data-dir ./data operator create alice --display-name Alice
python control/awbctl.py --data-dir ./data operator create bob --display-name Bob
python control/awbctl.py --data-dir ./data token issue --operator alice --profile --server-url http://127.0.0.1:8788
python control/awbctl.py --data-dir ./data token issue --operator bob --profile --server-url http://127.0.0.1:8788
cd server && python -m awb_server --data-dir ../data --port 8788
# 另开终端：启动 Beatrice desktop
# cd beatrice && AWB_PRODUCT_MODE=1 pnpm --filter desktop run dev
# 产品模式默认 ON：应直接进 local，无云登录硬门；设置无 IM/计费；新建会话无 Codex/Pi 主入口
# 关闭裁剪：AWB_PRODUCT_MODE=0
```

| # | 步骤 | 期望 |
|---|---|---|
| 1 | Alice 机：设置 → 远程控制 → 导入 Alice client-profile → 测试连接 | 成功 |
| 2 | Alice：打开 AWB 工作区会话 | `remoteHostId=awb`，`awb://default` |
| 3 | Alice：发 `WRITE secret.txt <<<\nalice\n>>>` | 侧栏文件树出现 secret.txt |
| 4 | Alice：发含 `APPROVE tool=Bash detail=test` + WRITE 的消息 | 弹出 permission 卡 |
| 5 | Alice：点允许 | 卡关闭；后续 WRITE 文件出现 |
| 6 | Bob 机：导入 Bob profile（勿用 Alice token） | whoami=bob |
| 7 | Bob：打开 AWB 会话，文件树 | **看不到** Alice 的 secret.txt |
| 8 | Bob：无法用 Alice session 操作 | 隔离 |
| 9 | 吊销 Alice token 后 Alice 再发消息 | 鉴权失败 |

审批链路（代码）：

```text
Server SSE approval
  → main awb/approvalBridge.requestAwbPermission
  → maker:interaction-request (permission 面板)
  → UI respondToPermission
  → maker:resolve-interaction
  → resolveAwbApproval
  → Server approval_resolve
  → demo/Claude turn 继续
```
