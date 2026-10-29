// 工作区页签：只列工作区。额度在头部字段里改，占用在概况的用量区块里看。
import { isAiAccount } from "../../components/AccountLabel";
import { bytes, fmtTime, rowsOf } from "./data";
import { EmptyState, Section } from "../../components/ui";
import type { DetailCtx } from "./types";

export default function WorkspaceTab({ ctx }: { ctx: DetailCtx }) {
  const workspaces = rowsOf(ctx.detail, "workspaces", "workspace.items");
  return (
    <div className="acc-pane">
      <Section
        title={<>工作区 <span className="muted">{workspaces.length}</span></>}
        plain
        actions={isAiAccount(ctx.operator) ? undefined : <button type="button" className="secondary sm" disabled={!!ctx.nodeError} onClick={ctx.newWorkspace}>代建工作区</button>}
      >
        <div className="table-wrap">
          <table>
            <thead><tr><th>名称</th><th>路径</th><th>占用</th><th>创建时间</th></tr></thead>
            <tbody>
              {workspaces.map((w, i) => (
                <tr key={String(w.id || i)}>
                  <td>{w.name || "-"}</td><td className="mono muted">{w.path || "-"}</td><td>{bytes(w.usage_bytes)}</td><td className="muted">{fmtTime(w.created_at)}</td>
                </tr>
              ))}
              {!workspaces.length && <tr><td colSpan={4}><EmptyState>{ctx.nodeError ? "归属节点不可用，无法读取。" : "节点未返回工作区"}</EmptyState></td></tr>}
            </tbody>
          </table>
        </div>
      </Section>
    </div>
  );
}
