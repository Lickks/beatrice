/**
 * 团队外壳外面（Solo 聊天回复）的任务 / 项目引用 `[文字](mention://issue|project/<id>)`：Solo 没有「当前空间」，
 * 先按 id 取到它所在的空间，再挂那个空间的字典画同一个 {@link MentionChip}（悬停卡片、点了进 Team 的详情页）。
 * 取不到（没权限、删了、团队工具关了）只显示链接文字。
 */
import { useQuery } from '@tanstack/react-query';

import { teamApi } from '../api';
import { IssueCatalogProvider } from '../issues/catalog';
import { teamQueryClient } from '../query/client';
import { MentionChip } from './MentionChip';

type TeamRefKind = 'issue' | 'project' | 'goal';
const TEAM_REF_RE = /^mention:\/\/(issue|project|goal)\/([0-9A-Za-z_-]+)$/;
const DETAIL: Record<TeamRefKind, string> = { issue: 'issues', project: 'projects', goal: 'goals' };

export function teamRefFromHref(href: string): { kind: TeamRefKind; id: string } | null {
  const m = TEAM_REF_RE.exec(href);
  return m ? { kind: m[1] as TeamRefKind, id: m[2] } : null;
}

export function TeamRefChip({ kind, id, label }: { kind: TeamRefKind; id: string; label: string }) {
  const spaceId = useQuery(
    {
      queryKey: ['team-ref-space', kind, id],
      queryFn: async () => (await teamApi.get<{ space_id: string }>(`/team/v1/${DETAIL[kind]}/${encodeURIComponent(id)}`)).space_id,
      retry: false,
    },
    teamQueryClient,
  ).data;
  if (!spaceId) return <span data-team-ref={kind}>{label}</span>;
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <MentionChip kind={kind} id={id} label={label} spaceId={spaceId} />
    </IssueCatalogProvider>
  );
}
