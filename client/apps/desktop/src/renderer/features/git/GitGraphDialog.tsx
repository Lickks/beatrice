/**
 * Read-only Git Graph dialog. Inspects commit metadata only; it never
 * checkouts or opens a review diff.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GitMerge, RefreshCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { Spinner } from '@/components/ui/spinner';
import { gitReviewApiFor } from '@/lib/gitReviewTransport';
import type { ReviewGitGraphCommit, ReviewGitGraphData, ReviewGitGraphRef } from '@/lib/gitReview.types';
import {
  GIT_GRAPH_NODE_RADIUS,
  GIT_GRAPH_ROW_HEIGHT,
  gitGraphLaneX,
  gitGraphRowY,
  layoutGitGraph,
} from './gitGraphLayout';

const PAGE_SIZE = 50;
const LANE_COLORS = [
  'var(--diff-add-fg)',
  'var(--focus-ring)',
  'var(--diff-del-fg)',
  'var(--warning-fg)',
];

function laneColor(lane: number): string {
  return LANE_COLORS[lane % LANE_COLORS.length];
}

function formatGraphDate(ms: number, locale: string): string {
  if (!ms) return '';
  return new Date(ms).toLocaleString(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function refChipClass(kind: ReviewGitGraphRef['kind']): string {
  if (kind === 'head') return 'border-[var(--diff-add-fg)] bg-[var(--surface-chip)] text-[var(--text-primary)]';
  if (kind === 'tag') return 'border-[var(--diff-add-fg)] text-[var(--diff-add-fg)]';
  if (kind === 'remote') return 'border-[var(--border-default)] text-[var(--text-tertiary)]';
  return 'border-[var(--border-default)] text-[var(--text-secondary)]';
}

export function GitGraphDialog({
  open,
  sessionId,
  deviceLinkDeviceId,
  onOpenChange,
}: {
  open: boolean;
  sessionId: string | null;
  deviceLinkDeviceId?: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const [data, setData] = useState<ReviewGitGraphData | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [hoveredHash, setHoveredHash] = useState<string | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const api = gitReviewApiFor(deviceLinkDeviceId);

  const load = useCallback(async (mode: 'replace' | 'append' = 'replace') => {
    if (!sessionId) return;
    const skip = mode === 'append' ? data?.commits.length ?? 0 : 0;
    if (mode === 'append') setLoadingMore(true);
    else setLoading(true);
    try {
      const next = await api.graph({ sessionId, skip, maxCount: PAGE_SIZE });
      setData((current) => {
        if (mode === 'append' && current) {
          const seen = new Set(current.commits.map((commit) => commit.hash));
          return {
            ...next,
            commits: [...current.commits, ...next.commits.filter((commit) => !seen.has(commit.hash))],
          };
        }
        return next;
      });
      setError(null);
      if (mode === 'replace') setSelectedHash(next.commits[0]?.hash ?? null);
    } catch (err) {
      setError(extractIpcError(err)?.message ?? (err instanceof Error ? err.message : String(err)));
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [api, data?.commits.length, sessionId]);

  useEffect(() => {
    if (!open) {
      setData(null);
      setError(null);
      setSelectedHash(null);
      return;
    }
    void load('replace');
  }, [open, sessionId, deviceLinkDeviceId]); // eslint-disable-line react-hooks/exhaustive-deps -- reload on open/session only

  const layout = useMemo(() => layoutGitGraph(data?.commits ?? []), [data?.commits]);
  const selected = data?.commits.find((commit) => commit.hash === selectedHash) ?? null;
  const related = useMemo(() => {
    if (!hoveredHash && !selectedHash) return null;
    const focus = hoveredHash ?? selectedHash;
    if (!focus) return null;
    const hashes = new Set<string>([focus]);
    for (const row of layout.rows) {
      if (row.commit.hash === focus) {
        for (const parent of row.parents) hashes.add(parent.hash);
      }
      if (row.parents.some((parent) => parent.hash === focus)) hashes.add(row.commit.hash);
    }
    return hashes;
  }, [hoveredHash, layout.rows, selectedHash]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el || !data?.hasMore || loadingMore || loading) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 96) void load('append');
  }, [data?.hasMore, load, loading, loadingMore]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
      <button
        type="button"
        aria-label={t('rightSidebar.review.graph.close')}
        className="absolute inset-0 bg-neutral-900/40 dark:bg-neutral-950/60"
        onClick={() => onOpenChange(false)}
      />
      <div
        role="dialog"
        aria-label={t('rightSidebar.review.graph.title')}
        aria-describedby="git-graph-desc"
        className="relative flex h-[min(78vh,720px)] w-[min(100vw-24px,64rem)] flex-col rounded-xl bg-[var(--confirm-bg)] p-4 shadow-[var(--confirm-shadow)]"
      >
        <p id="git-graph-desc" className="sr-only">{t('rightSidebar.review.graph.dialogDescription')}</p>
        <header className="flex shrink-0 items-center gap-2">
          <h2 className="min-w-0 flex-1 truncate text-lg font-medium text-[var(--confirm-title)]">
            {t('rightSidebar.review.graph.title')}
          </h2>
          <button
            type="button"
            aria-label={t('rightSidebar.review.graph.refresh')}
            onClick={() => void load('replace')}
            className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
          >
            <Spinner icon={RefreshCw} size={14} spinning={loading && !loadingMore} />
          </button>
          <button
            type="button"
            aria-label={t('rightSidebar.review.graph.close')}
            onClick={() => onOpenChange(false)}
            className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
          >
            <X size={16} />
          </button>
        </header>
        <div className="mt-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-[8px] border border-[var(--border-default)]">
          {loading && !data ? (
            <div className="flex flex-1 items-center justify-center text-[var(--text-tertiary)]">
              <Spinner size={20} />
            </div>
          ) : error && !data ? (
            <div className="flex flex-1 items-center justify-center px-6 text-center text-12 text-[var(--text-secondary)]">
              {t('rightSidebar.review.graph.error', { error })}
            </div>
          ) : !data || data.commits.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1 px-6 text-center">
              <p className="text-13 font-medium text-[var(--text-primary)]">{t('rightSidebar.review.graph.emptyTitle')}</p>
              <p className="text-11 text-[var(--text-tertiary)]">{t('rightSidebar.review.graph.emptyDesc')}</p>
            </div>
          ) : (
            <>
              <div className="grid shrink-0 grid-cols-[minmax(4.5rem,7rem)_minmax(0,1fr)_8.5rem_7rem_5.5rem] gap-2 border-b border-[var(--border-default)] px-3 py-2 text-10 font-medium uppercase tracking-wide text-[var(--text-tertiary)]">
                <span>{t('rightSidebar.review.graph.column.graph')}</span>
                <span>{t('rightSidebar.review.graph.column.description')}</span>
                <span>{t('rightSidebar.review.graph.column.date')}</span>
                <span>{t('rightSidebar.review.graph.column.author')}</span>
                <span>{t('rightSidebar.review.graph.column.commit')}</span>
              </div>
              <div ref={scrollerRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-auto" aria-label={t('rightSidebar.review.graph.graphAriaLabel')}>
                <div className="relative" style={{ height: layout.height }}>
                  <svg
                    className="pointer-events-none absolute left-3 top-0"
                    width={layout.width}
                    height={layout.height}
                    aria-hidden="true"
                  >
                    {layout.rows.map((row, index) => {
                      const dimmed = related && !related.has(row.commit.hash);
                      return (
                        <g key={row.commit.hash} opacity={dimmed ? 0.3 : 1}>
                          {row.parents.map((parent) => {
                            const parentIndex = layout.rows.findIndex((item) => item.commit.hash === parent.hash);
                            if (parentIndex < 0) return null;
                            const x1 = gitGraphLaneX(parent.fromLane);
                            const y1 = gitGraphRowY(index);
                            const x2 = gitGraphLaneX(parent.toLane);
                            const y2 = gitGraphRowY(parentIndex);
                            const color = laneColor(parent.toLane);
                            if (x1 === x2) {
                              return <path key={`${row.commit.hash}-${parent.hash}`} d={`M ${x1} ${y1} L ${x2} ${y2}`} fill="none" stroke={color} strokeWidth="1.5" />;
                            }
                            const mid = (y1 + y2) / 2;
                            return <path key={`${row.commit.hash}-${parent.hash}`} d={`M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`} fill="none" stroke={color} strokeWidth="1.5" />;
                          })}
                          <circle
                            cx={gitGraphLaneX(row.lane)}
                            cy={gitGraphRowY(index)}
                            r={row.commit.hash === selectedHash ? GIT_GRAPH_NODE_RADIUS + 0.25 : GIT_GRAPH_NODE_RADIUS}
                            fill={laneColor(row.lane)}
                            stroke={row.commit.hash === selectedHash ? 'var(--text-primary)' : 'none'}
                            strokeWidth={row.commit.hash === selectedHash ? 1.25 : 0}
                          />
                        </g>
                      );
                    })}
                  </svg>
                  {layout.rows.map((row, index) => (
                    <GraphRow
                      key={row.commit.hash}
                      commit={row.commit}
                      graphWidth={layout.width}
                      top={index * GIT_GRAPH_ROW_HEIGHT}
                      selected={row.commit.hash === selectedHash}
                      locale={i18n.language}
                      onSelect={() => setSelectedHash((current) => current === row.commit.hash && selected ? null : row.commit.hash)}
                      onHover={setHoveredHash}
                    />
                  ))}
                </div>
                {data.hasMore && (
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void load('append')}
                    className="flex h-9 w-full items-center justify-center text-11 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                  >
                    {loadingMore ? t('rightSidebar.review.graph.loadMoreLoading') : t('rightSidebar.review.graph.loadMore')}
                  </button>
                )}
              </div>
              {selected && (
                <aside className="shrink-0 border-t border-[var(--border-default)] px-3 py-3 text-12">
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    <InspectorField label={t('rightSidebar.review.graph.detail.subject')} value={selected.subject || selected.hash.slice(0, 7)} />
                    <InspectorField label={t('rightSidebar.review.graph.detail.commit')} value={selected.hash} mono />
                    <InspectorField label={t('rightSidebar.review.graph.detail.author')} value={selected.authorName} />
                    <InspectorField label={t('rightSidebar.review.graph.detail.date')} value={formatGraphDate(selected.authoredAtMs, i18n.language)} />
                    <InspectorField
                      label={t('rightSidebar.review.graph.detail.parents')}
                      value={selected.parents.map((hash) => hash.slice(0, 7)).join(' ') || '—'}
                      mono
                    />
                  </div>
                  {selected.refs.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {selected.refs.map((ref) => <RefChip key={`${ref.kind}:${ref.name}`} refInfo={ref} />)}
                    </div>
                  )}
                </aside>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function GraphRow({
  commit,
  graphWidth,
  top,
  selected,
  locale,
  onSelect,
  onHover,
}: {
  commit: ReviewGitGraphCommit;
  graphWidth: number;
  top: number;
  selected: boolean;
  locale: string;
  onSelect: () => void;
  onHover: (hash: string | null) => void;
}) {
  const chips = commit.refs.slice(0, 4);
  return (
    <button
      type="button"
      onClick={onSelect}
      onMouseEnter={() => onHover(commit.hash)}
      onMouseLeave={() => onHover(null)}
      className={cn(
        'absolute left-0 grid w-full grid-cols-[minmax(4.5rem,7rem)_minmax(0,1fr)_8.5rem_7rem_5.5rem] items-center gap-2 px-3 text-left text-12 hover:bg-[var(--surface-hover)]',
        selected && 'bg-[var(--surface-chip)]',
      )}
      style={{ top, height: GIT_GRAPH_ROW_HEIGHT, paddingLeft: 12, gridTemplateColumns: `${Math.max(graphWidth, 72)}px minmax(0,1fr) 8.5rem 7rem 5.5rem` }}
    >
      <span />
      <span className="flex min-w-0 items-center gap-1.5">
        {chips.map((ref) => <RefChip key={`${ref.kind}:${ref.name}`} refInfo={ref} />)}
        {commit.parents.length > 1 && <GitMerge size={12} className="shrink-0 text-[var(--warning-fg)]" />}
        <span className="min-w-0 truncate text-[var(--text-primary)]">{commit.subject || commit.hash.slice(0, 7)}</span>
      </span>
      <span className="truncate text-11 text-[var(--text-tertiary)]">{formatGraphDate(commit.authoredAtMs, locale)}</span>
      <span className="truncate text-11 text-[var(--text-secondary)]">{commit.authorName}</span>
      <span className="font-mono text-11 text-[var(--text-tertiary)]">{commit.hash.slice(0, 7)}</span>
    </button>
  );
}

function RefChip({ refInfo }: { refInfo: ReviewGitGraphRef }) {
  return (
    <span className={cn('max-w-[7rem] truncate rounded-full border px-1.5 py-0.5 text-10', refChipClass(refInfo.kind))}>
      {refInfo.name}
    </span>
  );
}

function InspectorField({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="min-w-0">
      <div className="text-10 uppercase tracking-wide text-[var(--text-tertiary)]">{label}</div>
      <div className={cn('truncate text-[var(--text-primary)]', mono && 'font-mono text-11')}>{value}</div>
    </div>
  );
}
