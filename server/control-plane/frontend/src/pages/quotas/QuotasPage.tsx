// 额度（spec-B 第 4 节，/quotas）。
// 唯一主角：每个账号 5 小时窗口里用了多少。唯一主动作：就地改上限（勾选后走批量条）。
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import {
  getGlobalControlSettings,
  listTokenQuotas,
  setOperatorNodeTokenQuota,
  updateGlobalControlSettings,
  type TokenQuotaRow,
} from "../../api";
import { useAuth } from "../../auth";
import { friendlyError } from "../../errors";
import { parseTime, hhmm } from "../../format";
import { ErrorBar, Meter, Modal, PageHeader, ReadingLine, Segmented, useToast } from "../../ui";
import { useLoad } from "../models/shared";
import "../models/pages.css";
import "./quotas.css";

const M = 1_000_000;
type Filter = "all" | "near" | "ai";
type Sort = "usage-desc" | "usage-asc" | "name";

/** 额度页的 Token 数：≥1 亿按「亿」，≥1 万按「万」（两位小数），其余原数。 */
export function fmtTokens(n: number): string {
  const trim = (x: number) => String(Number(x.toFixed(2)));
  if (Math.abs(n) >= 1e8) return `${trim(n / 1e8)}亿`;
  if (Math.abs(n) >= 1e4) return `${trim(n / 1e4)}万`;
  return String(Math.round(n));
}

/** 百万 Token 显示：整数原样，小数最多两位。 */
export function fmtMillion(tokens: number): string {
  return String(Number((tokens / M).toFixed(2)));
}

/** 输入框文本（百万 Token）→ 数值；allowEmpty 时空串为 null。 */
export function parseMillion(raw: string, allowEmpty: boolean): { ok: true; value: number | null } | { ok: false } {
  const t = raw.trim();
  if (t === "") return allowEmpty ? { ok: true, value: null } : { ok: false };
  const v = Number(t);
  if (!Number.isFinite(v) || v < 0) return { ok: false };
  return { ok: true, value: v };
}

const LIMIT_HINT = "请输入大于等于 0 的数字（百万 Token），0 为不限，留空恢复跟随默认";

function resetText(ts: number | null | undefined): string {
  const d = parseTime(ts ?? null);
  if (!d) return "—";
  const hm = hhmm(d);
  const diffMin = Math.round((d.getTime() - Date.now()) / 60_000);
  if (diffMin <= 0) return hm;
  if (diffMin < 60) return `${hm}（还有 ${diffMin} 分钟）`;
  return `${hm}（还有 ${Math.floor(diffMin / 60)} 小时 ${diffMin % 60} 分）`;
}

/** 生命周期：active | suspended | archived；非 active 才标注。 */
function lifeTag(l?: string): string | null {
  if (l === "archived") return "已归档";
  if (l === "suspended") return "已停用";
  return null;
}

/** 个人覆盖的「来源」文字（spec-B 4.4）。 */
function sourceText(r: TokenQuotaRow, employeeDefaultSet: boolean): string {
  if (r.node_missing) return "未下发到节点";
  const personal = r.token_quota_5h ?? null;
  if (personal === null) return r.kind === "ai" && employeeDefaultSet ? "跟随数字员工默认" : "跟随默认";
  if (personal === 0) return "单独设置 · 不限";
  return "单独设置";
}

/** 本档用量的统一写法：没用过「0」；有上限「已用 X · 百分比」；不限「已用 X」不带百分比。 */
function usageView(r: TokenQuotaRow, pct: number | null): { value: number | null; label: string } {
  if (r.token_quota_used === 0) return { value: 0, label: "0" };
  if (r.token_quota_limit) {
    const p = pct ?? 0;
    return { value: p, label: `已用 ${fmtTokens(r.token_quota_used)} · ${p < 10 ? p.toFixed(1) : Math.round(p)}%` };
  }
  return { value: null, label: `已用 ${fmtTokens(r.token_quota_used)}` };
}

function usedPct(r: TokenQuotaRow): number | null {
  if (r.node_missing) return null;
  if (r.token_quota_used_percent != null) return r.token_quota_used_percent;
  if (r.token_quota_limit) return (r.token_quota_used / r.token_quota_limit) * 100;
  return null;
}

/** 就地改百万 Token 值：点值进入输入，回车或失焦保存，Esc 放弃；文本没变不发请求。 */
function MillionEdit({
  label,
  text,
  display,
  placeholder,
  disabled,
  onSave,
}: {
  label: string;
  /** 输入框里的初始文本（百万 Token） */
  text: string;
  display: string;
  placeholder: string;
  disabled?: boolean;
  onSave: (raw: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const [saving, setSaving] = useState(false);
  const doneRef = useRef(false);

  if (disabled) return <span className="muted">{display}</span>;

  const commit = async () => {
    if (doneRef.current) return;
    doneRef.current = true;
    setEditing(false);
    if (draft.trim() === text.trim()) return;
    setSaving(true);
    try {
      await onSave(draft);
    } finally {
      setSaving(false);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") void commit();
    if (e.key === "Escape") {
      doneRef.current = true;
      setEditing(false);
    }
  };

  if (!editing) {
    return (
      <button
        type="button"
        className="link pq-value"
        aria-label={`${label}，点击修改`}
        disabled={saving}
        onClick={() => {
          doneRef.current = false;
          setDraft(text);
          setEditing(true);
        }}
      >
        {saving ? "保存中…" : display}
      </button>
    );
  }
  return (
    <input
      autoFocus
      className="input pq-input"
      aria-label={label}
      placeholder={placeholder}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={onKey}
      onBlur={() => void commit()}
    />
  );
}

export function QuotasPage() {
  const { token } = useAuth();
  const tk = token ?? "";
  const notify = useToast();
  const quota = useLoad(() => listTokenQuotas(tk), [tk]);
  const cfg = useLoad(() => getGlobalControlSettings(tk), [tk]);

  const rows = useMemo(() => quota.data?.operators ?? [], [quota.data]);
  const nodeErrors = quota.data?.errors ?? [];
  const memberDefault = cfg.data?.token_quota?.quota_5h;
  const employeeDefault = cfg.data?.token_quota?.employee_quota_5h;
  const employeeDefaultSet = employeeDefault !== undefined && employeeDefault !== null;

  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("usage-desc");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [writing, setWriting] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState("");

  const pctOf = useMemo(() => new Map(rows.map((r) => [r.user_id, usedPct(r)])), [rows]);
  const near = rows.filter((r) => (pctOf.get(r.user_id) ?? -1) >= 80).length;
  const single = rows.filter((r) => r.token_quota_5h != null).length;
  const usedTotal = rows.reduce((sum, r) => sum + (r.node_missing ? 0 : r.token_quota_used), 0);
  const aiCount = rows.filter((r) => r.kind === "ai").length;

  const q = query.trim().toLowerCase();
  const shown = useMemo(() => {
    const list = rows.filter((r) => {
      if (filter === "near" && !((pctOf.get(r.user_id) ?? -1) >= 80)) return false;
      if (filter === "ai" && r.kind !== "ai") return false;
      return !q || r.username.toLowerCase().includes(q);
    });
    const cmpPct = (a: TokenQuotaRow, b: TokenQuotaRow, dir: 1 | -1) => {
      const pa = pctOf.get(a.user_id);
      const pb = pctOf.get(b.user_id);
      // 不限 / 未下发不论升降序都排最后。
      if (pa == null && pb == null) return 0;
      if (pa == null) return 1;
      if (pb == null) return -1;
      return (pa - pb) * dir;
    };
    list.sort((a, b) => {
      if (sort === "name") return a.username.localeCompare(b.username);
      return cmpPct(a, b, sort === "usage-desc" ? -1 : 1);
    });
    return list;
  }, [rows, filter, q, sort, pctOf]);

  const selectable = (r: TokenQuotaRow) => !r.node_missing;
  const allShownPicked = shown.filter(selectable).length > 0 && shown.filter(selectable).every((r) => picked.has(r.user_id));

  const toggleAll = () => {
    if (allShownPicked) setPicked(new Set());
    else setPicked(new Set(shown.filter(selectable).map((r) => r.user_id)));
  };
  const toggleOne = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const reloadAll = () => {
    quota.reload();
    cfg.reload();
  };

  /** 写一个账号的个人覆盖。 */
  const writeOne = (userId: string, value: number | null) => setOperatorNodeTokenQuota(tk, userId, value);

  const restoreOne = async (row: TokenQuotaRow) => {
    setWriting(true);
    const prev = row.token_quota_5h ?? null;
    try {
      await writeOne(row.user_id, null);
      quota.reload();
      notify({
        text: `${row.username} 已恢复跟随默认`,
        undo: { run: () => undoOne(row.user_id, prev, row.username) },
      });
    } catch (err) {
      notify({ text: `${row.username} 额度保存失败：admin_operator_node_quota_set · ${friendlyError(err)}`, tone: "error" });
    } finally {
      setWriting(false);
    }
  };

  const undoOne = async (userId: string, prev: number | null, name: string) => {
    try {
      await writeOne(userId, prev);
      quota.reload();
    } catch (err) {
      notify({ text: `${name} 撤销失败：admin_operator_node_quota_set · ${friendlyError(err)}`, tone: "error" });
    }
  };

  const saveOne = (row: TokenQuotaRow) => async (raw: string) => {
    const parsed = parseMillion(raw, true);
    if (!parsed.ok) {
      notify({ text: LIMIT_HINT, tone: "error" });
      return;
    }
    const prev = row.token_quota_5h ?? null;
    const value = parsed.value === null ? null : Math.round(parsed.value * M);
    try {
      await writeOne(row.user_id, value);
      quota.reload();
      const text =
        parsed.value === null
          ? `${row.username} 已恢复跟随默认`
          : parsed.value === 0
            ? `${row.username} 已设为不限`
            : `${row.username} 上限已设为 ${fmtMillion(value ?? 0)} M`;
      notify({ text, undo: { run: () => undoOne(row.user_id, prev, row.username) } });
    } catch (err) {
      notify({ text: `${row.username} 额度保存失败：admin_operator_node_quota_set · ${friendlyError(err)}`, tone: "error" });
    }
  };

  /** 批量写：逐个执行；失败的收集起来，成功的照常生效并带撤销。 */
  const runBatch = async (value: number | null, okText: (n: number) => string) => {
    const targets = rows.filter((r) => picked.has(r.user_id) && selectable(r));
    if (!targets.length) return;
    setWriting(true);
    const okRows: TokenQuotaRow[] = [];
    const failed: string[] = [];
    for (const r of targets) {
      try {
        await writeOne(r.user_id, value);
        okRows.push(r);
      } catch (err) {
        failed.push(`${r.username}（${friendlyError(err)}）`);
      }
    }
    setWriting(false);
    quota.reload();
    const undo = {
      run: async () => {
        const errs: string[] = [];
        for (const r of okRows) {
          try {
            await writeOne(r.user_id, r.token_quota_5h ?? null);
          } catch (err) {
            errs.push(`${r.username}（${friendlyError(err)}）`);
          }
        }
        quota.reload();
        if (errs.length) notify({ text: `撤销失败：${errs.join("；")}`, tone: "error" });
      },
    };
    if (failed.length) {
      notify({
        text: `${failed.length} 个账号没改成：${failed.join("；")}`,
        tone: "error",
        undo: okRows.length ? undo : undefined,
      });
      return;
    }
    notify({ text: okText(okRows.length), undo: okRows.length ? undo : undefined });
  };

  const saveMemberDefault = async (raw: string) => {
    const parsed = parseMillion(raw, false);
    if (!parsed.ok || parsed.value === null) {
      notify({ text: "成员默认上限不能留空，请输入大于等于 0 的数字（百万 Token），0 为不限", tone: "error" });
      return;
    }
    try {
      const res = await updateGlobalControlSettings(tk, { token_quota_5h: Math.round(parsed.value * M) });
      cfg.setData(res);
      notify({
        text: res.probe && res.probe.ok === false ? `已保存，但网关探测失败：${res.probe.error ?? ""}` : "默认 Token 额度已保存",
      });
    } catch (err) {
      notify({ text: `全局设置保存失败：admin_platform_settings_set · ${friendlyError(err)}`, tone: "error" });
    }
  };

  const saveEmployeeDefault = async (raw: string) => {
    const parsed = parseMillion(raw, true);
    if (!parsed.ok) {
      notify({ text: "数字员工默认上限请输入大于等于 0 的数字（百万 Token），0 为不限，留空跟随成员默认", tone: "error" });
      return;
    }
    try {
      const res = await updateGlobalControlSettings(tk, {
        employee_token_quota_5h: parsed.value === null ? null : Math.round(parsed.value * M),
      });
      cfg.setData(res);
      notify({
        text:
          res.probe && res.probe.ok === false
            ? `已保存，但网关探测失败：${res.probe.error ?? ""}`
            : parsed.value === null
              ? "数字员工已恢复跟随成员默认额度"
              : "数字员工默认额度已保存",
      });
    } catch (err) {
      notify({ text: `全局设置保存失败：admin_platform_settings_set · ${friendlyError(err)}`, tone: "error" });
    }
  };

  const submitBatch = () => {
    const parsed = parseMillion(batchText, false);
    if (!parsed.ok || parsed.value === null || parsed.value <= 0) return;
    setBatchOpen(false);
    setBatchText("");
    const tokens = Math.round(parsed.value * M);
    void runBatch(tokens, (n) => `上限已设为 ${fmtMillion(tokens)} M（${n} 个账号）`);
  };

  const batchCount = picked.size;
  const memberText = memberDefault == null ? "" : memberDefault === 0 ? "0" : fmtMillion(memberDefault);
  const employeeText = employeeDefault == null ? "" : employeeDefault === 0 ? "0" : fmtMillion(employeeDefault);
  const batchValid = (() => {
    const p = parseMillion(batchText, false);
    return p.ok && p.value !== null && p.value > 0;
  })();

  return (
    <div className="quotas-page">
      <PageHeader
        title="额度"
        count={rows.length || undefined}
        readout={
          <ReadingLine
            items={[
              { key: "accounts", label: "账号", value: rows.length },
              { key: "near", label: "接近上限（≥80%）", value: near, onClick: () => setFilter("near") },
              { key: "single", label: "单独设置", value: single },
              { key: "used", label: "本档已用", value: fmtTokens(usedTotal) },
              {
                key: "member",
                label: "成员默认上限",
                value: (
                  <MillionEdit
                    label="成员默认上限"
                    text={memberText}
                    display={memberDefault == null ? "—" : memberDefault === 0 ? "不限" : `${fmtMillion(memberDefault)} M / 5 小时`}
                    placeholder="百万 Token"
                    disabled={writing}
                    onSave={saveMemberDefault}
                  />
                ),
              },
              {
                key: "employee",
                label: "数字员工默认上限",
                value: (
                  <MillionEdit
                    label="数字员工默认上限"
                    text={employeeText}
                    display={!employeeDefaultSet ? "跟随成员默认" : employeeDefault === 0 ? "不限" : `${fmtMillion(employeeDefault as number)} M / 5 小时`}
                    placeholder="留空跟随成员默认"
                    disabled={writing}
                    onSave={saveEmployeeDefault}
                  />
                ),
              },
            ]}
          />
        }
        actions={
          <button type="button" className="btn" onClick={reloadAll} disabled={writing}>
            刷新
          </button>
        }
      />
      <p className="pf-note">
        每档 5 小时 · 每人一档，从首次使用起算。点数字修改 · 未单独设置的账号按成员默认算，0 为不限。
      </p>

      {quota.error ? (
        <ErrorBar error={new Error(`额度读取失败：admin_token_quota_list · ${friendlyError(quota.error)}`)} onRetry={quota.reload} />
      ) : null}
      {nodeErrors.map((e) => (
        <ErrorBar key={e.node_id} error={new Error(`节点 ${e.node_name ?? e.node_id} 读取失败：${e.error}`)} onRetry={quota.reload} />
      ))}
      {cfg.error ? (
        <ErrorBar error={new Error(`全局设置读取失败：admin_platform_settings_get · ${friendlyError(cfg.error)}`)} onRetry={cfg.reload} />
      ) : null}

      <div className="pf-toolbar">
        <Segmented<Filter>
          label="筛选"
          value={filter}
          options={[
            { value: "all", label: `全部 ${rows.length}` },
            { value: "near", label: `接近上限 ≥80% · ${near}` },
            { value: "ai", label: `数字员工 ${aiCount}` },
          ]}
          onChange={setFilter}
        />
        <input
          className="input pq-search"
          placeholder="搜索账号"
          aria-label="搜索账号"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select className="input" aria-label="排序" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
          <option value="usage-desc">占用从高到低</option>
          <option value="usage-asc">占用从低到高</option>
          <option value="name">按账号名</option>
        </select>
        <span className="muted">
          {filter === "all" && !q ? `共 ${rows.length} 个` : `筛出 ${shown.length} / ${rows.length}`}
        </span>
      </div>

      {batchCount > 0 && (
        <div className="pf-bar pq-batch" role="region" aria-label="批量操作">
          <span>已选 {batchCount} 个</span>
          <button type="button" className="btn" disabled={writing} onClick={() => setBatchOpen(true)}>
            设上限…
          </button>
          <button type="button" className="btn" disabled={writing} onClick={() => void runBatch(0, (n) => `已设为不限（${n} 个账号）`)}>
            设为不限
          </button>
          <button type="button" className="btn" disabled={writing} onClick={() => void runBatch(null, (n) => `已恢复跟随默认（${n} 个账号）`)}>
            恢复默认
          </button>
          <button type="button" className="btn-ghost btn" disabled={writing} onClick={() => setPicked(new Set())}>
            取消选择
          </button>
        </div>
      )}

      <div className="table-wrap">
        <table className="table quotas-table" aria-label="账号额度">
          <thead>
            <tr>
              <th className="col-check">
                <input type="checkbox" aria-label="全选" checked={allShownPicked} onChange={toggleAll} disabled={writing} />
              </th>
              <th>账号</th>
              <th>本档用量</th>
              <th>本档重置</th>
              <th className="align-right">上限</th>
              <th>来源</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {!quota.data && (
              <tr className="table-state">
                <td colSpan={7}>
                  <span className="muted">{quota.loading ? "加载中…" : "读取失败 · 重试"}</span>
                </td>
              </tr>
            )}
            {quota.data && rows.length === 0 && (
              <tr className="table-state">
                <td colSpan={7}>
                  <span className="muted">还没有账号</span>
                </td>
              </tr>
            )}
            {quota.data && rows.length > 0 && shown.length === 0 && (
              <tr className="table-state">
                <td colSpan={7}>
                  <span className="muted">没有符合条件的账号</span>
                </td>
              </tr>
            )}
            {shown.map((r) => {
              const pct = pctOf.get(r.user_id) ?? null;
              const usage = usageView(r, pct);
              const missing = !!r.node_missing;
              const personal = r.token_quota_5h ?? null;
              const life = lifeTag(r.lifecycle);
              return (
                <tr key={r.user_id} className={picked.has(r.user_id) ? "is-selected" : undefined}>
                  <td className="col-check">
                    <input
                      type="checkbox"
                      aria-label={`选择 ${r.username}`}
                      checked={picked.has(r.user_id)}
                      disabled={missing || writing}
                      onChange={() => toggleOne(r.user_id)}
                    />
                  </td>
                  <td>
                    <Link to={`/operators/${r.user_id}`}>{r.username}</Link>
                    {r.kind === "ai" && <span className="pf-tag">数字员工</span>}
                    {life && <span className="pf-tag">{life}</span>}
                  </td>
                  <td className="pq-meter-cell">
                    {missing ? (
                      <span className="muted">-</span>
                    ) : (
                      <>
                        <Meter value={usage.value} warnAt={79} badAt={99} label={usage.label} />
                      </>
                    )}
                  </td>
                  <td>{missing ? "-" : resetText(r.token_quota_resets_at)}</td>
                  <td className="align-right">
                    {missing ? (
                      <span className="muted">-</span>
                    ) : (
                      <MillionEdit
                        label={`${r.username} 的上限`}
                        text={personal == null ? "" : personal === 0 ? "0" : fmtMillion(personal)}
                        display={r.token_quota_limit == null ? "不限" : fmtTokens(r.token_quota_limit)}
                        placeholder="跟随默认"
                        disabled={writing}
                        onSave={saveOne(r)}
                      />
                    )}
                  </td>
                  <td className="muted">{sourceText(r, employeeDefaultSet)}</td>
                  <td className="col-more">
                    {!missing && personal != null && (
                      <button type="button" className="link" disabled={writing} onClick={() => void restoreOne(r)}>
                        恢复默认
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <Modal
        open={batchOpen}
        title={`设上限 · 已选 ${batchCount} 个账号`}
        onClose={() => setBatchOpen(false)}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setBatchOpen(false)}>
              取消
            </button>
            <button type="submit" form="batch-quota-form" className="btn btn-primary" disabled={!batchValid}>
              设置
            </button>
          </>
        }
      >
        <form
          id="batch-quota-form"
          className="pf-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (batchValid) submitBatch();
          }}
        >
          <label className="pf-field">
            <span>上限（百万 Token，大于 0）</span>
            <input
              className="input"
              inputMode="decimal"
              autoFocus
              value={batchText}
              onChange={(e) => setBatchText(e.target.value)}
              placeholder="例如 500"
            />
          </label>
          <p className="pf-note">要设为不限，请用批量操作条上的「设为不限」。</p>
        </form>
      </Modal>
    </div>
  );
}
