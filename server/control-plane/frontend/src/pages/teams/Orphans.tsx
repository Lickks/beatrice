// 团队空间已删除后留下的数字员工账号（只剩 Linux 用户和工位），在这里列出并清理。
import { useState } from "react";
import { Link } from "react-router-dom";
import { deleteOperator, type ControlPlaneOperator } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { toast } from "../../components/ui";
import { message } from "../operatorShared";

export default function Orphans({ token, rows, onChanged }: { token: string; rows: ControlPlaneOperator[]; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<ControlPlaneOperator | null>(null);
  const [busy, setBusy] = useState(false);
  if (!rows.length) return null;

  const remove = async () => {
    if (!target) return;
    setBusy(true);
    try {
      await deleteOperator(token, target.id);
      toast("已删除遗留账号");
      setTarget(null);
      onChanged();
    } catch (e) {
      toast(message(e), { ms: 8000 });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="acc-orphans">
      <button type="button" className="acc-sec-head" onClick={() => setOpen((v) => !v)}>
        <span className={`acc-caret${open ? "" : " closed"}`} aria-hidden>▾</span>
        <span className="acc-sec-title">已删空间遗留的数字员工</span>
        <span className="acc-sec-count">{rows.length}</span>
      </button>
      {open && (
        <>
          <p className="acc-hint acc-orphans-hint">团队空间删除后，这些员工的 Linux 用户和工位还在节点上，需要手动清理。</p>
          {rows.map((row) => (
            <div className="acc-row" key={row.id}>
              <div className="acc-row-main">
                <div className="acc-row-name">
                  <Link className="link" to={`/operators/${encodeURIComponent(row.id)}`}>{row.display_name || row.username}</Link>
                </div>
                <div className="acc-row-sub">{row.username}{row.home_node_name ? ` · ${row.home_node_name}` : ""}</div>
              </div>
              <button type="button" className="danger sm" onClick={() => setTarget(row)}>删除</button>
            </div>
          ))}
        </>
      )}
      <ConfirmDialog
        open={!!target}
        title="删除遗留的数字员工账号"
        body={`将删除 ${target?.display_name || target?.username || ""}：节点上的 Linux 用户和工位一并清除，不可恢复。`}
        confirmLabel="确认删除"
        danger
        busy={busy}
        onConfirm={() => void remove()}
        onCancel={() => setTarget(null)}
      />
    </div>
  );
}
