/**
 * Team 页面的路径约定：`#/team/:spaceId/<页面>`。
 *
 *   const spaceId = useTeamSpaceId();
 *   navigate(teamPath(spaceId, `issues/${issue.id}`));
 */
import { useParams } from 'react-router-dom';

export function teamPath(spaceId: string, page = 'inbox'): string {
  return `/team/${encodeURIComponent(spaceId)}/${page}`;
}

/** 当前团队空间 id；只能在 TeamLayout 下的页面里用。 */
export function useTeamSpaceId(): string {
  return useParams<{ spaceId: string }>().spaceId ?? '';
}
