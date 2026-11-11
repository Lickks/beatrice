// 排行卡：前三名配奖杯 / 奖牌 / 绶带，进度条按卡片色调，下一行写占比、涨跌和费用。用量页、概览共用。
import { ReactNode } from "react";
import { EmptyState, Section } from "../../components/ui";
import { fmt, fmtCost, fmtExact } from "./format";
import { Delta, pctChange } from "./trend";

/** 前三名的奖杯 / 奖牌 / 绶带。 */
export function Medal({ place }: { place: number }) {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-label={`第 ${place} 名`}>
      {place === 1 ? (
        <><path d="M8 4h8v5a4 4 0 0 1-8 0z" /><path d="M8 6H5a2 2 0 0 0 3 4M16 6h3a2 2 0 0 1-3 4" /><path d="M12 13v4M9 20h6M10 17h4" /></>
      ) : place === 2 ? (
        <><path d="M8 3l4 6 4-6" /><circle cx="12" cy="15" r="5" /><path d="M12 13v4" /></>
      ) : (
        <><circle cx="12" cy="9" r="5" /><path d="M9 13.5L8 21l4-2 4 2-1-7.5" /></>
      )}
    </svg>
  );
}

export type RankItem = { key: string; name: ReactNode; sub?: ReactNode; tokens: number; cost: number; prev?: number | null };

/** 排行卡：前 5 名，名次、名称、占比条、Token 和费用。 */
export function RankCard({ title, items, empty, hue, desc = "按 Token", actions, limit = 5 }: { title: ReactNode; items: RankItem[]; empty: string; hue: string; desc?: ReactNode; actions?: ReactNode; limit?: number }) {
  const sum = items.reduce((a, r) => a + r.tokens, 0);
  const top = [...items].sort((a, b) => b.tokens - a.tokens).slice(0, limit);
  const max = Math.max(1, ...top.map((r) => r.tokens));
  return (
    <Section title={title} desc={desc} actions={actions} className={`rank-card hue-${hue}`}>
      {top.length ? (
        <ol className="rank5">
          {top.map((r, i) => (
            <li key={r.key}>
              <span className={`rank5-no n${i + 1}`}>{i < 3 ? <Medal place={i + 1} /> : i + 1}</span>
              <span className="rank5-main">
                <span className="rank5-top">
                  <span className="rank5-name">{r.name}</span>
                  <b title={`${fmtExact(r.tokens)} Token`}>{fmt(r.tokens)}</b>
                </span>
                <span className="rank5-track"><i style={{ width: `${Math.max(2, (r.tokens / max) * 100)}%` }} /></span>
                <span className="rank5-sub">
                  <span>{r.sub}{sum > 0 && <> · 占 {((r.tokens / sum) * 100).toFixed(r.tokens / sum >= 0.1 ? 0 : 1)}%</>}</span>
                  <span>{r.prev != null && (r.prev < r.tokens * 0.02 ? <span className="delta up"><b>新增</b></span> : <Delta value={pctChange(r.tokens, r.prev)} label="" />)} {fmtCost(r.cost)}</span>
                </span>
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <EmptyState>{empty}</EmptyState>
      )}
    </Section>
  );
}

