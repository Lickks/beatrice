// 模型目录：Claude / Codex 两个引擎对等，各自一份目录与覆盖。
import { Dispatch, FormEvent, SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  clearGlobalEffortProbe,
  deleteGlobalModelOverride,
  getGlobalControlSettings,
  listNodes,
  MODEL_EFFORT_IDS,
  MODEL_EFFORT_LABELS,
  MODEL_ENGINE_LABELS,
  MODEL_ENGINES,
  probeGlobalModelEfforts,
  refreshGlobalCodexModelCatalog,
  refreshGlobalModelCatalog,
  setGlobalModelOneshot,
  setGlobalModelOverride,
  testGlobalModelConnection,
  type ControlSettings,
  type GlobalCatalogModel,
  type GlobalModelOverride,
  type ModelEngine,
} from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import Modal from "../../components/Modal";
import { Segmented, SettingsRow } from "../../components/ui";
import { IconPlay, IconRefresh } from "../../icons";
import {
  CLAUDE_CONTEXT_1M,
  CLAUDE_CONTEXT_STANDARD,
  Note,
  Sec,
  catalogMatchesAuthMode,
  claudeContextWindow,
  displayContextWindow,
  displayTime,
  effortSourceBadge,
  engineCatalog,
  engineCatalogMeta,
  engineCatalogModels,
  engineHasCatalog,
  engineOverrides,
  errorMessage,
  isClaudeModelId,
  notifyErr,
  notifyOk,
  savedAuthModes,
  shortWindow,
  testFailure,
} from "./common";

type ModelTestView = { ok: boolean; message: string; latencyMs?: number };
const perEngine = <T,>(v: T): Record<ModelEngine, T> => ({ claude: v, codex: v });

// 两个引擎的目录是各一桶（CP 按 mode × engine 各存一份，两份互不覆盖）。
// 刷新 RPC 立即返回 pending，探节点 + 收敛在 CP 后台 singleflight 里跑——前端轮询
// admin_platform_settings_get 等终态（loading 落下 / 120s 超时明确报失败）。
const CATALOG_SETTLE_TIMEOUT_MS = 130_000; // CP 侧 120s 看门狗 + 一轮轮询余量
const REFRESH_RPC = { claude: refreshGlobalModelCatalog, codex: refreshGlobalCodexModelCatalog };
const CATALOG_KEYS = {
  claude: { catalog: "catalog", meta: "catalog_meta" },
  codex: { catalog: "codex_catalog", meta: "codex_catalog_meta" },
} as const;

export default function CatalogSection({
  token,
  settings,
  setSettings,
}: {
  token: string;
  settings: ControlSettings | null;
  setSettings: Dispatch<SetStateAction<ControlSettings | null>>;
}) {
  const [nodeNames, setNodeNames] = useState<Record<string, string>>({});
  useEffect(() => {
    void listNodes(token)
      .then((nodes) => setNodeNames(Object.fromEntries(nodes.map((node) => [node.id, node.name]))))
      .catch(() => undefined);
  }, [token]);

  // 当前看哪个引擎；选中项跟着列表走，切引擎时清掉，不至于落到别的引擎的模型上。
  const [engine, setEngine] = useState<ModelEngine>("claude");
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(perEngine(false));
  const [status, setStatus] = useState(perEngine(""));
  const [testingModelId, setTestingModelId] = useState<string | null>(null);
  const [modelTests, setModelTests] = useState<Record<string, ModelTestView>>({});
  const [effortProbing, setEffortProbing] = useState(false);
  const testLock = useRef(false);
  const catalogPollToken = useRef<string | null>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [modelId, setModelId] = useState("");
  const [modelDisplayName, setModelDisplayName] = useState("");
  const [modelContextWindow, setModelContextWindow] = useState("");
  // 「手工添加模型」：上游目录没报也算可用，并出现在分组勾选候选里。
  const [modelManual, setModelManual] = useState(false);
  // 自定义档位：不勾 = 不自定义，按上报 / 探测 / 猜测；默认档由服务端在勾选里自动取。
  const [modelEfforts, setModelEfforts] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState("");
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [confirmDeleteModel, setConfirmDeleteModel] = useState<string | null>(null);

  const applySettings = setSettings;
  const authModes = savedAuthModes(settings);
  const authMode = authModes[engine];
  // 订阅模式的档位来自官方目录自报，探测无意义（探测打的是网关，探的不是同一个上游）。
  const isSubscriptionMode = authMode === "claude_subscription";
  const activeCatalog = engineCatalog(settings, engine);
  const meta = engineCatalogMeta(settings, engine);
  const overrides = engineOverrides(settings, engine);
  const hasCatalog = engineHasCatalog(settings, authMode, engine);

  useEffect(() => {
    if (settings === null || hasCatalog) return;
    const pollKey = `${token}:${authMode}:${engine}`;
    if (catalogPollToken.current === pollKey) return;
    catalogPollToken.current = pollKey;
    let cancelled = false;
    const deadline = Date.now() + 15_000;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const value = await getGlobalControlSettings(token);
        if (cancelled) return;
        setSettings((current) => ({ ...(current || value), ...value }));
        if (!engineHasCatalog(value, authMode, engine) && Date.now() < deadline) {
          timer = window.setTimeout(() => void poll(), 2_000);
        }
      } catch {
        if (!cancelled && Date.now() < deadline) {
          timer = window.setTimeout(() => void poll(), 2_000);
        }
      }
    };
    timer = window.setTimeout(() => void poll(), 2_000);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [token, authMode, engine, settings !== null && !hasCatalog]);

  // 模型目录 = 当期上游目录（含手工添加项，由服务端注入）。
  const models = useMemo(() => engineCatalogModels(settings, authMode, engine), [settings, authMode, engine]);
  const visibleModels = useMemo(() => {
    const keyword = modelFilter.trim().toLowerCase();
    if (!keyword) return models;
    return models.filter((model) => `${model.id} ${model.display_name || ""} ${model.name || ""}`.toLowerCase().includes(keyword));
  }, [models, modelFilter]);
  // 刷新目录、切认证模式后原来那个 id 可能已经没了，直接退回第一个。
  const selectedModel = visibleModels.find((model) => model.id === selectedModelId) || visibleModels[0];
  const editingClaudeModel = isClaudeModelId(modelId);
  const catalogModeMismatch = Boolean(
    (activeCatalog?.models?.length || activeCatalog?.model_ids?.length) && !catalogMatchesAuthMode(activeCatalog, authMode),
  );
  // 覆盖能不能编辑按当前引擎自己的模式：Claude 走订阅不影响 Codex 那份。
  const canEditOverrides = authMode === "gateway";
  const catalogPending = settings !== null && !hasCatalog && (meta.loading || meta.pending);

  const pollCatalogSettle = useCallback(
    async (target: ModelEngine): Promise<ControlSettings> => {
      const deadline = Date.now() + CATALOG_SETTLE_TIMEOUT_MS;
      let last = await getGlobalControlSettings(token);
      const isPending = (value: ControlSettings) => Boolean(engineCatalogMeta(value, target).loading);
      while (isPending(last) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        last = await getGlobalControlSettings(token);
      }
      return last;
    },
    [token],
  );

  const refreshCatalog = async () => {
    const target = engine;
    if (refreshing[target]) return;
    const label = target === "codex" ? "Codex 模型目录" : "模型目录";
    setRefreshing((cur) => ({ ...cur, [target]: true }));
    setStatus((cur) => ({ ...cur, [target]: "" }));
    try {
      await REFRESH_RPC[target](token); // 立即返回 pending，收敛在 CP 后台
      const settled = await pollCatalogSettle(target);
      const keys = CATALOG_KEYS[target];
      setSettings((current) => ({ ...(current || settled), [keys.catalog]: settled[keys.catalog], [keys.meta]: settled[keys.meta] }));
      const settledMeta = settled[keys.meta];
      const message = !settledMeta?.loading && settledMeta?.last_error ? `刷新失败：${settledMeta.last_error}` : `${label}已刷新`;
      setStatus((cur) => ({ ...cur, [target]: message }));
      (message.startsWith("刷新失败") ? notifyErr : notifyOk)(message);
    } catch (refreshError) {
      const message = `刷新失败：${errorMessage(refreshError)}`;
      setStatus((cur) => ({ ...cur, [target]: message }));
      notifyErr(message);
    } finally {
      setRefreshing((cur) => ({ ...cur, [target]: false }));
    }
  };

  const testModel = async (id: string) => {
    if (!id || testLock.current) return;
    testLock.current = true;
    const testKey = `${engine}:${id}`;
    setTestingModelId(testKey);
    try {
      const result = await testGlobalModelConnection(token, engine, id);
      setModelTests((current) => ({
        ...current,
        [testKey]: {
          ok: result.ok,
          latencyMs: result.latency_ms,
          message: result.ok ? "连接成功" : testFailure(result.code, result.status, result.detail),
        },
      }));
    } catch (testError) {
      setModelTests((current) => ({ ...current, [testKey]: { ok: false, message: testFailure(undefined, undefined, errorMessage(testError)) } }));
    } finally {
      testLock.current = false;
      setTestingModelId(null);
    }
  };

  // 探当前引擎目录里全部模型的档位真值。真打上游，靠 effortProbing 锁防连点。
  const probeEfforts = async () => {
    if (effortProbing) return;
    setEffortProbing(true);
    try {
      const result = await probeGlobalModelEfforts(token, engine);
      applySettings(result);
      const probed = result.effort_probe?.probed ?? 0;
      const failed = result.effort_probe?.failed ?? 0;
      notifyOk(
        failed
          ? `${MODEL_ENGINE_LABELS[engine]} 已探 ${probed} 个模型，${failed} 个探不出（保留原值）`
          : `${MODEL_ENGINE_LABELS[engine]} 已探 ${probed} 个模型的真实推理档位`,
      );
    } catch (probeError) {
      notifyErr(`档位探测失败：admin_global_effort_probe · ${errorMessage(probeError)}`);
    } finally {
      setEffortProbing(false);
    }
  };

  const clearEffortProbe = async () => {
    if (effortProbing) return;
    setEffortProbing(true);
    try {
      applySettings(await clearGlobalEffortProbe(token, engine));
      notifyOk(`${MODEL_ENGINE_LABELS[engine]} 的档位探测结果已清除`);
    } catch (clearError) {
      notifyErr(`清除档位探测失败：admin_global_effort_probe_clear · ${errorMessage(clearError)}`);
    } finally {
      setEffortProbing(false);
    }
  };

  const resetModelForm = () => {
    setEditingModelId(null);
    setModelId("");
    setModelDisplayName("");
    setModelContextWindow("");
    setModelManual(false);
    setModelEfforts([]);
    setModelOpen(false);
  };
  const editModel = (model: GlobalCatalogModel) => {
    const override = overrides[model.id];
    setEditingModelId(model.id);
    setModelId(model.id);
    setModelDisplayName(override?.display_name || model.display_name || "");
    setModelManual(Boolean(override?.manual));
    setModelEfforts(override?.efforts || []);
    const rawWindow = override?.context_window || model.context_window || "";
    setModelContextWindow(String(displayContextWindow(model.id, Number(rawWindow)) || rawWindow || ""));
    setModelOpen(true);
  };

  const saveModelOverride = async (event: FormEvent) => {
    event.preventDefault();
    const id = modelId.trim();
    const contextWindow = Number(modelContextWindow);
    if (!id) return notifyErr("模型 id 必填");
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return notifyErr("上下文窗口必须是正整数");
    const savedWindow = isClaudeModelId(id) ? claudeContextWindow(contextWindow) : contextWindow;
    const override: GlobalModelOverride = {
      display_name: modelDisplayName.trim() || null,
      context_window: savedWindow,
      manual: modelManual,
      efforts: modelEfforts.length ? modelEfforts : null,
    };
    setBusy(true);
    try {
      applySettings(await setGlobalModelOverride(token, engine, id, override));
      notifyOk(`模型 ${id} 在 ${MODEL_ENGINE_LABELS[engine]} 下的配置已保存`);
      resetModelForm();
    } catch (saveError) {
      notifyErr(`模型覆盖保存失败：admin_global_model_override_set · ${errorMessage(saveError)}`);
    } finally {
      setBusy(false);
    }
  };

  const toggleOneshot = async (id: string, oneshot: boolean) => {
    setBusy(true);
    try {
      applySettings(await setGlobalModelOneshot(token, engine, id, oneshot));
      notifyOk(oneshot ? `辅助模型已设为 ${id}（${MODEL_ENGINE_LABELS[engine]}）` : `已取消 ${id} 的辅助模型标记`);
    } catch (toggleError) {
      notifyErr(`辅助模型设置失败：admin_global_model_override_set · ${errorMessage(toggleError)}`);
    } finally {
      setBusy(false);
    }
  };

  const deleteModel = async (id: string) => {
    setConfirmDeleteModel(null);
    setBusy(true);
    try {
      applySettings(await deleteGlobalModelOverride(token, engine, id));
      notifyOk(`模型 ${id} 在 ${MODEL_ENGINE_LABELS[engine]} 下的覆盖已删除`);
      resetModelForm();
    } catch (deleteError) {
      notifyErr(`模型覆盖删除失败：admin_global_model_override_delete · ${errorMessage(deleteError)}`);
    } finally {
      setBusy(false);
    }
  };

  const activeRefreshing = refreshing[engine];
  const activeStatus = status[engine];

  return (
    <>
      <Sec
        title="模型目录"
        actions={
          <>
            <Segmented
              options={MODEL_ENGINES.map((e) => ({ value: e, label: MODEL_ENGINE_LABELS[e] }))}
              value={engine}
              onChange={(next) => {
                setEngine(next);
                setSelectedModelId(null);
                setModelFilter("");
              }}
            />
            <button type="button" className="secondary" disabled={activeRefreshing} onClick={() => void refreshCatalog()}>
              <IconRefresh />
              {activeRefreshing ? "刷新中..." : `刷新 ${MODEL_ENGINE_LABELS[engine]} 目录`}
            </button>
          </>
        }
      >
        {catalogPending && <Note>正在后台获取模型目录，其他设置可继续使用。</Note>}
        {catalogModeMismatch && <Note tone="warn">当前目录快照与认证模式不一致。等节点应用新配置后，再刷新模型目录。</Note>}
        {/* 有 last_error 时无论目录空不空都要显示：网关读不到恰恰是最需要看到原因的
            时候，而那时目录就是空的 —— 只按「目录非空」显示会把唯一的原因藏起来。 */}
        {!catalogModeMismatch && (hasCatalog || meta.last_error) && (
          <Note tone={meta.stale || meta.last_error ? "warn" : undefined}>
            {meta.stale ? (hasCatalog ? "当前展示上一次成功目录。" : "当前没有可用目录。") : "目录快照已就绪。"}
            {meta.fetched_at ? ` 获取时间：${displayTime(meta.fetched_at)}。` : ""}
            {meta.node_id ? ` 来源节点：${nodeNames[meta.node_id] || meta.node_id}。` : ""}
            {activeCatalog?.source ? ` 来源：${activeCatalog.source}。` : ""}
            {meta.last_error ? ` 最近刷新失败：${meta.last_error}` : ""}
          </Note>
        )}
        {activeStatus && <Note tone={activeStatus.startsWith("刷新失败") ? "err" : undefined}>{activeStatus}</Note>}
        <SettingsRow label={`${MODEL_ENGINE_LABELS[engine]} 档位探测`} desc={isSubscriptionMode ? "订阅模式的档位来自官方目录，无需探测。" : "会产生少量真实 token 消耗。"}>
          <button type="button" className="secondary" disabled={effortProbing || isSubscriptionMode} onClick={() => void probeEfforts()}>
            {effortProbing ? "探测中..." : `探测 ${MODEL_ENGINE_LABELS[engine]} 档位`}
          </button>
          {!isSubscriptionMode && (
            <button type="button" className="secondary" disabled={effortProbing} onClick={() => void clearEffortProbe()}>
              清除探测结果
            </button>
          )}
        </SettingsRow>
        <Note>连接测试会产生少量真实 token 消耗。</Note>
        <div className="model-browser">
          <div className="model-browser-list">
            <input className="model-browser-search" value={modelFilter} onChange={(event) => setModelFilter(event.target.value)} placeholder="搜索模型" aria-label="搜索模型" />
            <div className="model-browser-items">
              {visibleModels.length === 0 && (
                <p className="muted model-browser-empty">{catalogModeMismatch ? "目录与当前认证模式不一致" : models.length ? "没有匹配的模型" : "目录为空"}</p>
              )}
              {visibleModels.map((model) => {
                const override = overrides[model.id];
                const windowValue = displayContextWindow(model.id, override?.context_window || model.context_window);
                return (
                  <button key={model.id} type="button" className={`model-browser-item${model.id === selectedModel?.id ? " active" : ""}`} onClick={() => setSelectedModelId(model.id)}>
                    <span className="model-browser-item-name">
                      {override?.oneshot && <span className="model-browser-star" title="辅助模型">★</span>}
                      {override?.manual && <span className="model-browser-star" title="手工添加">＋</span>}
                      {override?.display_name || model.display_name || model.name || model.id}
                    </span>
                    <span className="model-browser-item-meta">{override?.manual ? "手工添加" : shortWindow(windowValue)}</span>
                  </button>
                );
              })}
            </div>
            {canEditOverrides && (
              <button type="button" className="secondary model-browser-add" onClick={() => setModelOpen(true)}>
                添加 / 覆盖模型
              </button>
            )}
          </div>
          <div className="model-browser-detail">
            {!selectedModel ? (
              <p className="muted">左边选一个模型查看详情。</p>
            ) : (
              (() => {
                const override = overrides[selectedModel.id];
                const overridden = Boolean(canEditOverrides && (selectedModel.override || (override && (override.display_name || override.context_window || override.manual || override.efforts?.length))));
                const isOneshot = Boolean(override?.oneshot);
                // 档位取目录里的值（自定义 > 上报 > 探测 > bundled > 启发式）。
                const efforts = selectedModel.efforts || [];
                const defaultEffort = selectedModel.default_effort || "";
                const effortSource = selectedModel.effort_source;
                const windowValue = displayContextWindow(selectedModel.id, override?.context_window || selectedModel.context_window);
                const displayName = override?.display_name || selectedModel.display_name || selectedModel.name || selectedModel.id;
                const testKey = `${engine}:${selectedModel.id}`;
                const test = modelTests[testKey];
                return (
                  <>
                    <div className="model-browser-head">
                      <div>
                        <h4>{displayName}</h4>
                        {displayName !== selectedModel.id && <p className="muted mono">{selectedModel.id}</p>}
                      </div>
                      <div className="model-browser-flags">
                        {isOneshot && <span className="badge strong">辅助模型</span>}
                        {override?.manual && <span className="badge strong">手工添加</span>}
                        {overridden && <span className="badge ok">已覆盖</span>}
                      </div>
                    </div>
                    <dl className="node-facts">
                      <div><dt>上下文窗口</dt><dd>{windowValue?.toLocaleString() || "-"}</dd></div>
                      <div>
                        <dt>推理强度</dt>
                        <dd>{efforts.length ? efforts.map((effort) => <span key={effort} className={`effort-chip${effort === defaultEffort ? " on" : ""}`}>{MODEL_EFFORT_LABELS[effort] || effort}</span>) : "-"}</dd>
                      </div>
                      <div><dt>档位来源</dt><dd>{effortSourceBadge(effortSource)}</dd></div>
                      <div><dt>来源</dt><dd>{overridden ? "手动配置" : activeCatalog?.source || "-"}</dd></div>
                      <div>
                        <dt>连接状态</dt>
                        <dd>
                          {testingModelId === testKey ? (
                            <span className="badge warn">测试中</span>
                          ) : test ? (
                            <span className={test.ok ? "model-test-result ok" : "model-test-result err"}>
                              <span className={`badge ${test.ok ? "ok" : "danger"}`}>{test.ok ? "成功" : "失败"}</span> {test.message}
                              {test.latencyMs !== undefined && <span className="muted"> · {test.latencyMs} ms</span>}
                            </span>
                          ) : (
                            <span className="muted">未测试</span>
                          )}
                        </dd>
                      </div>
                    </dl>
                    {effortSource?.detail && <p className="muted model-browser-hint">{effortSource.detail}</p>}
                    <div className="model-browser-actions">
                      <button type="button" disabled={busy} onClick={() => void toggleOneshot(selectedModel.id, !isOneshot)}>
                        {isOneshot ? "取消辅助模型" : "设为辅助模型"}
                      </button>
                      <button type="button" className="secondary" disabled={Boolean(testingModelId)} onClick={() => void testModel(selectedModel.id)}>
                        <IconPlay />测试连接
                      </button>
                      {canEditOverrides && (
                        <button type="button" className="secondary" disabled={busy} onClick={() => editModel(selectedModel)}>编辑</button>
                      )}
                      <span className="model-browser-spacer" />
                      {overridden && (
                        <button type="button" className="danger" disabled={busy} onClick={() => setConfirmDeleteModel(selectedModel.id)}>删除配置</button>
                      )}
                    </div>
                    <p className="muted model-browser-hint">辅助模型跑起标题、摘要这类碎活，每个引擎只能设一个。</p>
                  </>
                );
              })()
            )}
          </div>
        </div>
      </Sec>

      <Modal
        open={modelOpen}
        title={editingModelId ? `编辑模型 ${editingModelId}（${MODEL_ENGINE_LABELS[engine]}）` : `添加 / 覆盖模型（${MODEL_ENGINE_LABELS[engine]}）`}
        onClose={resetModelForm}
        footer={
          <>
            <button type="button" className="secondary" onClick={resetModelForm}>取消</button>
            <button type="submit" form="global-model-form" disabled={busy || !modelId.trim() || !modelContextWindow.trim()}>{busy ? "保存中..." : "保存"}</button>
          </>
        }
      >
        <form id="global-model-form" onSubmit={saveModelOverride}>
          <div className="row">
            <label style={{ flex: 1 }}>
              模型 id
              <input
                autoFocus
                value={modelId}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setModelId(nextId);
                  if (isClaudeModelId(nextId)) setModelContextWindow(String(claudeContextWindow(Number(modelContextWindow) || CLAUDE_CONTEXT_STANDARD)));
                }}
                disabled={Boolean(editingModelId)}
              />
            </label>
            <label>
              上下文窗口
              {editingClaudeModel ? (
                <select value={String(claudeContextWindow(Number(modelContextWindow) || CLAUDE_CONTEXT_STANDARD))} onChange={(event) => setModelContextWindow(event.target.value)}>
                  <option value={String(CLAUDE_CONTEXT_STANDARD)}>200,000（标准）</option>
                  <option value={String(CLAUDE_CONTEXT_1M)}>1,000,000（1M，需 extra usage）</option>
                </select>
              ) : (
                <input type="number" min="1000" max="10000000" value={modelContextWindow} onChange={(event) => setModelContextWindow(event.target.value)} />
              )}
            </label>
            <label>
              显示名
              <input value={modelDisplayName} onChange={(event) => setModelDisplayName(event.target.value)} />
            </label>
          </div>
          <label className="checkbox-inline" style={{ marginTop: ".6rem" }}>
            <input type="checkbox" checked={modelManual} onChange={(event) => setModelManual(event.target.checked)} />
            <span>手工添加</span>
          </label>
          <fieldset className="effort-picker">
            <legend>可用档位 <span className="muted">不勾 = 自动（上报 / 探测 / 按模型名推测）</span></legend>
            {MODEL_EFFORT_IDS[engine].map((effort) => (
              <label key={effort} className="checkbox-inline">
                <input
                  type="checkbox"
                  checked={modelEfforts.includes(effort)}
                  onChange={(event) => setModelEfforts((prev) => MODEL_EFFORT_IDS[engine].filter((id) => (id === effort ? event.target.checked : prev.includes(id))))}
                />
                <span>{MODEL_EFFORT_LABELS[effort] || effort}</span>
              </label>
            ))}
          </fieldset>
        </form>
      </Modal>
      <ConfirmDialog
        open={confirmDeleteModel !== null}
        title={`删除模型 ${confirmDeleteModel || ""} 的手动配置？`}
        body={<p className="muted">显示名、上下文窗口等手动配置会被清掉。</p>}
        confirmLabel="删除配置"
        danger
        busy={busy}
        onConfirm={() => {
          if (confirmDeleteModel) void deleteModel(confirmDeleteModel);
        }}
        onCancel={() => setConfirmDeleteModel(null)}
      />
    </>
  );
}
