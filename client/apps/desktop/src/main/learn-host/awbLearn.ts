/**
 * awbLearn.ts —— AWB 会话 /learn 的 Server 侧适配。
 *
 * 本机 /learn 的蒸馏会话 cwd 是本机 staging 目录，产物直接落 ~/.agents/skills。
 * AWB 会话的工作区在 Server 上，桌面没有网关密钥也不该在本机 spawn Claude。
 * 本模块把 learn 管线对接到 Server：
 *
 *   - 蒸馏会话 cwd = Server 工作区隔离目录 `.awb-learn/<runId>/`（不碰用户项目）
 *   - 产物经 fs_tree/fs_read 拉回本地 staging，diff 审查 UI 照常跑在本机
 *   - apply 时把本地冻结提案 zip 后走 skill_install_package 装进 operator HOME
 *   - 已有同名 skill 拉回本地缓存做 diff 基线（升级时能看出改了什么）
 */

import fs from 'node:fs';
import path from 'node:path';

import { getAwbClientOrThrow, parseAwbWorkdirParts } from '../awb/fsBridge.js';
import { awbInstallSkillPackage, awbListSkillFiles, awbListSkills, awbReadSkillFile } from '../awb/fsBridge.js';

/** Server 工作区里的隔离蒸馏目录名（对用户项目不可见，apply/清理后删除）。 */
export const AWB_LEARN_DIR = '.awb-learn';

export interface AwbLearnTarget {
  workspace: string;
  /** worktree 子路径（'' 表示普通工作区）。 */
  rel: string;
}

export function awbLearnTarget(workdir: string): AwbLearnTarget {
  const { workspace, rel } = parseAwbWorkdirParts(workdir);
  return { workspace, rel };
}

/** Server 相对路径（含 rel 前缀）→ 无前缀的工作区相对路径。 */
function serverRel(rel: string, p: string): string {
  if (!rel) return p;
  const prefix = `${rel}/`;
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

/** 蒸馏隔离目录的 Server 相对路径（含 rel 前缀，cc-mgr cwd 用）。 */
export function awbLearnServerDir(target: AwbLearnTarget, runId: string): string {
  const dir = `${AWB_LEARN_DIR}/${runId}`;
  return target.rel ? `${target.rel}/${dir}` : dir;
}

/** 蒸馏会话的逻辑 workdir（`awb://<ws>/<rel>/.awb-learn/<runId>`）。 */
export function awbLearnWorkdir(target: AwbLearnTarget, runId: string): string {
  const dir = awbLearnServerDir(target, runId);
  return `awb://${target.workspace}/${dir}`;
}

/** 确保 Server 蒸馏目录存在（cc-mgr 的 SDK cwd 必须是已存在目录）。 */
export async function ensureAwbLearnServerDir(target: AwbLearnTarget, runId: string): Promise<string> {
  const serverDir = awbLearnServerDir(target, runId);
  const client = getAwbClientOrThrow();
  await client.rpc('fs_mkdir', { workspace: target.workspace, path: serverDir });
  return serverDir;
}

/** 递归拉取 Server 目录到本地（产物审查 / skill 缓存共用）。 */
export async function syncAwbDirToLocal(
  workdir: string,
  serverDir: string,
  localDir: string,
): Promise<void> {
  const client = getAwbClientOrThrow();
  await fs.promises.mkdir(localDir, { recursive: true });
  const res = await client.rpc<{
    items?: Array<{ type?: string; relPath?: string }>;
    truncated?: boolean;
  }>('fs_tree', { workspace: parseAwbWorkdirParts(workdir).workspace, path: serverDir, cap: 2000, max_depth: 20 });
  const items = Array.isArray(res.items) ? res.items : [];
  for (const item of items) {
    const relPath = String(item?.relPath ?? '').replace(/\\/g, '/');
    if (!relPath) continue;
    if (item.type === 'dir' || item.type === 'directory') continue;
    const rel = serverRel(serverDir, relPath);
    const dest = path.join(localDir, rel.split('/').join(path.sep));
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    // fs_read 文本读取；二进制/失败时跳过（审查与 skill 缓存不需要完整二进制）。
    try {
      const text = await client.rpc<{ content?: string }>('fs_read', {
        workspace: parseAwbWorkdirParts(workdir).workspace,
        path: relPath,
      });
      if (typeof text?.content === 'string') {
        await fs.promises.writeFile(dest, text.content, 'utf8');
      }
    } catch {
      // 二进制文件：跳过（diff/审查用文本足够）。
    }
  }
}

/** 清理 Server 蒸馏目录。 */
export async function cleanupAwbLearnServerDir(target: AwbLearnTarget, runId: string): Promise<void> {
  const serverDir = awbLearnServerDir(target, runId);
  const client = getAwbClientOrThrow();
  await client.rpc('fs_delete', { workspace: target.workspace, path: serverDir }).catch(() => undefined);
}

/** 拉取 operator HOME 上已装 skill 到本地缓存目录；返回缓存路径，无则 null。 */
export async function pullAwbSkillToCache(
  name: string,
  cacheDir: string,
): Promise<string | null> {
  const client = getAwbClientOrThrow();
  const remote = await awbListSkills('awb://default').catch(() => []);
  const skill = remote.find((s) => s.name === name);
  if (!skill || !skill.path) return null;
  await fs.promises.mkdir(cacheDir, { recursive: true });

  const baseRemote = skill.path.replace(/\\/g, '/').replace(/\/+$/, '');
  // 递归列文件（skill_list_files 只列一层，逐层展开）。
  const seen = new Set<string>();
  const queue = [baseRemote];
  while (queue.length > 0) {
    const dir = queue.shift()!;
    if (seen.has(dir)) continue;
    seen.add(dir);
    const entries = await awbListSkillFiles(dir).catch(() => []);
    for (const entry of entries) {
      const remotePath = `${dir}/${entry.name}`;
      if (entry.kind === 'dir') {
        queue.push(remotePath);
        continue;
      }
      const rel = remotePath.startsWith(`${baseRemote}/`)
        ? remotePath.slice(baseRemote.length + 1)
        : entry.name;
      const dest = path.join(cacheDir, rel.split('/').join(path.sep));
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      try {
        const { content } = await awbReadSkillFile(remotePath);
        await fs.promises.writeFile(dest, content, 'utf8');
      } catch {
        // 二进制等读取失败跳过。
      }
    }
  }
  return cacheDir;
}

/** zip 本地提案目录 → skill_install_package 装进 operator HOME。 */
export async function installAwbLearnedSkill(
  proposalDir: string,
  name: string,
): Promise<{ name: string; absolutePath: string }> {
  const { zipDirectoryContents } = await import('../skillhub/zipDirectory.js');
  const zipBytes = await zipDirectoryContents(proposalDir);
  const out = await awbInstallSkillPackage({ zipBytes, name, overwrite: true });
  return {
    name: out.name || name,
    absolutePath: out.path ?? `awb://personal/.claude/skills/${out.name || name}`,
  };
}
