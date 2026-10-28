// token 额度：平台默认上限 + 逐账号覆盖（单个 / 批量，可重置为跟随默认）。
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { listTokenQuotas, setOperatorNodeTokenQuota, type ControlSettings, type TokenQuotaRow } from "../../api";
import { Meter, SettingsRow } from "../../components/ui";
import { IconRefresh } from "../../icons";
import { Sec, SaveFoot, errorMessage, notifyErr, notifyOk, saveSettings, tokens } from "./common";

const defaultQuotaM = (settings: ControlSettings | null) => String((settings?.token_quota?.quota_5h ?? 0) / 1e6);

export default function QuotaSection({
  token,
  settings,
  onSettings,
}: {
  token: string;
  settings: ControlSettings | null;
  onSettings: (value: ControlSettings) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [defaultM, setDefaultM] = useState(defaultQuotaM(settings));
  const [quotaRows, setQuotaRows] = useState<TokenQuotaRow[]>([]);
  const [quotaResetsAt, setQuotaResetsAt] = useState<number | null>(null);
  const [quotaNodeErrors, setQuotaNodeErrors] = useState<Array<{ node_id: string; node_name?: string; error: string }>>([]);
  const [quotaError, setQuotaError] = useState("");
  const [quotaSelection, setQuotaSelection] = useState<string[]>([]);
  const [bulkMode, setBulkMode] = useState<"global" | "custom" | "unlimited">("global");
  const [bulkQuotaM, setBulkQuotaM] = useState("");

  useEffect(() => setDefaultM(defaultQuotaM(settings)), [settings]);

  const loadQuotas = useCallback(async () => {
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
  useEffect(() => {
    void loadQuotas();
  }, [loadQuotas]);

  const saveDefault = async () => {
    setBusy(true);
    const result = await saveSettings(token, { token_quota_5h: Math.round(Number(defaultM) * 1e6) }, "默认 token 额度已保存");
    if (result) {
      onSettings(result);
      await loadQuotas();
    }
    setBusy(false);
  };

  const applyBulkQuota = async () => {
    if (!quotaSelection.length) return;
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
      notifyOk(`已更新 ${done} 个账号的额度`);
      if (failures.length) {
        const message = `${failures.length} 个账号没改成：${failures.join("；")}`;
        setQuotaError(message);
        notifyErr(message);
      }
      setQuotaSelection([]);
      await loadQuotas();
    } finally {
      setBusy(false);
    }
  };

  const selectable = quotaRows.filter((row) => !row.node_missing);
  const dirty = defaultM !== defaultQuotaM(settings);

  return (
    <>
      {quotaError && <p className="err sec-err">{quotaError}</p>}
      {quotaNodeErrors.map((item) => (
        <p className="muted sec-err" key={item.node_id}><i className="dot warn" />节点 {item.node_name || item.node_id} 读取失败：{item.error}</p>
      ))}
      <Sec title="平台默认上限">
        <SettingsRow
          label="默认额度（百万 token / 5 小时）"
          desc={`每档 5 小时，未单独设置的账号按此值，0 为不限${quotaResetsAt ? `。本档 ${new Date(quotaResetsAt * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 重置` : ""}。`}
        >
          <input type="number" min="0" step="0.1" value={defaultM} onChange={(event) => setDefaultM(event.target.value)} aria-label="默认额度（百万 token / 5 小时）" />
        </SettingsRow>
        <SaveFoot dirty={dirty} busy={busy} label="保存默认额度" onSave={() => void saveDefault()} />
      </Sec>

      <Sec
        title="账号额度"
        actions={
          <button type="button" className="secondary" disabled={busy} onClick={() => void loadQuotas()}>
            <IconRefresh />刷新
          </button>
        }
      >
        <div className="bulk-row">
          <label>
            选中账号设为
            <select value={bulkMode} onChange={(event) => setBulkMode(event.target.value as typeof bulkMode)}>
              <option value="global">跟随平台默认</option>
              <option value="custom">自定义上限</option>
              <option value="unlimited">不限</option>
            </select>
          </label>
          {bulkMode === "custom" && (
            <label>
              每档上限（百万 token）
              <input type="number" min="0.1" step="0.1" value={bulkQuotaM} onChange={(event) => setBulkQuotaM(event.target.value)} />
            </label>
          )}
          <button type="button" disabled={busy || !quotaSelection.length || (bulkMode === "custom" && Number(bulkQuotaM) <= 0)} onClick={() => void applyBulkQuota()}>
            应用到选中的 {quotaSelection.length} 个账号
          </button>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th style={{ width: "3%" }}>
                  <input
                    type="checkbox"
                    aria-label="全选"
                    checked={quotaSelection.length > 0 && quotaSelection.length === selectable.length}
                    onChange={(event) => setQuotaSelection(event.target.checked ? selectable.map((row) => row.user_id) : [])}
                  />
                </th>
                <th style={{ width: "22%" }}>账号</th><th style={{ width: "20%" }}>生效上限</th><th style={{ width: "20%" }}>本档已用</th><th>占比</th>
              </tr>
            </thead>
            <tbody>
              {quotaRows.map((row) => {
                const percent = row.token_quota_used_percent;
                return (
                  <tr key={row.user_id}>
                    <td>
                      <input
                        type="checkbox"
                        disabled={row.node_missing}
                        checked={quotaSelection.includes(row.user_id)}
                        onChange={() => setQuotaSelection((current) => (current.includes(row.user_id) ? current.filter((item) => item !== row.user_id) : [...current, row.user_id]))}
                      />
                    </td>
                    <td>
                      <Link className="link" to={`/operators/${encodeURIComponent(row.user_id)}`}>{row.username}</Link>
                      {row.lifecycle && row.lifecycle !== "active" && <span className="badge" style={{ marginLeft: ".4rem" }}>{row.lifecycle === "archived" ? "已归档" : "已停用"}</span>}
                    </td>
                    <td>
                      {row.node_missing ? (
                        <span className="muted">未下发到节点</span>
                      ) : row.token_quota_5h == null ? (
                        <span className="muted">跟随默认 · {row.token_quota_limit ? tokens(row.token_quota_limit) : "不限"}</span>
                      ) : (
                        <>
                          {row.token_quota_5h === 0 ? "不限" : tokens(row.token_quota_5h)}
                          <span className="badge" style={{ marginLeft: ".4rem" }}>单独设置</span>
                        </>
                      )}
                    </td>
                    <td>{row.node_missing ? "-" : tokens(row.token_quota_used)}</td>
                    <td>{percent == null ? <span className="muted">{row.node_missing ? "-" : "不限"}</span> : <Meter value={percent} />}</td>
                  </tr>
                );
              })}
              {!quotaRows.length && <tr><td colSpan={5}><div className="empty">还没有账号</div></td></tr>}
            </tbody>
          </table>
        </div>
      </Sec>
    </>
  );
}
