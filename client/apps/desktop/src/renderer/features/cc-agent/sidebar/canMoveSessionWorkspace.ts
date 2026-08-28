import { isAwbRemoteHostId } from '../../../../shared/awbProfile';

/**
 * 会话能不能换工作区(「移动到项目 / 对话」)。
 *
 * AWB 会话可以:移动只是把 `working_dir` 换成另一个 Server 工作区,与本机会话
 * 换目录同构,目标列表本来就是 `useProjectPickerOptions()` 在产品模式下给出的
 * Server 工作区。原先连它一起挡在门外,导致产品模式下**所有**会话都没有这一项
 * —— 而产品模式下每条会话都是 AWB 会话,等于这个功能整个消失。
 *
 * 仍然挡住的两类,是因为目标列表对它们无意义:
 *  - SSH 项目会话:workingDir 是那台远端机器上的路径,不在 Server 工作区列表里;
 *  - device-link 会话:工作区归属在对端设备,本机换了也不算数。
 */
export function canMoveSessionWorkspace(session: {
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
}): boolean {
  if (session.deviceLinkDeviceId) return false;
  if (!session.remoteHostId) return true;
  return isAwbRemoteHostId(session.remoteHostId);
}
