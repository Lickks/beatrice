/**
 * Read-only Git Graph dialog. Visual chrome matches ZCode 3.8.1:
 * inspect metadata only, never checkout or open a review diff.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, GitBranch, GitMerge, RefreshCw, Tag, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { Spinner } from '@/components/ui/spinner';
import { gitReviewApiFor } from '@/lib/gitReviewTransport';
import type { ReviewGitGraphCommit, ReviewGitGraphData, ReviewGitGraphRef } from '@/lib/gitReview.types';
import {
  GIT_GRAPH_NODE_RADIUS,
  GIT_GRAPH_ROW_HEIGHT,
  GIT_GRAPH_SELECTED_NODE_RADIUS,
  GIT_GRAPH_SELECTED_RING_RADIUS,
  gitGraphEdgePath,
  gitGraphLaneColor,
  gitGraphLaneX,
  gitGraphRowY,
  layoutGitGraph,
} from './gitGraphLayout';

const PAGE_SIZE = 50;
const SELECTED_BG = 'color-mix(in oklab, var(--text-primary) 10%, transparent)';

function formatGraphDate(ms: number, locale: string): string {
  if (!ms) return '';
  return new Intl.DateTimeFormat(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms));
}

function relatedHashes(
  rows: ReturnType<typeof layoutGitGraph>['rows'],
  focus: string | null,
): Set<string> | null {
  if (!focus) return null;
  const hashes = new Set<string>([focus]);
  for (const row of rows) {
    if (row.commit.hash === focus) {
      for (const parent of row.parents) hashes.add(parent.hash);
    }
    if (row.parents.some((parent) => parent.hash === focus)) hashes.add(row.commit.hash);
  }
  return hashes;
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
  const related = useMemo(
    () => relatedHashes(layout.rows, hoveredHash ?? selectedHash),
    [hoveredHash, layout.rows, selectedHash],
  );
  const graphColWidth = Math.max(56, layout.width + 12);
  const gridTemplate = `${graphColWidth}px minmax(260px, 1fr) 128px 112px 84px`;

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el || !data?.hasMore || loadingMore || loading) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 96) void load('append');
  }, [data?.hasMore, load, loading, loadingMore]);

  if (!open) return null;

  const showGraph = Boolean(data && data.commits.length > 0 && !error);
  const showLoading = loading && !data && !error;
  const showEmpty = !loading && !error && data && data.commits.length === 0;

  return (
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center"
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      <button
        type="button"
        aria-label={t('rightSidebar.review.graph.close')}
        className="absolute inset-0 bg-black/60 backdrop-blur-[2px]"
        onClick={() => onOpenChange(false)}
      />
      <div
        role="dialog"
        aria-labelledby="git-graph-title"
        aria-describedby="git-graph-desc"
        className="relative flex h-[min(78vh,720px)] w-[min(100%-2rem,64rem)] max-w-5xl flex-col overflow-hidden rounded-2xl border border-[var(--border-default)] bg-[var(--popover)] text-[13px] text-[var(--text-primary)] shadow-[var(--shadow-menu)]"
      >
        <h2 id="git-graph-title" className="sr-only">{t('rightSidebar.review.graph.title')}</h2>
        <p id="git-graph-desc" className="sr-only">{t('rightSidebar.review.graph.dialogDescription')}</p>
        <button
          type="button"
          aria-label={t('rightSidebar.review.graph.close')}
          onClick={() => onOpenChange(false)}
          className="absolute right-2 top-2 z-30 flex h-7 w-7 items-center justify-center rounded-md bg-[color-mix(in_srgb,var(--panel-bg)_80%,transparent)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        >
          <X size={14} />
        </button>
        {showLoading ? (
          <div className="flex h-full items-center justify-center bg-[var(--panel-bg)] text-[var(--text-secondary)]">
            <Spinner size={20} />
          </div>
        ) : error && !data ? (
          <div className="flex h-full items-center justify-center bg-[var(--panel-bg)] p-6">
            <div className="flex max-w-md items-start gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-4 text-[13px]">
              <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />
              <p className="break-words text-[var(--text-secondary)]">
                {t('rightSidebar.review.graph.error', { error })}
              </p>
            </div>
          </div>
        ) : (
          <>
            <div className="border-b border-[var(--border-default)] bg-[color-mix(in_srgb,var(--surface)_40%,transparent)] px-3 py-2">
              <div className="flex min-w-0 items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <GitBranch size={14} className="shrink-0 text-[var(--text-primary)]" />
                  <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                    {t('rightSidebar.review.graph.title')}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={t('rightSidebar.review.graph.refresh')}
                  onClick={() => void load('replace')}
                  className="mr-8 flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <Spinner icon={RefreshCw} size={14} spinning={loading && !loadingMore} />
                </button>
              </div>
            </div>
            {showEmpty ? (
              <div className="flex min-h-0 flex-1 items-center justify-center p-6">
                <div className="max-w-sm text-center">
                  <GitBranch size={32} className="mx-auto text-[var(--text-tertiary)]" />
                  <p className="mt-3 text-[13px] font-medium text-[var(--text-primary)]">
                    {t('rightSidebar.review.graph.emptyTitle')}
                  </p>
                  <p className="mt-1 text-[13px] text-[var(--text-secondary)]">
                    {t('rightSidebar.review.graph.emptyDesc')}
                  </p>
                </div>
              </div>
            ) : showGraph && data ? (
              <>
                <div className="min-h-0 flex-1 overflow-auto bg-[var(--panel-bg)]" ref={scrollerRef} onScroll={handleScroll}>
                  <div className="min-w-[760px]">
                    <div className="sticky top-0 z-10 grid" style={{ gridTemplateColumns: gridTemplate }}>
                      <div className="border-b border-r border-[var(--border-default)] bg-[color-mix(in_srgb,var(--surface)_60%,transparent)] px-3 py-2 text-[13px] font-medium text-[var(--text-secondary)]">
                        {t('rightSidebar.review.graph.column.graph')}
                      </div>
                      <HeaderCell label={t('rightSidebar.review.graph.column.description')} rule />
                      <HeaderCell label={t('rightSidebar.review.graph.column.date')} rule />
                      <HeaderCell label={t('rightSidebar.review.graph.column.author')} rule />
                      <HeaderCell label={t('rightSidebar.review.graph.column.commit')} />
                    </div>
                    <div className="relative" style={{ height: layout.height }}>
                      {layout.rows.map((row, index) => (
                        <GraphRow
                          key={row.commit.hash}
                          commit={row.commit}
                          index={index}
                          selected={row.commit.hash === selectedHash}
                          hovered={row.commit.hash === hoveredHash && row.commit.hash !== selectedHash}
                          gridTemplate={gridTemplate}
                          locale={i18n.language}
                          onSelect={() => setSelectedHash((current) => (
                            current === row.commit.hash && selected ? null : row.commit.hash
                          ))}
                          onHover={setHoveredHash}
                        />
                      ))}
                      <div
                        className="pointer-events-none absolute bottom-0 left-0 top-0 z-[1] border-r border-[var(--border-default)] bg-[color-mix(in_srgb,var(--panel-bg)_65%,transparent)]"
                        style={{ width: graphColWidth }}
                      >
                        <svg width={layout.width} height={layout.height} className="overflow-visible" aria-hidden="true">
                          {layout.rows.map((row, index) => {
                            const dimmed = Boolean(related && !related.has(row.commit.hash));
                            const selectedNode = row.commit.hash === selectedHash;
                            const hoveredNode = row.commit.hash === hoveredHash;
                            return (
                              <g key={row.commit.hash}>
                                {row.parents.map((parent) => {
                                  const parentIndex = layout.rows.findIndex((item) => item.commit.hash === parent.hash);
                                  if (parentIndex < 0) return null;
                                  const relatedEdge = Boolean(
                                    related
                                    && related.has(row.commit.hash)
                                    && related.has(parent.hash),
                                  );
                                  return (
                                    <path
                                      key={`${row.commit.hash}-${parent.hash}`}
                                      d={gitGraphEdgePath(
                                        gitGraphLaneX(parent.fromLane),
                                        gitGraphRowY(index),
                                        gitGraphLaneX(parent.toLane),
                                        gitGraphRowY(parentIndex),
                                      )}
                                      fill="none"
                                      stroke={gitGraphLaneColor(parent.toLane)}
                                      strokeWidth={2}
                                      opacity={related ? (relatedEdge ? 1 : 0.3) : 0.55}
                                    />
                                  );
                                })}
                                <circle
                                  cx={gitGraphLaneX(row.lane)}
                                  cy={gitGraphRowY(index)}
                                  r={selectedNode ? GIT_GRAPH_SELECTED_NODE_RADIUS : GIT_GRAPH_NODE_RADIUS}
                                  fill={gitGraphLaneColor(row.lane)}
                                  stroke="var(--panel-bg)"
                                  strokeWidth={2}
                                  opacity={related && !selectedNode && !hoveredNode ? 0.8 : 1}
                                />
                                {selectedNode && (
                                  <circle
                                    cx={gitGraphLaneX(row.lane)}
                                    cy={gitGraphRowY(index)}
                                    r={GIT_GRAPH_SELECTED_RING_RADIUS}
                                    fill="none"
                                    stroke={gitGraphLaneColor(row.lane)}
                                    strokeWidth={1}
                                    opacity={0.85}
                                  />
                                )}
                              </g>
                            );
                          })}
                        </svg>
                      </div>
                    </div>
                    {data.hasMore && (
                      <button
                        type="button"
                        disabled={loadingMore}
                        onClick={() => void load('append')}
                        className="flex h-10 w-full items-center border-b border-[var(--border-default)] px-3 text-[13px] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-default disabled:opacity-60"
                      >
                        {loadingMore ? t('rightSidebar.review.graph.loadMoreLoading') : t('rightSidebar.review.graph.loadMore')}
                      </button>
                    )}
                  </div>
                </div>
                {selected && <Inspector commit={selected} locale={i18n.language} />}
              </>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function HeaderCell({ label, rule = false }: { label: string; rule?: boolean }) {
  return (
    <div className={cn(
      'border-b border-[var(--border-default)] bg-[color-mix(in_srgb,var(--surface)_60%,transparent)] px-3 py-2 text-[13px] font-medium text-[var(--text-secondary)]',
      rule && 'border-r',
    )}
    >
      {label}
    </div>
  );
}

function GraphRow({
  commit,
  index,
  selected,
  hovered,
  gridTemplate,
  locale,
  onSelect,
  onHover,
}: {
  commit: ReviewGitGraphCommit;
  index: number;
  selected: boolean;
  hovered: boolean;
  gridTemplate: string;
  locale: string;
  onSelect: () => void;
  onHover: (hash: string | null) => void;
}) {
  const chips = commit.refs.slice(0, 4);
  const textCell = (extra?: string) => cn(
    'flex h-full min-w-0 items-center border-y border-transparent px-3',
    extra,
    selected && 'border-b-[var(--border-default)]',
    selected && index > 0 && 'border-t-[var(--border-default)]',
    !selected && 'group-hover:bg-[var(--surface-hover)] group-focus-visible:bg-[var(--surface-hover)]',
    hovered && !selected && 'bg-[var(--surface-hover)]',
  );
  const textCellStyle = selected ? { backgroundColor: SELECTED_BG } : undefined;
  return (
    <button
      type="button"
      onClick={onSelect}
      onMouseEnter={() => onHover(commit.hash)}
      onMouseLeave={() => onHover(null)}
      className="group absolute left-0 grid w-full min-w-0 items-center text-left focus-visible:outline-none"
      style={{
        top: index * GIT_GRAPH_ROW_HEIGHT,
        height: GIT_GRAPH_ROW_HEIGHT,
        gridTemplateColumns: gridTemplate,
      }}
    >
      <span />
      <span className={textCell('gap-1.5')} style={textCellStyle}>
        {chips.map((ref) => <RefChip key={`${ref.kind}:${ref.name}`} refInfo={ref} />)}
        {commit.parents.length > 1 && (
          <GitMerge size={12} className="shrink-0 text-[var(--git-renamed)]" />
        )}
        <span className="min-w-0 truncate text-[13px] text-[var(--text-primary)]">
          {commit.subject || commit.hash.slice(0, 7)}
        </span>
      </span>
      <span
        className={textCell(cn(
          'truncate border-l border-transparent text-[13px] text-[var(--text-secondary)]',
          selected && 'border-[var(--border-default)]',
        ))}
        style={textCellStyle}
      >
        {formatGraphDate(commit.authoredAtMs, locale)}
      </span>
      <span
        className={textCell(cn(
          'truncate border-l border-transparent text-[13px] font-medium text-[var(--text-secondary)]',
          selected && 'border-[var(--border-default)]',
        ))}
        style={textCellStyle}
      >
        {commit.authorName}
      </span>
      <span
        className={textCell(cn(
          'truncate border-l border-transparent font-mono text-[13px] text-[var(--text-secondary)]',
          selected && 'border-[var(--border-default)]',
        ))}
        style={textCellStyle}
      >
        {commit.hash.slice(0, 7)}
      </span>
    </button>
  );
}

function RefChip({ refInfo, wide = false }: { refInfo: ReviewGitGraphRef; wide?: boolean }) {
  const Icon = refInfo.kind === 'tag' ? Tag : GitBranch;
  return (
    <span
      className={cn(
        'inline-flex h-5 min-w-0 items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--surface)] px-1.5 text-[13px] text-[var(--text-secondary)]',
        refInfo.kind === 'head' && 'border-[var(--git-descendant)] text-[var(--text-primary)]',
        refInfo.kind === 'tag' && 'border-[var(--git-added)]',
      )}
      style={refInfo.kind === 'head' ? { backgroundColor: SELECTED_BG } : undefined}
    >
      <Icon size={10} className="shrink-0" />
      <span className={cn('truncate', wide ? 'max-w-48' : 'max-w-32')}>{refInfo.name}</span>
    </span>
  );
}

function Inspector({ commit, locale }: { commit: ReviewGitGraphCommit; locale: string }) {
  const { t } = useTranslation();
  return (
    <div className="border-t border-[var(--border-default)] bg-[color-mix(in_srgb,var(--surface)_45%,transparent)] px-3 py-3">
      <div className="grid gap-3 text-[13px] text-[var(--text-secondary)] md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <div className="mb-1 text-[13px] font-medium text-[var(--text-secondary)]">
            {t('rightSidebar.review.graph.detail.subject')}
          </div>
          <div className="break-words text-[13px] text-[var(--text-primary)]">
            {commit.subject || commit.hash.slice(0, 7)}
          </div>
          {commit.refs.length > 0 && (
            <div className="mt-2 flex min-w-0 flex-wrap gap-1">
              {commit.refs.map((ref) => (
                <RefChip key={`${ref.kind}:${ref.name}`} refInfo={ref} wide />
              ))}
            </div>
          )}
        </div>
        <div className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-2">
          <InspectorField
            label={t('rightSidebar.review.graph.detail.commit')}
            value={commit.hash}
            mono
          />
          <InspectorField
            label={t('rightSidebar.review.graph.detail.author')}
            value={commit.authorName || '—'}
          />
          <InspectorField
            label={t('rightSidebar.review.graph.detail.date')}
            value={formatGraphDate(commit.authoredAtMs, locale) || '—'}
          />
          <InspectorField
            label={t('rightSidebar.review.graph.detail.parents')}
            value={commit.parents.map((hash) => hash.slice(0, 7)).join(', ') || '—'}
            mono
          />
        </div>
      </div>
    </div>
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
      <div className="text-[13px] text-[var(--text-tertiary)]">{label}</div>
      <div className={cn('truncate text-[13px] text-[var(--text-primary)]', mono && 'font-mono')}>{value}</div>
    </div>
  );
}
