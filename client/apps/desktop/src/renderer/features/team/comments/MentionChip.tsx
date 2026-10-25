/**
 * 提及 chip：成员 / 数字员工 / 小队 / 任务 / 自动化 / @all。数字员工 → 员工详情，小队 → 小队详情，任务 → 任务详情，自动化 → 自动化详情；
 * 成员和 @all 只显示。已发评论（TeamMarkdown）和评论框里的提及都用它。
 * 照 Multica：人和小队显示写评论那一刻的名字（label）；任务实时取状态、编号和标题，取不到时显示 label。
 */
import { useEffect, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useInRouterContext, useNavigate, useParams } from 'react-router-dom';

import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { useIssueCatalog } from '../issues/catalog';
import { StatusIcon } from '../issues/icons';
import type { MentionKind } from '../issues/mentions';
import type { TeamIssue } from '../issues/types';
import { teamPath } from '../nav';

const PAGE: Partial<Record<MentionKind, string>> = { employee: 'employees', squad: 'squads', issue: 'issues', autopilot: 'autopilots' };

const CHIP = 'inline rounded bg-[var(--surface-chip)] px-1 py-px font-medium text-[var(--text-primary)]';

export function mentionPath(spaceId: string, kind: MentionKind, id: string): string | null {
  const page = PAGE[kind];
  return page && spaceId ? teamPath(spaceId, `${page}/${encodeURIComponent(id)}`) : null;
}

type ChipProps = { kind: MentionKind; id: string; label: string; className?: string };

// ponytail: 同一任务 30 秒内只取一次，不跟实时事件失效；要秒级跟上改名再接 issue:updated
const ISSUE_TTL_MS = 30_000;
const issueCache = new Map<string, { at: number; promise: Promise<TeamIssue | null> }>();

function loadIssue(id: string): Promise<TeamIssue | null> {
  const hit = issueCache.get(id);
  if (hit && Date.now() - hit.at < ISSUE_TTL_MS) return hit.promise;
  const promise = Promise.resolve()
    .then(() => teamApi.get<TeamIssue>(`/team/v1/issues/${encodeURIComponent(id)}`))
    .then((v) => (v?.id ? v : null))
    .catch(() => null);
  issueCache.set(id, { at: Date.now(), promise });
  return promise;
}

function IssueChipContent({ id, label }: { id: string; label: string }) {
  const catalog = useIssueCatalog();
  const [issue, setIssue] = useState<TeamIssue | null>(null);
  useEffect(() => {
    let alive = true;
    void loadIssue(id).then((v) => alive && setIssue(v));
    return () => {
      alive = false;
    };
  }, [id]);
  if (!issue) return <>{label}</>;
  return (
    <span className="inline-flex max-w-[24rem] items-center gap-1 align-bottom">
      <StatusIcon status={catalog.status(issue.status)} category={issue.status_category} />
      <span className="shrink-0">{issue.identifier}</span>
      <span className="min-w-0 truncate font-normal">{issue.title}</span>
    </span>
  );
}

function chipText({ kind, id, label }: ChipProps): ReactNode {
  return kind === 'issue' ? <IssueChipContent id={id} label={label} /> : label;
}

/** 测试用 */
export function resetIssueChipCacheForTest() {
  issueCache.clear();
}

function RoutedChip({ kind, id, label, className }: ChipProps) {
  const navigate = useNavigate();
  const spaceId = useParams<{ spaceId: string }>().spaceId ?? '';
  const to = mentionPath(spaceId, kind, id);
  if (!to) return <PlainChip kind={kind} id={id} label={label} className={className} />;
  const go = (e: MouseEvent | KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    navigate(to);
  };
  return (
    <span
      role="link"
      tabIndex={0}
      data-mention={kind}
      className={cn(className ?? CHIP, 'cursor-pointer hover:underline')}
      onClick={go}
      onKeyDown={(e) => {
        if (e.key === 'Enter') go(e);
      }}
    >
      {chipText({ kind, id, label })}
    </span>
  );
}

function PlainChip(props: ChipProps) {
  return (
    <span data-mention={props.kind} className={props.className ?? CHIP}>
      {chipText(props)}
    </span>
  );
}

/** `className` 替换默认样式（评论框底色层里不能有内边距，否则和输入框文字错位） */
export function MentionChip(props: ChipProps) {
  return useInRouterContext() ? <RoutedChip {...props} /> : <PlainChip {...props} />;
}
