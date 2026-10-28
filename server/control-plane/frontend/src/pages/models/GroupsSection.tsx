// 模型分组：默认分组、分组增删改与成员、账号当前归属。分组的模型绑定按引擎各一份。
import { FormEvent, useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  createModelGroup,
  deleteModelGroup,
  listModelGroups,
  listOperators,
  MODEL_ENGINE_LABELS,
  MODEL_ENGINES,
  setDefaultModelGroup,
  setOperatorModelGroup,
  updateModelGroup,
  type ControlPlaneOperator,
  type ControlSettings,
  type ModelEngine,
  type ModelGroup,
} from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import Modal from "../../components/Modal";
import { SettingsRow } from "../../components/ui";
import { Sec, engineCatalogMeta, engineCatalogModels, engineHasCatalog, engineOverrides, errorMessage, notifyErr, notifyOk, savedAuthModes } from "./common";

export default function GroupsSection({ token, settings }: { token: string; settings: ControlSettings | null }) {
  const [busy, setBusy] = useState(false);
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [defaultGroupId, setDefaultGroupId] = useState("");
  const [groupsError, setGroupsError] = useState("");
  const [groupOpen, setGroupOpen] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupName, setGroupName] = useState("");
  const [groupDescription, setGroupDescription] = useState("");
  // 分组的绑定按引擎各一份：同一个模型 id 可以只给 Claude 或只给 Codex 放行。
  const [groupModels, setGroupModels] = useState<Partial<Record<ModelEngine, string[]>>>({});
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState<ModelGroup | null>(null);
  const [operators, setOperators] = useState<ControlPlaneOperator[]>([]);
  const [membersGroup, setMembersGroup] = useState<ModelGroup | null>(null);
  const [memberIds, setMemberIds] = useState<string[]>([]);

  const applyGroups = (result: { groups?: ModelGroup[]; default_group_id?: string | null }) => {
    setGroups(result.groups || []);
    setDefaultGroupId(result.default_group_id || "");
  };

  const loadGroups = useCallback(async () => {
    try {
      applyGroups(await listModelGroups(token));
      setGroupsError("");
    } catch (loadError) {
      setGroupsError(`模型分组读取失败：admin_model_group_list · ${errorMessage(loadError)}`);
    }
  }, [token]);

  const loadOperators = useCallback(async () => {
    try {
      setOperators(await listOperators(token));
    } catch (loadError) {
      setGroupsError(`账号列表读取失败：admin_operator_list · ${errorMessage(loadError)}`);
    }
  }, [token]);

  // 进分区时拉一次：分组勾选候选来自当期目录（settings），覆盖里的 manual 标记也可能已过期。
  useEffect(() => {
    void loadOperators();
    void loadGroups();
  }, [loadGroups, loadOperators]);

  const defaultGroup = groups.find((group) => group.id === defaultGroupId) || null;
  const authModes = savedAuthModes(settings);

  // 分组勾选的候选取自**当期目录**（按当前认证模式），而不是曾经的登记表。
  // 手工添加的模型由服务端注入目录，所以它也在候选里。
  const engineCandidateIds = (engine: ModelEngine): string[] => {
    const live = engineCatalogModels(settings, authModes[engine], engine).map((m) => m.id);
    const manual = Object.entries(engineOverrides(settings, engine)).filter(([, ov]) => ov.manual).map(([id]) => id);
    return Array.from(new Set([...live, ...manual])).sort();
  };
  // 「绑了、但不在当期目录里」的 id：只有当期目录是**真读到上游**的那一份，才能说下架；
  // 目录读不到（网关不可达 / 陈旧快照）时只能说「目录不可用」。
  const engineMissingLabel = (engine: ModelEngine): string => {
    const meta = engineCatalogMeta(settings, engine);
    const trustworthy = engineHasCatalog(settings, authModes[engine], engine) && !meta.stale && !meta.last_error;
    return trustworthy ? "已下架" : "目录不可用";
  };
  // 名字按引擎取：同一个 id 在两个引擎下可能配了不同的显示名。
  const modelLabel = (engine: ModelEngine, id: string) => engineOverrides(settings, engine)[id]?.display_name || id;

  const openMembers = (group: ModelGroup) => {
    setMembersGroup(group);
    setMemberIds(operators.filter((op) => op.model_group_id === group.id).map((op) => op.id));
  };

  const saveMembers = async () => {
    if (!membersGroup) return;
    const before = new Set(operators.filter((op) => op.model_group_id === membersGroup.id).map((op) => op.id));
    const after = new Set(memberIds);
    const changes = operators.filter((op) => before.has(op.id) !== after.has(op.id));
    setBusy(true);
    try {
      for (const op of changes) {
        await setOperatorModelGroup(token, op.id, after.has(op.id) ? membersGroup.id : null);
      }
      setMembersGroup(null);
      notifyOk(changes.length ? `分组 ${membersGroup.name} 的成员已更新（${changes.length} 个账号）` : "成员没有变化");
    } catch (saveError) {
      notifyErr(`成员保存失败：admin_operator_set_model_group · ${errorMessage(saveError)}`);
    } finally {
      await Promise.all([loadGroups(), loadOperators()]);
      setBusy(false);
    }
  };

  const resetGroupForm = () => {
    setGroupOpen(false);
    setEditingGroupId(null);
    setGroupName("");
    setGroupDescription("");
    setGroupModels({});
  };

  const editGroup = (group: ModelGroup) => {
    setEditingGroupId(group.id);
    setGroupName(group.name);
    setGroupDescription(group.description || "");
    setGroupModels(group.model_ids || {});
    setGroupOpen(true);
  };

  const saveGroup = async (event: FormEvent) => {
    event.preventDefault();
    if (!groupName.trim()) return;
    setBusy(true);
    try {
      // 原样保存勾选状态，不再按候选集过滤。目录刷新不碰绑定，这里若顺手剔掉已下架的勾选，
      // 改个分组名就会把管理员没打算动的绑定删掉 —— 移除下架模型必须是管理员显式取消勾选。
      const wantedModels: Partial<Record<ModelEngine, string[]>> = {};
      for (const engine of MODEL_ENGINES) {
        const kept = groupModels[engine] || [];
        if (kept.length) wantedModels[engine] = kept;
      }
      const body = { name: groupName.trim(), description: groupDescription.trim() || null, models: wantedModels };
      const result = editingGroupId ? await updateModelGroup(token, editingGroupId, body) : await createModelGroup(token, body);
      applyGroups(result);
      notifyOk(`分组 ${body.name} 已保存`);
      resetGroupForm();
    } catch (saveError) {
      notifyErr(`分组保存失败：${errorMessage(saveError)}`);
    } finally {
      setBusy(false);
    }
  };

  const changeDefaultGroup = async (groupId: string) => {
    setBusy(true);
    try {
      applyGroups(await setDefaultModelGroup(token, groupId));
      notifyOk(groupId ? "默认分组已更新" : "已取消默认分组，没挂组的账号回到全部模型");
    } catch (saveError) {
      notifyErr(`默认分组保存失败：admin_model_group_set_default · ${errorMessage(saveError)}`);
    } finally {
      setBusy(false);
    }
  };

  const removeGroup = async (group: ModelGroup) => {
    setBusy(true);
    try {
      applyGroups(await deleteModelGroup(token, group.id));
      notifyOk(`分组 ${group.name} 已删除，原先挂在它上面的账号回到全放行`);
      setConfirmDeleteGroup(null);
    } catch (deleteError) {
      notifyErr(`分组删除失败：admin_model_group_delete · ${errorMessage(deleteError)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {groupsError && <p className="err sec-err">{groupsError}</p>}
      <Sec title="默认分组">
        <SettingsRow
          label="默认分组"
          desc={
            defaultGroup ? (
              <>没单独挂组的账号，按 <b>{defaultGroup.name}</b> 算 —— {MODEL_ENGINES.map((engine) => `${MODEL_ENGINE_LABELS[engine]} ${(defaultGroup.model_ids?.[engine] || []).length} 个`).join("、")}模型。</>
            ) : (
              <>没设默认分组：<b>没挂组的账号能看到目录里的全部模型</b>。想把某个模型对所有人藏掉，得先设一个默认分组。</>
            )
          }
        >
          <select value={defaultGroupId} disabled={busy} onChange={(event) => void changeDefaultGroup(event.target.value)}>
            <option value="">不设（没挂组的账号看到全部模型）</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </SettingsRow>
      </Sec>

      <Sec
        title="分组"
        actions={
          <button type="button" className="secondary" disabled={busy} onClick={() => { resetGroupForm(); setGroupOpen(true); }}>
            新建分组
          </button>
        }
      >
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th style={{ width: "22%" }}>分组</th><th>允许的模型</th><th style={{ width: "16%" }}>账号</th><th style={{ width: "16%" }}>操作</th></tr>
            </thead>
            <tbody>
              {groups.map((group) => (
                <tr key={group.id}>
                  <td>
                    <b>{group.name}</b>
                    {group.id === defaultGroupId && <span className="badge strong" style={{ marginLeft: ".4rem" }}>默认</span>}
                    {group.description && <p className="muted" style={{ margin: 0 }}>{group.description}</p>}
                  </td>
                  <td>
                    {MODEL_ENGINES.map((engine) => {
                      const ids = group.model_ids?.[engine] || [];
                      const candidateSet = new Set(engineCandidateIds(engine));
                      const missingLabel = engineMissingLabel(engine);
                      return (
                        <div key={engine} style={{ marginBottom: ".3rem" }}>
                          <span className="badge">{MODEL_ENGINE_LABELS[engine]}</span>{" "}
                          {ids.length ? (
                            ids.map((id) => (
                              <span key={id} className="effort-chip">
                                {modelLabel(engine, id)}
                                {!candidateSet.has(id) && <span className="muted"> · {missingLabel}</span>}
                              </span>
                            ))
                          ) : (
                            <span className="muted">空 · 该引擎无模型可用</span>
                          )}
                        </div>
                      );
                    })}
                  </td>
                  <td>
                    {group.user_count ?? 0} 个{" "}
                    <button type="button" className="secondary sm" disabled={busy} onClick={() => openMembers(group)}>管理成员</button>
                  </td>
                  <td>
                    <button type="button" className="secondary sm" disabled={busy} onClick={() => editGroup(group)}>编辑</button>{" "}
                    <button type="button" className="danger sm" disabled={busy} onClick={() => setConfirmDeleteGroup(group)}>删除</button>
                  </td>
                </tr>
              ))}
              {!groups.length && <tr><td colSpan={4}><div className="empty">还没有分组，所有账号都能看到目录里的全部模型</div></td></tr>}
            </tbody>
          </table>
        </div>
      </Sec>

      <Sec title="账号当前归属">
        <div className="table-wrap">
          <table>
            <thead><tr><th>账号</th><th>模型分组</th><th>实际可用模型</th></tr></thead>
            <tbody>
              {operators.map((operator) => {
                const effective = operator.model_group_id ? groups.find((group) => group.id === operator.model_group_id) : defaultGroup;
                const counts = effective ? MODEL_ENGINES.map((engine) => `${MODEL_ENGINE_LABELS[engine]} ${(effective.model_ids?.[engine] || []).length}`).join(" / ") : "";
                return (
                  <tr key={operator.id}>
                    <td><Link className="link" to={`/operators/${encodeURIComponent(operator.id)}`}>{operator.username}</Link></td>
                    <td>{operator.model_group_name || (defaultGroup ? <span className="muted">未挂组 · 按默认</span> : <span className="muted">未挂组</span>)}</td>
                    <td>{effective ? counts : <span className="muted">全部模型</span>}</td>
                  </tr>
                );
              })}
              {!operators.length && <tr><td colSpan={3}><div className="empty">还没有账号</div></td></tr>}
            </tbody>
          </table>
        </div>
      </Sec>

      <Modal
        open={groupOpen}
        title={editingGroupId ? `编辑分组 ${groupName}` : "新建模型分组"}
        onClose={resetGroupForm}
        footer={
          <>
            <button type="button" className="secondary" onClick={resetGroupForm}>取消</button>
            <button type="submit" form="model-group-form" disabled={busy || !groupName.trim()}>{busy ? "保存中..." : "保存"}</button>
          </>
        }
      >
        <form id="model-group-form" onSubmit={saveGroup}>
          <div className="row">
            <label style={{ flex: 1 }}>分组名<input autoFocus value={groupName} onChange={(event) => setGroupName(event.target.value)} /></label>
            <label style={{ flex: 2 }}>说明<input value={groupDescription} onChange={(event) => setGroupDescription(event.target.value)} placeholder="可留空" /></label>
          </div>
          {MODEL_ENGINES.map((engine) => {
            const ids = groupModels[engine] || [];
            const candidates = engineCandidateIds(engine);
            const candidateSet = new Set(candidates);
            // 绑过、但已不在当期目录里的 id：仍然列出来并保持勾选，管理员取消勾选才真的移出分组。
            const boundWithoutCatalog = ids.filter((id) => !candidateSet.has(id));
            const missingLabel = engineMissingLabel(engine);
            const rows = [...candidates, ...boundWithoutCatalog].sort();
            const toggle = (id: string) =>
              setGroupModels((current) => {
                const list = current[engine] || [];
                return { ...current, [engine]: list.includes(id) ? list.filter((item) => item !== id) : [...list, id] };
              });
            return (
              <div key={engine} style={{ marginTop: ".8rem" }}>
                <label style={{ display: "block" }}>
                  {MODEL_ENGINE_LABELS[engine]} 能用的模型
                  <div className="model-group-picker">
                    {rows.map((id) => (
                      <label key={id} className="checkbox-inline picker-row">
                        <input type="checkbox" checked={ids.includes(id)} onChange={() => toggle(id)} />
                        <span>
                          <span>{modelLabel(engine, id)}</span>
                          {modelLabel(engine, id) !== id && <span className="mono muted picker-sub">{id}</span>}
                          {!candidateSet.has(id) && <span className="muted picker-sub">{missingLabel}</span>}
                        </span>
                      </label>
                    ))}
                    {!rows.length && <p className="muted">当期目录里还没有 {MODEL_ENGINE_LABELS[engine]} 模型。先到「模型目录」分区刷新目录。</p>}
                  </div>
                </label>
                {boundWithoutCatalog.length > 0 && (
                  <p className="muted" style={{ margin: ".2rem 0 0" }}>
                    {missingLabel === "已下架" ? "「已下架」的模型取消勾选即可移除。" : "上游目录没读到，无法判断标「目录不可用」的模型是否下架。"}
                  </p>
                )}
              </div>
            );
          })}
        </form>
      </Modal>
      <Modal
        open={membersGroup !== null}
        title={`管理分组成员 · ${membersGroup?.name || ""}`}
        onClose={() => setMembersGroup(null)}
        footer={
          <>
            <button type="button" className="secondary" onClick={() => setMembersGroup(null)}>取消</button>
            <button type="button" disabled={busy} onClick={() => void saveMembers()}>{busy ? "保存中..." : "保存成员"}</button>
          </>
        }
      >
        <p className="muted">已挂在别的分组的账号会被改挂过来。</p>
        <div className="model-group-picker">
          {operators.map((operator) => {
            const otherGroup = operator.model_group_id && operator.model_group_id !== membersGroup?.id ? operator.model_group_name || operator.model_group_id : "";
            return (
              <label key={operator.id} className="checkbox-inline picker-row">
                <input
                  type="checkbox"
                  checked={memberIds.includes(operator.id)}
                  onChange={() => setMemberIds((current) => (current.includes(operator.id) ? current.filter((item) => item !== operator.id) : [...current, operator.id]))}
                />
                <span>
                  <span>{operator.username}</span>
                  {otherGroup && <span className="muted picker-sub">现属 {otherGroup}</span>}
                </span>
              </label>
            );
          })}
          {!operators.length && <p className="muted">还没有账号。</p>}
        </div>
      </Modal>
      <ConfirmDialog
        open={confirmDeleteGroup !== null}
        title={`删除分组 ${confirmDeleteGroup?.name || ""}？`}
        body={<p className="muted">挂在这个分组上的 {confirmDeleteGroup?.user_count ?? 0} 个账号会回到未挂组状态。</p>}
        confirmLabel="删除分组"
        danger
        busy={busy}
        onConfirm={() => {
          if (confirmDeleteGroup) void removeGroup(confirmDeleteGroup);
        }}
        onCancel={() => setConfirmDeleteGroup(null)}
      />
    </>
  );
}
