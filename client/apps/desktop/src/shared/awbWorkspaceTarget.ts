import {
  AWB_REMOTE_HOST_ID,
  isAwbDefaultWorkdir,
  parseSshProjectWorkingDir,
} from './awbProfile';

/**
 * 一个工作区路径对应的会话归属:`remoteHostId` + `workspaceKind`。
 *
 * 三种目标都跑在 Server 上,区别只在 Claude 的 cwd 和归属 host:
 *  - `awb://<name>` → Server 工作区,host = `awb`
 *  - `ssh://<host>/dir` → Server 建的 scratch 工作区,Claude 用 beatrice_ssh 操作
 *    那台机器;host = 那台机器的 alias(**不是** `awb`,判 AWB 要用
 *    `isAwbBackedSession`)
 *  - AWB `default` → 对话工作区
 *
 * 抽出来是因为这条规则有三个调用点(新建草稿、任务导入、移动到项目),而漏掉
 * remoteHostId 的后果不是报错而是一条自相矛盾的会话行:host 说 awb,路径说 ssh。
 */
export function resolveAwbWorkspaceTarget(workingDir: string): {
  remoteHostId: string;
  workspaceKind: 'project' | 'dialogue';
} {
  const ssh = parseSshProjectWorkingDir(workingDir);
  if (ssh) return { remoteHostId: ssh.host, workspaceKind: 'project' };
  return {
    remoteHostId: AWB_REMOTE_HOST_ID,
    workspaceKind: isAwbDefaultWorkdir(workingDir) ? 'dialogue' : 'project',
  };
}
