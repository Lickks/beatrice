/**
 * 提及 chip：成员 / 数字员工 / 小队 / 任务 / @all。数字员工 → 员工详情，小队 → 小队详情，任务 → 任务详情；
 * 成员和 @all 只显示。已发评论（TeamMarkdown）和评论框里的任务提及都用它。
 */
import type { KeyboardEvent, MouseEvent } from 'react';
import { useInRouterContext, useNavigate, useParams } from 'react-router-dom';

import { cn } from '@/lib/utils';

import type { MentionKind } from '../issues/mentions';
import { teamPath } from '../nav';

const PAGE: Partial<Record<MentionKind, string>> = { employee: 'employees', squad: 'squads', issue: 'issues' };

const CHIP = 'inline rounded bg-[var(--surface-chip)] px-1 py-px font-medium text-[var(--text-primary)]';

export function mentionPath(spaceId: string, kind: MentionKind, id: string): string | null {
  const page = PAGE[kind];
  return page && spaceId ? teamPath(spaceId, `${page}/${encodeURIComponent(id)}`) : null;
}

type ChipProps = { kind: MentionKind; id: string; label: string; className?: string };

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
      {label}
    </span>
  );
}

function PlainChip({ kind, label, className }: ChipProps) {
  return (
    <span data-mention={kind} className={className ?? CHIP}>
      {label}
    </span>
  );
}

/** `className` 替换默认样式（评论框底色层里不能有内边距，否则和输入框文字错位） */
export function MentionChip(props: ChipProps) {
  return useInRouterContext() ? <RoutedChip {...props} /> : <PlainChip {...props} />;
}
