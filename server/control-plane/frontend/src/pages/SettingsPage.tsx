import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  createModelGroup,
  deleteGlobalModelOverride,
  deleteModelGroup,
  getGlobalControlSettings,
  listModelGroups,
  setDefaultModelGroup,
  listClientReleases,
  listOperators,
  listTokenQuotas,
  setOperatorModelGroup,
  setOperatorNodeTokenQuota,
  type TokenQuotaRow,
  type ControlPlaneOperator,
  refreshGlobalCodexModelCatalog,
  refreshGlobalModelCatalog,
  clearGlobalEffortProbe,
  probeGlobalModelEfforts,
  MODEL_ENGINE_LABELS,
  MODEL_ENGINES,
  MODEL_EFFORT_LABELS,
  setGlobalModelOneshot,
  setGlobalModelOverride,
  testGlobalModelConnection,
  updateGlobalControlSettings,
  type ClientRelease,
  type ControlSettings,
  type ControlSettingsPatch,
  type EffortSource,
  type GlobalCatalogModel,
  type GlobalModelCatalog,
  type GlobalModelCatalogMeta,
  type GlobalModelOverride,
  type ModelEngine,
  type ModelGroup,
  type ModelGroupOverride,
} from "../api";
import { updateModelGroup } from "../api";
import { useAuth } from "../auth";
import ConfirmDialog from "../components/ConfirmDialog";
import Modal from "../components/Modal";
import { IconPlay, IconRefresh } from "../icons";

type TabId = "overview" | "connection" | "models" | "groups" | "quota" | "policy" | "storage";
type ModelTestView = { ok: boolean; message: string; latencyMs?: number };

type FormState = {
  publicUrl: string;
  authMode: string;
  // Codex 的认证模式单独一维：Claude 走订阅、Codex 走网关要能同时成立。
  codexAuthMode: string;
  gatewayUrl: string;
  gatewayKey: string;
  maxLiveSessions: string;
  sessionIdleMinutes: string;
  reapIntervalSeconds: string;
  uploadMaxMb: string;
  uploadSshEnabled: boolean;
  workspaceQuotaEnabled: boolean;
  workspaceQuotaMb: string;
  tokenQuotaM: string;
  gitlabUrl: string;
  gitlabProject: string;
  gitlabToken: string;
  controlTtlDays: string;
  nodeAccessMinutes: string;
  nodeAdminMinutes: string;
};

const TABS: Array<{ id: TabId; label: string }> = [
  { id: "overview", label: "总览" },
  { id: "models", label: "模型与认证" },
  { id: "groups", label: "模型分组" },
  { id: "quota", label: "token 额度" },
  { id: "connection", label: "连接" },
  { id: "policy", label: "运行策略" },
  { id: "storage", label: "安全与存储" },
];

const AUTH_LABELS: Record<string, string> = {
  gateway: "gateway - 网关认证",
  claude_subscription: "claude_subscription - 节点订阅认证",
};
const CLAUDE_CONTEXT_STANDARD = 200_000;
const CLAUDE_CONTEXT_1M = 1_000_000;
const TEST_ERROR_LABELS: Record<string, string> = {
  AUTH_INVALID: "API Key 无效或未授权",
  AUTH_FORBIDDEN: "无权访问该模型",
  MODEL_NOT_FOUND: "模型不存在或无权使用",
  RATE_LIMITED: "上游限流，请稍后重试",
  QUOTA_EXCEEDED: "额度不足或已达到用量上限",
  ENDPOINT_NOT_FOUND: "上游不支持 Messages 接口",
  WIRE_INCOMPATIBLE: "上游 Messages 协议不兼容",
  UPSTREAM_ERROR: "上游服务异常",
  UPSTREAM_UNREACHABLE: "无法连接上游服务",
  TIMEOUT: "连接上游超时",
  INVALID_RESPONSE: "上游响应格式异常",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** token 数按中文量级显示，与账号详情页一致 */
function tokens(value: unknown): string {
  const n = Number(value || 0);
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)}亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(2)}万`;
  return String(n);
}

function positiveNumber(value: string, label: string): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${label}必须大于 0`);
  return number;
}

function toForm(settings: ControlSettings): FormState {
  const controlTtl = settings.control_session_ttl_sec ?? settings.sessions?.control_ttl_sec;
  const nodeAccessTtl = settings.node_access_token_ttl_sec ?? settings.sessions?.node_access_ttl_sec;
  const nodeAdminTtl = settings.node_admin_token_ttl_sec ?? settings.sessions?.node_admin_ttl_sec;
  return {
    publicUrl: settings.public_base_url || "",
    authMode: settings.auth?.mode || settings.engine?.mode || "gateway",
    codexAuthMode: settings.auth?.engines?.codex || settings.auth?.mode || settings.engine?.mode || "gateway",
    gatewayUrl: settings.gateway?.base_url || "",
    gatewayKey: settings.gateway?.api_key || "",
    maxLiveSessions: String(settings.session_policy?.max_live ?? 5),
    sessionIdleMinutes: String(Math.round((settings.session_policy?.idle_ms ?? 1_800_000) / 60_000)),
    reapIntervalSeconds: String(Math.round((settings.session_policy?.reap_interval_ms ?? 60_000) / 1000)),
    uploadMaxMb: String(Math.round((settings.upload?.max_bytes ?? 500 * 1024 * 1024) / 1024 / 1024)),
    uploadSshEnabled: settings.upload?.ssh_enabled === true,
    workspaceQuotaEnabled: settings.workspace?.quota_enabled === true,
    workspaceQuotaMb: String(Math.round((settings.workspace?.quota_bytes ?? 5 * 1024 * 1024 * 1024) / 1024 / 1024)),
    tokenQuotaM: String((settings.token_quota?.quota_5h ?? 0) / 1e6),
    gitlabUrl: settings.gitlab?.base_url || "",
    gitlabProject: settings.gitlab?.project_path || "",
    gitlabToken: settings.gitlab?.token || "",
    controlTtlDays: controlTtl ? String(controlTtl / 86_400) : "30",
    nodeAccessMinutes: nodeAccessTtl ? String(nodeAccessTtl / 60) : "15",
    nodeAdminMinutes: nodeAdminTtl ? String(nodeAdminTtl / 60) : "5",
  };
}

function catalogMatchesAuthMode(
  catalog: { source?: string | null; auth_mode?: string | null } | null | undefined,
  authMode: string,
): boolean {
  const catalogMode = catalog?.auth_mode || "";
  if (catalogMode) return catalogMode === authMode;
  const catalogSource = catalog?.source || "";
  if (!catalogSource) return false;
  if (authMode === "claude_subscription") return /^(anthropic|subscription|static)/.test(catalogSource);
  return /^(gateway|fallback)/.test(catalogSource);
}

function engineCatalog(settings: ControlSettings | null, engine: ModelEngine): GlobalModelCatalog | undefined {
  return engine === "codex" ? settings?.codex_catalog : settings?.catalog;
}

function engineCatalogModels(
  settings: ControlSettings | null,
  authMode: string,
  engine: ModelEngine,
): GlobalCatalogModel[] {
  const catalog = engineCatalog(settings, engine);
  if (!catalogMatchesAuthMode(catalog, authMode)) return [];
  if (catalog?.models?.length) return catalog.models;
  return (catalog?.model_ids || []).map((id: string) => ({ id }));
}

function engineCatalogMeta(settings: ControlSettings | null, engine: ModelEngine): GlobalModelCatalogMeta {
  return (engine === "codex" ? settings?.codex_catalog_meta : settings?.catalog_meta) || {};
}

function engineHasCatalog(
  settings: ControlSettings | null,
  authMode: string,
  engine: ModelEngine,
): boolean {
  const catalog = engineCatalog(settings, engine);
  if (!catalogMatchesAuthMode(catalog, authMode)) return false;
  return Boolean(catalog?.models?.length || catalog?.model_ids?.length);
}

function engineOverrides(
  settings: ControlSettings | null,
  engine: ModelEngine,
): Record<string, GlobalModelOverride> {
  return settings?.model_overrides?.[engine] || {};
}

function displayTime(value?: string | null): string {
  if (!value) return "";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString("zh-CN", { hour12: false });
}

function isClaudeModelId(modelId: string): boolean {
  const bare = modelId.replace(/\[[^\]]*\]$/, "").trim().toLowerCase();
  return bare.startsWith("claude") || bare === "opus" || bare === "sonnet" || bare === "haiku";
}

function claudeContextWindow(value: number): number {
  return value >= CLAUDE_CONTEXT_1M ? CLAUDE_CONTEXT_1M : CLAUDE_CONTEXT_STANDARD;
}

function shortWindow(value?: number): string {
  if (!value) return "";
  if (value >= 1_000_000) return `${Math.round(value / 1_000_000)}M`;
  return `${Math.round(value / 1000)}K`;
}

function displayContextWindow(modelId: string, value?: number | null): number | undefined {
  if (value == null || !Number.isFinite(value) || value <= 0) return undefined;
  return isClaudeModelId(modelId) ? claudeContextWindow(value) : value;
}

/** 档位来源徽标：真值（实测减法 / 上报 / codex 自带目录）与猜测（基线未核实）一眼可分。
 *
 * 探测**只在 per-model 基线上做减法**：基线按模型给（codex 自带目录 > 按模型名），
 * 探测只拿掉上游明确拒绝的档。所以两个结论分开标：
 * - ``confidence``：high = 真拿掉了档（有模型级证据，标「实测」）；low = 上游一个都没拒，
 *   集合就是基线、没获模型级核实（标「推测（未核实）」）。这跟「网关是否校验 effort」是
 *   两件事，不能混。
 * - ``native_effort_effective``：该引擎原生通道（Claude→messages、Codex→responses）认不认
 *   effort。false 时档位本身可能对，但该引擎经这条网关发送时 effort 可能不生效，要单独提醒。
 */
function effortSourceBadge(source: EffortSource | null | undefined) {
  if (!source) return <span className="muted">-</span>;
  switch (source.source) {
    case "probe": {
      const channelMuted = source.native_effort_effective === false;
      const lowConf = source.confidence === "low";
      const protocolLabel =
        source.native_protocol === "messages" ? "Anthropic 端点" : `${source.native_protocol} 端点`;
      const rejected = source.rejected || [];
      const rejectedHint = rejected.length
        ? `上游拒绝了 ${rejected.join("、")}，已从基线里去掉`
        : "上游未拒绝基线里的任何档，档位为基线值";
      return (
        <>
          <span
            className={lowConf ? "badge warn" : "badge ok"}
            title={lowConf ? rejectedHint : source.detail || undefined}
          >
            {lowConf ? "推测（未核实）" : "实测"}
          </span>
          {channelMuted && (
            <span
              className="badge warn"
              title={source.channel_note || `${protocolLabel}不识别 effort`}
            >
              {protocolLabel}不识别 effort
            </span>
          )}
        </>
      );
    }
    case "reported":
      return <span className="badge">目录上报</span>;
    case "bundled":
      return <span className="badge">Codex 自带目录</span>;
    default:
      return <span className="badge warn" title="上游未提供能力信息，按模型名基线，可能不准">推测（未探测）</span>;
  }
}

function testFailure(code?: string, status?: number | string, detail?: string): string {
  if (code && TEST_ERROR_LABELS[code]) return TEST_ERROR_LABELS[code];
  const signature = `${status || ""} ${detail || ""}`.toLowerCase();
  const statusNumber = Number(status);
  if (statusNumber === 401 || /unauthorized|authentication|invalid.api.key/.test(signature)) return "API Key 无效或未授权";
  if (statusNumber === 403 || /forbidden|permission.denied/.test(signature)) return "无权访问该模型";
  if (statusNumber === 404 || /not.found/.test(signature)) return "模型不存在或无权使用";
  if (statusNumber === 429 || /rate.limit/.test(signature)) return "上游限流，请稍后重试";
  if (statusNumber >= 500 || /upstream|service.unavailable|bad gateway/.test(signature)) return "上游服务异常";
  if (/timeout|timed out/.test(signature)) return "连接上游超时";
  if (/network|connection|fetch failed|dns|econn/.test(signature)) return "无法连接上游服务";
  return detail || "连接测试失败，请检查模型与上游配置";
}

export default function SettingsPage() {
  const { token } = useAuth();
  const [settings, setSettings] = useState<ControlSettings | null>(null);
  const [form, setForm] = useState<FormState>(() => toForm({}));
  const [release, setRelease] = useState<ClientRelease | null>(null);
  const [tab, setTab] = useState<TabId>("overview");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [releaseError, setReleaseError] = useState("");
  const [busy, setBusy] = useState(false);
  const [gatewayKeyDirty, setGatewayKeyDirty] = useState(false);
  const [gitlabTokenDirty, setGitlabTokenDirty] = useState(false);
  const [showGatewayKey, setShowGatewayKey] = useState(false);
  const [showGitlabToken, setShowGitlabToken] = useState(false);
  const [catalogRefreshing, setCatalogRefreshing] = useState(false);
  const [catalogStatus, setCatalogStatus] = useState("");
  const [codexCatalogRefreshing, setCodexCatalogRefreshing] = useState(false);
  const [codexCatalogStatus, setCodexCatalogStatus] = useState("");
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
  const [modelFilter, setModelFilter] = useState("");
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  // 模型与认证页当前看哪个引擎。两个引擎的目录与覆盖是各自独立的一份，所以切 tab
  // 等于切数据源；选中项也按引擎各记一个，切回来不至于落到别的引擎的模型上。
  const [catalogEngine, setCatalogEngine] = useState<ModelEngine>("claude");
  const [confirmDeleteModel, setConfirmDeleteModel] = useState<string | null>(null);
  const [confirmClearSecret, setConfirmClearSecret] = useState<"gateway" | "gitlab" | null>(null);
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  // 分组页的覆盖快照（含 manual 标记）。模型目录本身来自当期目录（settings），
  // 不再有登记表可读。
  const [groupOverrides, setGroupOverrides] = useState<
    Partial<Record<ModelEngine, Record<string, ModelGroupOverride>>>
  >({});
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
  const [quotaRows, setQuotaRows] = useState<TokenQuotaRow[]>([]);
  const [quotaResetsAt, setQuotaResetsAt] = useState<number | null>(null);
  const [quotaNodeErrors, setQuotaNodeErrors] = useState<Array<{ node_id: string; node_name?: string; error: string }>>([]);
  const [quotaError, setQuotaError] = useState("");
  const [quotaSelection, setQuotaSelection] = useState<string[]>([]);
  const [bulkMode, setBulkMode] = useState<"global" | "custom" | "unlimited">("global");
  const [bulkQuotaM, setBulkQuotaM] = useState("");

  const loadQuotas = useCallback(async () => {
    if (!token) return;
    try {
      const result = await listTokenQuotas(token);
      setQuotaRows(result.operators || []);
      setQuotaResetsAt(result.resets_at ?? null);
      setQuotaNodeErrors(result.errors || []);
      setQuotaError("");
    } catch (loadError) {
      setQuotaError(`额度读取失败：admin_token_quota_list · ${errorMessage(loadError)}`);
    }
  }, [token]);

  const applyBulkQuota = async () => {
    if (!token || !quotaSelection.length) return;
    const value = bulkMode === "global" ? null : bulkMode === "unlimited" ? 0 : Math.round(Number(bulkQuotaM) * 1e6);
    setBusy(true);
    setQuotaError("");
    const failures: string[] = [];
    try {
      for (const userId of quotaSelection) {
        try {
          await setOperatorNodeTokenQuota(token, userId, value);
        } catch (saveError) {
          const row = quotaRows.find((item) => item.user_id === userId);
          failures.push(`${row?.username || userId}（${errorMessage(saveError)}）`);
        }
      }
      const done = quotaSelection.length - failures.length;
      setNotice(`已更新 ${done} 个账号的额度`);
      if (failures.length) setQuotaError(`${failures.length} 个账号没改成：${failures.join("；")}`);
      setQuotaSelection([]);
      await loadQuotas();
    } finally {
      setBusy(false);
    }
  };

  const loadGroups = useCallback(async () => {
    if (!token) return;
    try {
      const result = await listModelGroups(token);
      setGroups(result.groups || []);
      setGroupOverrides(result.overrides || {});
      setDefaultGroupId(result.default_group_id || "");
      setGroupsError("");
    } catch (loadError) {
      setGroupsError(`模型分组读取失败：admin_model_group_list · ${errorMessage(loadError)}`);
    }
  }, [token]);

  const loadOperators = useCallback(async () => {
    if (!token) return;
    try {
      setOperators(await listOperators(token));
    } catch (loadError) {
      setGroupsError(`账号列表读取失败：admin_operator_list · ${errorMessage(loadError)}`);
    }
  }, [token]);

  const openMembers = (group: ModelGroup) => {
    setMembersGroup(group);
    setMemberIds(operators.filter((op) => op.model_group_id === group.id).map((op) => op.id));
  };

  const saveMembers = async () => {
    if (!token || !membersGroup) return;
    const before = new Set(operators.filter((op) => op.model_group_id === membersGroup.id).map((op) => op.id));
    const after = new Set(memberIds);
    const changes = operators.filter((op) => before.has(op.id) !== after.has(op.id));
    setBusy(true);
    setGroupsError("");
    try {
      for (const op of changes) {
        await setOperatorModelGroup(token, op.id, after.has(op.id) ? membersGroup.id : null);
      }
      setMembersGroup(null);
      setNotice(changes.length ? `分组 ${membersGroup.name} 的成员已更新（${changes.length} 个账号）` : "成员没有变化");
      await Promise.all([loadGroups(), loadOperators()]);
    } catch (saveError) {
      setGroupsError(`成员保存失败：admin_operator_set_model_group · ${errorMessage(saveError)}`);
      await Promise.all([loadGroups(), loadOperators()]);
    } finally {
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
    if (!token || !groupName.trim()) return;
    setBusy(true);
    setGroupsError("");
    try {
      // 原样保存勾选状态，不再按候选集过滤。上一步是「目录刷新不碰绑定」，这里若还
      // 顺手剔掉已下架的勾选，改个分组名就会把管理员没打算动的绑定删掉 —— 移除下架
      // 模型必须是管理员在勾选框里显式取消，不能是保存的副作用。
      const wantedModels: Partial<Record<ModelEngine, string[]>> = {};
      for (const engine of MODEL_ENGINES) {
        const kept = groupModels[engine] || [];
        if (kept.length) wantedModels[engine] = kept;
      }
      const body = {
        name: groupName.trim(),
        description: groupDescription.trim() || null,
        models: wantedModels,
      };
      const result = editingGroupId
        ? await updateModelGroup(token, editingGroupId, body)
        : await createModelGroup(token, body);
      setGroups(result.groups || []);
      setGroupOverrides(result.overrides || {});
      setDefaultGroupId(result.default_group_id || "");
      setNotice(`分组 ${body.name} 已保存`);
      resetGroupForm();
    } catch (saveError) {
      setGroupsError(`分组保存失败：${errorMessage(saveError)}`);
    } finally {
      setBusy(false);
    }
  };

  const changeDefaultGroup = async (groupId: string) => {
    if (!token) return;
    setBusy(true);
    setGroupsError("");
    try {
      const result = await setDefaultModelGroup(token, groupId);
      setGroups(result.groups || []);
      setGroupOverrides(result.overrides || {});
      setDefaultGroupId(result.default_group_id || "");
      setNotice(groupId ? "默认分组已更新" : "已取消默认分组，没挂组的账号回到全部模型");
    } catch (saveError) {
      setGroupsError(`默认分组保存失败：admin_model_group_set_default · ${errorMessage(saveError)}`);
    } finally {
      setBusy(false);
    }
  };

  const removeGroup = async (group: ModelGroup) => {
    if (!token) return;
    setBusy(true);
    setGroupsError("");
    try {
      const result = await deleteModelGroup(token, group.id);
      setGroups(result.groups || []);
      setGroupOverrides(result.overrides || {});
      setDefaultGroupId(result.default_group_id || "");
      setNotice(`分组 ${group.name} 已删除，原先挂在它上面的账号回到全放行`);
      setConfirmDeleteGroup(null);
    } catch (deleteError) {
      setGroupsError(`分组删除失败：admin_model_group_delete · ${errorMessage(deleteError)}`);
    } finally {
      setBusy(false);
    }
  };

  const applySettings = useCallback((value: ControlSettings) => {
    setSettings(value);
    setForm(toForm(value));
    setGatewayKeyDirty(false);
    setGitlabTokenDirty(false);
    setShowGatewayKey(false);
    setShowGitlabToken(false);
  }, []);

  const load = useCallback(async () => {
    if (!token) return;
    setBusy(true);
    try {
      applySettings(await getGlobalControlSettings(token));
      setError("");
    } catch (loadError) {
      setError(`全局设置读取失败：admin_platform_settings_get · ${errorMessage(loadError)}`);
    }
    try {
      const result = await listClientReleases(token);
      setRelease(result.items?.find((item) => item.version === result.current_version) || null);
      setReleaseError("");
    } catch (loadError) {
      setReleaseError(`发版信息读取失败：admin_client_release_list · ${errorMessage(loadError)}`);
    } finally {
      setBusy(false);
    }
  }, [applySettings, token]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void loadGroups(); }, [loadGroups]);
  // 进分组页时覆盖也重拉一次：分组勾选候选来自当期目录（settings），而覆盖里的
  // manual 标记决定哪些手工模型也在候选里，页面挂载时那份可能已经过期。
  useEffect(() => { if (tab === "groups") { void loadOperators(); void loadGroups(); } }, [tab, loadGroups, loadOperators]);
  useEffect(() => { if (tab === "quota") void loadQuotas(); }, [tab, loadQuotas]);

  // 两个引擎的认证模式各一份：目录是否匹配、覆盖能不能编辑，都要按该引擎自己的
  // 模式判，不能共用一个值。
  const savedAuthModes: Record<ModelEngine, string> = {
    claude: settings?.auth?.mode || settings?.engine?.mode || "gateway",
    codex:
      settings?.auth?.engines?.codex || settings?.auth?.mode || settings?.engine?.mode || "gateway",
  };
  // 当前引擎的目录与覆盖。Codex 侧目录同样进这个页面（不再是只读的附注块），
  // 两个引擎在这里完全对等。
  const activeEngine = catalogEngine;
  const activeAuthMode = savedAuthModes[activeEngine];
  // 订阅模式的档位来自官方目录自报，探测无意义（探测打的是网关，探的不是同一个上游）。
  const isSubscriptionMode = activeAuthMode === "claude_subscription";
  const activeCatalog = engineCatalog(settings, activeEngine);
  const activeCatalogMeta = engineCatalogMeta(settings, activeEngine);
  const activeOverrides = engineOverrides(settings, activeEngine);

  useEffect(() => {
    if (!token || settings === null || engineHasCatalog(settings, activeAuthMode, activeEngine)) return;
    const pollKey = `${token}:${activeAuthMode}:${activeEngine}`;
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
        if (!engineHasCatalog(value, activeAuthMode, activeEngine) && Date.now() < deadline) {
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
  }, [token, activeAuthMode, activeEngine, settings !== null && !engineHasCatalog(settings, activeAuthMode, activeEngine)]);

  // 模型目录 = 当期上游目录（含手工添加项，由服务端注入）。没有登记表了，所以不再
  // 把「上次探到过、这次没探到」的模型补进来 —— 那正是「点进去必然失败」的来源。
  const models = useMemo(
    () => engineCatalogModels(settings, activeAuthMode, activeEngine),
    [settings, activeAuthMode, activeEngine]
  );
  // 分组勾选的候选取自**当期目录**（按当前认证模式），而不是曾经的登记表 ——
  // 登记表会把两个模式的模型 id 混在一起，gateway 模式下能勾到订阅专属的 id。
  // 手工添加的模型由服务端注入目录，所以它也在候选里。
  const engineCandidateIds = (engine: ModelEngine): string[] => {
    const live = engineCatalogModels(settings, savedAuthModes[engine], engine).map((m) => m.id);
    const manual = Object.entries(engineOverrides(settings, engine))
      .filter(([, ov]) => ov.manual)
      .map(([id]) => id);
    return Array.from(new Set([...live, ...manual])).sort();
  };
  // 「绑了、但不在当期目录里」的 id 该怎么称呼：只有当期目录是**真读到上游**的那一份，
  // 才能说这些模型是下架了。目录读不到（网关不可达 / 还是上一次的陈旧快照）时并不知道
  // 上游现状，只能说「目录不可用」—— 把这两件事混为一谈正是这次要修的错。
  const engineMissingLabel = (engine: ModelEngine): string => {
    const meta = engineCatalogMeta(settings, engine);
    const trustworthy = engineHasCatalog(settings, savedAuthModes[engine], engine) && !meta.stale && !meta.last_error;
    return trustworthy ? "已下架" : "目录不可用";
  };
  const visibleModels = useMemo(() => {
    const keyword = modelFilter.trim().toLowerCase();
    if (!keyword) return models;
    return models.filter((model) => `${model.id} ${model.display_name || ""} ${model.name || ""}`.toLowerCase().includes(keyword));
  }, [models, modelFilter]);
  // 选中项跟着列表走：刷新目录、切认证模式后原来那个 id 可能已经没了，直接退回第一个。
  const selectedModel = visibleModels.find((model) => model.id === selectedModelId) || visibleModels[0];
  const defaultGroup = groups.find((group) => group.id === defaultGroupId) || null;
  // 分组表和弹窗都按人看得懂的名字列模型，裸 id 只在需要区分时作副行。
  // 名字按引擎取：同一个 id 在两个引擎下可能配了不同的显示名。
  const modelLabel = (engine: ModelEngine, id: string) =>
    engineOverrides(settings, engine)[id]?.display_name || id;
  const modelCatalogMeta = activeCatalogMeta;
  const editingClaudeModel = isClaudeModelId(modelId);
  const catalogModeMismatch = Boolean(
    (activeCatalog?.models?.length || activeCatalog?.model_ids?.length) &&
      !catalogMatchesAuthMode(activeCatalog, activeAuthMode)
  );
  // 任一个引擎走网关就需要网关 Base URL / Key（网关是两引擎共用的一份凭证）。
  const isGatewayMode = form.authMode === "gateway" || form.codexAuthMode === "gateway";
  // 覆盖能不能编辑按当前引擎自己的模式：Claude 走订阅不影响 Codex 那份。
  const canEditOverrides = activeAuthMode === "gateway";
  const catalogPending = settings !== null && !engineHasCatalog(settings, activeAuthMode, activeEngine) && (modelCatalogMeta.loading || modelCatalogMeta.pending);
  const authModes = settings?.auth?.modes?.length
    ? settings.auth.modes
    : ["gateway", "claude_subscription"];

  const setField = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const save = async (patch: ControlSettingsPatch, success: string) => {
    if (!token) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await updateGlobalControlSettings(token, patch);
      applySettings(result);
      setNotice(result.note || success);
      if (result.probe?.ok === false && result.probe.error) setError(`已保存，但网关探测失败：${result.probe.error}`);
    } catch (saveError) {
      setError(`全局设置保存失败：admin_platform_settings_set · ${errorMessage(saveError)}`);
    } finally {
      setBusy(false);
    }
  };

  const saveConnection = (event: FormEvent) => {
    event.preventDefault();
    void save({ public_base_url: form.publicUrl.trim() }, "连接设置已保存");
  };

  const saveAuth = (event: FormEvent) => {
    event.preventDefault();
    const patch: ControlSettingsPatch = {
      auth_mode: form.authMode,
      codex_auth_mode: form.codexAuthMode,
      gateway_base_url: form.gatewayUrl.trim(),
    };
    if (gatewayKeyDirty && form.gatewayKey.trim()) patch.gateway_api_key = form.gatewayKey.trim();
    void save(patch, "认证模式已保存");
  };

  const saveGitlab = (event: FormEvent) => {
    event.preventDefault();
    const patch: ControlSettingsPatch = {
      gitlab_base_url: form.gitlabUrl.trim(),
      gitlab_project_path: form.gitlabProject.trim(),
    };
    if (gitlabTokenDirty && form.gitlabToken.trim()) patch.gitlab_token = form.gitlabToken.trim();
    void save(patch, "GitLab 设置已保存");
  };

  const savePolicy = (event: FormEvent) => {
    event.preventDefault();
    try {
      void save({
        sessions_max_live: positiveNumber(form.maxLiveSessions, "最大活动会话数"),
        sessions_idle_ms: Math.round(positiveNumber(form.sessionIdleMinutes, "会话空闲时间") * 60_000),
        sessions_reap_interval_ms: Math.round(positiveNumber(form.reapIntervalSeconds, "回收间隔") * 1000),
      }, "运行策略已保存");
    } catch (validationError) {
      setError(errorMessage(validationError));
    }
  };

  const saveStorage = (event: FormEvent) => {
    event.preventDefault();
    try {
      void save({
        upload_max_bytes: Math.round(positiveNumber(form.uploadMaxMb, "上传上限") * 1024 * 1024),
        upload_ssh_enabled: form.uploadSshEnabled,
        workspace_quota_enabled: form.workspaceQuotaEnabled,
        workspace_quota_bytes: Math.round(Number(form.workspaceQuotaMb) * 1024 * 1024),
        control_session_ttl_sec: Math.round(positiveNumber(form.controlTtlDays, "Control token 有效期") * 86_400),
        node_access_token_ttl_sec: Math.round(positiveNumber(form.nodeAccessMinutes, "Node access token 有效期") * 60),
        node_admin_token_ttl_sec: Math.round(positiveNumber(form.nodeAdminMinutes, "Node admin token 有效期") * 60),
      }, "安全与存储设置已保存");
    } catch (validationError) {
      setError(errorMessage(validationError));
    }
  };

  const saveDefaultTokenQuota = (event: FormEvent) => {
    event.preventDefault();
    void save({ token_quota_5h: Math.round(Number(form.tokenQuotaM) * 1e6) }, "默认 token 额度已保存")
      .then(() => loadQuotas());
  };

  const clearSecret = async () => {
    const target = confirmClearSecret;
    setConfirmClearSecret(null);
    if (!target) return;
    await save(target === "gateway" ? { clear_gateway_api_key: true } : { clear_gitlab_token: true }, target === "gateway" ? "网关 API Key 已清除" : "GitLab Token 已清除");
  };

  // 两个引擎的目录是各一桶（CP 按 mode × engine 分桶，两份互不覆盖），刷新各走
  // 各的节点 RPC。一次失败不该把另一个引擎的目录也带成陈旧。
  const refreshCatalog = async () => {
    if (!token || catalogRefreshing) return;
    const engine = activeEngine;
    if (engine === "codex") return refreshCodexCatalog();
    setCatalogRefreshing(true);
    setCatalogStatus("");
    try {
      const result = await refreshGlobalModelCatalog(token);
      setSettings((current) => ({
        ...(current || result),
        catalog: result.catalog,
        catalog_meta: result.catalog_meta,
      }));
      // 刷新只回目录，不含登记表；分组弹窗读的是登记表，不重拉就还是旧列表。
      await loadGroups();
      setCatalogStatus("模型目录已刷新");
    } catch (refreshError) {
      setCatalogStatus(`刷新失败：${errorMessage(refreshError)}`);
    } finally {
      setCatalogRefreshing(false);
    }
  };

  const refreshCodexCatalog = async () => {
    if (!token || codexCatalogRefreshing) return;
    setCodexCatalogRefreshing(true);
    setCodexCatalogStatus("");
    try {
      const result = await refreshGlobalCodexModelCatalog(token);
      setSettings((current) => ({
        ...(current || result),
        codex_catalog: result.codex_catalog,
        codex_catalog_meta: result.codex_catalog_meta,
      }));
      await loadGroups();
      setCodexCatalogStatus("Codex 模型目录已刷新");
    } catch (refreshError) {
      setCodexCatalogStatus(`刷新失败：${errorMessage(refreshError)}`);
    } finally {
      setCodexCatalogRefreshing(false);
    }
  };

  // 按当前引擎刷新 + 各自的按钮状态；页面上只出现一套刷新入口。
  const refreshActiveCatalog = () => (activeEngine === "codex" ? refreshCodexCatalog() : refreshCatalog());
  const activeCatalogRefreshing = activeEngine === "codex" ? codexCatalogRefreshing : catalogRefreshing;
  const activeCatalogStatus = activeEngine === "codex" ? codexCatalogStatus : catalogStatus;

  const testModel = async (id: string) => {
    if (!token || !id || testLock.current) return;
    testLock.current = true;
    const testKey = `${activeEngine}:${id}`;
    setTestingModelId(testKey);
    try {
      const result = await testGlobalModelConnection(token, activeEngine, id);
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

  // 探当前引擎目录里全部模型的档位真值。真打上游，靠 busy 锁防连点。
  const probeEfforts = async () => {
    if (!token || effortProbing) return;
    setEffortProbing(true);
    setError("");
    try {
      const result = await probeGlobalModelEfforts(token, activeEngine);
      applySettings(result);
      const probed = result.effort_probe?.probed ?? 0;
      const failed = result.effort_probe?.failed ?? 0;
      setNotice(
        failed
          ? `${MODEL_ENGINE_LABELS[activeEngine]} 已探 ${probed} 个模型，${failed} 个探不出（保留原值）`
          : `${MODEL_ENGINE_LABELS[activeEngine]} 已探 ${probed} 个模型的真实推理档位`
      );
    } catch (probeError) {
      setError(`档位探测失败：admin_global_effort_probe · ${errorMessage(probeError)}`);
    } finally {
      setEffortProbing(false);
    }
  };

  const clearEffortProbe = async () => {
    if (!token || effortProbing) return;
    setEffortProbing(true);
    setError("");
    try {
      applySettings(await clearGlobalEffortProbe(token, activeEngine));
      setNotice(`${MODEL_ENGINE_LABELS[activeEngine]} 的档位探测结果已清除`);
    } catch (clearError) {
      setError(`清除档位探测失败：admin_global_effort_probe_clear · ${errorMessage(clearError)}`);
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
    setModelOpen(false);
  };
  const editModel = (model: GlobalCatalogModel) => {
    const override = activeOverrides[model.id];
    setEditingModelId(model.id);
    setModelId(model.id);
    setModelDisplayName(override?.display_name || model.display_name || "");
    setModelManual(Boolean(override?.manual));
    const rawWindow = override?.context_window || model.context_window || "";
    setModelContextWindow(String(displayContextWindow(model.id, Number(rawWindow)) || rawWindow || ""));
    setModelOpen(true);
  };

  const saveModelOverride = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    const id = modelId.trim();
    const contextWindow = Number(modelContextWindow);
    if (!id) return setError("模型 id 必填");
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return setError("上下文窗口必须是正整数");
    const savedWindow = isClaudeModelId(id) ? claudeContextWindow(contextWindow) : contextWindow;
    const override: GlobalModelOverride = {
      display_name: modelDisplayName.trim() || null,
      context_window: savedWindow,
      manual: modelManual,
    };
    setBusy(true);
    setError("");
    try {
      applySettings(await setGlobalModelOverride(token, activeEngine, id, override));
      setNotice(`模型 ${id} 在 ${MODEL_ENGINE_LABELS[activeEngine]} 下的配置已保存`);
      resetModelForm();
    } catch (saveError) {
      setError(`模型覆盖保存失败：admin_global_model_override_set · ${errorMessage(saveError)}`);
    } finally {
      setBusy(false);
    }
  };

  const toggleOneshot = async (id: string, oneshot: boolean) => {
    if (!token) return;
    setBusy(true);
    setError("");
    try {
      applySettings(await setGlobalModelOneshot(token, activeEngine, id, oneshot));
      setNotice(oneshot ? `辅助模型已设为 ${id}（${MODEL_ENGINE_LABELS[activeEngine]}）` : `已取消 ${id} 的辅助模型标记`);
    } catch (toggleError) {
      setError(`辅助模型设置失败：admin_global_model_override_set · ${errorMessage(toggleError)}`);
    } finally {
      setBusy(false);
    }
  };

  const deleteModel = async (id: string) => {
    if (!token) return;
    setConfirmDeleteModel(null);
    setBusy(true);
    setError("");
    try {
      applySettings(await deleteGlobalModelOverride(token, activeEngine, id));
      setNotice(`模型 ${id} 在 ${MODEL_ENGINE_LABELS[activeEngine]} 下的覆盖已删除`);
      resetModelForm();
    } catch (deleteError) {
      setError(`模型覆盖删除失败：admin_global_model_override_delete · ${errorMessage(deleteError)}`);
    } finally {
      setBusy(false);
    }
  };

  const releaseTopics = release
    ? (release.contentByLocale || release.content_by_locale)?.["zh-CN"]?.topics || []
    : [];

  return <div>
    <div className="page-head">
      <div><h1 className="page-title">Control Plane 设置</h1><p className="page-desc">管理所有节点共享的默认配置。Claude 凭据和订阅由各节点详情单独维护。</p></div>
      <button className="secondary" type="button" disabled={busy} onClick={() => void load()}><IconRefresh />刷新</button>
    </div>
    {error && <p className="err">{error}</p>}
    {notice && <p className="ok">{notice}</p>}
    <nav className="tabs" role="tablist">{TABS.map((item) => <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={`tab${tab === item.id ? " active" : ""}`} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>

    {tab === "overview" && <>
      <section className="panel"><h3>当前状态</h3>{!settings ? <p className="muted">加载中...</p> : <dl className="node-facts">
        <div><dt>认证模式</dt><dd>{form.authMode}</dd></div><div><dt>运行状态</dt><dd>{settings.engine?.ready ? "ready" : settings.engine?.status || "-"}</dd></div>
        {MODEL_ENGINES.map((engine) => <div key={engine}><dt>{MODEL_ENGINE_LABELS[engine]} 辅助模型</dt><dd>{settings.oneshot?.[engine] || "自动（目录里最轻量的）"}</dd></div>)}
        <div><dt>{MODEL_ENGINE_LABELS.claude} 目录</dt><dd>{catalogModeMismatch ? "与当前认证模式不一致" : `${settings.catalog?.source || "-"} · ${engineCatalogModels(settings, savedAuthModes.claude, "claude").length} 个`}</dd></div>
        <div><dt>{MODEL_ENGINE_LABELS.codex} 目录</dt><dd>{settings.codex_catalog?.source ? `${settings.codex_catalog.source} · ${engineCatalogModels(settings, savedAuthModes.codex, "codex").length} 个` : "还没探过"}</dd></div>
        <div><dt>网关</dt><dd>{form.gatewayUrl || "-"}</dd></div><div><dt>对外地址</dt><dd>{form.publicUrl || "-"}</dd></div>
        <div><dt>GitLab</dt><dd>{settings.gitlab?.configured ? "已就绪" : "未完整配置"}</dd></div>
      </dl>}{settings?.engine?.error && <p className="err">{settings.engine.error}</p>}</section>
      <section className="panel"><div className="row" style={{ justifyContent: "space-between" }}><div><h3>当前发版</h3><p className="muted">安装包与更新公告由 Control Plane 统一发布。</p></div><Link className="btn secondary" to="/client-releases">管理发版</Link></div>
        {releaseError && <p className="resource-warning">{releaseError}</p>}{release ? <dl className="node-facts"><div><dt>当前版本</dt><dd>{release.version}</dd></div><div><dt>发布日期</dt><dd>{release.date || "-"}</dd></div><div><dt>状态</dt><dd>{release.status || "-"}</dd></div><div><dt>中文公告</dt><dd>{releaseTopics.map((topic) => topic.text).filter(Boolean).join("；") || "未填写"}</dd></div></dl> : !releaseError && <div className="empty">当前没有已发布版本</div>}
      </section>
    </>}

    {tab === "connection" && <>
      <form className="panel" onSubmit={saveConnection}><h3>对外访问</h3><div className="row">
        <label style={{ flex: 1, minWidth: 260 }}>对外访问地址<input value={form.publicUrl} onChange={(event) => setField("publicUrl", event.target.value)} placeholder="https://awb.example.com" /></label>
        <button type="submit" disabled={busy}>保存连接设置</button>
      </div><p className="muted">认证模式和模型目录在「模型与认证」。这里只改 Control Plane 对外地址。</p></form>
      <form className="panel" onSubmit={saveGitlab}><h3>GitLab 反馈</h3><div className="row"><label style={{ flex: 1 }}>GitLab 地址<input value={form.gitlabUrl} onChange={(event) => setField("gitlabUrl", event.target.value)} placeholder="https://git.example.com" /></label><label style={{ flex: 1 }}>项目路径<input value={form.gitlabProject} onChange={(event) => setField("gitlabProject", event.target.value)} placeholder="group/repo" /></label></div>
        <div className="row" style={{ marginTop: ".8rem" }}><label style={{ flex: 1 }}>Project Access Token<span style={{ display: "flex", gap: ".4rem" }}><input type={showGitlabToken ? "text" : "password"} autoComplete="off" value={form.gitlabToken} onChange={(event) => { setField("gitlabToken", event.target.value); setGitlabTokenDirty(true); }} placeholder={settings?.gitlab?.token_configured ? `已配置 ${settings.gitlab.token_fingerprint || ""}` : "未配置"} /><button type="button" className="secondary" disabled={!form.gitlabToken} onClick={() => setShowGitlabToken((value) => !value)}>{showGitlabToken ? "隐藏" : "显示"}</button>{settings?.gitlab?.token_configured && <button type="button" className="danger" onClick={() => setConfirmClearSecret("gitlab")}>清除</button>}</span></label><button type="submit" disabled={busy}>保存 GitLab</button></div>
      </form>
    </>}

    {tab === "models" && <>
      <form className="panel" onSubmit={saveAuth}><h3>认证模式</h3>
      <p className="muted">两个引擎各选各的：可以让 Claude 走订阅、Codex 走网关，互不影响。</p>
      <div className="row">
        <label style={{ flex: 1, minWidth: 240 }}>Claude<select value={form.authMode} onChange={(event) => setField("authMode", event.target.value)} disabled={busy}>{authModes.map((mode) => <option key={mode} value={mode}>{AUTH_LABELS[mode] || mode}</option>)}</select></label>
        <label style={{ flex: 1, minWidth: 240 }}>Codex<select value={form.codexAuthMode} onChange={(event) => setField("codexAuthMode", event.target.value)} disabled={busy}>{authModes.map((mode) => <option key={mode} value={mode}>{AUTH_LABELS[mode] || mode}</option>)}</select></label>
      </div>
      {isGatewayMode && <div className="row" style={{ marginTop: ".8rem" }}>
        <label style={{ flex: 1, minWidth: 260 }}>网关 Base URL<input value={form.gatewayUrl} onChange={(event) => setField("gatewayUrl", event.target.value)} placeholder="https://gateway.example.com" /></label>
        <label style={{ flex: 1, minWidth: 260 }}>网关 API Key<span style={{ display: "flex", gap: ".4rem" }}><input type={showGatewayKey ? "text" : "password"} autoComplete="off" value={form.gatewayKey} onChange={(event) => { setField("gatewayKey", event.target.value); setGatewayKeyDirty(true); }} placeholder={settings?.gateway?.api_key_configured ? `已配置 ${settings.gateway.api_key_fingerprint || ""}` : "未配置"} /><button type="button" className="secondary" disabled={!form.gatewayKey} onClick={() => setShowGatewayKey((value) => !value)}>{showGatewayKey ? "隐藏" : "显示"}</button>{settings?.gateway?.api_key_configured && <button type="button" className="danger" onClick={() => setConfirmClearSecret("gateway")}>清除</button>}</span></label>
      </div>}
      <div className="row" style={{ marginTop: ".8rem" }}><button type="submit" disabled={busy}>保存认证设置</button></div>
      <p className="muted">网关是开发联调路径，两个引擎共用同一份网关地址与 Key。选订阅的引擎用各自的订阅凭证：Claude 先在节点详情同步物理机登录目录，Codex 的 ChatGPT 凭证由平台维护。凭据都不在这里填写。</p></form>
      <section className="panel"><div className="row" style={{ justifyContent: "space-between" }}><div><h3>{MODEL_ENGINE_LABELS[activeEngine]} 模型目录</h3><p className="muted">{isGatewayMode ? "刷新网关目录、逐模型发送最小真实请求，并维护显示名、上下文窗口与推理强度覆盖。" : "刷新当前订阅目录，并逐模型发送最小真实请求。网关模型覆盖只在网关认证下维护。"}两个引擎各有一份目录与覆盖，互不影响；具体谁能用哪些，在「模型分组」页配。</p></div><button type="button" className="secondary" disabled={activeCatalogRefreshing} onClick={() => void refreshActiveCatalog()}><IconRefresh />{activeCatalogRefreshing ? "刷新中..." : `刷新 ${MODEL_ENGINE_LABELS[activeEngine]} 目录`}</button></div>
      <div className="row" style={{ marginTop: ".6rem" }} role="tablist" aria-label="模型引擎">
        {MODEL_ENGINES.map((engine) => <button key={engine} type="button" role="tab" aria-selected={engine === activeEngine} className={engine === activeEngine ? "" : "secondary"} onClick={() => { setCatalogEngine(engine); setSelectedModelId(null); setModelFilter(""); }}>{MODEL_ENGINE_LABELS[engine]}</button>)}
      </div>
      {catalogPending && <p className="muted">正在后台获取模型目录，其他设置可继续使用。</p>}
      {catalogModeMismatch && <p className="resource-warning">当前目录快照与认证模式不一致。等节点应用新配置后，再刷新模型目录。</p>}
      {/* 有 last_error 时无论目录空不空都要显示：网关读不到恰恰是最需要看到原因的
          时候，而那时目录就是空的 —— 只按「目录非空」显示会把唯一的原因藏起来。 */}
      {!catalogModeMismatch && (engineHasCatalog(settings, activeAuthMode, activeEngine) || modelCatalogMeta.last_error) && <p className={modelCatalogMeta.stale || modelCatalogMeta.last_error ? "resource-warning" : "muted"}>
        {modelCatalogMeta.stale
          ? (engineHasCatalog(settings, activeAuthMode, activeEngine) ? "当前展示上一次成功目录。" : "当前没有可用目录。")
          : "目录快照已就绪。"}
        {modelCatalogMeta.fetched_at ? ` 获取时间：${displayTime(modelCatalogMeta.fetched_at)}。` : ""}
        {modelCatalogMeta.node_id ? ` 来源节点：${modelCatalogMeta.node_id}。` : ""}
        {activeCatalog?.source ? ` 来源：${activeCatalog.source}。` : ""}
        {modelCatalogMeta.last_error ? ` 最近刷新失败：${modelCatalogMeta.last_error}` : ""}
      </p>}
      {activeCatalogStatus && <p className={activeCatalogStatus.startsWith("刷新失败") ? "err" : "ok"}>{activeCatalogStatus}</p>}
      <div className="row" style={{ gap: ".5rem", flexWrap: "wrap", alignItems: "center" }}>
        <button type="button" className="secondary" disabled={effortProbing || isSubscriptionMode} onClick={() => void probeEfforts()}>
          {effortProbing ? "探测中..." : `探测 ${MODEL_ENGINE_LABELS[activeEngine]} 档位`}
        </button>
        {!isSubscriptionMode && <button type="button" className="secondary" disabled={effortProbing} onClick={() => void clearEffortProbe()}>清除探测结果</button>}
        <span className="muted">{isSubscriptionMode
          ? "订阅模式的档位直接来自官方目录自报，不需要探测。下面每个模型会标出档位来源。"
          : "在按模型给出的档位基线上做减法：逐模型真打上游，只去掉上游明确拒绝的档，绝不因网关放行就加档（产生少量真实 token 消耗）。上游一个都没拒时标「推测（未核实）」，不谎报实测。"}</span>
      </div>
      <p className="model-test-notice">{activeEngine === "codex" ? "连接测试会按 Codex 的 Responses 协议发一次真实请求。刷新目录只读网关名录，不发推理请求。" : "连接测试会产生少量真实 token 消耗。"}</p>
      <div className="model-browser">
        <div className="model-browser-list">
          <input className="model-browser-search" value={modelFilter} onChange={(event) => setModelFilter(event.target.value)} placeholder="搜索模型" aria-label="搜索模型" />
          <div className="model-browser-items">
            {visibleModels.length === 0 && <p className="muted model-browser-empty">{catalogModeMismatch ? "目录与当前认证模式不一致" : models.length ? "没有匹配的模型" : "目录为空"}</p>}
            {visibleModels.map((model) => {
              const override = activeOverrides[model.id];
              const windowValue = displayContextWindow(model.id, override?.context_window || model.context_window);
              return <button key={model.id} type="button" className={`model-browser-item${model.id === selectedModel?.id ? " active" : ""}`} onClick={() => setSelectedModelId(model.id)}>
                <span className="model-browser-item-name">{override?.oneshot && <span className="model-browser-star" title="辅助模型">★</span>}{override?.manual && <span className="model-browser-star" title="手工添加">＋</span>}{override?.display_name || model.display_name || model.name || model.id}</span>
                <span className="model-browser-item-meta">{override?.manual ? "手工添加" : shortWindow(windowValue)}</span>
              </button>;
            })}
          </div>
          {canEditOverrides && <button type="button" className="secondary model-browser-add" onClick={() => setModelOpen(true)}>添加 / 覆盖模型</button>}
        </div>
        <div className="model-browser-detail">{!selectedModel ? <p className="muted">左边选一个模型查看详情。</p> : (() => {
          const override = activeOverrides[selectedModel.id];
          const overridden = Boolean(canEditOverrides && (selectedModel.override || (override && (override.display_name || override.context_window || override.manual))));
          const isOneshot = Boolean(override?.oneshot);
          // 档位不是人工覆盖项：一律取目录里的值（探测 > 上报 > bundled > 启发式）。
          const efforts = selectedModel.efforts || [];
          const defaultEffort = selectedModel.default_effort || "";
          const effortSource = selectedModel.effort_source;
          const windowValue = displayContextWindow(selectedModel.id, override?.context_window || selectedModel.context_window);
          const displayName = override?.display_name || selectedModel.display_name || selectedModel.name || selectedModel.id;
          const test = modelTests[`${activeEngine}:${selectedModel.id}`];
          return <>
            <div className="model-browser-head">
              <div><h4>{displayName}</h4>{displayName !== selectedModel.id && <p className="muted mono">{selectedModel.id}</p>}</div>
              <div className="model-browser-flags">
                {isOneshot && <span className="badge strong">辅助模型</span>}
                {override?.manual && <span className="badge strong">手工添加</span>}
                {overridden && <span className="badge ok">已覆盖</span>}
              </div>
            </div>
            <dl className="node-facts">
              <div><dt>上下文窗口</dt><dd>{windowValue?.toLocaleString() || "-"}</dd></div>
              <div><dt>推理强度</dt><dd>{efforts.length ? efforts.map((effort) => <span key={effort} className={`effort-chip${effort === defaultEffort ? " on" : ""}`}>{MODEL_EFFORT_LABELS[effort] || effort}</span>) : "-"}</dd></div>
              <div><dt>档位来源</dt><dd>{effortSourceBadge(effortSource)}</dd></div>
              <div><dt>来源</dt><dd>{overridden ? "手动配置" : activeCatalog?.source || "-"}</dd></div>
              <div><dt>连接状态</dt><dd>{testingModelId === `${activeEngine}:${selectedModel.id}` ? <span className="badge warn">测试中</span> : test ? <span className={test.ok ? "model-test-result ok" : "model-test-result err"}><span className={`badge ${test.ok ? "ok" : "danger"}`}>{test.ok ? "成功" : "失败"}</span> {test.message}{test.latencyMs !== undefined && <span className="muted"> · {test.latencyMs} ms</span>}</span> : <span className="muted">未测试</span>}</dd></div>
            </dl>
            {effortSource?.detail && <p className="muted model-browser-hint">{effortSource.detail}</p>}
            <div className="model-browser-actions">
              <button type="button" disabled={busy} onClick={() => void toggleOneshot(selectedModel.id, !isOneshot)}>{isOneshot ? "取消辅助模型" : "设为辅助模型"}</button>
              <button type="button" className="secondary" disabled={Boolean(testingModelId)} onClick={() => void testModel(selectedModel.id)}><IconPlay />测试连接</button>
              {canEditOverrides && <button type="button" className="secondary" disabled={busy} onClick={() => editModel(selectedModel)}>编辑</button>}
              <span className="model-browser-spacer" />
              {overridden && <button type="button" className="danger" disabled={busy} onClick={() => setConfirmDeleteModel(selectedModel.id)}>删除配置</button>}
            </div>
            <p className="muted model-browser-hint">{isOneshot ? "起标题 / 任务摘要 / help / 审阅这类碎活优先用它。" : `辅助模型用来跑起标题 / 任务摘要 / help / 审阅这类碎活，${MODEL_ENGINE_LABELS[activeEngine]} 下同一时刻只能有一个；不设就自动挑目录里最轻量的。`}</p>
          </>;
        })()}</div>
      </div>
    </section>
    </>}

    {tab === "groups" && <>
      <section className="panel"><h3>三步配完</h3>
        <ol className="setup-steps">
          <li>到「模型与认证」点<b>刷新模型目录</b>。探到的模型才会登记进来，下面才勾得到。</li>
          <li>在这里<b>新建分组</b>，勾上允许这批人用的模型。</li>
          <li>把账号<b>挂到分组</b>上（下表「账号」列点「管理成员」），剩下没挂组的人由<b>默认分组</b>兜住。</li>
        </ol>
        <p className="muted">分组只决定客户端能看到、能选哪些模型。改完对新拉取的目录生效；已经开着的会话仍带着原来选中的模型，用户重开会话或重新选模型后才受新分组约束。</p>
      </section>
      {groupsError && <p className="err">{groupsError}</p>}
      <section className="panel"><h3>默认分组</h3>
        <p>{defaultGroup
          ? <>没单独挂组的账号，按 <b>{defaultGroup.name}</b> 算 —— {MODEL_ENGINES.map((engine) => `${MODEL_ENGINE_LABELS[engine]} ${(defaultGroup.model_ids?.[engine] || []).length} 个`).join("、")}模型。</>
          : <>没设默认分组：<b>没挂组的账号能看到目录里的全部模型</b>。想把某个模型对所有人藏掉，得先设一个默认分组。</>}</p>
        <div className="row"><label style={{ maxWidth: 360, flex: 1 }}>默认分组
          <select value={defaultGroupId} disabled={busy} onChange={(event) => void changeDefaultGroup(event.target.value)}>
            <option value="">不设（没挂组的账号看到全部模型）</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </label></div>
      </section>
      <section className="panel"><div className="row" style={{ justifyContent: "space-between" }}><div><h3>分组</h3><p className="muted">共 {groups.length} 个分组。允许的模型按引擎分开勾，同一个模型可以只给一个引擎放行；候选来自当期目录，模型从上游下架后会标成「已下架」，由你决定是否移除。</p></div><button type="button" className="secondary" disabled={busy} onClick={() => { resetGroupForm(); setGroupOpen(true); }}>新建分组</button></div>
        <div className="table-wrap"><table><thead><tr><th style={{ width: "22%" }}>分组</th><th>允许的模型</th><th style={{ width: "16%" }}>账号</th><th style={{ width: "16%" }}>操作</th></tr></thead><tbody>
          {groups.map((group) => <tr key={group.id}>
            <td><b>{group.name}</b>{group.id === defaultGroupId && <span className="badge strong" style={{ marginLeft: ".4rem" }}>默认</span>}{group.description && <p className="muted" style={{ margin: 0 }}>{group.description}</p>}</td>
            <td>{MODEL_ENGINES.map((engine) => {
              const ids = group.model_ids?.[engine] || [];
              const candidateSet = new Set(engineCandidateIds(engine));
              const missingLabel = engineMissingLabel(engine);
              return <div key={engine} style={{ marginBottom: ".3rem" }}>
                <span className="badge">{MODEL_ENGINE_LABELS[engine]}</span>{" "}
                {ids.length ? ids.map((id) => <span key={id} className="effort-chip">{modelLabel(engine, id)}{!candidateSet.has(id) && <span className="muted"> · {missingLabel}</span>}</span>) : <span className="muted">空 · 该引擎无模型可用</span>}
              </div>;
            })}</td>
            <td>{group.user_count ?? 0} 个 <button type="button" className="secondary sm" disabled={busy} onClick={() => openMembers(group)}>管理成员</button></td>
            <td><button type="button" className="secondary sm" disabled={busy} onClick={() => editGroup(group)}>编辑</button> <button type="button" className="danger sm" disabled={busy} onClick={() => setConfirmDeleteGroup(group)}>删除</button></td>
          </tr>)}
          {!groups.length && <tr><td colSpan={4}><div className="empty">还没有分组，所有账号都能看到目录里的全部模型</div></td></tr>}
        </tbody></table></div>
      </section>
      <section className="panel"><h3>账号当前归属</h3>
        <div className="table-wrap"><table><thead><tr><th>账号</th><th>模型分组</th><th>实际可用模型</th></tr></thead><tbody>
          {operators.map((operator) => {
            const effective = operator.model_group_id ? groups.find((group) => group.id === operator.model_group_id) : defaultGroup;
            const counts = effective
              ? MODEL_ENGINES.map((engine) => `${MODEL_ENGINE_LABELS[engine]} ${(effective.model_ids?.[engine] || []).length}`).join(" / ")
              : "";
            return <tr key={operator.id}>
              <td><Link className="link" to={`/operators/${encodeURIComponent(operator.id)}`}>{operator.username}</Link></td>
              <td>{operator.model_group_name || (defaultGroup ? <span className="muted">未挂组 · 按默认</span> : <span className="muted">未挂组</span>)}</td>
              <td>{effective ? counts : <span className="muted">全部模型</span>}</td>
            </tr>;
          })}
          {!operators.length && <tr><td colSpan={3}><div className="empty">还没有账号</div></td></tr>}
        </tbody></table></div>
      </section>
    </>}

    {tab === "quota" && <>
      <section className="panel"><h3>token 额度是怎么算的</h3>
        <p className="muted">全节点共用一份订阅，这里限的是「每一档 5 小时里，单个账号最多能烧多少 token」（输入 + 输出 + 缓存读写）。超额后该账号发不出新消息，正在跑的那一轮不打断。窗口跟订阅自己的 5 小时档同起同落{quotaResetsAt ? `，本档 ${new Date(quotaResetsAt * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 重置` : "；拿不到订阅快照时按最近 5 小时滚动统计"}。</p>
      </section>
      {quotaError && <p className="err">{quotaError}</p>}
      {quotaNodeErrors.map((item) => <p className="resource-warning" key={item.node_id}>节点 {item.node_name || item.node_id} 读取失败，它上面的账号额度和用量这次没取到：{item.error}</p>)}
      <form className="panel" onSubmit={saveDefaultTokenQuota}><h3>平台默认上限</h3>
        <p className="muted">没单独设过的账号都按这个值算。0 = 不限。</p>
        <div className="row"><label>默认额度（百万 token / 5 小时）<input type="number" min="0" step="0.1" value={form.tokenQuotaM} onChange={(event) => setField("tokenQuotaM", event.target.value)} /></label><button type="submit" disabled={busy}>保存默认额度</button></div>
      </form>
      <section className="panel"><div className="row" style={{ justifyContent: "space-between" }}><div><h3>账号额度</h3><p className="muted">共 {quotaRows.length} 个账号，{quotaRows.filter((row) => row.token_quota_5h != null).length} 个设了单独上限。按本档用量占比排序。</p></div><button type="button" className="secondary" disabled={busy} onClick={() => void loadQuotas()}><IconRefresh />刷新</button></div>
        <div className="row" style={{ alignItems: "flex-end" }}>
          <label>选中账号设为<select value={bulkMode} onChange={(event) => setBulkMode(event.target.value as typeof bulkMode)}><option value="global">跟随平台默认</option><option value="custom">自定义上限</option><option value="unlimited">不限</option></select></label>
          {bulkMode === "custom" && <label>每档上限（百万 token）<input type="number" min="0.1" step="0.1" value={bulkQuotaM} onChange={(event) => setBulkQuotaM(event.target.value)} /></label>}
          <button type="button" disabled={busy || !quotaSelection.length || (bulkMode === "custom" && Number(bulkQuotaM) <= 0)} onClick={() => void applyBulkQuota()}>应用到选中的 {quotaSelection.length} 个账号</button>
        </div>
        <div className="table-wrap"><table><thead><tr>
          <th style={{ width: "3%" }}><input type="checkbox" checked={quotaSelection.length > 0 && quotaSelection.length === quotaRows.filter((row) => !row.node_missing).length} onChange={(event) => setQuotaSelection(event.target.checked ? quotaRows.filter((row) => !row.node_missing).map((row) => row.user_id) : [])} /></th>
          <th style={{ width: "22%" }}>账号</th><th style={{ width: "20%" }}>生效上限</th><th style={{ width: "20%" }}>本档已用</th><th>占比</th>
        </tr></thead><tbody>
          {quotaRows.map((row) => {
            const percent = row.token_quota_used_percent;
            return <tr key={row.user_id}>
              <td><input type="checkbox" disabled={row.node_missing} checked={quotaSelection.includes(row.user_id)} onChange={() => setQuotaSelection((current) => current.includes(row.user_id) ? current.filter((item) => item !== row.user_id) : [...current, row.user_id])} /></td>
              <td><Link className="link" to={`/operators/${encodeURIComponent(row.user_id)}`}>{row.username}</Link>{row.lifecycle && row.lifecycle !== "active" && <span className="badge" style={{ marginLeft: ".4rem" }}>{row.lifecycle === "archived" ? "已归档" : "已停用"}</span>}</td>
              <td>{row.node_missing
                ? <span className="muted">未下发到节点</span>
                : row.token_quota_5h == null
                  ? <span className="muted">跟随默认 · {row.token_quota_limit ? `${tokens(row.token_quota_limit)}` : "不限"}</span>
                  : row.token_quota_5h === 0
                    ? <>不限<span className="badge" style={{ marginLeft: ".4rem" }}>单独设置</span></>
                    : <>{tokens(row.token_quota_5h)}<span className="badge" style={{ marginLeft: ".4rem" }}>单独设置</span></>}</td>
              <td>{row.node_missing ? "-" : tokens(row.token_quota_used)}</td>
              <td>{percent == null ? <span className="muted">{row.node_missing ? "-" : "不限"}</span> : <span className={percent >= 100 ? "badge danger" : percent >= 80 ? "badge strong" : undefined}>{percent}%</span>}</td>
            </tr>;
          })}
          {!quotaRows.length && <tr><td colSpan={5}><div className="empty">还没有账号</div></td></tr>}
        </tbody></table></div>
      </section>
    </>}

    {tab === "policy" && <form className="panel" onSubmit={savePolicy}><h3>权限与会话调度</h3><p className="muted">会话上限为 Claude 与 Codex 两引擎合计，由节点统一裁决；任一引擎的闲置会话超时会话空闲挂断。</p><div className="row"><label>最大活动会话数（两引擎合计）<input type="number" min="1" max="100" value={form.maxLiveSessions} onChange={(event) => setField("maxLiveSessions", event.target.value)} /></label><label>会话空闲挂断（分钟）<input type="number" min="1" max="1440" value={form.sessionIdleMinutes} onChange={(event) => setField("sessionIdleMinutes", event.target.value)} /></label><label>回收间隔（秒）<input type="number" min="1" max="3600" value={form.reapIntervalSeconds} onChange={(event) => setField("reapIntervalSeconds", event.target.value)} /></label><button type="submit" disabled={busy}>保存运行策略</button></div>
      </form>}

    {tab === "storage" && <form className="panel" onSubmit={saveStorage}><h3>上传与工作区</h3><div className="row"><label>上传上限（MB）<input type="number" min="1" max="10240" value={form.uploadMaxMb} onChange={(event) => setField("uploadMaxMb", event.target.value)} /></label></div>
      <div className="row" style={{ marginTop: ".8rem" }}><label className="checkbox-inline"><input type="checkbox" checked={form.uploadSshEnabled} onChange={(event) => setField("uploadSshEnabled", event.target.checked)} />允许上传到 SSH 项目</label></div>
      <p className="muted">开启后，SSH 项目的文件树可以把本机文件上传到那台远程机器；关闭时上传入口不显示，服务端也会拒绝。</p>
      <div className="row" style={{ marginTop: ".8rem" }}><label className="checkbox-inline"><input type="checkbox" checked={form.workspaceQuotaEnabled} onChange={(event) => setField("workspaceQuotaEnabled", event.target.checked)} />启用个人工作区配额</label><label>默认配额（MB，0 为不限）<input type="number" min="0" max="1048576" value={form.workspaceQuotaMb} onChange={(event) => setField("workspaceQuotaMb", event.target.value)} /></label></div>
      <h3 style={{ marginTop: "1.2rem" }}>Token 有效期</h3><div className="row"><label>Control token（天）<input type="number" min="0.01" step="0.01" value={form.controlTtlDays} onChange={(event) => setField("controlTtlDays", event.target.value)} /></label><label>Node access token（分钟）<input type="number" min="1" value={form.nodeAccessMinutes} onChange={(event) => setField("nodeAccessMinutes", event.target.value)} /></label><label>Node admin token（分钟）<input type="number" min="1" value={form.nodeAdminMinutes} onChange={(event) => setField("nodeAdminMinutes", event.target.value)} /></label><button type="submit" disabled={busy}>保存安全与存储设置</button></div>
    </form>}

      <Modal open={modelOpen} title={editingModelId ? `编辑模型 ${editingModelId}（${MODEL_ENGINE_LABELS[activeEngine]}）` : `添加 / 覆盖模型（${MODEL_ENGINE_LABELS[activeEngine]}）`} onClose={resetModelForm} footer={<><button type="button" className="secondary" onClick={resetModelForm}>取消</button><button type="submit" form="global-model-form" disabled={busy || !modelId.trim() || !modelContextWindow.trim()}>{busy ? "保存中..." : "保存"}</button></>}><form id="global-model-form" onSubmit={saveModelOverride}><div className="row"><label style={{ flex: 1 }}>模型 id<input autoFocus value={modelId} onChange={(event) => { const nextId = event.target.value; setModelId(nextId); if (isClaudeModelId(nextId)) setModelContextWindow(String(claudeContextWindow(Number(modelContextWindow) || CLAUDE_CONTEXT_STANDARD))); }} disabled={Boolean(editingModelId)} /></label><label>上下文窗口{editingClaudeModel ? <select value={String(claudeContextWindow(Number(modelContextWindow) || CLAUDE_CONTEXT_STANDARD))} onChange={(event) => setModelContextWindow(event.target.value)}><option value={String(CLAUDE_CONTEXT_STANDARD)}>200,000（标准）</option><option value={String(CLAUDE_CONTEXT_1M)}>1,000,000（1M，需 extra usage）</option></select> : <input type="number" min="1000" max="10000000" value={modelContextWindow} onChange={(event) => setModelContextWindow(event.target.value)} />}</label><label>显示名<input value={modelDisplayName} onChange={(event) => setModelDisplayName(event.target.value)} /></label></div><label className="checkbox-inline" style={{ marginTop: ".6rem" }}><input type="checkbox" checked={modelManual} onChange={(event) => setModelManual(event.target.checked)} /><span>手工添加（上游目录没报也计入目录，因此也出现在分组勾选候选里）</span></label></form></Modal>
    <Modal open={groupOpen} title={editingGroupId ? `编辑分组 ${groupName}` : "新建模型分组"} onClose={resetGroupForm} footer={<><button type="button" className="secondary" onClick={resetGroupForm}>取消</button><button type="submit" form="model-group-form" disabled={busy || !groupName.trim()}>{busy ? "保存中..." : "保存"}</button></>}>
      <form id="model-group-form" onSubmit={saveGroup}>
        <div className="row"><label style={{ flex: 1 }}>分组名<input autoFocus value={groupName} onChange={(event) => setGroupName(event.target.value)} /></label><label style={{ flex: 2 }}>说明<input value={groupDescription} onChange={(event) => setGroupDescription(event.target.value)} placeholder="可留空" /></label></div>
        {MODEL_ENGINES.map((engine) => {
          const ids = groupModels[engine] || [];
          const candidates = engineCandidateIds(engine);
          const candidateSet = new Set(candidates);
          // 绑过、但已不在当期目录里的 id。它们**不再是可勾选项的普通成员**，但仍然
          // 列出来并且保持勾选：目录刷新不碰绑定，管理员在这里取消勾选才真的移出分组。
          // 既不给自动删除，也不把它们藏起来让人看不见。
          const boundWithoutCatalog = ids.filter((id) => !candidateSet.has(id));
          const missingLabel = engineMissingLabel(engine);
          const rows = [...candidates, ...boundWithoutCatalog].sort();
          const toggle = (id: string) => setGroupModels((current) => {
            const list = current[engine] || [];
            return { ...current, [engine]: list.includes(id) ? list.filter((item) => item !== id) : [...list, id] };
          });
          return <div key={engine} style={{ marginTop: ".8rem" }}>
            <label style={{ display: "block" }}>{MODEL_ENGINE_LABELS[engine]} 能用的模型
              <div className="model-group-picker">
                {rows.map((id) => <label key={id} className="checkbox-inline picker-row"><input type="checkbox" checked={ids.includes(id)} onChange={() => toggle(id)} /><span><span>{modelLabel(engine, id)}</span>{modelLabel(engine, id) !== id && <span className="mono muted picker-sub">{id}</span>}{!candidateSet.has(id) && <span className="muted picker-sub">{missingLabel}</span>}</span></label>)}
                {!rows.length && <p className="muted">当期目录里还没有 {MODEL_ENGINE_LABELS[engine]} 模型。先在上面的「模型目录」页刷新目录。</p>}
              </div>
            </label>
            {boundWithoutCatalog.length > 0 && <p className="muted" style={{ margin: ".2rem 0 0" }}>
              {missingLabel === "已下架"
                ? "标「已下架」的模型上游已不再提供，取消勾选即可从该分组移除；不取消就一直保留。"
                : "标「目录不可用」的模型不在当前目录里，但当前目录没读到上游（见上方刷新失败原因），无法判断是否下架。修好上游后刷新目录再看。"}
            </p>}
          </div>;
        })}
        <p className="muted">某个引擎一个模型都不勾 = 挂上这个分组的账号在那个引擎下没有模型可用；两个引擎各勾各的，互不影响。</p>
      </form>
    </Modal>
    <Modal open={membersGroup !== null} title={`管理分组成员 · ${membersGroup?.name || ""}`} onClose={() => setMembersGroup(null)} footer={<><button type="button" className="secondary" onClick={() => setMembersGroup(null)}>取消</button><button type="button" disabled={busy} onClick={() => void saveMembers()}>{busy ? "保存中..." : "保存成员"}</button></>}>
      <p className="muted">勾上的账号挂到这个分组；取消勾选等于摘掉分组，回到{defaultGroup && defaultGroup.id !== membersGroup?.id ? `默认分组「${defaultGroup.name}」` : "全部模型"}。挂在别的分组上的账号会被改挂过来。</p>
      <div className="model-group-picker">
        {operators.map((operator) => {
          const otherGroup = operator.model_group_id && operator.model_group_id !== membersGroup?.id ? operator.model_group_name || operator.model_group_id : "";
          return <label key={operator.id} className="checkbox-inline picker-row"><input type="checkbox" checked={memberIds.includes(operator.id)} onChange={() => setMemberIds((current) => current.includes(operator.id) ? current.filter((item) => item !== operator.id) : [...current, operator.id])} /><span><span>{operator.username}</span>{otherGroup && <span className="muted picker-sub">现属 {otherGroup}</span>}</span></label>;
        })}
        {!operators.length && <p className="muted">还没有账号。</p>}
      </div>
    </Modal>
    <ConfirmDialog open={confirmDeleteGroup !== null} title={`删除分组 ${confirmDeleteGroup?.name || ""}？`} body={<p className="muted">挂在这个分组上的 {confirmDeleteGroup?.user_count ?? 0} 个账号会回到「没挂组」，也就是能看到目录里的全部模型。</p>} confirmLabel="删除分组" danger busy={busy} onConfirm={() => { if (confirmDeleteGroup) void removeGroup(confirmDeleteGroup); }} onCancel={() => setConfirmDeleteGroup(null)} />
    <ConfirmDialog open={confirmDeleteModel !== null} title={`删除模型 ${confirmDeleteModel || ""} 的手动配置？`} body={<p className="muted">删除后该模型在该引擎下的显示名、上下文窗口、辅助模型与手工添加标记都会被清掉；若它本就在上游目录里，仍会以默认值显示。</p>} confirmLabel="删除配置" danger busy={busy} onConfirm={() => { if (confirmDeleteModel) void deleteModel(confirmDeleteModel); }} onCancel={() => setConfirmDeleteModel(null)} />
    <ConfirmDialog open={confirmClearSecret !== null} title={confirmClearSecret === "gateway" ? "清除网关 API Key？" : "清除 GitLab Token？"} body={<p className="muted">清除后依赖该凭据的全局能力会立即不可用。</p>} confirmLabel="确认清除" danger busy={busy} onConfirm={() => void clearSecret()} onCancel={() => setConfirmClearSecret(null)} />
  </div>;
}
