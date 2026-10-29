import { useState } from "react";
import { cleanupOperatorNodeData } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { isAiAccount } from "../../components/AccountLabel";
import { Section } from "../../components/ui";
import { AI_CONFIRM_BODY } from "../operatorShared";
import { nodeLabelOf } from "./migrationParts";
import { humanDeleteBlock } from "./teamParts";
import type { DetailCtx } from "./types";

const SCOPES: Array<[string, string]> = [
  ["sessions", "会话与 turn 记录"],
  ["workspaces", "工作区文件"],
  ["runtime", "运行时进程与状态"],
  ["isolation", "Linux 用户与隔离绑定"],
];

export default function DangerTab({ ctx }: { ctx: DetailCtx }) {
  const { operator, token } = ctx;
  const [scopes, setScopes] = useState<string[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const nodeName = operator.home_node_id ? operator.home_node_name || nodeLabelOf(ctx.nodes, operator.home_node_id) : "未分配节点";
  const ai = isAiAccount(operator);
  const deleteBlock = ai ? null : humanDeleteBlock(operator.team);
  const toggle = (scope: string) => setScopes((cur) => (cur.includes(scope) ? cur.filter((item) => item !== scope) : [...cur, scope]));

  return (
    <div className="acc-pane">
      <Section title="危险操作">
        <div className="acc-danger-list">
          <div className="acc-danger-row">
            <div className="acc-danger-text">
              <div className="acc-danger-title">清理节点数据</div>
              <p>清理 {nodeName} 上勾选的范围，不可恢复，需输入账号名确认。</p>
              <div className="cleanup-options">
                {SCOPES.map(([scope, label]) => (
                  <label key={scope}><input type="checkbox" checked={scopes.includes(scope)} onChange={() => toggle(scope)} /><span>{label}</span></label>
                ))}
              </div>
            </div>
            <button type="button" className="danger" disabled={ctx.busy || !scopes.length} onClick={() => setConfirmOpen(true)}>清理所选节点数据</button>
          </div>

          <div className="acc-danger-row">
            <div className="acc-danger-text">
              <div className="acc-danger-title">仅停止运行时</div>
              <p>{ai ? AI_CONFIRM_BODY.stop : "不删数据，只停掉该账号在节点上的运行时进程，正在跑的任务会被中断。"}</p>
            </div>
            <button type="button" className="secondary" disabled={ctx.busy} onClick={() => ctx.confirm("stop")}>仅停止运行时</button>
          </div>

          <div className="acc-danger-row">
            <div className="acc-danger-text">
              <div className="acc-danger-title err">{ai ? "删除员工" : "永久删除账号"}</div>
              <p>{ai ? AI_CONFIRM_BODY.delete : "连同归属节点上的全部数据一并删除，不可恢复。"}</p>
              {deleteBlock && <p className="err">暂时不能删除：{deleteBlock}</p>}
            </div>
            <button type="button" className="danger" disabled={ctx.busy || !!deleteBlock} onClick={() => ctx.confirm("delete")}>{ai ? "删除员工" : "永久删除账号"}</button>
          </div>
        </div>
      </Section>

      <ConfirmDialog
        open={confirmOpen}
        title="永久清理节点数据"
        body={`将清理 ${nodeName} 上的：${scopes.map((s) => SCOPES.find(([k]) => k === s)?.[1] || s).join("、")}。不可恢复。`}
        confirmLabel="确认清理"
        danger
        busy={ctx.busy}
        requiredInput={operator.username}
        inputLabel={`输入账号 ${operator.username} 以确认`}
        onConfirm={() => {
          setConfirmOpen(false);
          void ctx.run(async () => { await cleanupOperatorNodeData(token, operator.id, scopes); setScopes([]); }, "节点数据已清理");
        }}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}
