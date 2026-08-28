import { AWB_DEFAULT_WORKDIR, AWB_REMOTE_HOST_ID } from '../../../../shared/awbProfile';
import { awbRequireRemoteWorkspace } from '../../../../shared/awbProductMode';
import { resolveAwbWorkspaceTarget } from '../../../../shared/awbWorkspaceTarget';

export interface SessionMovePatch {
  workingDir?: string;
  workspaceKind: 'project' | 'dialogue';
  remoteHostId?: string | null;
}

/**
 * 「移动到项目 / 对话」写库用的补丁。
 *
 * 抽出来是因为侧栏和会话头部各有一份 handleMoveSession,而两份曾经走偏过:头部的
 * 「对话」分支只翻 workspaceKind,留下一条 dialogue 却指着 `awb://某项目` 的行。
 *
 * 两条规则:
 *  - 产品模式的「对话」是 Server 上的 `default` 工作区,不是一个纯 kind 翻转;
 *  - 换项目时 `remoteHostId` 必须跟着路径走(`awb://` 归 awb,`ssh://<host>/dir`
 *    归那台机器),否则会得到 host 与路径自相矛盾的行。
 */
export function buildSessionMovePatch(
  target: { kind: 'dialogue' } | { kind: 'project'; workingDir: string },
  session: { deviceLinkDeviceId?: string | null },
): SessionMovePatch {
  const productMode = awbRequireRemoteWorkspace();
  if (target.kind === 'dialogue') {
    if (productMode && !session.deviceLinkDeviceId) {
      return {
        workspaceKind: 'dialogue',
        workingDir: AWB_DEFAULT_WORKDIR,
        remoteHostId: AWB_REMOTE_HOST_ID,
      };
    }
    return { workspaceKind: 'dialogue' };
  }
  if (!productMode) return { workingDir: target.workingDir, workspaceKind: 'project' };
  return { workingDir: target.workingDir, ...resolveAwbWorkspaceTarget(target.workingDir) };
}
