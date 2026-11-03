// 模型目录（spec-B 第 2 节，/models）。
// 唯一主角：模型连不连得通（连通状态列）。唯一主动作：行末「测试」。
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import {
  clearGlobalEffortProbe,
  deleteGlobalModelOverride,
  getGlobalControlSettings,
  listNodes,
  probeGlobalModelEfforts,
  refreshGlobalCodexModelCatalog,
  refreshGlobalModelCatalog,
  setGlobalModelOneshot,
  testGlobalModelConnection,
  MODEL_ENGINE_LABELS,
  type ControlSettings,
  type GlobalCatalogModel,
  type GlobalModelOverride,
  type ModelEngine,
} from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { enumLabel } from "../../labels";
import { fmtTime } from "../../format";
import {
  ConfirmDialog,
  ErrorBar,
  MoreMenu,
  PageHeader,
  ReadingLine,
  Segmented,
  Table,
  useEscape,
  usePersistedState,
  useToast,
  type Column,
} from "../../ui";
import {
  authModeOf,
  catalogCount,
  catalogMismatch,
  catalogOf,
  connectionFailureFromError,
  connectionFailureText,
  isEngine,
  isSubscriptionMode,
  pollUntil,
  useLoad,
} from "./shared";
import { ModelDetail, ConnMark, effortLine, type CatalogRow, type TestState } from "./ModelDetail";
import { ModelFormModal, type OverrideDraft } from "./ModelFormModal";
import "./pages.css";
import "./models.css";

export function ModelsPage() {
  const [sp] = useSearchParams();
  const section = sp.get("section");
  if (section === "groups" || section === "quota") {
    const rest = new URLSearchParams(sp);
    rest.delete("section");
    const search = rest.toString() ? `?${rest.toString()}` : "";
    return <Navigate to={{ pathname: section === "groups" ? "/model-groups" : "/quotas", search }} replace />;
  }
  return <ModelCatalog />;
}

/** 把模型目录与覆盖叠成一份行数据。覆盖的显示名、窗口、档位、手工标记优先。 */
function buildRows(s: ControlSettings | undefined, engine: ModelEngine): CatalogRow[] {
  const { catalog } = catalogOf(s, engine);
  const overrides = s?.model_overrides?.[engine] ?? {};
  const oneshotId = s?.oneshot?.[engine] ?? null;
  const toRow = (m: GlobalCatalogModel): CatalogRow => {
    const ov = overrides[m.id];
    const efforts = ov?.efforts?.length ? ov.efforts : m.efforts ?? [];
    return {
      id: m.id,
      name: ov?.display_name || m.display_name || m.name || m.id,
      ctx: ov?.context_window ?? m.context_window ?? null,
      efforts,
      defaultEffort: m.default_effort ?? null,
      source: ov?.efforts?.length ? { source: "custom" } : m.effort_source ?? null,
      manual: !!(ov?.manual || m.manual),
      hasOverride: !!ov || !!m.override,
      overrideEfforts: ov?.efforts ?? [],
      overrideDisplayName: ov?.display_name ?? "",
      oneshot: oneshotId === m.id,
      catalogSource: catalog?.source ?? null,
    };
  };
  const list: GlobalCatalogModel[] = catalog?.models ?? (catalog?.model_ids ?? []).map((id) => ({ id }));
  const rows = list.map(toRow);
  const seen = new Set(rows.map((r) => r.id));
  // 手工添加但目录里没报的模型，也要出现在清单里。
  for (const [id, ov] of Object.entries(overrides)) {
    if (ov.manual && !seen.has(id)) rows.push(toRow({ id, manual: true, context_window: ov.context_window ?? null }));
  }
  return rows;
}

type TestMap = Record<string, TestState>;

function ModelCatalog() {
  const { token } = useAuth();
  const tk = token ?? "";
  const notify = useToast();
  const [sp, setSp] = useSearchParams();
  const [remembered, setRemembered] = usePersistedState<string>("models-engine", "claude");
  const urlEngine = sp.get("engine");
  const engine: ModelEngine = isEngine(urlEngine) ? urlEngine : isEngine(remembered) ? remembered : "claude";
  const label = MODEL_ENGINE_LABELS[engine];
  const modelParam = sp.get("model");

  const cfg = useLoad(() => getGlobalControlSettings(tk), [tk]);
  const nodes = useLoad(() => listNodes(tk), [tk]);
  const s = cfg.data;
  const { catalog, meta } = catalogOf(s, engine);
  const mode = authModeOf(s, engine);
  const sub = isSubscriptionMode(mode);
  const count = catalogCount(catalog);
  const loadingCatalog = !!(meta?.loading || meta?.pending);
  const mismatch = catalogMismatch(catalog, meta, mode);
  const nodeName = (id: string | null | undefined) => (id ? nodes.data?.find((n) => n.id === id)?.name ?? id : null);

  const [query, setQuery] = useState("");
  const [tests, setTests] = useState<TestMap>({});
  const [refreshing, setRefreshing] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeOpen, setProbeOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<CatalogRow | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState<string | null>(null);
  const [oneshotBusy, setOneshotBusy] = useState(false);
  const [formDraft, setFormDraft] = useState<OverrideDraft | null>(null);
  const followRef = useRef(0);

  // 窗口切换引擎时作废上一轮目录跟随。
  useEffect(() => () => void (followRef.current += 1), [engine]);

  /** 每 2 秒读一次设置，直到目录不再加载中或超时。 */
  const follow = useCallback(
    (eng: ModelEngine, maxMs: number, onDone: (r: { settings?: ControlSettings; timedOut: boolean; error?: unknown }) => void) => {
      const ticket = ++followRef.current;
      const start = Date.now();
      const tick = async () => {
        try {
          const next = await getGlobalControlSettings(tk);
          if (followRef.current !== ticket) return;
          cfg.setData(next);
          const m = catalogOf(next, eng).meta;
          if (!(m?.loading || m?.pending)) return onDone({ settings: next, timedOut: false });
        } catch (error) {
          if (followRef.current !== ticket) return;
          return onDone({ timedOut: false, error });
        }
        if (Date.now() - start >= maxMs) return onDone({ timedOut: true });
        window.setTimeout(() => {
          if (followRef.current === ticket) void tick();
        }, 2000);
      };
      void tick();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tk],
  );

  // 进入页面或切换引擎时，目录还在后台获取：最多等 15 秒（每引擎只起一次）。
  const initFollow = useRef<ModelEngine | null>(null);
  useEffect(() => {
    if (!s || count > 0 || !loadingCatalog) {
      initFollow.current = null;
      return;
    }
    if (initFollow.current === engine) return;
    initFollow.current = engine;
    follow(engine, 15_000, () => undefined);
  }, [engine, s, count, loadingCatalog, follow]);

  const rows = useMemo(() => buildRows(s, engine), [s, engine]);
  const q = query.trim().toLowerCase();
  const filtered = q
    ? rows.filter((r) => [r.id, r.name, r.overrideDisplayName].some((x) => x.toLowerCase().includes(q)))
    : rows;
  const detail = modelParam ? rows.find((r) => r.id === modelParam) ?? null : null;
  const testKey = (id: string) => `${engine}:${id}`;
  const testing = Object.values(tests).some((t) => t.status === "testing");

  const readout = useMemo(() => {
    let ok = 0;
    let fail = 0;
    for (const r of rows) {
      const t = tests[testKey(r.id)];
      if (t?.status === "ok") ok += 1;
      else if (t?.status === "fail") fail += 1;
    }
    return { ok, fail, untested: rows.length - ok - fail };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, tests, engine]);

  const switchEngine = (next: ModelEngine) => {
    if (next === engine) return;
    setRemembered(next);
    setQuery("");
    setSp({ engine: next }, { replace: true });
  };

  const openModel = (id: string) => {
    const next = new URLSearchParams(sp);
    next.set("engine", engine);
    next.set("model", id);
    setSp(next);
  };
  const closeModel = () => {
    const next = new URLSearchParams(sp);
    next.delete("model");
    setSp(next, { replace: true });
  };
  useEscape(!!detail && !probeOpen && !deleteTarget && !formDraft, closeModel);

  // 行间键盘：上下方向键在行之间移动焦点，回车由表格打开详情。
  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const trs = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("tr.is-row"));
    const i = trs.indexOf(document.activeElement as HTMLElement);
    const target = i < 0 ? trs[0] : trs[i + (e.key === "ArrowDown" ? 1 : -1)];
    if (target) {
      e.preventDefault();
      target.focus();
    }
  };

  const runTest = async (row: CatalogRow) => {
    const key = testKey(row.id);
    setTests((t) => ({ ...t, [key]: { status: "testing" } }));
    try {
      const r = await testGlobalModelConnection(tk, engine, row.id);
      const st: TestState = r.ok
        ? { status: "ok", ms: r.latency_ms ?? 0 }
        : { status: "fail", reason: connectionFailureText({ code: r.code, status: r.status, text: r.detail }) };
      setTests((t) => ({ ...t, [key]: st }));
    } catch (err) {
      setTests((t) => ({ ...t, [key]: { status: "fail", reason: connectionFailureFromError(err) } }));
    }
  };

  const refreshCatalog = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await (engine === "claude" ? refreshGlobalModelCatalog(tk) : refreshGlobalCodexModelCatalog(tk));
    } catch (err) {
      setRefreshing(false);
      notify({ text: `${label}刷新失败：${friendlyError(err)}`, tone: "error" });
      return;
    }
    follow(engine, 130_000, ({ settings, timedOut, error }) => {
      setRefreshing(false);
      if (error) return notify({ text: `${label}刷新失败：${friendlyError(error)}`, tone: "error" });
      if (timedOut) return notify({ text: `${label}目录仍在后台获取，稍后再刷新查看`, tone: "error" });
      const lastErr = settings ? catalogOf(settings, engine).meta?.last_error : null;
      if (lastErr) notify({ text: `${label}刷新失败：${lastErr}`, tone: "error" });
      else notify({ text: `${label}已刷新` });
    });
  };

  const runProbe = async () => {
    setProbing(true);
    try {
      const res = await probeGlobalModelEfforts(tk, engine);
      cfg.setData(res);
      const p = res.effort_probe;
      if (p && p.failed > 0) notify({ text: `${label} 已探 ${p.probed} 个模型，${p.failed} 个探不出（保留原值）` });
      else notify({ text: `${label} 已探 ${p?.probed ?? 0} 个模型的真实推理档位` });
    } catch (err) {
      notify({ text: `档位探测失败：admin_global_effort_probe · ${friendlyError(err)}`, tone: "error" });
    } finally {
      setProbing(false);
      setProbeOpen(false);
    }
  };

  const clearProbe = async () => {
    try {
      cfg.setData(await clearGlobalEffortProbe(tk, engine));
      notify({ text: `${label} 的探测结果已清除，档位回落到上报 / 自带目录 / 推测` });
    } catch (err) {
      notify({ text: `清除探测结果失败：admin_global_effort_probe_clear · ${friendlyError(err)}`, tone: "error" });
    }
  };

  const toggleOneshot = async (row: CatalogRow) => {
    setOneshotBusy(true);
    try {
      cfg.setData(await setGlobalModelOneshot(tk, engine, row.id, !row.oneshot));
      notify({ text: row.oneshot ? `已取消 ${row.name} 的辅助模型标记` : `辅助模型已设为 ${row.name}（${label}）` });
    } catch (err) {
      notify({ text: `辅助模型设置失败：admin_global_model_override_set · ${friendlyError(err)}`, tone: "error" });
    } finally {
      setOneshotBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteErr(null);
    try {
      cfg.setData(await deleteGlobalModelOverride(tk, engine, deleteTarget.id));
      notify({ text: `模型 ${deleteTarget.name} 的手动配置已删除` });
      setDeleteTarget(null);
    } catch (err) {
      setDeleteErr(`删除失败：admin_global_model_override_delete · ${friendlyError(err)}`);
    } finally {
      setDeleteBusy(false);
    }
  };

  const openForm = (draft: OverrideDraft) => setFormDraft(draft);

  const columns: Column<CatalogRow>[] = [
    {
      key: "name",
      title: "模型",
      priority: 1,
      render: (r) => (
        <>
          <span>{r.name}</span>
          {r.name !== r.id && <span className="mono muted"> {r.id}</span>}
        </>
      ),
    },
    {
      key: "conn",
      title: "连通状态",
      priority: 1,
      render: (r) => <ConnMark test={tests[testKey(r.id)]} />,
    },
    { key: "efforts", title: "推理档位", priority: 3, render: (r) => effortLine(r.efforts, r.defaultEffort) },
    {
      key: "act",
      title: "",
      align: "right",
      priority: 1,
      render: (r) => (
        <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="btn"
            disabled={testing}
            onClick={() => void runTest(r)}
          >
            {tests[testKey(r.id)]?.status === "testing" ? "测试中…" : "测试"}
          </button>
        </span>
      ),
    },
  ];

  const emptyText =
    count === 0
      ? loadingCatalog
        ? "正在获取目录…"
        : mismatch
          ? "目录与当前认证模式不一致，请刷新"
          : "还没有目录。"
      : "没有匹配的模型";

  const menuItems = sub
    ? []
    : [
        {
          key: "clear",
          label: "清除探测结果",
          disabled: count === 0 || probing,
          disabledReason: count === 0 ? "目录为空" : "探测中",
          onSelect: () => void clearProbe(),
        },
      ];

  const sourceLine = (() => {
    if (!s) return null;
    if (loadingCatalog && count === 0) return "正在后台获取 " + label + " 模型目录，其他页面可继续使用";
    if (count > 0 && !mismatch && meta) {
      const from = enumLabel(catalog?.source);
      return `${meta.stale ? "（上一次成功的目录 · 陈旧时）" : ""}${from} · 获取于 ${fmtTime(meta.fetched_at)}`;
    }
    return null;
  })();

  const err = cfg.error ? new Error(`全局设置读取失败：admin_platform_settings_get · ${friendlyError(cfg.error)}`) : null;

  return (
    <div className="models-page">
      <PageHeader
        title="模型目录"
        count={count > 0 ? count : undefined}
        readout={
          <ReadingLine
            items={[
              { key: "ok", label: "● 成功", value: readout.ok, tone: "ok" },
              { key: "fail", label: "■ 失败", value: readout.fail, tone: "bad" },
              { key: "untested", label: "○ 未测试", value: readout.untested, tone: "off" },
            ]}
          />
        }
        actions={
          <>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => openForm({ id: "", editing: false, displayName: "", context: null, manual: true, efforts: [] })}
              disabled={sub}
              title={sub ? "订阅认证下模型配置以官方目录为准，不能手工添加" : undefined}
            >
              添加模型
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setProbeOpen(true)}
              disabled={sub || count === 0 || probing}
              title={sub ? "订阅模式的档位来自官方目录，无需探测" : undefined}
            >
              {probing ? "探测中…" : "探测档位"}
            </button>
            <button type="button" className="btn" onClick={() => void refreshCatalog()} disabled={refreshing}>
              {refreshing ? "刷新中…" : "刷新目录"}
            </button>
            {menuItems.length > 0 && <MoreMenu items={menuItems} />}
          </>
        }
      />

      {err && <ErrorBar error={err} onRetry={cfg.reload} />}
      {meta?.last_error && !loadingCatalog && (
        <ErrorBar error={new Error(`最近一次刷新失败：${meta.last_error}`)} onRetry={() => void refreshCatalog()} />
      )}

      <div className="pf-toolbar">
        <Segmented<ModelEngine>
          label="引擎"
          value={engine}
          options={[
            { value: "claude", label: MODEL_ENGINE_LABELS.claude },
            { value: "codex", label: MODEL_ENGINE_LABELS.codex },
          ]}
          onChange={switchEngine}
        />
        <input
          className="input models-search"
          placeholder="搜索模型"
          aria-label="搜索模型"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="muted">共 {filtered.length} 个</span>
      </div>

      {sourceLine && <p className="pf-note">{sourceLine}</p>}
      {mismatch && <p className="pf-note pf-warn">目录与当前认证模式不一致，等节点应用新配置后再刷新。</p>}
      {!loadingCatalog && count === 0 && s && (
        <p className="pf-note">
          还没有目录。 <button type="button" className="link" onClick={() => void refreshCatalog()}>刷新目录</button>
        </p>
      )}
      {sub && <p className="pf-note">订阅模式的档位来自官方目录，无需探测；订阅认证下模型配置以官方目录为准，不能手工添加。</p>}

      <div className={`models-body${detail ? " has-detail" : ""}`}>
        <div className="models-list" onKeyDown={onListKey}>
          <Table<CatalogRow>
            label="模型目录"
            columns={columns}
            rows={cfg.data ? filtered : undefined}
            rowKey={(r) => r.id}
            onRowClick={(r) => openModel(r.id)}
            selectedKey={modelParam}
            loading={!cfg.data && cfg.loading}
            error={!cfg.data ? cfg.error : undefined}
            onRetry={cfg.reload}
            emptyText={emptyText}
          />
        </div>
        {detail && (
          <ModelDetail
            row={detail}
            engineLabel={label}
            sourceNode={nodeName(meta?.node_id)}
            sub={sub}
            test={tests[testKey(detail.id)]}
            testing={testing}
            oneshotBusy={oneshotBusy}
            onTest={() => void runTest(detail)}
            onClose={closeModel}
            onEdit={() =>
              openForm({
                id: detail.id,
                editing: true,
                displayName: detail.overrideDisplayName,
                context: detail.ctx,
                manual: detail.manual,
                efforts: detail.overrideEfforts,
              })
            }
            onToggleOneshot={() => void toggleOneshot(detail)}
            onDeleteOverride={() => {
              setDeleteErr(null);
              setDeleteTarget(detail);
            }}
          />
        )}
      </div>

      <ConfirmDialog
        open={probeOpen}
        title={`探测 ${label} 的推理档位？`}
        body="会对目录每个模型真实请求一次上游，产生少量 Token 消耗；探不出的保留原值。"
        confirmLabel="探测"
        busy={probing}
        onConfirm={() => void runProbe()}
        onCancel={() => setProbeOpen(false)}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        title={`删除模型 ${deleteTarget?.name ?? ""} 的手动配置？`}
        body="显示名、上下文窗口、自定义档位等会被清掉，回到上游目录的值。"
        confirmLabel="删除覆盖"
        danger
        busy={deleteBusy}
        error={deleteErr}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />

      {formDraft && (
        <ModelFormModal
          engine={engine}
          draft={formDraft}
          onClose={() => setFormDraft(null)}
          onSaved={(settings, id) => {
            cfg.setData(settings);
            setFormDraft(null);
            openModel(id);
          }}
        />
      )}
    </div>
  );
}
