/**
 * Beatrice 托管 worktree 的分支命名事实源。
 *
 * 分支统一写入 `beatrice/<name>`。这里仅管理 worktree 分支，不涉及
 * `refs/xdt/*` 快照引用。
 */
// Modified by the Beatrice project.
export const MANAGED_WORKTREE_BRANCH_PREFIX = 'beatrice';

/** 写入前缀本身若已是分支，Git 无法再创建其下任何 `beatrice/*` ref。 */
export function blocksManagedWorktreeBranchNamespace(branch: string): boolean {
  return branch === MANAGED_WORKTREE_BRANCH_PREFIX;
}

/**
 * 返回某条现有分支占用的 Worktree 名。
 *
 * 前缀下的后代 ref（如 `beatrice/foo/bar`）会阻止创建 `beatrice/foo`，
 * 因此预留首个路径段。
 */
export function getManagedWorktreeReservedName(branch: string): string | null {
  const marker = `${MANAGED_WORKTREE_BRANCH_PREFIX}/`;
  if (branch.startsWith(marker)) {
    return branch.slice(marker.length).split('/')[0] || null;
  }
  return null;
}

/** 新建 Beatrice 托管 worktree 使用的分支名。 */
export function getBranchName(name: string): string {
  return `${MANAGED_WORKTREE_BRANCH_PREFIX}/${name}`;
}

/** 从托管分支中解析 worktree 名；其它分支返回 null。 */
export function getManagedWorktreeNameFromBranch(branch: string): string | null {
  const marker = `${MANAGED_WORKTREE_BRANCH_PREFIX}/`;
  if (branch.startsWith(marker) && branch.length > marker.length) {
    const name = branch.slice(marker.length);
    // Worktree name 永远是单个合法路径段；`beatrice/foo/bar` 会阻塞
    // `beatrice/foo`，不是托管 Worktree 的精确分支。
    return name.includes('/') ? null : name;
  }
  return null;
}

/** 判断分支是否是指定名字对应的自动生成分支。 */
export function isManagedWorktreeBranchForName(branch: string, name: string): boolean {
  return branch === getBranchName(name);
}
