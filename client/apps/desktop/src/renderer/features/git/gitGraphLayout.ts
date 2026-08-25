import type { ReviewGitGraphCommit } from '@/lib/gitReview.types';

export const GIT_GRAPH_ROW_HEIGHT = 42;
export const GIT_GRAPH_LANE_GAP = 18;
export const GIT_GRAPH_LANE_PADDING = 16;
export const GIT_GRAPH_NODE_RADIUS = 4;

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
    height: commits.length * GIT_GRAPH_ROW_HEIGHT,
  };
}

export function gitGraphLaneX(lane: number): number {
  return GIT_GRAPH_LANE_PADDING + lane * GIT_GRAPH_LANE_GAP;
}

export function gitGraphRowY(index: number): number {
  return index * GIT_GRAPH_ROW_HEIGHT + GIT_GRAPH_ROW_HEIGHT / 2;
}
