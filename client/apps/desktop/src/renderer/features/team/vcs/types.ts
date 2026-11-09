/** GitLab 集成的接口形状（与控制面 awb_cp/team/vcs.py 一致）。 */

export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed';
export type CiState = 'passed' | 'failed' | 'pending' | '';

export interface TeamPullRequest {
  id: string;
  provider: 'gitlab';
  repo: string;
  repo_owner: string;
  repo_name: string;
  number: number;
  title: string;
  state: PullRequestState;
  html_url: string;
  branch: string;
  /** 当前提交（改动按它缓存，推了新提交就重取） */
  head_sha?: string;
  author_login: string;
  ci_state: CiState;
  ci_url: string;
  merged_at: string | null;
  linked_by_type?: 'system' | 'member';
  link_source?: 'manual' | 'title' | 'branch' | 'auto';
}

export type AutoCompleteState =
  | 'none'
  | 'terminal'
  | 'workspace_disabled'
  | 'issue_disabled'
  | 'at_target'
  | 'waiting'
  | 'not_merged'
  | 'all_merged';

export interface AutoComplete {
  state: AutoCompleteState;
  pull_request_ids: string[];
  /** "!12, !15" */
  pull_requests: string;
  issue_disabled: boolean;
  workspace_enabled: boolean;
  target_status: string;
  target_status_name: string;
}

export interface IssuePullRequests {
  pull_requests: TeamPullRequest[];
  auto_complete: AutoComplete;
}

export interface VcsConnection {
  id: string;
  provider: 'gitlab';
  instance_url: string;
  account_login: string;
  /** 「在 GitLab 上新建」的项目仓库建在哪个组；空 = 这个连接不用来建仓库 */
  repo_namespace: string;
  webhook_url: string;
  created_at: string;
  /** 只在创建 / 轮换的响应里出现一次 */
  webhook_secret?: string;
}
