// 新建 / 重命名模型分组（spec-B 3.7）。
import { useState, type FormEvent } from "react";
import { createModelGroup, updateModelGroup, type ModelGroup, type ModelGroupList } from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { Modal, useToast } from "../../ui";

export function GroupForm({
  mode,
  group,
  groups,
  onClose,
  onSaved,
}: {
  mode: "create" | "rename";
  group?: ModelGroup;
  groups: ModelGroup[];
  onClose: () => void;
  onSaved: (list: ModelGroupList) => void;
}) {
  const { token } = useAuth();
  const tk = token ?? "";
  const notify = useToast();
  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [copyFrom, setCopyFrom] = useState("");
  const [saving, setSaving] = useState(false);
  const creating = mode === "create";
  const trimmed = name.trim();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      if (creating) {
        const src = groups.find((g) => g.id === copyFrom);
        const list = await createModelGroup(tk, {
          name: trimmed,
          description: description.trim() || null,
          ...(src ? { models: src.model_ids ?? {} } : {}),
        });
        notify({
          text: src
            ? `分组 ${trimmed} 已创建，模型复制自 ${src.name}`
            : `分组 ${trimmed} 已创建，到矩阵里勾选要放行的模型`,
        });
        onSaved(list);
      } else if (group) {
        const list = await updateModelGroup(tk, group.id, { name: trimmed, description: description.trim() || null });
        notify({ text: `分组 ${trimmed} 已保存` });
        onSaved(list);
      }
    } catch (err) {
      notify({
        text: `分组${creating ? "创建" : "保存"}失败：${creating ? "admin_model_group_create" : "admin_model_group_update"} · ${friendlyError(err)}`,
        tone: "error",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      title={creating ? "新建模型分组" : `重命名 / 改说明 · ${group?.name ?? ""}`}
      onClose={onClose}
      busy={saving}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="submit" form="group-form" className="btn btn-primary" disabled={!trimmed || saving}>
            {saving ? "保存中..." : creating ? "创建" : "保存"}
          </button>
        </>
      }
    >
      <form id="group-form" className="pf-form" onSubmit={submit}>
        <label className="pf-field">
          <span>分组名（必填，最长 128）</span>
          <input
            className="input"
            maxLength={128}
            value={name}
            autoFocus
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="pf-field">
          <span>说明（可空，最长 512）</span>
          <input
            className="input"
            maxLength={512}
            placeholder="可留空"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        {creating && (
          <label className="pf-field">
            <span>从已有分组复制模型</span>
            <select className="input" value={copyFrom} onChange={(e) => setCopyFrom(e.target.value)}>
              <option value="">不复制（新分组不放行任何模型，创建后在矩阵里勾选）</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </form>
    </Modal>
  );
}

