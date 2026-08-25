import type { ReviewGitGraphCommit } from '@/lib/gitReview.types';

export const GIT_GRAPH_ROW_HEIGHT = 42;
export const GIT_GRAPH_LANE_GAP = 18;
export const GIT_GRAPH_LANE_PADDING = 16;
export const GIT_GRAPH_TOP_PADDING = 20;
export const GIT_GRAPH_BOTTOM_PADDING = 18;
export const GIT_GRAPH_NODE_RADIUS = 4;
export const GIT_GRAPH_SELECTED_NODE_RADIUS = 4.25;
export const GIT_GRAPH_SELECTED_RING_RADIUS = 5.5;
export const GIT_GRAPH_LANE_COLORS = [
  'var(--git-descendant)',
  'var(--git-renamed)',
  'var(--git-added)',
  'var(--git-modified)',
] as const;

export interface GitGraphParentEdge {
  hash: string;
  fromLane: number;
  toLane: number;
}

export interface GitGraphLayoutRow {
  commit: ReviewGitGraphCommit;
  lane: number;
  parents: GitGraphParentEdge[];
}

export interface GitGraphLayout {
  rows: GitGraphLayoutRow[];
  laneCount: number;
  width: number;
  height: number;
}

export function layoutGitGraph(commits: ReviewGitGraphCommit[]): GitGraphLayout {
  const reserved: Array<string | null> = [];
  const rows: GitGraphLayoutRow[] = [];

  const occupy = (hash: string, preferred: number | null): number => {
    const existing = reserved.findIndex((item) => item === hash);
    if (existing >= 0) return existing;
    if (preferred !== null && reserved[preferred] == null) {
      reserved[preferred] = hash;
      return preferred;
    }
    const empty = reserved.findIndex((item) => item == null);
    if (empty >= 0) {
      reserved[empty] = hash;
      return empty;
    }
    reserved.push(hash);
    return reserved.length - 1;
  };

  for (const commit of commits) {
    const lane = occupy(commit.hash, null);
    reserved[lane] = null;
    const parents: GitGraphParentEdge[] = commit.parents.map((hash, index) => {
      const toLane = occupy(hash, index === 0 ? lane : null);
      return { hash, fromLane: lane, toLane };
    });
    rows.push({ commit, lane, parents });
  }

  const laneCount = Math.max(1, reserved.length, ...rows.map((row) => row.lane + 1));
  return {
    rows,
    laneCount,
    width: GIT_GRAPH_LANE_PADDING * 2 + Math.max(0, laneCount - 1) * GIT_GRAPH_LANE_GAP,
    height: GIT_GRAPH_TOP_PADDING + commits.length * GIT_GRAPH_ROW_HEIGHT + GIT_GRAPH_BOTTOM_PADDING,
  };
}

export function gitGraphLaneX(lane: number): number {
  return GIT_GRAPH_LANE_PADDING + lane * GIT_GRAPH_LANE_GAP;
}

export function gitGraphRowY(index: number): number {
  return GIT_GRAPH_TOP_PADDING + index * GIT_GRAPH_ROW_HEIGHT;
}

export function gitGraphLaneColor(lane: number): string {
  return GIT_GRAPH_LANE_COLORS[lane % GIT_GRAPH_LANE_COLORS.length];
}

export function gitGraphEdgePath(x1: number, y1: number, x2: number, y2: number): string {
  if (x1 === x2) return `M ${x1} ${y1} L ${x2} ${y2}`;
  const dy = Math.abs(y2 - y1);
  const offset = Math.max(14, dy * 0.38);
  if (x2 >= x1) {
    return `M ${x1} ${y1} C ${x1} ${y1 + offset}, ${x2} ${y1 + offset}, ${x2} ${y2}`;
  }
  return `M ${x1} ${y1} C ${x1} ${y2 - offset}, ${x2} ${y2 - offset}, ${x2} ${y2}`;
}
