import { Fragment, useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../auth";
import {
  listNodes,
  listOperators,
  listTeamSpaces,
  type ControlPlaneNode,
  type ControlPlaneOperator,
  type TeamSpaceSummary,
} from "../api";
import { useEscape } from "../ui";
import { PAGE_ITEMS } from "./nav";

type Group = "页面" | "账号" | "团队空间" | "节点";
type Cand = { key: string; group: Group; text: string; sub?: string; to: string };

const MAX = 60;

/** Ctrl K 命令面板：页面、账号、团队空间、节点。某类加载失败只缺这一类。 */
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [people, setPeople] = useState<{
    operators: ControlPlaneOperator[];
    teams: TeamSpaceSummary[];
    nodes: ControlPlaneNode[];
  }>({ operators: [], teams: [], nodes: [] });

  useEffect(() => {
    let alive = true;
    const t = token ?? "";
    Promise.allSettled([listOperators(t), listTeamSpaces(t), listNodes(t)]).then(([o, s, n]) => {
      if (!alive) return;
      setPeople({
        operators: o.status === "fulfilled" ? o.value : [],
        teams: s.status === "fulfilled" ? s.value : [],
        nodes: n.status === "fulfilled" ? n.value : [],
      });
    });
    return () => {
      alive = false;
    };
  }, [token]);

  useEscape(true, onClose);

  const cands = useMemo<Cand[]>(
    () => [
      ...PAGE_ITEMS.map((p) => ({ key: `p:${p.to}`, group: "页面" as const, text: p.label, to: p.to })),
      ...people.operators.map((o) => ({
        key: `o:${o.id}`,
        group: "账号" as const,
        text: o.username,
        sub: o.display_name || undefined,
        to: `/operators/${o.id}`,
      })),
      ...people.teams.map((s) => ({
        key: `t:${s.id}`,
        group: "团队空间" as const,
        text: s.name,
        sub: s.owners.map((x) => x.name).join("、") || undefined,
        to: `/teams/${s.id}`,
      })),
      ...people.nodes.map((n) => ({
        key: `n:${n.id}`,
        group: "节点" as const,
        text: n.name,
        sub: n.public_url || undefined,
        to: `/nodes/${n.id}`,
      })),
    ],
    [people]
  );

  const needle = q.trim().toLowerCase();
  const shown = useMemo(
    () =>
      cands
        .filter((c) => !needle || c.text.toLowerCase().includes(needle) || (c.sub ?? "").toLowerCase().includes(needle))
        .slice(0, MAX),
    [cands, needle]
  );

  const pick = (c: Cand | undefined) => {
    if (!c) return;
    onClose();
    navigate(c.to);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, Math.max(shown.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(shown[active]);
    }
  };

  return (
    <div
      className="overlay palette-layer"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="palette" role="dialog" aria-modal="true" aria-label="搜索">
        <input
          className="input palette-input"
          autoFocus
          placeholder="搜索页面、账号、团队空间、节点…"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKey}
        />
        <div className="palette-list" role="listbox" aria-label="搜索结果">
          {shown.length === 0 && <div className="empty-state muted">没有匹配项</div>}
          {shown.map((c, i) => (
            <Fragment key={c.key}>
              {(i === 0 || shown[i - 1].group !== c.group) && <div className="palette-group">{c.group}</div>}
              <div
                id={`cp-${i}`}
                role="option"
                aria-selected={i === active}
                className={`palette-item${i === active ? " is-active" : ""}`}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(c)}
              >
                <span>{c.text}</span>
                {c.sub && <span className="muted">{c.sub}</span>}
              </div>
            </Fragment>
          ))}
        </div>
      </div>
    </div>
  );
}
