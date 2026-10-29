// 额度：平台默认的 5 小时 Token 上限 + 逐账号用量与上限（就地改 / 批量改 / 恢复跟随默认）。
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { listTokenQuotas, setOperatorNodeTokenQuota, type TokenQuotaList, type TokenQuotaRow } from "../api";
import { useAuth } from "../auth";
import { AccountLabel, accountName, accountSearchText, useAccountIndex } from "../components/AccountLabel";
import { EmptyState, ErrorBar, Meter, PageBody, PageHeader, Section, Segmented, Stat, Stats, toast, Toolbar } from "../components/ui";
import { IconRefresh, IconSearch } from "../icons";
import { errorMessage, notifyErr, saveSettings, tokens, useControlSettings } from "./models/common";
import QuotaLimitCell, { toTokens } from "./models/QuotaLimitCell";

type Sort = "desc" | "asc" | "name";

const ratioOf = (row: TokenQuotaRow): number | null => {
  if (row.node_missing) return null;
  if (row.token_quota_used_percent != null) return row.token_quota_used_percent;
  return row.token_quota_limit ? (row.token_quota_used / row.token_quota_limit) * 100 : null;
};
const sourceOf = (row: TokenQuotaRow) => (row.node_missing ? "未下发到节点" : row.token_quota_5h == null ? "跟随默认" : row.token_quota_5h === 0 ? "单独设置 · 不限" : "单独设置");

/** 本档重置时间：HH:MM · 还有 N 分钟 / N 小时 M 分 */
function resetText(resetsAt: number | null): string {
  if (!resetsAt) return "";
  const at = new Date(resetsAt * 1000);
  const hm = at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const mins = Math.round((at.getTime() - Date.now()) / 60000);
  if (mins <= 0) return hm;
  return `${hm}（还有 ${mins >= 60 ? `${Math.floor(mins / 60)} 小时 ${mins % 60} 分` : `${mins} 分钟`}）`;
}

export default function QuotasPage() {
  const { token } = useAuth();
  const { settings, setSettings } = useControlSettings(token);
  const accounts = useAccountIndex();
  const searchOf = (r: TokenQuotaRow) => { const op = accounts.get(r.user_id); return op ? accountSearchText(op) : r.username.toLowerCase(); };
  const labelOf = (r: TokenQuotaRow) => { const op = accounts.get(r.user_id); return op ? accountName(op) : r.username; };
  const [data, setData] = useState<TokenQuotaList | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "near">("all");
  const [sort, setSort] = useState<Sort>("desc");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bulkM, setBulkM] = useState("");
  const [busy, setBusy] = useState(false);

  const savedDefaultM = String((settings?.token_quota?.quota_5h ?? 0) / 1e6);
  const [defaultM, setDefaultM] = useState("");
  useEffect(() => setDefaultM(savedDefaultM), [savedDefaultM]);
  const defaultDirty = settings !== null && defaultM !== savedDefaultM;
  const defaultValid = defaultM.trim() !== "" && Number(defaultM) >= 0;

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      setData(await listTokenQuotas(token));
      setError("");
    } catch (e) {
      setError(`额度读取失败：admin_token_quota_list · ${errorMessage(e)}`);
    } finally {
      setLoading(false);
    }
  }, [token]);
  useEffect(() => {
    void load();
  }, [load]);

  const rows = data?.operators || [];
  const resetsAt = data?.resets_at ?? null;

  const shown = useMemo(() => {
    const k = query.trim().toLowerCase();
    const list = rows.filter((r) => (!k || searchOf(r).includes(k)) && (filter === "all" || (ratioOf(r) ?? -1) >= 80));
    if (sort === "name") return [...list].sort((a, b) => labelOf(a).localeCompare(labelOf(b)));
    // 不限 / 未下发的排最后，不管升降序
    return [...list].sort((a, b) => {
      const ra = ratioOf(a);
      const rb = ratioOf(b);
      if (ra === null || rb === null) return ra === rb ? 0 : ra === null ? 1 : -1;
      return sort === "desc" ? rb - ra : ra - rb;
    });
  }, [rows, query, filter, sort, accounts]);

  const nearCount = rows.filter((r) => (ratioOf(r) ?? -1) >= 80).length;
  const customCount = rows.filter((r) => !r.node_missing && r.token_quota_5h != null).length;
  const usedTotal = rows.reduce((sum, r) => sum + (r.node_missing ? 0 : r.token_quota_used || 0), 0);
  const selectable = shown.filter((r) => !r.node_missing);
  const pickedRows = rows.filter((r) => picked.has(r.user_id));
  const allPicked = selectable.length > 0 && selectable.every((r) => picked.has(r.user_id));

  const saveDefault = async () => {
    if (!token || !defaultValid) return;
    setBusy(true);
    const result = await saveSettings(token, { token_quota_5h: toTokens(defaultM) }, "默认 Token 额度已保存");
    if (result) {
      setSettings(result);
      await load();
    }
    setBusy(false);
  };

  /** 逐个账号写；全部成功才算成功，失败的收集起来一条 toast 报；成功的带撤销。 */
  const apply = async (targets: TokenQuotaRow[], value: number | null, text: string) => {
    if (!token || !targets.length) return;
    setBusy(true);
    const failures: string[] = [];
    const done: TokenQuotaRow[] = [];
    for (const row of targets) {
      try {
        await setOperatorNodeTokenQuota(token, row.user_id, value);
        done.push(row);
      } catch (e) {
        failures.push(`${labelOf(row)}（${errorMessage(e)}）`);
      }
    }
    await load();
    setBusy(false);
    if (done.length) {
      toast(`${text}（${done.length} 个账号）`, {
        undo: () => {
          void (async () => {
            for (const row of done) await setOperatorNodeTokenQuota(token, row.user_id, row.token_quota_5h ?? null).catch((e) => notifyErr(`${labelOf(row)} 撤销失败：${errorMessage(e)}`));
            await load();
          })();
        },
      });
    }
    if (failures.length) notifyErr(`${failures.length} 个账号没改成：${failures.join("；")}`);
  };

  const saveOne = async (row: TokenQuotaRow, value: number | null) => {
    if (!token) return;
    try {
      await setOperatorNodeTokenQuota(token, row.user_id, value);
    } catch (e) {
      notifyErr(`${labelOf(row)} 额度保存失败：admin_operator_node_quota_set · ${errorMessage(e)}`);
      throw e;
    }
    await load();
    toast(value === null ? `${labelOf(row)} 已恢复跟随默认` : value === 0 ? `${labelOf(row)} 已设为不限` : `${labelOf(row)} 上限已设为 ${tokens(value)}`, {
      undo: () => void setOperatorNodeTokenQuota(token, row.user_id, row.token_quota_5h ?? null).then(load).catch((e) => notifyErr(`撤销失败：${errorMessage(e)}`)),
    });
  };

  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const resetNote = resetText(resetsAt);
  const bulkValid = Number(bulkM) > 0;

  return (
    <>
      <PageHeader
        title="额度"
        count={rows.length || undefined}
        desc={<>每档 5 小时{resetNote ? <> · 本档 {resetNote} 重置</> : ""}</>}
        busy={loading}
        actions={<button type="button" className="secondary" disabled={loading || busy} onClick={() => void load()}><IconRefresh />刷新</button>}
      />
      <PageBody>
        {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
        {data?.errors?.map((item) => (
          <ErrorBar key={item.node_id} onRetry={() => void load()}>节点 {item.node_name || item.node_id} 读取失败：{item.error}</ErrorBar>
        ))}

        <Stats>
          <Stat label="账号" value={rows.length} />
          <Stat label="接近上限" value={nearCount} sub="本档已用 ≥ 80%" onClick={nearCount ? () => setFilter("near") : undefined} />
          <Stat label="单独设置" value={customCount} sub={`其余 ${Math.max(0, rows.length - customCount)} 个跟随默认`} />
          <Stat label="本档已用" value={tokens(usedTotal)} sub="全部账号合计 Token" />
          <Stat label="默认上限" value={savedDefaultM === "0" ? "不限" : savedDefaultM} unit={savedDefaultM === "0" ? undefined : "M / 5 小时"} />
        </Stats>

        <Section title="平台默认上限">
          <div className="mp-default">
            <span className="mp-default-text">未单独设置的账号都按这个值算，填 0 为不限。</span>
            <div className="mp-default-ctl">
              <input
                type="number"
                min="0"
                step="0.1"
                value={defaultM}
                aria-label="默认额度（百万 Token / 5 小时）"
                onChange={(event) => setDefaultM(event.target.value)}
                onKeyDown={(event) => event.key === "Enter" && defaultDirty && void saveDefault()}
              />
              <span className="unit">百万 Token / 5 小时</span>
              {defaultDirty && <button type="button" className="quiet" disabled={busy} onClick={() => setDefaultM(savedDefaultM)}>还原</button>}
              <button type="button" disabled={busy || !defaultDirty || !defaultValid} onClick={() => void saveDefault()}>保存</button>
            </div>
          </div>
        </Section>

        <Section title="账号用量" plain>
          <Toolbar end={<span className="toolbar-count">{shown.length === rows.length ? `共 ${rows.length} 个` : `筛出 ${shown.length} / ${rows.length}`}</span>}>
              <Segmented
                options={[{ value: "all", label: `全部 ${rows.length}` }, { value: "near", label: `接近上限 ≥80% · ${nearCount}` }]}
                value={filter}
                onChange={setFilter}
              />
              <label className="input">
                <IconSearch />
                <input aria-label="搜索账号" placeholder="搜索账号" value={query} onChange={(event) => setQuery(event.target.value)} />
              </label>
              <select aria-label="排序" value={sort} onChange={(event) => setSort(event.target.value as Sort)}>
                <option value="desc">占用从高到低</option>
                <option value="asc">占用从低到高</option>
                <option value="name">按账号名</option>
              </select>
          </Toolbar>
          <div className="ltable">
          <table className="mp-t">
            <thead>
              <tr>
                <th className="w-3">
                  <input
                    type="checkbox"
                    aria-label="全选"
                    checked={allPicked}
                    disabled={!selectable.length}
                    onChange={(event) => setPicked(event.target.checked ? new Set(selectable.map((r) => r.user_id)) : new Set())}
                  />
                </th>
                <th>账号</th>
                <th>本档用量</th>
                <th>上限</th>
                <th>来源</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((row) => {
                const ratio = ratioOf(row);
                return (
                  <tr key={row.user_id}>
                    <td>
                      <input type="checkbox" aria-label={`选择 ${labelOf(row)}`} disabled={row.node_missing} checked={picked.has(row.user_id)} onChange={() => toggle(row.user_id)} />
                    </td>
                    <td>
                      <Link className="link" to={`/operators/${encodeURIComponent(row.user_id)}`}><AccountLabel op={accounts.get(row.user_id)} fallback={row.username} /></Link>
                      {row.lifecycle && row.lifecycle !== "active" && <span className="tag">{row.lifecycle === "archived" ? "已归档" : "已停用"}</span>}
                    </td>
                    <td>
                      {row.node_missing ? (
                        <span className="muted">-</span>
                      ) : ratio == null ? (
                        tokens(row.token_quota_used)
                      ) : (
                        <span className="mp-used"><Meter value={ratio} fill warnAt={79} badAt={99} /><span>{tokens(row.token_quota_used)}</span></span>
                      )}
                    </td>
                    <td>
                      {row.node_missing ? (
                        <span className="muted">未下发到节点</span>
                      ) : (
                        <QuotaLimitCell override={row.token_quota_5h} effective={row.token_quota_limit} disabled={busy} onSave={(v) => saveOne(row, v)} />
                      )}
                    </td>
                    <td className="sub">{row.node_missing ? "" : sourceOf(row)}</td>
                  </tr>
                );
              })}
              {!shown.length && <tr><td colSpan={5}><EmptyState loading={data === null && !error}>{rows.length ? "没有符合条件的账号" : "还没有账号"}</EmptyState></td></tr>}
            </tbody>
          </table>
          </div>
        </Section>

        {pickedRows.length > 0 && (
          <div className="bulk" role="region" aria-label="批量操作">
            <span>已选 {pickedRows.length} 个账号</span>
            <input
              className="mp-bulk-input"
              type="number"
              min="0.1"
              step="0.1"
              placeholder="百万 Token"
              aria-label="批量上限（百万 Token）"
              value={bulkM}
              onChange={(event) => setBulkM(event.target.value)}
            />
            <button type="button" disabled={busy || !bulkValid} onClick={() => void apply(pickedRows, toTokens(bulkM), `上限已设为 ${bulkM}M`).then(() => setPicked(new Set()))}>设置上限</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void apply(pickedRows, 0, "已设为不限").then(() => setPicked(new Set()))}>不限</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void apply(pickedRows, null, "已恢复跟随默认").then(() => setPicked(new Set()))}>恢复跟随默认</button>
            <button type="button" className="quiet" onClick={() => setPicked(new Set())}>取消选择</button>
          </div>
        )}
      </PageBody>
    </>
  );
}
