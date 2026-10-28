import { QuotaCell } from "./Attrs";
import Block from "./Block";
import { bytes, fmtTime, quotaInfo, rowsOf, tokens } from "./data";
import { EmptyState, Meter } from "../../components/ui";
import type { DetailCtx } from "./types";

export default function WorkspaceTab({ ctx }: { ctx: DetailCtx }) {
  const q = quotaInfo(ctx.detail);
  const workspaces = rowsOf(ctx.detail, "workspaces", "workspace.items");
  return (
    <div className="acc-pane">
      <div className="acc-cards">
        <Block title="工作区配额">
          <div className="acc-quota">
            {ctx.nodeError ? <span className="muted">不可用</span> : q.wsPct === null
              ? <span>{bytes(q.wsUsed)} / 不限</span>
              : <Meter value={q.wsPct} warnAt={79} badAt={99} label={`${bytes(q.wsUsed)} / ${bytes(q.wsLimit)}`} />}
          </div>
          <div className="acc-edit-row"><span className="muted">账号配额</span><QuotaCell ctx={ctx} kind="workspace" /></div>
        </Block>
        <Block title="token 额度（每档 5 小时）">
          <div className="acc-quota">
            {ctx.nodeError ? <span className="muted">不可用</span> : q.tokenPct === null
              ? <span>本档已用 {tokens(q.tokenUsed)} · 不限</span>
              : <Meter value={q.tokenPct} warnAt={79} badAt={99} label={`${tokens(q.tokenUsed)} / ${tokens(q.tokenLimit)}（${q.tokenPct}%）`} />}
          </div>
          <div className="acc-edit-row"><span className="muted">账号额度</span><QuotaCell ctx={ctx} kind="token" /></div>
        </Block>
      </div>
      <Block title={<>工作区 <span className="muted">{workspaces.length}</span></>} action={<button type="button" className="secondary sm" disabled={!!ctx.nodeError} onClick={ctx.newWorkspace}>代建工作区</button>}>
        <div className="table-wrap acc-flat">
          <table>
            <thead><tr><th>名称</th><th>路径</th><th>占用</th><th>创建时间</th></tr></thead>
            <tbody>
              {workspaces.map((w, i) => (
                <tr key={String(w.id || i)}>
                  <td>{w.name || "-"}</td><td className="mono muted">{w.path || "-"}</td><td>{bytes(w.usage_bytes)}</td><td>{fmtTime(w.created_at)}</td>
                </tr>
              ))}
              {!workspaces.length && <tr><td colSpan={4}><EmptyState>节点未返回工作区</EmptyState></td></tr>}
            </tbody>
          </table>
        </div>
      </Block>
    </div>
  );
}
