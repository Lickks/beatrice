// 模型分组（spec-B 第 3 节，/model-groups）。
// 唯一主角：分组 × 模型的放行矩阵。唯一主动作：勾选即保存（可撤销）。
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  deleteModelGroup,
  getGlobalControlSettings,
  listModelGroups,
  listOperators,
  setDefaultModelGroup,
  setOperatorModelGroup,
  updateModelGroup,
  MODEL_ENGINES,
  MODEL_ENGINE_LABELS,
  type ControlPlaneOperator,
  type GlobalCatalogModel,
  type ModelEngine,
  type ModelGroup,
  type ModelGroupList,
} from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import {
  ConfirmDialog,
  ErrorBar,
  InlineSelect,
  MoreMenu,
  PageHeader,
  ReadingLine,
  Segmented,
  Table,
  useToast,
  usePersistedState,
  type Column,
  type MenuItem,
} from "../../ui";
import { accountName, accountSearchable, catalogOf, catalogTrusted, isEngine, useLoad } from "../models/shared";
import { GroupForm } from "./GroupForm";
import { GroupMembers } from "./GroupMembers";
import "../models/pages.css";
import "./model-groups.css";

type MatrixRow = { id: string; name: string; status: "" | "gone" | "unavailable" };

export function ModelGroupsPage() {
  const { token } = useAuth();
  const tk = token ?? "";
  const notify = useToast();
  const [rememberedEngine, setRememberedEngine] = usePersistedState<string>("groups-engine", "claude");
  const engine: ModelEngine = isEngine(rememberedEngine) ? rememberedEngine : "claude";
  const label = MODEL_ENGINE_LABELS[engine];

  const groupsLoad = useLoad(() => listModelGroups(tk), [tk]);
  const accountsLoad = useLoad(() => listOperators(tk), [tk]);
  const cfg = useLoad(() => getGlobalControlSettings(tk), [tk]);

  const list: ModelGroupList | undefined = groupsLoad.data;
  const groups = list?.groups ?? [];
  const defaultId = list?.default_group_id ?? "";
  const defaultGroup = groups.find((g) => g.id === defaultId);
  const accounts: ControlPlaneOperator[] = accountsLoad.data ?? [];

  const { catalog, meta } = catalogOf(cfg.data, engine);
  const trusted = catalogTrusted(catalog, meta);

  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [form, setForm] = useState<{ mode: "create" } | { mode: "rename"; group: ModelGroup } | null>(null);
  const [members, setMembers] = useState<ModelGroup | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ModelGroup | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState<string | null>(null);
  const [acctFilter, setAcctFilter] = useState("all");
  const [acctQuery, setAcctQuery] = useState("");

  // 矩阵行：当期目录（含手工添加）+ 已绑定但目录里没有的模型。
  const rows = useMemo<MatrixRow[]>(() => {
    const cat: GlobalCatalogModel[] = catalog?.models ?? (catalog?.model_ids ?? []).map((id) => ({ id }));
    const out: MatrixRow[] = [];
    const seen = new Set<string>();
    for (const m of cat) {
      seen.add(m.id);
      out.push({ id: m.id, name: m.display_name || m.name || m.id, status: "" });
    }
    for (const [id, ov] of Object.entries(list?.overrides?.[engine] ?? {})) {
      if (ov.manual && !seen.has(id)) {
        seen.add(id);
        out.push({ id, name: ov.display_name || id, status: "" });
      }
    }
    const bound = new Set(groups.flatMap((g) => g.model_ids?.[engine] ?? []));
    for (const id of bound) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, name: id, status: trusted ? "gone" : "unavailable" });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, list, engine, trusted, groups.length]);

  const countOf = (g: ModelGroup) => g.model_ids?.[engine]?.length ?? 0;
  const setBusyGroup = (id: string, on: boolean) =>
    setBusy((cur) => {
      const next = new Set(cur);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const reloadAll = () => {
    groupsLoad.reload();
    accountsLoad.reload();
    cfg.reload();
  };

  /** 整体替换该分组两个引擎的绑定（另一个引擎保持原样）。乐观更新，失败回读。 */
  const persistBinding = async (g: ModelGroup, eng: ModelEngine, ids: string[]) => {
    const models: Partial<Record<ModelEngine, string[]>> = {};
    for (const e of MODEL_ENGINES) models[e] = e === eng ? ids : g.model_ids?.[e] ?? [];
    const cur = groupsLoad.data;
    if (cur) {
      groupsLoad.setData({
        ...cur,
        groups: cur.groups.map((x) => (x.id === g.id ? { ...x, model_ids: { ...x.model_ids, [eng]: ids } } : x)),
      });
    }
    setBusyGroup(g.id, true);
    try {
      groupsLoad.setData(await updateModelGroup(tk, g.id, { models }));
    } catch (err) {
      groupsLoad.reload();
      throw err;
    } finally {
      setBusyGroup(g.id, false);
    }
  };

  const runBinding = async (g: ModelGroup, eng: ModelEngine, ids: string[], okText: string) => {
    if (busy.has(g.id)) return;
    const prev = g.model_ids?.[eng] ?? [];
    try {
      await persistBinding(g, eng, ids);
      notify({
        text: okText,
        undo: {
          run: async () => {
            try {
              await persistBinding(g, eng, prev);
            } catch (err) {
              notify({ text: `撤销失败：admin_model_group_update · ${friendlyError(err)}`, tone: "error" });
            }
          },
        },
      });
    } catch (err) {
      notify({ text: `分组 ${g.name} 保存失败：admin_model_group_update · ${friendlyError(err)}`, tone: "error" });
    }
  };

  const toggleCell = (g: ModelGroup, row: MatrixRow) => {
    const cur = g.model_ids?.[engine] ?? [];
    const on = cur.includes(row.id);
    const next = on ? cur.filter((x) => x !== row.id) : [...cur, row.id];
    void runBinding(
      g,
      engine,
      next,
      on ? `分组 ${g.name} 已不再放行 ${row.name}（${label}）` : `分组 ${g.name} 已放行 ${row.name}（${label}）`,
    );
  };

  const runDefault = async (target: string) => {
    const prev = defaultId;
    try {
      groupsLoad.setData(await setDefaultModelGroup(tk, target));
      notify({
        text: target ? "默认分组已更新" : "已取消默认分组，没挂组的账号回到全部模型",
        undo: {
          run: async () => {
            try {
              groupsLoad.setData(await setDefaultModelGroup(tk, prev));
            } catch (err) {
              notify({ text: `撤销失败：admin_model_group_set_default · ${friendlyError(err)}`, tone: "error" });
            }
          },
        },
      });
    } catch (err) {
      notify({ text: `默认分组设置失败：admin_model_group_set_default · ${friendlyError(err)}`, tone: "error" });
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteErr(null);
    try {
      groupsLoad.setData(await deleteModelGroup(tk, deleteTarget.id));
      accountsLoad.reload();
      notify({ text: `分组 ${deleteTarget.name} 已删除，原先挂在它上面的账号回到未挂组状态` });
      setDeleteTarget(null);
    } catch (err) {
      setDeleteErr(`删除失败：admin_model_group_delete · ${friendlyError(err)}`);
    } finally {
      setDeleteBusy(false);
    }
  };

  const menuFor = (g: ModelGroup): MenuItem[] => [
    { key: "rename", label: "重命名 / 改说明", onSelect: () => setForm({ mode: "rename", group: g }) },
    { key: "members", label: "查看 / 管理成员", onSelect: () => setMembers(g) },
    {
      key: "default",
      label: g.id === defaultId ? "取消默认分组" : "设为默认分组",
      onSelect: () => void runDefault(g.id === defaultId ? "" : g.id),
    },
    {
      key: "allow",
      label: `全部允许（${label}）`,
      onSelect: () => void runBinding(g, engine, rows.map((r) => r.id), `分组 ${g.name} 已放行全部 ${label} 模型`),
    },
    {
      key: "deny",
      label: `全部取消（${label}）`,
      onSelect: () => void runBinding(g, engine, [], `分组 ${g.name} 已取消全部 ${label} 模型`),
    },
    { key: "delete", label: "删除分组", danger: true, onSelect: () => setDeleteTarget(g) },
  ];

  // 账号归属区
  const unassignedLabel = defaultGroup ? `未挂组 · 按默认（${defaultGroup.name}）` : "未挂组 · 全部模型";
  const groupOptions = [
    { value: "", label: unassignedLabel },
    ...groups.map((g) => ({ value: g.id, label: g.name })),
  ];
  const usableOf = (a: ControlPlaneOperator): string => {
    const g = a.model_group_id ? groups.find((x) => x.id === a.model_group_id) : defaultGroup;
    if (!g) return "全部模型";
    return `Claude ${g.model_ids?.claude?.length ?? 0} / Codex ${g.model_ids?.codex?.length ?? 0}`;
  };
  const q = acctQuery.trim().toLowerCase();
  const shownAccounts = accounts.filter((a) => {
    if (acctFilter === "none" && a.model_group_id) return false;
    if (acctFilter !== "all" && acctFilter !== "none" && a.model_group_id !== acctFilter) return false;
    return !q || accountSearchable(a).includes(q);
  });

  const saveAccountGroup = (a: ControlPlaneOperator) => async (next: string) => {
    const prev = a.model_group_id ?? "";
    await setOperatorModelGroup(tk, a.id, next || null);
    accountsLoad.reload();
    const gname = groups.find((g) => g.id === next)?.name ?? next;
    notify({
      text: next ? `${accountName(a)} 已挂到 ${gname}` : `${accountName(a)} 已摘掉分组`,
      undo: {
        run: async () => {
          try {
            await setOperatorModelGroup(tk, a.id, prev || null);
            accountsLoad.reload();
          } catch (err) {
            notify({ text: `撤销失败：admin_operator_set_model_group · ${friendlyError(err)}`, tone: "error" });
          }
        },
      },
    });
  };

  const accountColumns: Column<ControlPlaneOperator>[] = [
    {
      key: "name",
      title: "账号",
      priority: 1,
      render: (a) => (
        <>
          <Link to={`/operators/${a.id}`}>{accountName(a)}</Link>
          {!a.active && <span className="pf-tag">已停用</span>}
        </>
      ),
    },
    { key: "kind", title: "类型", priority: 2, render: (a) => (a.kind === "ai" ? "数字员工" : "人") },
    {
      key: "group",
      title: "模型分组",
      priority: 1,
      render: (a) => (
        <InlineSelect
          label={`${accountName(a)} 的模型分组`}
          value={a.model_group_id ?? ""}
          options={groupOptions}
          onSave={saveAccountGroup(a)}
        />
      ),
    },
    { key: "usable", title: "实际可用模型", priority: 3, render: (a) => usableOf(a) },
  ];

  const err = (text: string, e: unknown) => new Error(`${text} · ${friendlyError(e)}`);
  const matrixNote: string | null = trusted
    ? rows.some((r) => r.status === "gone")
      ? "标「已下架」的模型上游已经没有，取消勾选即可移除。"
      : null
    : rows.some((r) => r.status === "unavailable")
      ? "上游目录没读到，无法判断标「目录不可用」的模型是否已下架；它们的勾选会原样保留。"
      : null;

  return (
    <div className="groups-page">
      <PageHeader
        title="模型分组"
        count={groups.length || undefined}
        readout={
          <ReadingLine
            items={[
              { key: "default", label: "默认分组", value: defaultGroup?.name ?? "无" },
              { key: "unassigned", label: "未挂组", value: accounts.filter((a) => !a.model_group_id).length },
            ]}
          />
        }
        actions={
          <>
            <button type="button" className="btn" onClick={reloadAll}>
              刷新
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setForm({ mode: "create" })}>
              新建分组
            </button>
          </>
        }
      />

      {groupsLoad.error ? <ErrorBar error={err("模型分组读取失败：admin_model_group_list", groupsLoad.error)} onRetry={reloadAll} /> : null}
      {accountsLoad.error ? <ErrorBar error={err("账号读取失败：admin_operator_list", accountsLoad.error)} onRetry={reloadAll} /> : null}
      {cfg.error ? <ErrorBar error={err("全局设置读取失败：admin_platform_settings_get", cfg.error)} onRetry={reloadAll} /> : null}

      <p className="pf-note">
        {list
          ? defaultGroup
            ? "没挂组的账号按默认分组算。勾选即保存，可撤销。"
            : "没设默认分组：没挂组的账号能看到目录里的全部模型。想把某个模型对所有人藏掉，先设一个默认分组。"
          : null}
      </p>

      <div className="pf-toolbar">
        <Segmented<ModelEngine>
          label="引擎"
          value={engine}
          options={[
            { value: "claude", label: MODEL_ENGINE_LABELS.claude },
            { value: "codex", label: MODEL_ENGINE_LABELS.codex },
          ]}
          onChange={(v) => setRememberedEngine(v)}
        />
        <span className="muted">
          {label}：每一个分组是一项，勾上 = 该分组的账号能用这个模型，共 {rows.length} 个模型
        </span>
      </div>
      {matrixNote && <p className="pf-note pf-warn">{matrixNote}</p>}

      <section className="pf-section" aria-label="授权矩阵">
        <div className="pf-section-head">
          <h2>授权矩阵</h2>
        </div>
        {!list && groupsLoad.loading ? (
          <p className="pf-note">加载中…</p>
        ) : groups.length === 0 ? (
          <p className="pf-note">还没有分组，所有账号都能看到目录里的全部模型。点「新建分组」。</p>
        ) : rows.length === 0 ? (
          <p className="pf-note">当期目录里还没有 {label} 模型。先到「模型目录」刷新目录。</p>
        ) : (
          <div className="groups-matrix-wrap">
            <table className="table groups-matrix" aria-label={`${label} 授权矩阵`}>
              <thead>
                <tr>
                  <th className="gm-model" scope="col">
                    模型
                  </th>
                  {groups.map((g) => (
                    <th key={g.id} scope="col">
                      <div className="gm-head">
                        <div className="gm-name">
                          {g.id === defaultId && <span>默认 · </span>}
                          {g.name}
                        </div>
                        <div className="muted">
                          {g.user_count ?? 0} 人 · {countOf(g)} 个模型
                        </div>
                        <MoreMenu items={menuFor(g)} label={`${g.name} 的操作`} />
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <th scope="row" className="gm-model">
                      <span>{r.name}</span>
                      {r.name !== r.id && <span className="mono muted"> {r.id}</span>}
                      {r.status === "gone" && <span className="pf-tag">已下架</span>}
                      {r.status === "unavailable" && <span className="pf-tag">目录不可用</span>}
                    </th>
                    {groups.map((g) => (
                      <td key={g.id}>
                        <input
                          type="checkbox"
                          aria-label={`${g.name} 放行 ${r.name}`}
                          checked={(g.model_ids?.[engine] ?? []).includes(r.id)}
                          disabled={busy.has(g.id)}
                          onChange={() => toggleCell(g, r)}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="pf-section" aria-label="账号归属">
        <div className="pf-section-head">
          <h2>账号归属</h2>
          <span className="muted">点「模型分组」那一列直接改挂；没挂组的账号按默认分组算。</span>
        </div>
        <div className="pf-toolbar">
          <select className="input" aria-label="分组筛选" value={acctFilter} onChange={(e) => setAcctFilter(e.target.value)}>
            <option value="all">全部</option>
            <option value="none">未挂组</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
          <input
            className="input groups-acct-search"
            placeholder="搜索账号"
            aria-label="搜索账号"
            value={acctQuery}
            onChange={(e) => setAcctQuery(e.target.value)}
          />
        </div>
        <Table<ControlPlaneOperator>
          label="账号归属"
          columns={accountColumns}
          rows={accountsLoad.data ? shownAccounts : undefined}
          rowKey={(a) => a.id}
          loading={accountsLoad.loading}
          emptyText={accounts.length === 0 ? "还没有账号" : "没有匹配的账号"}
        />
      </section>

      {form?.mode === "create" && (
        <GroupForm
          mode="create"
          groups={groups}
          onClose={() => setForm(null)}
          onSaved={(l) => {
            groupsLoad.setData(l);
            setForm(null);
          }}
        />
      )}
      {form?.mode === "rename" && (
        <GroupForm
          mode="rename"
          group={form.group}
          groups={groups}
          onClose={() => setForm(null)}
          onSaved={(l) => {
            groupsLoad.setData(l);
            setForm(null);
          }}
        />
      )}
      {members && (
        <GroupMembers
          group={members}
          groups={groups}
          accounts={accounts}
          onClose={() => setMembers(null)}
          onSaved={() => {
            accountsLoad.reload();
            groupsLoad.reload();
          }}
        />
      )}
      <ConfirmDialog
        open={!!deleteTarget}
        title={`删除分组 ${deleteTarget?.name ?? ""}？`}
        body={`挂在这个分组上的 ${deleteTarget?.user_count ?? 0} 个账号会回到未挂组状态（有默认分组按默认算，否则全放行）。`}
        confirmLabel="删除分组"
        danger
        busy={deleteBusy}
        error={deleteErr}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}

