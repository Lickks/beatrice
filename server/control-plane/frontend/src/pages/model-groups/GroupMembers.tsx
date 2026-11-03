// 分组成员管理（spec-B 3.4 成员管理）。勾选即挂到本组，取消即摘掉；保存时逐个账号写入。
import { useMemo, useState } from "react";
import { setOperatorModelGroup, type ControlPlaneOperator, type ModelGroup } from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { Modal, useToast } from "../../ui";
import { accountName, accountSearchable } from "../models/shared";

export function GroupMembers({
  group,
  groups,
  accounts,
  onClose,
  onSaved,
}: {
  group: ModelGroup;
  groups: ModelGroup[];
  accounts: ControlPlaneOperator[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { token } = useAuth();
  const tk = token ?? "";
  const notify = useToast();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(accounts.filter((a) => a.model_group_id === group.id).map((a) => a.id)),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const initial = useMemo(() => new Set(accounts.filter((a) => a.model_group_id === group.id).map((a) => a.id)), [accounts, group.id]);
  const added = [...picked].filter((id) => !initial.has(id));
  const removed = [...initial].filter((id) => !picked.has(id));
  const changes = added.length + removed.length;
  const q = query.trim().toLowerCase();
  const shown = accounts.filter((a) => !q || accountSearchable(a).includes(q));
  const groupName = (id: string | null | undefined) => groups.find((g) => g.id === id)?.name ?? "";

  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const submit = async () => {
    if (saving) return;
    if (changes === 0) {
      notify({ text: "成员没有变化" });
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    const failed: string[] = [];
    let firstReason = "";
    let done = 0;
    for (const id of [...added, ...removed]) {
      const isAdd = picked.has(id);
      try {
        await setOperatorModelGroup(tk, id, isAdd ? group.id : null);
        done += 1;
      } catch (err) {
        const acc = accounts.find((a) => a.id === id);
        failed.push(acc ? accountName(acc) : id);
        if (!firstReason) firstReason = friendlyError(err);
      }
    }
    setSaving(false);
    onSaved();
    if (failed.length) {
      setError(`成员保存失败：admin_operator_set_model_group · ${firstReason}（${failed.length} 个账号没改成：${failed.join("、")}）`);
      notify({ text: `成员保存失败：admin_operator_set_model_group · ${firstReason}`, tone: "error" });
      return;
    }
    notify({ text: `分组 ${group.name} 的成员已更新（${done} 个账号）` });
    onClose();
  };

  return (
    <Modal
      open
      title={`成员管理 · ${group.name}`}
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={saving}>
            {saving
              ? "保存中..."
              : changes > 0
                ? `保存（+${added.length} / -${removed.length}）`
                : "保存成员"}
          </button>
        </>
      }
    >
      <div className="pf-form">
        <p className="pf-note">已挂在别的分组的账号会被改挂过来；取消勾选的账号回到未挂组（按默认分组算）。</p>
        <input
          className="input"
          placeholder="搜索账号"
          aria-label="搜索账号"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <ul className="groups-member-list" aria-label="账号列表">
          {shown.length === 0 && <li className="muted">没有匹配的账号</li>}
          {shown.map((a) => {
            const other = a.model_group_id && a.model_group_id !== group.id ? groupName(a.model_group_id) : "";
            return (
              <li key={a.id}>
                <label className="pf-check">
                  <input
                    type="checkbox"
                    checked={picked.has(a.id)}
                    disabled={saving}
                    onChange={() => toggle(a.id)}
                  />
                  <span>{accountName(a)}</span>
                  {a.kind === "ai" && <span className="pf-tag">数字员工</span>}
                  {!a.active && <span className="pf-tag">已停用</span>}
                  {other && <span className="pf-tag">现属 {other}</span>}
                </label>
              </li>
            );
          })}
        </ul>
        {error && <p className="step-error">■ {error}</p>}
      </div>
    </Modal>
  );
}
