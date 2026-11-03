// 待批准的注册申请（spec 6.4）。批准前节点在平台里还不存在，名称可以先改再批准。
import { useState } from "react";
import { approveNodeRegistration, refuseNodeRegistration, type NodeRegistration } from "../../api";
import { friendlyError } from "../../errors";
import { Copyable, RelTime, useToast } from "../../ui";

type Busy = "approve" | "refuse";

export function RegistrationList({
  token,
  regs,
  onChanged,
}: {
  token: string;
  regs: NodeRegistration[];
  onChanged: () => void;
}) {
  const notify = useToast();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Record<string, Busy | undefined>>({});

  if (regs.length === 0) return null;

  const nameOf = (r: NodeRegistration) => drafts[r.node_id] ?? r.name ?? "";

  async function act(r: NodeRegistration, kind: Busy) {
    setBusy((b) => ({ ...b, [r.node_id]: kind }));
    try {
      if (kind === "approve") {
        await approveNodeRegistration(token, r.node_id, nameOf(r).trim());
        notify({ text: "已批准，节点可以使用了" });
      } else {
        await refuseNodeRegistration(token, r.node_id);
        notify({ text: "已拒绝，不会创建节点" });
      }
      onChanged();
    } catch (e) {
      notify({ text: friendlyError(e), tone: "error" });
    } finally {
      setBusy((b) => ({ ...b, [r.node_id]: undefined }));
    }
  }

  return (
    <section className="node-reg">
      <div className="node-block-head">
        <h2>{`待批准的注册申请 ${regs.length}`}</h2>
        <span className="muted">节点服务首次报到后在这里等待批准，批准后才能使用。</span>
      </div>
      <ul className="node-reg-list">
        {regs.map((r) => {
          const kind = busy[r.node_id];
          const name = nameOf(r);
          return (
            <li key={r.node_id} className="node-reg-row">
              <div className="node-reg-main">
                <label className="node-reg-field">
                  <span className="muted">节点名称</span>
                  <input
                    className="input"
                    aria-label="节点名称"
                    value={name}
                    disabled={!!kind}
                    onChange={(e) => setDrafts((d) => ({ ...d, [r.node_id]: e.target.value }))}
                  />
                </label>
                <dl className="node-reg-facts">
                  <div>
                    <dt>公开地址</dt>
                    <dd>{r.public_url || "无地址"}</dd>
                  </div>
                  <div>
                    <dt>来源 IP</dt>
                    <dd>{r.source_ip || "来源不可用"}</dd>
                  </div>
                  <div>
                    <dt>首次报到</dt>
                    <dd>
                      <RelTime value={r.first_seen_at} />
                    </dd>
                  </div>
                  <div>
                    <dt>报到次数</dt>
                    <dd className="num">{r.attempts}</dd>
                  </div>
                  <div>
                    <dt>节点 ID</dt>
                    <dd>
                      <Copyable value={r.node_id} mono>
                        {r.node_id}
                      </Copyable>
                    </dd>
                  </div>
                </dl>
                {r.reason === "credential_mismatch" && (
                  <span className="tone-warn node-reg-reason">▲ 凭证与现有记录不符</span>
                )}
              </div>
              <div className="node-reg-actions">
                <button type="button" className="btn" disabled={!!kind} onClick={() => void act(r, "refuse")}>
                  {kind === "refuse" ? "处理中…" : "拒绝"}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!!kind || name.trim() === ""}
                  onClick={() => void act(r, "approve")}
                >
                  {kind === "approve" ? "处理中…" : "批准"}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
