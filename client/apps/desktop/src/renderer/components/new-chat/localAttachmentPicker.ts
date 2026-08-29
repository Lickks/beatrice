import { isAwbRemoteHostId } from '@/../shared/awbProfile';

interface LocalAttachmentPickerContext {
  sessionId?: string;
  runtimeAgentKind?: string | null;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
}

/**
 * Composer「添加文件」入口是否可用。
 *
 * - 本机会话：直接选本机路径挂附件。
 * - AWB：允许入口；选中后由 ChatInput 走 fileBrowser.uploadLocal 上传到
 *   远程 workspace，附件 path 改写为 workspace 相对路径。
 * - SSH / device-link：仍关闭（无统一上传到被控端工作区的 composer 路径）。
 *
 * 新建草稿没有 sessionId，可直接按远程标记判定；已建会话则必须等 runtime
 * 身份回流，避免 SSH / device-link 冷启动首帧把控制端路径摄入附件状态。
 */
export function canUseLocalAttachmentPicker({
  sessionId,
  runtimeAgentKind,
  remoteHostId,
  deviceLinkDeviceId,
}: LocalAttachmentPickerContext): boolean {
  if (deviceLinkDeviceId) return false;
  if (remoteHostId && !isAwbRemoteHostId(remoteHostId)) return false;
  if (sessionId && !runtimeAgentKind) return false;
  return true;
}
